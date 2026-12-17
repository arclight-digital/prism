/**
 * Derives two-way bindings shared by the Svelte, Vue and Angular generators.
 *
 * A wrapper that only passes props down is write-only: the framework's copy of
 * `value` never updates, so the next unrelated re-render re-sets the stale
 * value onto the element and silently reverts what the user just did. The
 * write-back path is already in the source — it just has to be found.
 */

/**
 * Derive two-way bindings for a component.
 *
 * Two things make a payload a prop's write-back path, and the second is the
 * one a table of names cannot reach:
 *
 *   - the key names the prop (`detail.value` ↔ `value`), the convention the
 *     components already follow; or
 *   - the dispatch site shows the key carrying that prop's new value, which is
 *     what `eventWrites` records — `arc-sidebar-toggle` announcing `sidebarOpen`
 *     as `detail.value` is the component moving state its consumer holds a copy
 *     of, and the consumer's copy drifts the first time a backdrop click closes
 *     the drawer.
 *
 * Behaviour outranks the name where they disagree, because they only disagree
 * when the source is explicit: `detail: { value: this.checked }` on a checkbox
 * whose `value` is the string a form submits carries the checked flag, and
 * mirroring it onto `value` writes a boolean into a string.
 *
 * Where two events carry the same key — a slider firing both `arc-input` and
 * `arc-change` — both are listened to, so a binding tracks the live drag as
 * well as the commit.
 *
 * @param {import('../parser.js').ComponentMeta} meta
 * @param {object} [config] - framework config section, for `bindings` overrides
 * @returns {Map<string, Array<{ prop: string, key: string }>>} event name → the
 *   props it writes back, each with the detail key carrying the value
 */
import { tsType } from './types.js';

/**
 * Extract the documented TypeScript type of a named key inside a
 * `CustomEvent<{ key: T }>` or `{ key: T }` detail annotation, or null when
 * the event detail is untyped or not an object literal.
 */
function detailKeyType(eventTypeStr, key) {
  if (!eventTypeStr || typeof eventTypeStr !== 'string') return null;
  let inner = eventTypeStr.trim();
  const ce = /^CustomEvent<([\s\S]+)>$/.exec(inner);
  if (ce) inner = ce[1].trim();
  if (!inner.startsWith('{') || !inner.endsWith('}')) return null;
  const body = inner.slice(1, -1);
  const parts = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '{' || ch === '(' || ch === '[' || ch === '<') depth++;
    else if (ch === '}' || ch === ')' || ch === ']' || ch === '>') depth--;
    if ((ch === ';' || ch === ',') && depth === 0) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur);
  for (const part of parts) {
    const m = /^\s*([A-Za-z_$][\w$]*)\s*\??\s*:\s*([\s\S]+?)\s*$/.exec(part);
    if (m && m[1] === key) return m[2].trim();
  }
  return null;
}

/** Classify a TS type into a coarse primitive/array category, or null if ambiguous. */
function typeCategory(tsTypeStr, propMetaType = '') {
  const t = tsTypeStr
    .replace(/\b(?:null|undefined)\s*\|\s*|\s*\|\s*(?:null|undefined)\b/g, '')
    .trim();
  if (!t || /^(?:unknown|any)$/.test(t)) return null;
  if (/\[\]$/.test(t) || /^(?:Readonly)?Array</.test(t) || propMetaType === 'Array') return 'array';
  if (t === 'boolean' || propMetaType === 'Boolean') return 'boolean';
  if (t === 'number' || propMetaType === 'Number') return 'number';
  if (t === 'string' || /^(['"])[^'"]*\1(?:\s*\|\s*(['"])[^'"]*\2)*$/.test(t)) return 'string';
  return null;
}

/**
 * True when an event's documented detail key type provably disagrees with the
 * target prop's declared type (e.g. `arc-input` firing `{ value: string }` as
 * a filter query on a component whose `value` prop is `string[]`).
 */
export function isDetailTypeIncompatible(prop, eventTypeStr, key) {
  const keyType = detailKeyType(eventTypeStr, key);
  if (!keyType) return false;
  const detailCat = typeCategory(keyType);
  const propCat = typeCategory(tsType(prop), prop.type);
  return detailCat !== null && propCat !== null && detailCat !== propCat;
}

export function deriveBindings(meta, config = {}) {
  const byEvent = new Map();
  const rule = config.bindings?.[meta.tag];
  const excluded = new Set(rule?.exclude ?? []);
  const excludedEvents = new Set(rule?.excludeEvents ?? []);
  const propByName = new Map(meta.props.map((p) => [p.name, p]));

  const declaredEvents = meta.events ? new Set(meta.events) : null;
  for (const [event, keys] of Object.entries(meta.eventDetails ?? {})) {
    if (declaredEvents && !declaredEvents.has(event)) continue;
    if (excludedEvents.has(event)) continue;
    const writes = meta.eventWrites?.[event] ?? {};
    const eventTypeStr = meta.eventTypes?.[event];
    const byProp = new Map();
    for (const key of keys) {
      const prop = writes[key] ?? key;
      const propMeta = propByName.get(prop);
      if (!propMeta || propMeta.derived === true || excluded.has(prop)) continue;
      if (isDetailTypeIncompatible(propMeta, eventTypeStr, key)) continue;
      // Where two keys of one payload carry the same prop, the one that names
      // it outright is the plainer write-back path; otherwise the first wins.
      if (byProp.has(prop) && key !== prop) continue;
      byProp.set(prop, { prop, key });
    }
    // Sorted for stable output: detail keys arrive in dispatch order, which
    // shifts whenever the component is edited.
    if (byProp.size > 0) {
      byEvent.set(event, [...byProp.values()].sort((a, b) => (a.prop < b.prop ? -1 : a.prop > b.prop ? 1 : 0)));
    }
  }
  return byEvent;
}

/**
 * The set of prop names any event writes back.
 * @param {Map<string, Array<{ prop: string, key: string }>>} bindings
 * @returns {Set<string>}
 */
export function boundPropNames(bindings) {
  return new Set([...bindings.values()].flat().map((b) => b.prop));
}

/**
 * Build a per-event handler name from an event name, e.g. `arc-input` →
 * `onArcInput`. `used` carries names already taken so two events that
 * normalize to the same identifier (`arc-input` and `arcInput`) can't emit
 * duplicate declarations.
 *
 * @param {string} event
 * @param {Set<string>} used
 * @param {string} [prefix='on']
 * @returns {string}
 */
export function handlerName(event, used, prefix = 'on') {
  const pascal = event
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  let name = `${prefix}${pascal}`;
  let n = 2;
  while (used.has(name)) name = `${prefix}${pascal}${n++}`;
  used.add(name);
  return name;
}
