/**
 * Generates Svelte 5 component (.svelte) files from ComponentMeta.
 * Uses $props() runes and Snippet type for children.
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HEADER_HTML as HEADER, claimOutput } from './header.js';
import { tsType, customEventType, passthroughMembers, acceptsChildren, typedDefault } from './types.js';
import { deriveBindings, boundPropNames, handlerName } from './bindings.js';
import { localNames, slotSnippetNames, mixedCaseProps } from './identifiers.js';
import { needsHandle, methodPhrase, handleName, elementClassIdent } from './handles.js';
import { registerImport } from './imports.js';

/**
 * Standard HTML boolean attributes whose `false` value Svelte 5's SSR
 * `attributes()` omits cleanly. Any OTHER boolean prop (like `pill` or
 * `sticky`) would serialize as `pill="false"` during SSR — which Lit's
 * presence-based Boolean converter reads as `true` — so non-HTML booleans
 * route through `$effect` (`viaProperty`) instead.
 */
const HTML_BOOLEAN_ATTRS = new Set([
  'allowfullscreen', 'async', 'autofocus', 'autoplay', 'checked', 'controls',
  'default', 'defer', 'disabled', 'formnovalidate', 'hidden', 'inert', 'ismap',
  'itemscope', 'loop', 'multiple', 'muted', 'nomodule', 'novalidate', 'open',
  'playsinline', 'readonly', 'required', 'reversed', 'selected',
]);

/** Format a default value for Svelte destructuring. */
function svelteDefault(prop) {
  return typedDefault(prop);
}

/**
 * Generate a Svelte 5 .svelte file for a component.
 * @param {import('../parser.js').ComponentMeta} meta
 * @param {object} config - svelte config section
 * @param {string} root - project root
 * @returns {{ path: string, written: boolean, priorVersion?: string|null }}
 */
export function generateSvelte(meta, config, root) {
  const outDir = join(root, config.outDir, meta.tier);
  const outPath = join(outDir, `${meta.pascalName}.svelte`);

  // Safety: never overwrite files without our header.
  const claim = claimOutput(outPath);
  if (!claim.ours) return { path: outPath, written: false };

  mkdirSync(outDir, { recursive: true });

  const lines = [HEADER];

  const slotSnippets = slotSnippetNames(meta.slots ?? [], meta.props);
  const takesChildren = acceptsChildren(meta);
  const hasChildrenProp = meta.props.some((p) => p.name === 'children');
  const emitChildrenSlot = takesChildren && !hasChildrenProp;
  const needsSnippet = slotSnippets.size > 0 || emitChildrenSlot;

  const register = registerImport(meta, config);
  const handle = needsHandle(meta, 'svelte', config);
  const snippetIdent = meta.className === 'Snippet' ? '__Snippet' : 'Snippet';
  const clsIdent = elementClassIdent(meta, new Set(['Props', ...(needsSnippet ? [snippetIdent] : [])]));

  lines.push('<script lang="ts">');
  lines.push(`  import '${register}';`);
  if (handle) {
    lines.push(
      clsIdent === meta.className
        ? `  import type { ${meta.className} } from '${register}';`
        : `  import type { ${meta.className} as ${clsIdent} } from '${register}';`
    );
  }
  if (needsSnippet) {
    lines.push(
      snippetIdent === 'Snippet'
        ? `  import type { Snippet } from 'svelte';`
        : `  import type { Snippet as ${snippetIdent} } from 'svelte';`
    );
  }
  lines.push('');

  // Props interface
  const declaredKeys = new Set([
    ...meta.props.map((p) => p.name),
    ...slotSnippets.values(),
    ...(emitChildrenSlot ? ['children'] : []),
  ]);
  lines.push('  interface Props {');
  for (const prop of meta.props) {
    lines.push(`    ${prop.name}?: ${tsType(prop)};`);
  }
  for (const [slot, ident] of slotSnippets) {
    lines.push(`    /** <slot name="${slot}"> — put slot="${slot}" on the element inside. */`);
    lines.push(`    ${ident}?: ${snippetIdent};`);
  }
  if (emitChildrenSlot) lines.push(`    children?: ${snippetIdent};`);
  // Emit typed event handler props (`'onarc-change'?: (e: CustomEvent<...>) => void`)
  // so inline callbacks don't fail `noImplicitAny` (`TS7006`).
  const extraPassthroughSkip = [...slotSnippets.values()];
  for (const event of meta.events ?? []) {
    const key = `on${event}`;
    if (declaredKeys.has(key)) continue;
    declaredKeys.add(key);
    extraPassthroughSkip.push(key);
    const formattedKey = /^[A-Za-z_$][\w$]*$/.test(key) ? key : `'${key}'`;
    lines.push(`    ${formattedKey}?: (e: ${customEventType(meta, event)}) => void;`);
  }
  lines.push(...passthroughMembers(meta.props, '    ', extraPassthroughSkip));
  lines.push('  }');
  lines.push('');

  // Two-way bindings — see deriveBindings for what makes a prop one.
  const bindings = deriveBindings(meta, config);
  const boundProps = boundPropNames(bindings);
  const propTypes = new Map(meta.props.map((p) => [p.name, tsType(p)]));

  const locals = localNames(meta.props);
  const renamed = (name) => locals.get(name) !== name;
  const allBoundNames = new Set([
    ...locals.values(),
    ...slotSnippets.values(),
    ...(emitChildrenSlot ? ['children'] : []),
  ]);
  let restIdent = 'rest';
  while (allBoundNames.has(restIdent)) restIdent = `_${restIdent}`;
  let elIdent = '__el';
  while (allBoundNames.has(elIdent) || elIdent === restIdent) elIdent = `_${elIdent}`;
  let syncIdent = '__sync';
  while (allBoundNames.has(syncIdent) || syncIdent === restIdent || syncIdent === elIdent) syncIdent = `_${syncIdent}`;

  // Route props through independent per-prop `$effect` blocks whenever:
  // - mixed-case (attribute lowercasing loses Lit's property name),
  // - `$bindable()`, `derived: true`, `attribute: false`, negative flag, or no static default
  //   (omitted `undefined` must not clobber constructor defaults or derived/uncontrolled state),
  // - `Array` / `Object` (Svelte 5 SSR emits `[object Object]`, crashing Lit's JSON converter;
  //   also avoids defaulting uncontrolled state like `FileUpload.files` back to `[]`),
  // - non-HTML `Boolean` (Svelte 5 SSR emits `pill="false"`, which Lit reads as `true`),
  // - `/^on/i` (Svelte 5 treats `on*` attributes as event listeners instead of properties).
  const mixedSet = new Set(mixedCaseProps(meta.props).map((p) => p.name));
  const viaProperty = meta.props.filter((p) => (
    mixedSet.has(p.name) ||
    boundProps.has(p.name) ||
    p.derived === true ||
    p.attribute === null ||
    Boolean(p.negativeAttribute) ||
    svelteDefault(p) === undefined ||
    p.type === 'Array' ||
    p.type === 'Object' ||
    ((p.type === 'Boolean' || tsType(p) === 'boolean') && !HTML_BOOLEAN_ATTRS.has(p.name)) ||
    /^on/i.test(p.name)
  ));
  const byProperty = new Set(viaProperty.map((p) => p.name));

  const destructured = [];
  for (const prop of meta.props) {
    // Property-synced props take no concrete default (only `$bindable()` when
    // two-way bound) so omitted props stay `undefined` and never overwrite
    // constructor defaults, `derived: true` state, or uncontrolled arrays.
    const init = boundProps.has(prop.name)
      ? '$bindable()'
      : byProperty.has(prop.name)
        ? undefined
        : svelteDefault(prop);
    const binding = renamed(prop.name)
      ? `${prop.name}: ${locals.get(prop.name)}`
      : prop.name;
    if (init !== undefined) {
      destructured.push(`${binding} = ${init}`);
    } else {
      destructured.push(binding);
    }
  }
  for (const ident of slotSnippets.values()) destructured.push(ident);
  if (emitChildrenSlot) destructured.push('children');
  destructured.push(`...${restIdent}`);

  lines.push(`  let { ${destructured.join(', ')} }: Props = $props();`);

  if (viaProperty.length > 0 || handle) {
    lines.push('');
    lines.push(`  let ${elIdent}: HTMLElement | undefined = $state();`);
  }
  if (viaProperty.length > 0) {
    // One `$effect` per prop so updating one prop (e.g. `DateRangePicker`'s
    // `start`/`end`) never re-writes unrelated props (`value`, `files`,
    // `scrolled`), while tracking whether each prop was ever explicitly set so
    // optional props (`prompt`, `maxLines`, `min`, `max`) can be cleared back
    // to `undefined`.
    lines.push(`  function ${syncIdent}(prop: string, get: () => unknown, reset?: unknown) {`);
    lines.push('    let set = false;');
    lines.push('    $effect(() => {');
    lines.push('      const val = get();');
    lines.push(`      const target = ${elIdent} as unknown as Record<string, unknown> | undefined;`);
    lines.push('      if (!target) return;');
    lines.push('      if (val !== undefined) {');
    lines.push('        set = true;');
    lines.push('        if (!Object.is(target[prop], val)) target[prop] = val;');
    lines.push('      } else if (set) {');
    lines.push('        set = false;');
    lines.push('        target[prop] = reset;');
    lines.push('      }');
    lines.push('    });');
    lines.push('  }');
    for (const prop of viaProperty) {
      const local = locals.get(prop.name);
      const resetArg = prop.negativeAttribute ? ', true' : '';
      lines.push(`  ${syncIdent}('${prop.name}', () => ${local}${resetArg});`);
    }
  }

  if (handle) {
    const name = handleName(meta);
    const methodsNote = meta.methods?.length ? `, for the methods it is driven by: ${methodPhrase(meta)}` : '';
    lines.push('');
    lines.push(`  /**`);
    lines.push(`   * The element${methodsNote}.`);
    lines.push(`   *`);
    lines.push(`   * A function rather than a property: an instance \`export\` in runes mode`);
    lines.push(`   * captures its binding once, which would be before the element exists.`);
    lines.push(`   * Reach it with \`bind:this\` on this component, then \`${name}()\`.`);
    lines.push(`   */`);
    lines.push(`  export function ${name}(): ${clsIdent} | undefined {`);
    lines.push(`    return ${elIdent} as ${clsIdent} | undefined;`);
    lines.push(`  }`);
  }

  // Binding handlers.
  const handlers = new Map();
  if (bindings.size > 0) {
    const used = new Set([...allBoundNames, restIdent, elIdent, syncIdent]);
    const evParam = allBoundNames.has('e') ? '__e' : 'e';
    const detailLocal = allBoundNames.has('detail') ? '__detail' : 'detail';
    lines.push('');
    lines.push('  // Two-way binding — mirror the event detail back onto the prop, then');
    lines.push('  // forward to the consumer\'s own handler, which {...rest} would otherwise');
    lines.push('  // have attached. These are declared after {...rest} below so they win.');
    for (const [event, props] of bindings) {
      const fn = handlerName(event, used, '__on');
      handlers.set(event, fn);
      const evType = customEventType(meta, event);
      lines.push(`  function ${fn}(${evParam}: Event) {`);
      lines.push(`    const ${detailLocal} = (${evParam} as ${evType}).detail as Record<string, unknown> | null;`);
      lines.push(`    if (${detailLocal} && typeof ${detailLocal} === 'object') {`);
      for (const { prop, key } of props) {
        lines.push(`      if ('${key}' in ${detailLocal}) ${locals.get(prop)} = ${detailLocal}.${key} as ${propTypes.get(prop)};`);
      }
      lines.push('    }');
      lines.push(`    (${restIdent}['on${event}'] as ((e: Event) => void) | undefined)?.(${evParam});`);
      lines.push('  }');
    }
  }

  lines.push('</script>');
  lines.push('');

  const attrList = meta.props
    .filter((p) => !byProperty.has(p.name))
    .map((p) => (renamed(p.name) ? `${p.name}={${locals.get(p.name)}}` : `{${p.name}}`));
  for (const prop of meta.props) {
    if (prop.negativeAttribute) {
      attrList.push(`${prop.negativeAttribute}={${locals.get(prop.name)} === false ? '' : undefined}`);
    }
  }
  if (viaProperty.length > 0 || handle) attrList.push(`bind:this={${elIdent}}`);
  const attrs = attrList.join(' ');
  const attrStr = attrs ? ` ${attrs} {...${restIdent}}` : ` {...${restIdent}}`;

  if (handlers.size === 0) {
    lines.push(`<${meta.tag}${attrStr}>`);
  } else {
    lines.push(`<${meta.tag}${attrStr}`);
    for (const [event, fn] of handlers) {
      lines.push(`  on${event}={${fn}}`);
    }
    lines.push('>');
  }
  for (const ident of slotSnippets.values()) {
    lines.push(`  {@render ${ident}?.()}`);
  }
  if (takesChildren) lines.push(`  {@render children?.()}`);
  lines.push(`</${meta.tag}>`);
  lines.push('');

  writeFileSync(outPath, lines.join('\n'));
  return { path: outPath, written: true, priorVersion: claim.priorVersion };
}
