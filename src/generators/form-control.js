/**
 * What a form binds to when it binds to one of these elements.
 *
 * Angular's `formControlName`, `formControl` and `ngModel` all reach a
 * component through `ControlValueAccessor`, and a wrapper without one doesn't
 * fail — it binds nothing and reports nothing. The decision lives here rather
 * than in the Angular generator because the CLI needs the same answer to
 * report the components it could not wire, and a check that re-derives it
 * independently can agree with itself while disagreeing with what was emitted.
 */

import { tsType, typedDefault, quoteSingle } from './types.js';
import { deriveBindings, isDetailTypeIncompatible } from './bindings.js';

/**
 * The property a form binds to, when nothing says otherwise.
 *
 * `checked` first: a checkbox and a toggle both declare `value` *and* `checked`,
 * and the one a form binds is the second.
 */
const DEFAULT_VALUE_PROPS = ['checked', 'value'];

/**
 * The value a form reset writes into the element, as source text.
 *
 * Honors the prop's own declared default first (so e.g. `arc-range-slider`'s
 * `high` resets to `100` instead of `0`), falling back to a type-compatible
 * empty value (`''`, `false`, `0`, `[]`, `{}`). Returns null when the type
 * admits no nameable empty value (a specific object shape with no default).
 */
function emptyValue(prop, declared = null, composite = false) {
  const type = tsType(prop);
  const declaredDefault = typedDefault(prop);

  // For composite numeric range controls (`low`/`high`) that declare `min`/`max`,
  // read the live element bounds on form reset rather than hardcoding `0`/`100`
  // so custom ranges (e.g. `200..500`) do not collapse on `formControl.reset()`.
  if (composite && type === 'number' && declared) {
    const boundName = prop.name === 'low' ? 'min' : prop.name === 'high' ? 'max' : null;
    const boundProp = boundName ? declared.get(boundName) : null;
    if (boundProp) {
      const boundType = tsType(boundProp);
      if (boundType === 'number') return `this._el.${boundName}`;
      if (boundType.split('|').map((s) => s.trim()).includes('number')) {
        return `this._el.${boundName} ?? ${declaredDefault ?? '0'}`;
      }
    }
  }

  if (declaredDefault !== undefined) return declaredDefault;
  if (!prop.docType && prop.values?.length > 0) return quoteSingle(prop.values[0]);
  if (/^(?:[\w$]+|\([^)]+\))\[\]$|^(?:Readonly)?Array<[^&|]+>$/.test(type)) return '[]';
  if (type === 'boolean') return 'false';
  if (type === 'number') return '0';
  if (type === 'string') return "''";
  if (/^Record<\s*(?:string|number|symbol)\s*,[^&|]+>$/.test(type)) return '{}';
  return null;
}

/**
 * The primary commit event after which the element's value is read back.
 */
function commitEvent(meta, config, targetProps) {
  const prefix = config.prefix ?? 'arc';
  const conventional = `${prefix}-change`;
  if (meta.events.includes(conventional)) return conventional;

  const change = meta.events.find((e) => e.endsWith('-change'));
  if (change) return change;

  // Fall back to any event that derives a two-way binding to one of the form's
  // target properties (respecting `eventWrites` and `config.bindings` excludes).
  const targetSet = new Set(targetProps);
  const derived = deriveBindings(meta, config);
  for (const [event, entries] of derived) {
    if (entries.some((e) => targetSet.has(e.prop))) return event;
  }
  return null;
}

/**
 * Optional live-input event (e.g. `arc-input`) fired while typing/dragging
 * before `arc-change` commits on blur. Emitted for non-boolean controls that
 * fire both so Angular reactive forms update `form.value` and validators live
 * instead of staying stale until blur.
 */
function liveInputEvent(meta, config, prefix, primaryEvent, targetProps, declared) {
  if (targetProps.length === 1 && targetProps[0] === 'checked') return null;
  const conventional = `${prefix}-input`;
  if (conventional === primaryEvent || !meta.events.includes(conventional)) return null;
  const excludedEvents = config.bindings?.[meta.tag]?.excludeEvents ?? [];
  if (excludedEvents.includes(conventional)) return null;
  const eventTypeStr = meta.eventTypes?.[conventional];
  if (eventTypeStr) {
    const writes = meta.eventWrites?.[conventional] ?? {};
    for (const name of targetProps) {
      const prop = declared.get(name);
      const detailKey = Object.entries(writes).find(([, p]) => p === name)?.[0] ?? name;
      if (prop && isDetailTypeIncompatible(prop, eventTypeStr, detailKey)) return null;
    }
  }
  return conventional;
}

/**
 * Decide how a form binds to this component.
 *
 * @param {import('../parser.js').ComponentMeta} meta
 * @param {object} [config] - a framework config section, for `prefix`,
 *   `bindings`, and `formValue` overrides
 * @returns {null | {
 *   parts: Array<{ name: string, type: string, empty: string|null }>,
 *   composite: boolean,
 *   type: string,
 *   empty: string|null,
 *   event: string,
 *   liveEvent: string|null,
 *   disabled: boolean,
 * } | { problem: string }}
 */
export function formBinding(meta, config = {}) {
  if (!meta.formAssociated) return null;

  const declared = new Map(meta.props.map((p) => [p.name, p]));
  const configured = config.formValue?.[meta.tag];
  const names = configured === undefined
    ? DEFAULT_VALUE_PROPS.filter((n) => declared.has(n)).slice(0, 1)
    : [configured].flat();

  if (names.length === 0) {
    return {
      problem:
        `${meta.tag} is form-associated but declares neither "value" nor "checked", so prism cannot ` +
        'tell what a form should read and write on it. Name the property with ' +
        `config.formValue: { '${meta.tag}': 'someProp' }, or a pair of them for a control whose value ` +
        'is compound.',
    };
  }

  const missing = names.filter((n) => !declared.has(n));
  if (missing.length > 0) {
    return {
      problem:
        `config.formValue names ${missing.map((n) => `"${n}"`).join(', ')} for ${meta.tag}, which ` +
        'declares no such property — the accessor would write to nothing. Wrappers for this ' +
        'component are generated without one.',
    };
  }

  const prefix = config.prefix ?? 'arc';
  const event = commitEvent(meta, config, names);
  if (!event) {
    return {
      problem:
        `${meta.tag} is form-associated but dispatches no event a form could commit on, so a bound ` +
        'control would never see the user\'s edits. Dispatch a `' + `${prefix}-change` +
        '` event when the value settles.',
    };
  }

  const liveEvent = liveInputEvent(meta, config, prefix, event, names, declared);

  const composite = names.length > 1;
  const parts = names.map((name) => {
    const prop = declared.get(name);
    return { name, type: tsType(prop), empty: emptyValue(prop, declared, composite) };
  });

  const type = composite
    ? `{ ${parts.map((p) => `${p.name}: ${p.type}`).join('; ')} }`
    : parts[0].type;
  const empty = parts.every((p) => p.empty !== null)
    ? composite
      ? `{ ${parts.map((p) => `${p.name}: ${p.empty}`).join(', ')} }`
      : parts[0].empty
    : null;

  return {
    parts,
    composite,
    type,
    empty,
    event,
    liveEvent,
    disabled: declared.has('disabled') && tsType(declared.get('disabled')) === 'boolean',
  };
}
