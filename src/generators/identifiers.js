/**
 * Safe local binding names for props.
 *
 * A prop called `for`, `class` or `default` is a perfectly good attribute name
 * but not a legal identifier, so any wrapper that binds it to a local —
 * `let { for } = $props()`, `({ for, ...rest }) =>` — fails to parse. The
 * attribute name is public API and must not change; only the local does.
 */

const RESERVED = new Set([
  'arguments', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'eval', 'export', 'extends', 'false', 'finally',
  'for', 'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new',
  'null', 'package', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch',
  'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
]);

/**
 * Safe local binding name for a prop. The attribute name is unaffected.
 *
 * No `$` prefix — `$`-leading identifiers are reserved by Svelte 5 runes.
 *
 * @param {string} name
 * @param {Set<string>} [taken] - names already in scope, e.g. the other props
 * @returns {string}
 */
export function safeIdent(name, taken = new Set()) {
  if (!RESERVED.has(name) && !name.startsWith('$')) return name;
  const base = name.startsWith('$') ? (name.replace(/^\$+/, '') || 'prop') : name;
  let candidate = `${base}Prop`;
  while (taken.has(candidate)) candidate += '_';
  return candidate;
}

/**
 * Props whose name changes under lowercasing, and so cannot travel as an
 * attribute at all: `confirmLabel` reaches the DOM as `confirmlabel`, which is
 * not the attribute Lit observes, so the element keeps its constructor default
 * and nothing warns. Emitting kebab-case instead would be worse — Lit's
 * Boolean converter is presence-based, so `auto-resize="false"` sets
 * `autoResize` to *true*. The fix is to set the property and never involve an
 * attribute name.
 *
 * @param {import('../parser.js').PropMeta[]} props
 * @returns {import('../parser.js').PropMeta[]}
 */
export function mixedCaseProps(props) {
  return props.filter((p) => p.name !== p.name.toLowerCase());
}

/**
 * Map each named slot to the identifier its snippet prop binds to.
 *
 * Slot names are HTML, snippet props are identifiers: `slot="icon-left"` is
 * legal markup but not a binding name, so it becomes `iconLeft`. Consequence:
 * Svelte derives the prop name from the `slot` attribute verbatim, so the
 * legacy `<x slot="icon-left">` form can't reach the renamed prop — only
 * `{#snippet iconLeft()}` can.
 *
 * @param {string[]} slots
 * @param {import('../parser.js').PropMeta[]} props
 * @returns {Map<string, string>} slot name → snippet prop identifier
 */
export function slotSnippetNames(slots, props) {
  const locals = localNames(props);
  const taken = new Set([
    ...props.map((p) => p.name),
    ...locals.values(),
    'children',
    'rest',
    '__el',
  ]);
  const out = new Map();
  for (const slot of slots) {
    // `icon-left` → `iconLeft`; anything else non-word is dropped the same way.
    let base = slot.replace(/[^A-Za-z0-9]+(.)?/g, (_, c) => (c ? c.toUpperCase() : ''));
    if (!/^[A-Za-z_]/.test(base)) base = `slot${base.charAt(0).toUpperCase()}${base.slice(1)}`;
    base = safeIdent(base, taken);
    let name = base;
    while (taken.has(name)) name += '_';
    taken.add(name);
    out.set(slot, name);
  }
  return out;
}

/**
 * Prop names each framework takes for itself.
 *
 * A worse failure mode than the JS reserved words above: `for` fails at build,
 * these are legal everywhere and fail at runtime, silently. React and Preact
 * strip `key` and `ref` in the reconciler, so `<Column key="name" />` sets the
 * list key and the component never receives the prop. Prism cannot fix this in
 * the wrapper — the value is taken before the component function runs — so it
 * reports the collision, recommending an alias over a rename: the prop works
 * everywhere else, and a fallback name (`col.field ?? col.key`) breaks nobody.
 *
 * The `children` entries are a different mechanism with the same cause — those
 * generators inject their own `children` member. `className` is React's own
 * always-added prop.
 */
export const FRAMEWORK_RESERVED = {
  react: ['key', 'ref', 'children', 'className', 'dangerouslySetInnerHTML'],
  preact: ['key', 'ref', 'children', 'dangerouslySetInnerHTML'],
  svelte: ['children'],
  solid: ['ref', 'children'],
  // Vue 3's VNode reconciler (`isReservedProp` in `@vue/shared`) intercepts
  // `key`, `ref`, `ref_for`, `ref_key`, and `is` before props reach the component.
  vue: ['key', 'ref', 'ref_for', 'ref_key', 'is'],
  angular: [],
};

/**
 * Props whose names collide with a framework's own reserved set.
 *
 * @param {import('../parser.js').PropMeta[]} props
 * @param {string[]} frameworks - framework keys actually being generated
 * @returns {Array<{ prop: string, frameworks: string[] }>}
 */
export function reservedCollisions(props, frameworks) {
  const out = [];
  for (const prop of props) {
    const hit = frameworks.filter((f) => (FRAMEWORK_RESERVED[f] ?? []).includes(prop.name));
    if (hit.length > 0) out.push({ prop: prop.name, frameworks: hit });
  }
  return out;
}

/**
 * Map every prop name to the local it binds to. Names that are already legal
 * map to themselves, so callers can compare the two to decide whether a rename
 * needs to be spelled out (`for: forProp`) or the shorthand still works.
 *
 * The whole prop set is passed as `taken` so a component declaring both `for`
 * and `forProp` can't have the rename collide with the real prop.
 *
 * @param {import('../parser.js').PropMeta[]} props
 * @returns {Map<string, string>} prop name → local binding name
 */
export function localNames(props) {
  const taken = new Set(props.map((p) => p.name));
  const locals = new Map();
  for (const prop of props) {
    const local = safeIdent(prop.name, taken);
    taken.add(local);
    locals.set(prop.name, local);
  }
  return locals;
}
