/**
 * Shared decisions about the generated component surface — prop types, the
 * passthrough escape hatch, and whether a wrapper takes children at all.
 *
 * The type mapping lived as six byte-identical copies, which meant a change to
 * how props are typed had to be made six times to take effect once.
 */

/**
 * Whether a wrapper should accept children.
 *
 * A component with no default `<slot>` has nowhere to put them, and omitting
 * the member turns silently vanishing content into a type error. The rule is
 * deliberately asymmetric because the two ways of being wrong are not equal:
 * keeping children a component can't use is a no-op found by reading, dropping
 * children it *can* use deletes rendered content. So children are dropped only
 * on positive evidence — slots were found and none was the default, or the
 * author wrote `@slot none`. Finding no slots at all is equally consistent
 * with having failed to look in the right place, so that case keeps children.
 *
 * @param {import('../parser.js').ComponentMeta} meta
 * @returns {boolean}
 */
export function acceptsChildren(meta) {
  // Markup beats annotation: a `<slot>` that is actually rendered is not made
  // to disappear by a stale doc tag, and the contradiction is reported.
  if (meta.hasDefaultSlot) return true;
  // `@slot none` supplies the evidence the parser can't: the author says there
  // is nowhere for children to go. This is the only way to drop children from
  // a component whose file contains no slots at all.
  if (meta.noDefaultSlot) return false;
  // Gated on slots seen as real markup, not on documented ones. A `@slot header`
  // tag proves a named slot exists; it says nothing about whether the default
  // slot is rendered somewhere this parser never reads — a base class, a mixin,
  // an imported helper. `slots` is the fallback for metas built before the
  // distinction existed.
  const observed = meta.slotsInMarkup ?? meta.slots;
  return !(observed?.length > 0);
}

/**
 * Whether a wrapper must carry children at all — the question React, Preact,
 * Solid and Angular need answered.
 *
 * Those four put children into the host's light DOM verbatim and let the
 * browser assign them from the `slot` attribute, so their single children
 * outlet is also the route for named-slot content — gating it on the default
 * slot deletes every child from a component whose slots are all named. Vue and
 * Svelte emit an outlet per named slot, so their default outlet stays on
 * `acceptsChildren`; that difference is why this is a second predicate.
 *
 * `meta.slots` rather than `slotsInMarkup`, matching the named outlets Vue and
 * Svelte emit: a slot known only from a `@slot` tag still needs a route.
 *
 * @param {import('../parser.js').ComponentMeta} meta
 * @returns {boolean}
 */
export function projectsChildren(meta) {
  if (acceptsChildren(meta)) return true;
  return (meta.slots?.length ?? 0) > 0;
}

/**
 * Global HTML attributes a consumer may reasonably pass through to the element.
 * Value types are deliberately loose — the point is to accept the *name*, so
 * that an unlisted name is an error.
 */
const GLOBAL_ATTRS = [
  ['class', 'string'],
  ['id', 'string'],
  ['style', 'string'],
  ['title', 'string'],
  ['role', 'string'],
  ['slot', 'string'],
  ['part', 'string'],
  ['exportparts', 'string'],
  ['dir', 'string'],
  ['lang', 'string'],
  ['translate', 'string'],
  ['accesskey', 'string'],
  ['enterkeyhint', 'string'],
  ['inputmode', 'string'],
  ['popover', 'string'],
  ['contenteditable', 'boolean | string'],
  ['tabindex', 'number'],
  ['hidden', 'boolean'],
  ['inert', 'boolean'],
  ['draggable', 'boolean'],
  ['spellcheck', 'boolean'],
  ['autofocus', 'boolean'],
];

/**
 * The escape-hatch members of a generated Props interface.
 *
 * A blanket `[key: string]: unknown` makes `...rest` type-check but accepts
 * every misspelling (`<Slider valu={3} />` passed clean); pattern index
 * signatures keep the spread working while restoring excess-property checking.
 * The `on${string}` signature is required — Svelte consumers reach custom
 * events through `onarc-input` on the spread. Names the component already
 * declares are omitted, since repeating one is a hard TS error.
 *
 * @param {import('../parser.js').PropMeta[]} props
 * @param {string} indent
 * @param {Iterable<string>} [alsoDeclared] - other members already in the
 *   interface, e.g. slot snippet props; a slot called `title` would otherwise
 *   collide with the global attribute of the same name
 * @returns {string[]}
 */
export function passthroughMembers(props, indent = '  ', alsoDeclared = [], { styleType = 'string' } = {}) {
  const declared = new Set([...props.map((p) => p.name), ...alsoDeclared]);
  const lines = GLOBAL_ATTRS
    .filter(([name]) => !declared.has(name))
    .map(([name, type]) => `${indent}${name}?: ${name === 'style' ? styleType : type};`);
  lines.push(`${indent}[key: \`data-${'${string}'}\`]: unknown;`);
  lines.push(`${indent}[key: \`aria-${'${string}'}\`]: unknown;`);
  lines.push(`${indent}[key: \`on${'${string}'}\`]: unknown;`);
  return lines;
}

/**
 * TypeScript event type for a custom event: `CustomEvent<Detail>` when
 * `@fires {CustomEvent<Detail>}` documented a safe portable detail type,
 * otherwise `CustomEvent`.
 *
 * @param {import('../parser.js').ComponentMeta} meta
 * @param {string} event
 * @returns {string}
 */
export function customEventType(meta, event) {
  const detail = meta.eventTypes?.[event];
  if (!detail) return 'CustomEvent';
  return /^CustomEvent(?:<|$)/.test(detail) ? detail : `CustomEvent<${detail}>`;
}

/** Format a single-quoted TS string literal safely. */
export function quoteSingle(str) {
  return `'${str.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n')}'`;
}

/**
 * Map a WC property type to a TypeScript type string. Precedence: a documented
 * `@prop {…}` type, then a detected enum union, then the `static properties`
 * type — which can only say "an Array of something".
 *
 * @param {import('../parser.js').PropMeta} prop
 * @returns {string}
 */
export function tsType(prop) {
  if (prop.docType) return prop.docType;
  if (prop.values && prop.values.length > 0) {
    return prop.values.map(quoteSingle).join(' | ');
  }
  switch (prop.type) {
    case 'Boolean': return 'boolean';
    case 'Number':  return 'number';
    case 'Array':   return 'unknown[]';
    case 'Object':  return 'Record<string, unknown>';
    default:        return 'string';
  }
}

/**
 * Verify that an array/object default expression contains only pure constant
 * literals (strings, numbers, booleans, null, arrays, plain objects) — never
 * unscoped module identifiers like `[DEFAULT_ITEM]`, spreads, or function calls.
 */
function isPureContainerLiteral(val) {
  try {
    JSON.parse(val);
    return true;
  } catch {
    // Allow single-quoted strings and unquoted plain object keys, converting to
    // JSON-ish tokens and checking with JSON.parse.
  }
  let out = '';
  let i = 0;
  while (i < val.length) {
    const c = val[i];
    if (c === '"' || c === "'") {
      let j = i + 1;
      let inner = '';
      while (j < val.length && val[j] !== c) {
        if (val[j] === '\\' && j + 1 < val.length) {
          inner += val[j] + val[j + 1];
          j += 2;
        } else {
          inner += val[j] === '"' && c === "'" ? '\\"' : val[j];
          j++;
        }
      }
      if (j >= val.length) return false;
      out += `"${inner.replace(/\\'/g, "'")}"`;
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < val.length && /[\w$]/.test(val[j])) j++;
      const word = val.slice(i, j);
      let k = j;
      while (k < val.length && /\s/.test(val[k])) k++;
      if (val[k] === ':') {
        // Object key
        out += `"${word}"`;
      } else if (word === 'true' || word === 'false' || word === 'null') {
        out += word;
      } else {
        return false; // Bare identifier like `DEFAULT_ITEM` or `Infinity` inside container
      }
      i = j;
      continue;
    }
    // Trailing comma before `]` or `}`
    if (c === ',') {
      let k = i + 1;
      while (k < val.length && /\s/.test(val[k])) k++;
      if (val[k] === ']' || val[k] === '}') { i++; continue; }
    }
    out += c;
    i++;
  }
  try {
    JSON.parse(out);
    return true;
  } catch {
    return false;
  }
}

/**
 * A wrapper default must be a value the prop's declared type admits, or
 * nothing — a string '0' against a number type, or a neutral '' that isn't a
 * union member, fails the wrapper package's own build. The element always
 * carries the real default, so omitting an unrepresentable one changes nothing
 * at runtime. `arrayFactory` wraps array/object defaults in `() => (…)` for
 * frameworks that need fresh references per instance (Vue's withDefaults).
 */
export function typedDefault(prop, { arrayFactory = false } = {}) {
  if (!prop.default) return undefined;
  const val = prop.default.trim();
  if (!val) return undefined;
  // `this.format = undefined` is the *absence* of a value but arrives as the
  // truthy source string 'undefined'; without this it falls through to the
  // quote-it fallback and reaches wrappers as a literal string. The element
  // sets its own null/undefined on upgrade, so emitting nothing preserves the
  // author's default.
  if (val === 'undefined' || val === 'null') return undefined;
  const quoted = /^('(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*")$/.exec(val);
  const unquoted = quoted ? val.slice(1, -1) : val;
  const dt = prop.docType?.trim() || '';
  if (prop.type === 'Number') {
    if (unquoted.trim() === '') return undefined;
    const n = Number(unquoted);
    if (Number.isNaN(n)) return undefined;
    const str = String(n);
    if (dt && dt !== 'number' && !dt.split('|').map((s) => s.trim()).includes(str)) {
      return undefined;
    }
    return str;
  }
  if (prop.type === 'Boolean') {
    if (unquoted !== 'true' && unquoted !== 'false') return undefined;
    if (dt && dt !== 'boolean' && !dt.split('|').map((s) => s.trim()).includes(unquoted)) {
      return undefined;
    }
    return unquoted;
  }
  if (val.startsWith('[') || val.startsWith('{')) {
    // An array/object default against a prop not declared as one means the
    // prop's documented type is wrong or missing — emitting the default
    // would type-error, so the mismatch is dropped here and belongs upstream.
    if (prop.type !== 'Array' && prop.type !== 'Object' && !dt) return undefined;
    if (!isPureContainerLiteral(val)) return undefined;
    if (dt) {
      if (val.startsWith('[')) {
        const isArrayDoc = /\[\]$/.test(dt) || /^(?:Readonly)?Array<[^&|]+>$/.test(dt);
        if (!isArrayDoc) return undefined;
        // Non-empty array literal against a custom element type may not match the element shape.
        if (val !== '[]' && !/^(?:unknown|any)\[\]$|^(?:Readonly)?Array<(?:unknown|any)>$/.test(dt)) {
          return undefined;
        }
      } else {
        const isOpenObjectDoc = /^Record<\s*(?:string|number|symbol)\s*,[^&|]+>$/.test(dt)
          || /^Partial<.*>$/.test(dt)
          || dt === 'object';
        if (!isOpenObjectDoc || val !== '{}') return undefined;
      }
    }
    return arrayFactory ? `() => (${val})` : val;
  }
  if (prop.type === 'Array' || prop.type === 'Object') {
    // Non-literal initializers like `new Map()` or `DEFAULT_ITEMS` cannot be
    // represented safely in generated wrapper defaults.
    return undefined;
  }
  if (prop.values?.length > 0 && !prop.values.includes(unquoted)) return undefined;
  if (dt && dt !== 'string' && !dt.split('|').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).includes(unquoted)) {
    return undefined;
  }
  if (quoted) return val;
  // Only accept plain unquoted string tokens (e.g. from legacy manual metas);
  // reject JS expressions like `makeId('foo')`, `foo.bar`, `a + b`, or bare
  // numbers against a String prop.
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(val)) return undefined;
  if (/^[A-Za-z0-9_.-]+$/.test(val) && !/^[A-Z][A-Z0-9_]+$/.test(val)) return quoteSingle(val);
  return undefined;
}
