/**
 * Generates Preact component (.tsx) files from ComponentMeta.
 * Native CE support — no wrapper library needed.
 *
 * The element is rendered with h('arc-x', …) rather than a JSX literal:
 * preact's JSX.IntrinsicElements has no entry for custom elements, so the
 * literal form fails to compile the moment the package is actually built,
 * while h() accepts any string tag. Runtime output is identical — JSX
 * desugars to the same call.
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HEADER, claimOutput } from './header.js';
import { tsType, customEventType, passthroughMembers, projectsChildren } from './types.js';
import { handlerName } from './bindings.js';
import { needsHandle, methodPhrase, elementClassIdent } from './handles.js';
import { registerImport } from './imports.js';

/**
 * Generate a Preact component .tsx file.
 * @param {import('../parser.js').ComponentMeta} meta
 * @param {object} config - preact config section
 * @param {string} root - project root
 * @returns {{ path: string, written: boolean, priorVersion?: string|null }}
 */
export function generatePreact(meta, config, root) {
  const outDir = join(root, config.outDir, meta.tier);
  const outPath = join(outDir, `${meta.pascalName}.tsx`);

  // Safety: never overwrite files without our header.
  const claim = claimOutput(outPath);
  if (!claim.ours) return { path: outPath, written: false };

  mkdirSync(outDir, { recursive: true });

  const lines = [HEADER, ''];

  const hasProps = meta.props.length > 0;
  const hasEvents = meta.events.length > 0;
  const handle = needsHandle(meta, 'preact', config);
  const usesRef = hasProps || hasEvents || handle;
  const register = registerImport(meta, config);
  const takesChildren = projectsChildren(meta);
  const hasChildrenProp = meta.props.some((p) => p.name === 'children');
  const emitChildrenMember = takesChildren && !hasChildrenProp;

  // Alias framework imports only when they collide with the component name.
  const alias = (name) => (name === meta.pascalName ? `Preact${name}` : name);
  const hIdent = alias('h');
  const ccIdent = alias('ComponentChildren');
  const forwardRefIdent = alias('forwardRef');
  const useImperativeIdent = alias('useImperativeHandle');
  const useLayoutIdent = alias('useLayoutEffect');
  const useRefIdent = alias('useRef');

  const preactImports = [
    hIdent === 'h' ? 'h' : `h as ${hIdent}`,
    ...(emitChildrenMember ? [ccIdent === 'ComponentChildren' ? 'type ComponentChildren' : `type ComponentChildren as ${ccIdent}`] : []),
  ];
  const hooks = [
    ...(usesRef ? [useImperativeIdent === 'useImperativeHandle' ? 'useImperativeHandle' : `useImperativeHandle as ${useImperativeIdent}`] : []),
    ...(hasProps || hasEvents ? [useLayoutIdent === 'useLayoutEffect' ? 'useLayoutEffect' : `useLayoutEffect as ${useLayoutIdent}`] : []),
    ...(usesRef ? [useRefIdent === 'useRef' ? 'useRef' : `useRef as ${useRefIdent}`] : []),
  ];
  const reservedImports = new Set([
    hIdent, ccIdent, forwardRefIdent, useImperativeIdent, useLayoutIdent, useRefIdent,
  ]);
  const clsIdent = elementClassIdent(meta, reservedImports);

  lines.push(`import { ${preactImports.join(', ')} } from 'preact';`);
  lines.push(
    forwardRefIdent === 'forwardRef'
      ? `import { forwardRef } from 'preact/compat';`
      : `import { forwardRef as ${forwardRefIdent} } from 'preact/compat';`
  );
  // Preact's `useLayoutEffect` runs synchronously in commit (never missing
  // early `firstUpdated()` / imperative-method events, and overriding Preact's
  // `null`/`undefined` → `""` coercion before Lit's microtask update) and is a
  // silent no-op in Preact SSR (`!options.__s`).
  if (hooks.length > 0) {
    lines.push(`import { ${hooks.join(', ')} } from 'preact/hooks';`);
  }
  lines.push(`import '${register}';`);
  lines.push(
    clsIdent === meta.className
      ? `import type { ${meta.className} } from '${register}';`
      : `import type { ${meta.className} as ${clsIdent} } from '${register}';`
  );
  lines.push('');

  // Deduplicate event handler names against component props and internal locals.
  const usedHandlers = new Set([
    ...meta.props.map((p) => p.name),
    'children', 'rest', 'ref', 'forwarded', 'handlersRef', 'appliedRef',
    'hostProps', 'propValues',
  ]);
  const eventHandlers = meta.events.map((event) => ({
    event,
    handler: handlerName(event, usedHandlers),
    eventType: customEventType(meta, event),
  }));

  // Props interface
  lines.push(`export interface ${meta.pascalName}Props {`);
  for (const prop of meta.props) {
    lines.push(`  ${prop.name}?: ${tsType(prop)};`);
  }
  for (const { handler, eventType } of eventHandlers) {
    lines.push(`  ${handler}?: (e: ${eventType}) => void;`);
  }
  if (emitChildrenMember) lines.push(`  children?: ${ccIdent};`);
  lines.push(...passthroughMembers(meta.props, '  ', [], { styleType: 'string | Record<string, string | number>' }));
  lines.push('}');
  lines.push('');

  // Component prop metadata for SSR attribute mapping and client property sync.
  // Preact's `setProperty` coerces `null`/`undefined` to `""` on custom element
  // properties and treats any `on*` key as a DOM event listener, so component
  // props are sanitized for `h()` (kebab-case / `no-*` attrs for SSR, omitting
  // `null`/`undefined`/`false`/objects/`on*`/`attribute: false`) and synced to
  // the element directly inside `useLayoutEffect`.
  const negEntries = meta.props
    .filter((p) => p.negativeAttribute)
    .map((p) => [p.name, p.negativeAttribute]);
  const propOnlyNames = meta.props
    .filter((p) => {
      if (p.negativeAttribute) return false;
      const attr = p.attribute === undefined ? p.name.toLowerCase() : p.attribute;
      return attr === null || /^on/i.test(attr) || /^on/i.test(p.name);
    })
    .map((p) => p.name);
  const propOnlySet = new Set(propOnlyNames);
  const attrEntries = meta.props
    .filter((p) => {
      if (p.negativeAttribute || propOnlySet.has(p.name)) return false;
      const attr = p.attribute === undefined ? p.name.toLowerCase() : p.attribute;
      return attr && attr !== p.name;
    })
    .map((p) => [p.name, p.attribute === undefined ? p.name.toLowerCase() : p.attribute]);

  if (hasProps) {
    lines.push(`const __props = new Set([${meta.props.map((p) => `'${p.name}'`).join(', ')}]);`);
    if (negEntries.length > 0) {
      lines.push(`const __negAttrs: Record<string, string> = { ${negEntries.map(([k, v]) => `${k}: '${v}'`).join(', ')} };`);
    }
    if (propOnlyNames.length > 0) {
      lines.push(`const __propOnly = new Set([${propOnlyNames.map((k) => `'${k}'`).join(', ')}]);`);
    }
    if (attrEntries.length > 0) {
      lines.push(`const __attrNames: Record<string, string> = { ${attrEntries.map(([k, v]) => `${k}: '${v}'`).join(', ')} };`);
    }
    lines.push('');
  }

  // Only destructure event handlers and children — NEVER ordinary component
  // props (so omitted props stay absent from `rest`).
  const destructured = [
    ...eventHandlers.map((e) => e.handler),
  ];
  if (takesChildren) destructured.push('children');
  const destructStr = destructured.length ? `${destructured.join(', ')}, ` : '';

  if (handle && meta.methods?.length) {
    lines.push(`/** Driven by its methods: ${methodPhrase(meta)}. A ref on it holds the element. */`);
  }
  lines.push(`export const ${meta.pascalName} = ${forwardRefIdent}<${clsIdent}, ${meta.pascalName}Props>(({ ${destructStr}...rest }, forwarded) => {`);

  if (usesRef) {
    lines.push(`  const ref = ${useRefIdent}<${clsIdent}>(null);`);
    lines.push(`  ${useImperativeIdent}(forwarded, () => ref.current as ${clsIdent}, []);`);
  }

  if (hasProps) {
    lines.push(`  const appliedRef = ${useRefIdent}<Set<string>>(new Set());`);
    lines.push('  const hostProps: Record<string, unknown> = {};');
    lines.push('  const propValues: Record<string, unknown> = {};');
    lines.push('  for (const [k, v] of Object.entries(rest)) {');
    lines.push('    if (v === undefined) continue;');
    lines.push('    if (__props.has(k)) {');
    lines.push('      propValues[k] = v;');
    lines.push('      if (v === null) continue;');
    if (negEntries.length > 0) {
      lines.push('      if (k in __negAttrs) {');
      lines.push('        if (v === false) hostProps[__negAttrs[k]] = true;');
      lines.push('        continue;');
      lines.push('      }');
    }
    const propOnlyCond = propOnlyNames.length > 0 ? ' || __propOnly.has(k)' : '';
    lines.push(`      if (v === false || typeof v === 'object'${propOnlyCond}) continue;`);
    if (attrEntries.length > 0) {
      lines.push('      hostProps[__attrNames[k] ?? k] = v === true ? true : v;');
    } else {
      lines.push('      hostProps[k] = v === true ? true : v;');
    }
    lines.push('    } else {');
    lines.push('      hostProps[k] = v;');
    lines.push('    }');
    lines.push('  }');
    lines.push(`  ${useLayoutIdent}(() => {`);
    lines.push('    const el = ref.current as unknown as Record<string, unknown> | null;');
    lines.push('    if (!el) return;');
    lines.push('    const applied = appliedRef.current;');
    lines.push('    for (const [k, v] of Object.entries(propValues)) {');
    lines.push('      applied.add(k);');
    lines.push('      if (!Object.is(el[k], v)) el[k] = v;');
    lines.push('    }');
    lines.push('    for (const k of [...applied]) {');
    lines.push('      if (!(k in propValues)) {');
    lines.push('        applied.delete(k);');
    lines.push(negEntries.length > 0 ? '        el[k] = k in __negAttrs ? true : undefined;' : '        el[k] = undefined;');
    lines.push('      }');
    lines.push('    }');
    lines.push('  });');
  } else {
    lines.push('  const hostProps: Record<string, unknown> = {};');
    lines.push('  for (const [k, v] of Object.entries(rest)) {');
    lines.push('    if (v !== undefined) hostProps[k] = v;');
    lines.push('  }');
  }

  if (hasEvents) {
    const refShape = eventHandlers
      .map(({ handler, eventType }) => `${handler}?: ((e: ${eventType}) => void) | undefined`)
      .join('; ');
    const refInit = eventHandlers.map(({ handler }) => handler).join(', ');
    lines.push(`  const handlersRef = ${useRefIdent}<{ ${refShape} }>({});`);
    lines.push(`  handlersRef.current = { ${refInit} };`);
    lines.push(`  ${useLayoutIdent}(() => {`);
    lines.push('    const el = ref.current;');
    lines.push('    if (!el) return;');
    lines.push('    const listeners: Array<[string, EventListener]> = [');
    for (const { event, handler, eventType } of eventHandlers) {
      lines.push(`      ['${event}', (e: Event) => handlersRef.current.${handler}?.(e as ${eventType})],`);
    }
    lines.push('    ];');
    lines.push('    listeners.forEach(([name, fn]) => el.addEventListener(name, fn));');
    lines.push('    return () => listeners.forEach(([name, fn]) => el.removeEventListener(name, fn));');
    lines.push('  }, []);');
  }

  // Put `...hostProps` *before* `ref` so a consumer spreading `ref` in `...rest`
  // cannot overwrite the internal ref that property sync and event listeners
  // depend on.
  const refTarget = usesRef ? 'ref' : 'ref: forwarded';
  const call = takesChildren
    ? `${hIdent}('${meta.tag}', { ...hostProps, ${refTarget} }, children)`
    : `${hIdent}('${meta.tag}', { ...hostProps, ${refTarget} })`;
  lines.push(`  return ${call};`);
  lines.push('});');
  lines.push('');

  writeFileSync(outPath, lines.join('\n'));
  return { path: outPath, written: true, priorVersion: claim.priorVersion };
}
