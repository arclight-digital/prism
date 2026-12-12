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
import { localNames } from './identifiers.js';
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

  const hasEvents = meta.events.length > 0;
  // Preact's `setProperty` intercepts EVERY prop starting with `on` (`onLabel`,
  // `online`, `once`) as a DOM event listener and crashes with `TypeError` on
  // string/boolean values. Destructure them out of `rest` and set directly on
  // `ref.current` inside `useLayoutEffect`.
  const onProps = meta.props.filter((p) => /^on/i.test(p.name));
  const hasOnProps = onProps.length > 0;
  const handle = needsHandle(meta, 'preact', config);
  const usesRef = hasEvents || handle || hasOnProps;
  const register = registerImport(meta, config);
  const takesChildren = projectsChildren(meta);
  const hasChildrenProp = meta.props.some((p) => p.name === 'children');
  const emitChildrenMember = takesChildren && !hasChildrenProp;

  // Alias framework imports only when they collide with the component name.
  const alias = (name) => (name === meta.pascalName ? `Preact${name}` : name);
  const hIdent = alias('h');
  const fcIdent = alias('FunctionComponent');
  const ccIdent = alias('ComponentChildren');
  const forwardRefIdent = alias('forwardRef');
  const useImperativeIdent = alias('useImperativeHandle');
  const useLayoutIdent = alias('useLayoutEffect');
  const useRefIdent = alias('useRef');

  const preactImports = [
    hIdent === 'h' ? 'h' : `h as ${hIdent}`,
    ...(!handle ? [fcIdent === 'FunctionComponent' ? 'type FunctionComponent' : `type FunctionComponent as ${fcIdent}`] : []),
    ...(emitChildrenMember ? [ccIdent === 'ComponentChildren' ? 'type ComponentChildren' : `type ComponentChildren as ${ccIdent}`] : []),
  ];
  const hooks = [
    ...(handle ? [useImperativeIdent === 'useImperativeHandle' ? 'useImperativeHandle' : `useImperativeHandle as ${useImperativeIdent}`] : []),
    ...(hasEvents || hasOnProps ? [useLayoutIdent === 'useLayoutEffect' ? 'useLayoutEffect' : `useLayoutEffect as ${useLayoutIdent}`] : []),
    ...(usesRef ? [useRefIdent === 'useRef' ? 'useRef' : `useRef as ${useRefIdent}`] : []),
  ];
  const reservedImports = new Set([
    hIdent, fcIdent, ccIdent, forwardRefIdent, useImperativeIdent, useLayoutIdent, useRefIdent,
  ]);
  const clsIdent = elementClassIdent(meta, reservedImports);

  lines.push(`import { ${preactImports.join(', ')} } from 'preact';`);
  if (handle) {
    lines.push(
      forwardRefIdent === 'forwardRef'
        ? `import { forwardRef } from 'preact/compat';`
        : `import { forwardRef as ${forwardRefIdent} } from 'preact/compat';`
    );
  }
  // Preact's `useLayoutEffect` runs synchronously in commit (never missing
  // early `firstUpdated()` / imperative-method events) and is a silent no-op
  // in Preact SSR (`!options.__s`).
  if (hooks.length > 0) {
    lines.push(`import { ${hooks.join(', ')} } from 'preact/hooks';`);
  }
  lines.push(`import '${register}';`);
  if (handle) {
    lines.push(
      clsIdent === meta.className
        ? `import type { ${meta.className} } from '${register}';`
        : `import type { ${meta.className} as ${clsIdent} } from '${register}';`
    );
  }
  lines.push('');

  // Deduplicate event handler names against component props and internal locals.
  const usedHandlers = new Set([
    ...meta.props.map((p) => p.name),
    'children', 'rest', 'ref', 'forwarded', 'handlersRef',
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

  // Only destructure event handlers, `on*` props (which Preact would crash on
  // as listeners), and children — NEVER ordinary component props (so omitted
  // props are never written as `undefined` / `''`, preserving element defaults).
  const onPropLocals = localNames(onProps);
  const destructured = [
    ...onProps.map((p) => (onPropLocals.get(p.name) === p.name ? p.name : `${p.name}: ${onPropLocals.get(p.name)}`)),
    ...eventHandlers.map((e) => e.handler),
  ];
  if (takesChildren) destructured.push('children');
  const destructStr = destructured.length ? `${destructured.join(', ')}, ` : '';

  // Put `...rest` *before* `ref` so a consumer spreading `ref` in `...rest`
  // cannot overwrite the internal ref that event listeners depend on.
  const propsObj = usesRef ? '{ ...rest, ref }' : 'rest';
  const call = takesChildren
    ? `${hIdent}('${meta.tag}', ${propsObj}, children)`
    : `${hIdent}('${meta.tag}', ${propsObj})`;

  if (!usesRef) {
    lines.push(`export const ${meta.pascalName}: ${fcIdent}<${meta.pascalName}Props> = ({ ${destructStr}...rest }) =>`);
    lines.push(`  ${call};`);
  } else {
    if (handle) {
      const methodsNote = meta.methods?.length ? `Driven by its methods: ${methodPhrase(meta)}. ` : '';
      lines.push(`/** ${methodsNote}A ref on it holds the element. */`);
      lines.push(`export const ${meta.pascalName} = ${forwardRefIdent}<${clsIdent}, ${meta.pascalName}Props>(({ ${destructStr}...rest }, forwarded) => {`);
    } else {
      lines.push(`export const ${meta.pascalName}: ${fcIdent}<${meta.pascalName}Props> = ({ ${destructStr}...rest }) => {`);
    }
    lines.push(`  const ref = ${useRefIdent}<${handle ? clsIdent : 'HTMLElement'}>(null);`);
    if (handle) {
      lines.push(`  ${useImperativeIdent}(forwarded, () => ref.current as ${clsIdent}, []);`);
    }
    if (hasOnProps) {
      const depList = onProps.map((p) => onPropLocals.get(p.name)).join(', ');
      lines.push(`  ${useLayoutIdent}(() => {`);
      lines.push('    const el = ref.current as unknown as Record<string, unknown> | null;');
      lines.push('    if (!el) return;');
      for (const p of onProps) {
        const local = onPropLocals.get(p.name);
        lines.push(`    if (${local} !== undefined) el.${p.name} = ${local};`);
      }
      lines.push(`  }, [${depList}]);`);
    }
    if (hasEvents) {
      const refShape = eventHandlers
        .map(({ handler, eventType }) => `${handler}?: ((e: ${eventType}) => void) | undefined`)
        .join('; ');
      const refInit = eventHandlers.map(({ handler }) => handler).join(', ');
      lines.push(`  const handlersRef = ${useRefIdent}<{ ${refShape} }>({});`);
      lines.push(`  handlersRef.current = { ${refInit} };`);
      lines.push(`  ${useLayoutIdent}(() => {`);
      lines.push(`    const el = ref.current;`);
      lines.push(`    if (!el) return;`);
      lines.push(`    const listeners: Array<[string, EventListener]> = [`);
      for (const { event, handler, eventType } of eventHandlers) {
        lines.push(`      ['${event}', (e: Event) => handlersRef.current.${handler}?.(e as ${eventType})],`);
      }
      lines.push(`    ];`);
      lines.push(`    listeners.forEach(([name, fn]) => el.addEventListener(name, fn));`);
      lines.push(`    return () => listeners.forEach(([name, fn]) => el.removeEventListener(name, fn));`);
      lines.push(`  }, []);`);
    }
    lines.push(`  return ${call};`);
    lines.push(handle ? `});` : `};`);
  }
  lines.push('');

  writeFileSync(outPath, lines.join('\n'));
  return { path: outPath, written: true, priorVersion: claim.priorVersion };
}
