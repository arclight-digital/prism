/**
 * Generates Vue 3 SFC (.vue) files from ComponentMeta.
 * Uses defineProps with TS generics, filtered v-bind (so omitted/undefined
 * props never clobber element defaults, non-HTML boolean `false` never emits
 * `attr="false"` during SSR, and `on*` props route to DOM properties instead of
 * listeners), automatic slot="…" projection for named slots, and defineEmits.
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HEADER_HTML as HEADER, claimOutput } from './header.js';
import { tsType, customEventType, acceptsChildren } from './types.js';
import { deriveBindings, boundPropNames, handlerName } from './bindings.js';
import { needsHandle, methodPhrase, handleName, elementClassIdent } from './handles.js';
import { registerImport } from './imports.js';

/**
 * Whether a TypeScript type string has a top-level boolean union member
 * (`boolean`, `true`, or `false`). Vue 3's compiler emits runtime `Boolean`
 * in the prop's `type` array for any such union and coerces omitted props to
 * `false` unless `withDefaults` explicitly defaults them to `undefined`.
 */
function hasTopLevelBoolean(typeStr) {
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= typeStr.length; i++) {
    const ch = typeStr[i];
    if (ch === '<' || ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === '>' || ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if ((ch === '|' && depth === 0) || i === typeStr.length) {
      const part = typeStr.slice(start, i).trim();
      if (part === 'boolean' || part === 'true' || part === 'false') return true;
      start = i + 1;
    }
  }
  return false;
}

/**
 * Generate a Vue 3 SFC .vue file for a component.
 * @param {import('../parser.js').ComponentMeta} meta
 * @param {object} config - vue config section
 * @param {string} root - project root
 * @returns {{ path: string, written: boolean, priorVersion?: string|null }}
 */
export function generateVue(meta, config, root) {
  const outDir = join(root, config.outDir, meta.tier);
  const outPath = join(outDir, `${meta.pascalName}.vue`);

  // Safety: never overwrite files without our header.
  const claim = claimOutput(outPath);
  if (!claim.ours) return { path: outPath, written: false };

  mkdirSync(outDir, { recursive: true });

  const lines = [HEADER];

  const handle = needsHandle(meta, 'vue', config);
  const hasProps = meta.props.length > 0;
  const namedSlots = meta.slots ?? [];
  const hasNamedSlots = namedSlots.length > 0;
  const register = registerImport(meta, config);

  const vueImportNames = new Set();
  const vueImports = [];
  if (hasProps) { vueImports.push('computed'); vueImportNames.add('computed'); }
  if (handle) { vueImports.push('ref'); vueImportNames.add('ref'); }
  if (hasNamedSlots) {
    for (const [spec, ident] of [
      ['cloneVNode', 'cloneVNode'],
      ['Comment', 'Comment'],
      ['Fragment', 'Fragment'],
      ['h', 'h'],
      ['Static', 'Static'],
      ['Text', 'Text'],
      ['useSlots', 'useSlots'],
      ['type SetupContext', 'SetupContext'],
      ['type VNode', 'VNode'],
    ]) {
      vueImports.push(spec);
      vueImportNames.add(ident);
    }
  }

  const clsIdent = elementClassIdent(meta, vueImportNames);
  const slotTag = meta.pascalName === 'PrismSlot' || clsIdent === 'PrismSlot'
    ? 'PrismSlotOutlet'
    : 'PrismSlot';

  // <script setup lang="ts">
  lines.push('<script setup lang="ts">');
  lines.push(`import '${register}';`);

  if (vueImports.length > 0) {
    lines.push(`import { ${vueImports.join(', ')} } from 'vue';`);
  }
  if (handle) {
    lines.push(
      clsIdent === meta.className
        ? `import type { ${meta.className} } from '${register}';`
        : `import type { ${meta.className} as ${clsIdent} } from '${register}';`
    );
  }
  lines.push('');
  lines.push(`defineOptions({ name: '${meta.pascalName}' });`);
  lines.push('');

  // Props.
  // Omit concrete defaults from `withDefaults` so the custom element owns its
  // constructor defaults and Vue's `patchProps` never clobbers uncontrolled
  // form controls (`value`, `checked`, `files`) or compound setters like
  // `<DateRangePicker start="..." end="..." />` on mount or sibling updates.
  // Any prop whose runtime type can include `Boolean` (including unions like
  // `boolean | null`, `boolean | number`, or JSON data unions) gets an
  // explicit `undefined` default so Vue 3 does not coerce omitted props to
  // `false`.
  const boolDefaults = meta.props
    .filter((prop) => prop.type === 'Boolean' || hasTopLevelBoolean(tsType(prop)))
    .map((prop) => prop.name);
  const boolDefaultSet = new Set(boolDefaults);
  const hasDefaults = boolDefaults.length > 0;

  if (hasProps) {
    const propsBlock = meta.props
      .map((p) => {
        const t = tsType(p);
        // Include `| undefined` on `withDefaults(..., { x: undefined })` props so
        // packages built with `exactOptionalPropertyTypes: true` pass `vue-tsc`.
        const propType = boolDefaultSet.has(p.name) && !/\bundefined\b/.test(t)
          ? `${t} | undefined`
          : t;
        return `  ${p.name}?: ${propType};`;
      })
      .join('\n');

    if (hasDefaults) {
      lines.push(`const props = withDefaults(defineProps<{`);
      lines.push(propsBlock);
      lines.push(`}>(), {`);
      for (const name of boolDefaults) {
        lines.push(`  ${name}: undefined,`);
      }
      lines.push(`});`);
    } else {
      lines.push(`const props = defineProps<{`);
      lines.push(propsBlock);
      lines.push(`}>();`);
    }

    const negEntries = meta.props
      .filter((p) => p.negativeAttribute)
      .map((p) => [p.name, p.negativeAttribute]);
    const attrEntries = meta.props
      .filter((p) => {
        if (p.negativeAttribute || p.attribute === null) return false;
        const attr = p.attribute === undefined ? p.name.toLowerCase() : p.attribute;
        return attr !== p.name;
      })
      .map((p) => [p.name, p.attribute === undefined ? p.name.toLowerCase() : p.attribute]);
    const propOnlyNames = meta.props
      .filter((p) => p.attribute === null && !p.negativeAttribute)
      .map((p) => p.name);

    // Filter out `undefined` entries so omitted props never overwrite element
    // defaults. Vue's `^` prefix forces an HTML attribute (rendered on SSR,
    // stripped of `^` by ssrRenderAttrs), and `.` forces a DOM property
    // (ignored on SSR, stripped of `.` by patchProp on the client):
    // - default-true negative flags (`no-*`) emit `^no-*=""` when `false`,
    // - camelCase/kebab-mapped props emit `^<attr>` so SSR never writes
    //   camelCase attribute names,
    // - `false`, `null`, objects, and `attribute: false` props route to `.prop`
    //   so SSR never emits `pill="false"` or `[object Object]`.
    lines.push('');
    if (negEntries.length > 0) {
      lines.push(`const __negAttrs: Record<string, string> = { ${negEntries.map(([k, v]) => `${k}: '${v}'`).join(', ')} };`);
    }
    if (attrEntries.length > 0) {
      lines.push(`const __attrNames: Record<string, string> = { ${attrEntries.map(([k, v]) => `${k}: '${v}'`).join(', ')} };`);
    }
    if (propOnlyNames.length > 0) {
      lines.push(`const __propOnly = new Set([${propOnlyNames.map((k) => `'${k}'`).join(', ')}]);`);
    }
    lines.push('const __attrs = computed(() => {');
    lines.push('  const out: Record<string, unknown> = {};');
    lines.push('  for (const [k, v] of Object.entries(props) as [string, unknown][]) {');
    lines.push('    if (v === undefined) continue;');
    if (negEntries.length > 0) {
      lines.push('    if (k in __negAttrs) {');
      lines.push("      if (v === false) out[`^${__negAttrs[k]}`] = '';");
      lines.push('      out[`.${k}`] = v;');
      lines.push('      continue;');
      lines.push('    }');
    }
    const propOnlyCond = propOnlyNames.length > 0 ? ' || __propOnly.has(k)' : '';
    lines.push(`    if (v === false || v === null || typeof v === 'object'${propOnlyCond}) {`);
    lines.push('      out[`.${k}`] = v;');
    lines.push('      continue;');
    lines.push('    }');
    if (attrEntries.length > 0) {
      lines.push('    const attr = __attrNames[k];');
      lines.push('    if (attr) {');
      lines.push("      out[`^${attr}`] = v === true ? '' : v;");
      lines.push('      out[`.${k}`] = v;');
      lines.push('    } else if (v === true) {');
      lines.push("      out[`^${k}`] = '';");
      lines.push('      out[`.${k}`] = true;');
      lines.push('    } else {');
      lines.push('      out[/^on[^a-z]/.test(k) ? `.${k}` : k] = v;');
      lines.push('    }');
    } else {
      lines.push('    if (v === true) {');
      lines.push("      out[`^${k}`] = '';");
      lines.push('      out[`.${k}`] = true;');
      lines.push('    } else {');
      lines.push('      out[/^on[^a-z]/.test(k) ? `.${k}` : k] = v;');
      lines.push('    }');
    }
    lines.push('  }');
    lines.push('  return out;');
    lines.push('});');
  }

  // Two-way bindings — see deriveBindings for what makes a prop one.
  const twoWay = deriveBindings(meta, config);
  const boundProps = boundPropNames(twoWay);
  const propTypes = new Map(meta.props.map((p) => [p.name, tsType(p)]));

  // Events
  const hasEvents = meta.events.length > 0;
  if (hasEvents) {
    lines.push('');
    lines.push(`const emit = defineEmits<{`);
    for (const event of meta.events) {
      lines.push(`  '${event}': [event: ${customEventType(meta, event)}];`);
    }
    // `update:x` is what v-model:x listens for.
    for (const prop of meta.props) {
      if (boundProps.has(prop.name)) {
        lines.push(`  'update:${prop.name}': [value: ${tsType(prop)}];`);
      }
    }
    lines.push(`}>();`);
  }

  // Named handlers for events that write a prop back.
  // Accept `Event` (casting to `${evType}`) so Volar stays happy when an event
  // shares a native DOM event name (`change`, `input`, `toggle`, `close`).
  const handlers = new Map();
  if (twoWay.size > 0) {
    const used = new Set([
      ...meta.props.map((p) => p.name),
      ...vueImportNames,
      'props', '__attrs', '__negAttrs', '__attrNames', '__propOnly', '__slots', slotTag, '__stampSlot',
    ]);
    lines.push('');
    for (const [event, props] of twoWay) {
      const fn = handlerName(event, used);
      handlers.set(event, fn);
      const evType = customEventType(meta, event);
      lines.push(`function ${fn}(payload: Event) {`);
      lines.push(`  const ev = payload as ${evType};`);
      lines.push(`  emit('${event}', ev);`);
      lines.push(`  const detail = ev.detail as Record<string, unknown> | null;`);
      lines.push("  if (detail && typeof detail === 'object') {");
      for (const { prop, key } of props) {
        lines.push(`    if ('${key}' in detail) emit('update:${prop}', detail.${key} as ${propTypes.get(prop)});`);
      }
      lines.push('  }');
      lines.push('}');
    }
  }

  // Named-slot projection helper: stamps `slot="<name>"` directly onto the
  // consumer's slotted VNodes with no extra wrapper for normal elements, while
  // wrapping hoisted `Static` blocks and non-whitespace `Text` nodes in a
  // `display:contents` span so they still land in the named shadow slot.
  // Component tag MUST start with an ASCII letter (`PrismSlot`, never `_…`)
  // so HTML5 / `@vue/compiler-sfc` parses it as a component rather than text.
  if (hasNamedSlots) {
    lines.push('');
    lines.push('const __slots = useSlots();');
    lines.push('function __stampSlot(name: string, nodes: VNode[] | undefined): VNode[] {');
    lines.push('  if (!nodes) return [];');
    lines.push('  return nodes.flatMap((vnode) => {');
    lines.push("    if (!vnode || typeof vnode !== 'object') return [];");
    lines.push('    if (vnode.type === Fragment && Array.isArray(vnode.children)) {');
    lines.push('      return __stampSlot(name, vnode.children as VNode[]);');
    lines.push('    }');
    lines.push('    if (vnode.type === Comment) return [vnode];');
    lines.push('    if (vnode.type === Text) {');
    lines.push("      if (typeof vnode.children === 'string' && !vnode.children.trim()) return [vnode];");
    lines.push("      return [h('span', { slot: name, style: 'display:contents' }, [vnode])];");
    lines.push('    }');
    lines.push('    if (vnode.type === Static) {');
    lines.push("      return [h('span', { slot: name, style: 'display:contents' }, [vnode])];");
    lines.push('    }');
    lines.push('    return [cloneVNode(vnode, { slot: (vnode.props?.slot as string | undefined) ?? name })];');
    lines.push('  });');
    lines.push('}');
    lines.push(`const ${slotTag} = (p: { name: string }, ctx: SetupContext) => __stampSlot(p.name, ctx.slots.default?.());`);
  }

  if (handle) {
    const name = handleName(meta);
    lines.push('');
    lines.push(`const __el = ref<${clsIdent} | null>(null);`);
    const methodsNote = meta.methods?.length ? `, for the methods it is driven by: ${methodPhrase(meta)}` : '';
    lines.push(`/** The element${methodsNote}. */`);
    lines.push(`defineExpose({ ${name}: __el });`);
  }

  lines.push('</script>');
  lines.push('');

  // <template>
  lines.push('<template>');

  const propBindings = hasProps ? ['    v-bind="__attrs"'] : [];
  const eventBindings = meta.events.map((e) => (
    handlers.has(e)
      ? `    @${e}="${handlers.get(e)}"`
      : `    @${e}="(payload: Event) => emit('${e}', payload as ${customEventType(meta, e)})"`
  ));
  const allBindings = [...propBindings, ...eventBindings, ...(handle ? ['    ref="__el"'] : [])];

  if (allBindings.length > 0) {
    lines.push(`  <${meta.tag}`);
    lines.push(allBindings.join('\n'));
    lines.push(`  >`);
  } else {
    lines.push(`  <${meta.tag}>`);
  }

  if (acceptsChildren(meta)) lines.push(`    <slot />`);
  for (const slot of namedSlots) {
    lines.push(`    <${slotTag} v-if="__slots['${slot}']" name="${slot}"><slot name="${slot}" /></${slotTag}>`);
  }
  lines.push(`  </${meta.tag}>`);
  lines.push('</template>');
  lines.push('');

  writeFileSync(outPath, lines.join('\n'));
  return { path: outPath, written: true, priorVersion: claim.priorVersion };
}
