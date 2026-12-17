/**
 * Generates Solid 2 component (.tsx) files from ComponentMeta.
 *
 * Uses `dynamic(() => tag, { static: true })` from `@solidjs/web` rather than
 * emitting an ambient `declare module '@solidjs/web'` block into every wrapper
 * — avoiding global IntrinsicElements pollution and `TS2717` collisions with
 * Prism's own `solid-jsx.d.ts`, with zero memo/owner overhead at runtime.
 *
 * Component props use Solid 2's `prop:` namespace on the client (avoiding
 * `on[A-Z]` event dispatch and string attribute coercion while preserving Lit
 * constructor defaults on omitted/`undefined` props) and lowercase HTML
 * attributes on SSR (`isServer`). Custom hyphenated events attach via a stable
 * `ref` callback + `onCleanup`, because Solid 2 removed the `on:` namespace
 * and camelCase `on*` handlers lowercase names without hyphens.
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HEADER, claimOutput } from './header.js';
import { tsType, customEventType, projectsChildren } from './types.js';
import { handlerName } from './bindings.js';
import { needsHandle, methodPhrase, elementClassIdent } from './handles.js';
import { registerImport } from './imports.js';

const SAFE_SSR_ATTR = /^[a-z][a-z0-9-]*$/i;

/**
 * Generate a Solid 2 component .tsx file.
 * @param {import('../parser.js').ComponentMeta} meta
 * @param {object} config - solid config section
 * @param {string} root - project root
 * @returns {{ path: string, written: boolean, priorVersion?: string|null }}
 */
export function generateSolid(meta, config, root) {
  const outDir = join(root, config.outDir, meta.tier);
  const outPath = join(outDir, `${meta.pascalName}.tsx`);

  // Safety: never overwrite files without our header.
  const claim = claimOutput(outPath);
  if (!claim.ours) return { path: outPath, written: false };

  mkdirSync(outDir, { recursive: true });

  const lines = [HEADER, ''];

  const takesChildren = projectsChildren(meta);
  const hasChildrenProp = meta.props.some((p) => p.name === 'children');
  const hasRefProp = meta.props.some((p) => p.name === 'ref');
  const emitChildrenMember = takesChildren && !hasChildrenProp;
  const emitChildrenSlot = takesChildren && !hasChildrenProp;
  const hasProps = meta.props.length > 0;
  const hasEvents = meta.events.length > 0;
  const needsServerBranch = hasProps || hasEvents;
  const register = registerImport(meta, config);
  const handle = needsHandle(meta, 'solid', config);

  const usedHandlers = new Set([...meta.props.map((p) => p.name), 'children', 'ref']);
  const eventHandlers = meta.events.map((event) => ({
    event,
    handler: handlerName(event, usedHandlers),
    eventType: customEventType(meta, event),
  }));

  const omitKeySet = new Set(meta.props.map((p) => p.name));
  for (const { handler } of eventHandlers) omitKeySet.add(handler);
  if (emitChildrenSlot) omitKeySet.add('children');
  if (hasEvents) omitKeySet.add('ref');
  const omitKeys = [...omitKeySet];

  const isVoid = !takesChildren && !hasChildrenProp;
  const alias = (name) => (name === meta.pascalName ? `Solid${name}` : name);
  const omitIdent = alias('omit');
  const onCleanupIdent = alias('onCleanup');
  const componentType = isVoid ? 'VoidComponent' : 'Component';
  const componentIdent = alias(componentType);
  const dynamicIdent = alias('dynamic');
  const isServerIdent = alias('isServer');
  const jsxIdent = alias('JSX');

  const solidImports = [
    ...(omitKeys.length > 0 ? [omitIdent === 'omit' ? 'omit' : `omit as ${omitIdent}`] : []),
    ...(hasEvents ? [onCleanupIdent === 'onCleanup' ? 'onCleanup' : `onCleanup as ${onCleanupIdent}`] : []),
    componentIdent === componentType ? `type ${componentType}` : `type ${componentType} as ${componentIdent}`,
  ];
  const webImports = [
    dynamicIdent === 'dynamic' ? 'dynamic' : `dynamic as ${dynamicIdent}`,
    ...(needsServerBranch ? [isServerIdent === 'isServer' ? 'isServer' : `isServer as ${isServerIdent}`] : []),
    jsxIdent === 'JSX' ? 'type JSX' : `type JSX as ${jsxIdent}`,
  ];
  const reservedImports = new Set([
    omitIdent, onCleanupIdent, componentIdent, dynamicIdent, isServerIdent, jsxIdent,
  ]);
  const clsIdent = elementClassIdent(meta, reservedImports);
  const elType = handle ? clsIdent : 'HTMLElement';

  lines.push(`import { ${solidImports.join(', ')} } from 'solid-js';`);
  lines.push(`import { ${webImports.join(', ')} } from '@solidjs/web';`);
  lines.push(`import '${register}';`);
  if (handle) {
    lines.push(
      clsIdent === meta.className
        ? `import type { ${meta.className} } from '${register}';`
        : `import type { ${meta.className} as ${clsIdent} } from '${register}';`
    );
  }
  lines.push('');

  lines.push(`const __el = ${dynamicIdent}(() => '${meta.tag}' as string, { static: true });`);
  lines.push('');

  // Props interface extends Solid 2's HTMLAttributes (which carries class
  // string/array/object, style, data-*, aria-*, global HTML attrs, and
  // standard DOM events), omitting component props/events, `children` (re-added
  // only when the element accepts children), and `ref` (re-added with handle
  // docs when the element exposes imperative methods).
  const omitFromBaseSet = new Set(meta.props.map((p) => p.name));
  for (const { handler } of eventHandlers) omitFromBaseSet.add(handler);
  omitFromBaseSet.add('children');
  if (handle) omitFromBaseSet.add('ref');
  const omitFromBase = [...omitFromBaseSet].map((k) => `'${k}'`).join(' | ');

  lines.push(`export interface ${meta.pascalName}Props extends Omit<${jsxIdent}.HTMLAttributes<${elType}>, ${omitFromBase}> {`);
  for (const prop of meta.props) {
    lines.push(`  ${prop.name}?: ${tsType(prop)};`);
  }
  for (const { handler, eventType } of eventHandlers) {
    lines.push(`  ${handler}?: (e: ${eventType}) => void;`);
  }
  if (emitChildrenMember) {
    lines.push(`  children?: ${jsxIdent}.Element;`);
  }
  if (handle) {
    const methodsNote = meta.methods?.length ? `, for the methods it is driven by: ${methodPhrase(meta)}` : '';
    lines.push(`  /** The element${methodsNote}. */`);
    lines.push(`  ref?: ${jsxIdent}.Ref<${clsIdent}>;`);
  }
  lines.push('}');
  lines.push('');

  lines.push(`export const ${meta.pascalName}: ${componentIdent}<${meta.pascalName}Props> = (props) => {`);

  if (!needsServerBranch) {
    if (omitKeys.length === 0) {
      lines.push('  return <__el {...props} />;');
    } else {
      lines.push(`  const rest = ${omitIdent}(props, ${omitKeys.map((k) => `'${k}'`).join(', ')});`);
      lines.push('  return (');
      lines.push('    <__el {...rest}>');
      lines.push('      {props.children}');
      lines.push('    </__el>');
      lines.push('  );');
    }
    lines.push('};');
    lines.push('');
    writeFileSync(outPath, lines.join('\n'));
    return { path: outPath, written: true, priorVersion: claim.priorVersion };
  }

  lines.push(`  const rest = ${omitIdent}(props, ${omitKeys.map((k) => `'${k}'`).join(', ')});`);

  // SSR branch: dead-code-eliminated in client bundles via Solid 2's compile-time
  // `isServer` constant. Solid 2's `ssrElement` skips `prop:*`, emits presence-
  // based boolean attributes (`true` -> bare attr, `false`/`undefined` -> omitted),
  // and serializes string/number attributes. Complex Array/Object and
  // `attribute: false` props are omitted on SSR and synced as DOM properties on
  // the client.
  const ssrAttrs = [];
  for (const prop of meta.props) {
    if (prop.name === 'children' || prop.name === 'ref') continue;
    if (prop.negativeAttribute && SAFE_SSR_ATTR.test(prop.negativeAttribute)) {
      ssrAttrs.push(`${prop.negativeAttribute}={props.${prop.name} === false || undefined}`);
      continue;
    }
    const attr = prop.attribute === undefined ? prop.name.toLowerCase() : prop.attribute;
    const isComplex = prop.type === 'Array' || prop.type === 'Object';
    if (isComplex || !attr || !SAFE_SSR_ATTR.test(attr)) continue;
    ssrAttrs.push(`${attr}={props.${prop.name}}`);
  }
  const ssrAttrStr = ssrAttrs.length > 0 ? ` ${ssrAttrs.join(' ')}` : '';
  lines.push(`  if (${isServerIdent}) {`);
  if (emitChildrenSlot) {
    lines.push('    return (');
    lines.push(`      <__el {...rest}${ssrAttrStr}>`);
    lines.push('        {props.children}');
    lines.push('      </__el>');
    lines.push('    );');
  } else {
    lines.push(`    return <__el {...rest}${ssrAttrStr} />;`);
  }
  lines.push('  }');

  if (hasEvents) {
    lines.push(`  let __host: ${elType} | undefined;`);
    for (const { handler, eventType } of eventHandlers) {
      lines.push(`  const _${handler} = (e: Event) => props.${handler}?.(e as ${eventType});`);
    }
    lines.push(`  ${onCleanupIdent}(() => {`);
    lines.push('    if (!__host) return;');
    for (const { event, handler } of eventHandlers) {
      lines.push(`    __host.removeEventListener('${event}', _${handler});`);
    }
    lines.push('  });');
    if (!hasRefProp) {
      lines.push(`  const __forwardRef = (r: unknown, node: ${elType}) => {`);
      lines.push(`    if (typeof r === 'function') (r as (el: ${elType}) => void)(node);`);
      lines.push('    else if (Array.isArray(r)) for (const item of r) __forwardRef(item, node);');
      lines.push('  };');
    }
    lines.push(`  const __ref = (node: ${elType}) => {`);
    lines.push('    __host = node;');
    for (const { event, handler } of eventHandlers) {
      lines.push(`    node.addEventListener('${event}', _${handler});`);
    }
    if (!hasRefProp) lines.push('    __forwardRef(props.ref, node);');
    lines.push('  };');
  }

  const clientAttrs = meta.props.map((p) => `prop:${p.name}={props.${p.name}}`);
  if (hasEvents) clientAttrs.push('ref={__ref}');
  const clientAttrStr = clientAttrs.length > 0 ? ` ${clientAttrs.join(' ')}` : '';

  if (emitChildrenSlot) {
    lines.push('  return (');
    lines.push(`    <__el {...rest}${clientAttrStr}>`);
    lines.push('      {props.children}');
    lines.push('    </__el>');
    lines.push('  );');
  } else {
    lines.push(`  return <__el {...rest}${clientAttrStr} />;`);
  }
  lines.push('};');
  lines.push('');

  writeFileSync(outPath, lines.join('\n'));
  return { path: outPath, written: true, priorVersion: claim.priorVersion };
}
