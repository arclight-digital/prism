/**
 * Shared shadow DOM → light DOM CSS transformation logic.
 * Used by both css.js and html.js.
 */

/**
 * Convert shadow DOM CSS to light DOM CSS.
 *
 * Handles :host(), :host-context(), ::slotted(), ::part(), optional descendant
 * custom-element tag rewriting, optional @keyframes namespacing, and scopes
 * unqualified inner selectors under the component class.
 *
 * @param {string} css - raw shadow DOM CSS
 * @param {string} tag - component tag name (e.g. 'arc-button')
 * @param {{ prefix?: string, namespaceKeyframes?: boolean }} [opts]
 * @returns {string}
 */
export function shadowToLight(css, tag, opts = {}) {
  let result = css;

  // --- Strip Shadow-DOM-only universal resets (`*, *::before, *::after` and
  // `:where([popover])`) BEFORE `rewriteSlotted` so legitimate `::slotted(*)`
  // rules survive while inlined shadow-root resets never leak into light DOM
  // as `.arc-<tag> * { margin: 0; padding: 0; }` at (0,1,0) specificity. ---
  result = stripShadowResets(result);

  // --- ::slotted(<compound>) → light-DOM equivalent ---
  // Runs first so a preceding `:host(...)` compound is still handled below.
  result = rewriteSlotted(result);

  // --- ::part(name) → [part~="name"] (inert in light DOM otherwise) ---
  result = rewriteParts(result);

  // --- :host, :host(...), :host-context(...) in a single linear scan ---
  // Balanced-paren scanning avoids exponential ReDoS from overlapping compound
  // alternatives, handles `.class` alongside pseudo-classes/attributes, keeps
  // boolean `:host([x])` and `:host(:not([x]))` consistent, and translates
  // `:host-context(...)` cleanly instead of corrupting it via `:host\b`.
  result = rewriteHost(result, tag);

  // --- Scope inner selectors (and optionally rewrite child custom-element tags) ---
  result = scopeSelectors(result, tag, opts.prefix);

  // --- Namespace @keyframes per component when requested (standalone CSS) ---
  if (opts.namespaceKeyframes) {
    result = namespaceKeyframes(result, tag);
  }

  return result;
}

/** Shadow-DOM-only reset selectors that must not be scoped into light DOM. */
const SHADOW_RESET_SEL_RE = /^(?:\*(?::?:(?:before|after))?|:where\(\s*\[popover\]\s*\))$/i;

/**
 * Strip Shadow-DOM universal reset selectors (`*`, `*::before`, `*::after`,
 * `:where([popover])`) before `::slotted()` rewriting and scoping. Drops a
 * rule entirely when every selector in its list is a reset; trims only the
 * reset selectors when mixed with real component selectors.
 */
function stripShadowResets(css) {
  let out = '';
  let i = 0;

  while (i < css.length) {
    const start = i;
    // Copy leading whitespace/comments verbatim until the next rule/statement.
    let preludeStart = i;
    while (preludeStart < css.length) {
      if (/\s/.test(css[preludeStart])) { preludeStart++; continue; }
      if (css[preludeStart] === '/' && css[preludeStart + 1] === '*') {
        const end = css.indexOf('*/', preludeStart + 2);
        preludeStart = end === -1 ? css.length : end + 2;
        continue;
      }
      break;
    }
    if (preludeStart >= css.length) {
      out += css.slice(start);
      break;
    }

    let j = preludeStart;
    let braceIdx = -1;
    let semiIdx = -1;
    while (j < css.length) {
      const ch = css[j];
      if (ch === '/' && css[j + 1] === '*') {
        const end = css.indexOf('*/', j + 2);
        j = end === -1 ? css.length : end + 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        j = skipCssString(css, j);
        continue;
      }
      if (ch === ';') { semiIdx = j; break; }
      if (ch === '{') { braceIdx = j; break; }
      j++;
    }

    if (semiIdx !== -1) {
      out += css.slice(start, semiIdx + 1);
      i = semiIdx + 1;
      continue;
    }
    if (braceIdx === -1) {
      out += css.slice(start);
      break;
    }

    // Find matching closing brace for this block.
    let depth = 1;
    let k = braceIdx + 1;
    while (k < css.length && depth > 0) {
      const ch = css[k];
      if (ch === '/' && css[k + 1] === '*') {
        const end = css.indexOf('*/', k + 2);
        k = end === -1 ? css.length : end + 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        k = skipCssString(css, k);
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      k++;
    }

    const leading = css.slice(start, preludeStart);
    const prelude = css.slice(preludeStart, braceIdx);
    const cleanPrelude = prelude.replace(/\/\*[\s\S]*?\*\//g, '').trim();

    if (cleanPrelude.startsWith('@')) {
      const atName = cleanPrelude.slice(1).split(/[\s(]/)[0].toLowerCase();
      if (atName === 'media' || atName === 'supports' || atName === 'container' || atName === 'layer') {
        const inner = css.slice(braceIdx + 1, k - 1);
        const strippedInner = stripShadowResets(inner);
        out += `${leading}${prelude}{${strippedInner}}`;
      } else {
        out += css.slice(start, k);
      }
      i = k;
      continue;
    }

    const parts = splitTopLevel(prelude, ',');
    const kept = [];
    let droppedAny = false;
    for (const part of parts) {
      const clean = part.replace(/\/\*[\s\S]*?\*\//g, '').trim();
      if (SHADOW_RESET_SEL_RE.test(clean)) {
        droppedAny = true;
      } else {
        kept.push(part);
      }
    }

    if (!droppedAny) {
      out += css.slice(start, k);
    } else if (kept.length > 0) {
      // Preserve trailing space before `{` cleanly when joining remaining selectors.
      const joined = kept.map((p, idx) => (idx === 0 ? p.trimStart() : p)).join(',');
      out += `${leading}${joined}${css.slice(braceIdx, k)}`;
    } else {
      // Every selector in this rule was a shadow-root reset; drop the whole rule
      // while preserving any non-whitespace comments that preceded it.
      const leadWithoutTrailingWs = leading.replace(/[ \t\r\n]+$/, '');
      if (leadWithoutTrailingWs) out += leadWithoutTrailingWs;
    }
    i = k;
  }

  return out;
}

/** Leading run of whitespace and `/* … *\/` comments, in any order. */
const LEAD_RE = /^(?:\s|\/\*[\s\S]*?\*\/)*/;

/** Drop leading whitespace/comments, leaving the first meaningful character. */
function stripLead(str) {
  return str.slice(str.match(LEAD_RE)[0].length);
}

/** Escape a string for safe use inside a RegExp. */
function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Advance past a CSS string literal starting at `i` (index of opening quote). */
function skipCssString(css, i) {
  const q = css[i];
  let j = i + 1;
  while (j < css.length && css[j] !== q) {
    if (css[j] === '\\') j++;
    j++;
  }
  return j < css.length ? j + 1 : css.length;
}

/**
 * Transform attributes inside a `:host(...)` compound:
 *   - valued `[prop="value"]` / `[prop='value']` → `[data-prop="value"]`
 *     (never double-prefixing `data-*`)
 *   - bare boolean `[prop]` (including inside `:not([prop])`) stays `[prop]`
 *     so positive and negated rules target the exact same attribute.
 */
function transformHostCompound(inner) {
  let out = '';
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch === '"' || ch === "'") {
      const end = skipCssString(inner, i);
      out += inner.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '[') {
      const close = inner.indexOf(']', i + 1);
      if (close === -1) {
        out += inner.slice(i);
        break;
      }
      const attrBody = inner.slice(i + 1, close);
      const valued = /^\s*([\w-]+)\s*=\s*["']([^"']+)["']\s*$/.exec(attrBody);
      if (valued) {
        const name = valued[1].startsWith('data-') ? valued[1] : `data-${valued[1]}`;
        out += `[${name}="${valued[2]}"]`;
      } else {
        out += inner.slice(i, close + 1);
      }
      i = close + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Rewrite `:host`, `:host(...)`, and `:host-context(...)` in a single linear
 * pass while skipping CSS comments and quoted strings.
 */
function rewriteHost(css, tag) {
  let out = '';
  let i = 0;
  let at = 0;

  while (at < css.length) {
    const ch = css[at];
    if (ch === '/' && css[at + 1] === '*') {
      const end = css.indexOf('*/', at + 2);
      at = end === -1 ? css.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      at = skipCssString(css, at);
      continue;
    }
    if (ch !== ':') {
      at++;
      continue;
    }

    if (css.startsWith(':host-context(', at)) {
      const parenEnd = findMatchingParen(css, at + ':host-context('.length);
      if (parenEnd === -1) {
        at += ':host-context('.length;
        continue;
      }
      const ctx = css.slice(at + ':host-context('.length, parenEnd).trim();
      out += css.slice(i, at) + `${ctx} .${tag}`;
      i = parenEnd + 1;
      at = i;
      continue;
    }

    if (css.startsWith(':host(', at)) {
      const parenEnd = findMatchingParen(css, at + ':host('.length);
      if (parenEnd === -1) {
        at += ':host('.length;
        continue;
      }
      const inner = css.slice(at + ':host('.length, parenEnd).trim();
      let replacement;
      if (inner === '*') {
        replacement = `.${tag}`;
      } else {
        // If `:host(div.foo)` begins with a type selector, place the tag before
        // `.${tag}` (`div.arc-card.foo`) instead of invalid `.arc-carddiv.foo`.
        const typeMatch = /^([a-zA-Z][\w-]*)([\s\S]*)$/.exec(inner);
        replacement = typeMatch
          ? `${typeMatch[1]}.${tag}${transformHostCompound(typeMatch[2])}`
          : `.${tag}${transformHostCompound(inner)}`;
      }
      out += css.slice(i, at) + replacement;
      i = parenEnd + 1;
      at = i;
      continue;
    }

    if (css.startsWith(':host', at)) {
      const next = css[at + 5];
      // Do not match `:host-something` or `:hosted`.
      if (!next || !/[\w-]/.test(next)) {
        out += css.slice(i, at) + `.${tag}`;
        i = at + 5;
        at = i;
        continue;
      }
    }

    at++;
  }

  return out + css.slice(i);
}

/** Find the index of the `)` closing an opening `(` just before `start`, or -1. */
function findMatchingParen(css, start) {
  let depth = 1;
  let j = start;
  while (j < css.length && depth > 0) {
    const ch = css[j];
    if (ch === '"' || ch === "'") {
      j = skipCssString(css, j);
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return j;
    }
    j++;
  }
  return -1;
}

/**
 * Rewrite `::part(name)` pseudo-elements to `[part~="name"]` (leaving comments
 * and quoted strings untouched).
 */
function rewriteParts(css) {
  const TOKEN = '::part(';
  let out = '';
  let i = 0;
  let at = 0;
  while (at < css.length) {
    const ch = css[at];
    if (ch === '/' && css[at + 1] === '*') {
      const end = css.indexOf('*/', at + 2);
      at = end === -1 ? css.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      at = skipCssString(css, at);
      continue;
    }
    if (!css.startsWith(TOKEN, at)) {
      at++;
      continue;
    }
    const parenEnd = findMatchingParen(css, at + TOKEN.length);
    if (parenEnd === -1) break;
    const partNames = css.slice(at + TOKEN.length, parenEnd).trim().split(/\s+/).filter(Boolean);
    const attrSel = partNames.map((p) => `[part~="${p}"]`).join('');
    // When `::part(...)` attaches to a host/child selector (`arc-x::part(base)`),
    // add a descendant space so the light-DOM `[part~="base"]` matches inside it.
    const prev = at > 0 ? css[at - 1] : '';
    const sep = prev && !/[\s>+~,(]/.test(prev) ? ' ' : '';
    out += css.slice(i, at) + sep + attrSel;
    i = parenEnd + 1;
    at = i;
  }
  return out + css.slice(i);
}

function isIdentChar(ch) {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||  // A-Z
    (c >= 97 && c <= 122) || // a-z
    (c >= 48 && c <= 57) ||  // 0-9
    c === 95 || c === 45     // _ or -
  );
}

function isPseudoIdentChar(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45; // a-zA-Z-
}

function isBackslashEscaped(str, idx, min) {
  let slashes = 0;
  for (let k = idx - 1; k >= min && str[k] === '\\'; k--) slashes++;
  return (slashes & 1) === 1;
}

/**
 * Scan backwards from a closing delimiter at `end` (bounded below by `min`) to
 * its matching opening delimiter, respecting quoted strings and escapes.
 */
function findMatchingOpenBackwards(str, end, min, openCh, closeCh) {
  let depth = 1;
  let j = end - 1;
  while (j >= min) {
    const ch = str[j];
    if ((ch === '"' || ch === "'") && !isBackslashEscaped(str, j, min)) {
      const q = ch;
      j--;
      while (j >= min && !(str[j] === q && !isBackslashEscaped(str, j, min))) j--;
      if (j < min) return -1;
      j--;
      continue;
    }
    if (ch === closeCh && !isBackslashEscaped(str, j, min)) {
      depth++;
    } else if (ch === openCh && !isBackslashEscaped(str, j, min)) {
      depth--;
      if (depth === 0) return j;
    }
    j--;
  }
  return -1;
}

/**
 * Start index of the trailing compound selector that `::slotted()` hangs off —
 * the slot's own selector. Scans strictly backwards from `at` (bounded below by
 * `min`) in O(compound.length) time with zero backtracking so long identifiers
 * earlier in the stylesheet never trigger regex backtracking. Consumes whole
 * tokens: `.btn-slot` is eaten as one class, never sliced into `.btn-` + `slot`,
 * and functional pseudos like `slot:not([name])` are consumed intact.
 */
function trailingSlotCompoundStart(css, min, at) {
  let pos = at;
  while (pos > min) {
    const ch = css[pos - 1];
    if (ch === ']') {
      const open = findMatchingOpenBackwards(css, pos - 1, min, '[', ']');
      if (open === -1) break;
      pos = open;
      continue;
    }
    if (ch === ')') {
      const open = findMatchingOpenBackwards(css, pos - 1, min, '(', ')');
      if (open === -1) break;
      let k = open;
      while (k > min && isPseudoIdentChar(css[k - 1])) k--;
      if (k === open || k <= min || css[k - 1] !== ':') break;
      if (k - 2 >= min && css[k - 2] === ':') break;
      pos = k - 1;
      continue;
    }
    if (isIdentChar(ch)) {
      let k = pos;
      let allPseudo = true;
      while (k > min && isIdentChar(css[k - 1])) {
        if (allPseudo && !isPseudoIdentChar(css[k - 1])) allPseudo = false;
        k--;
      }
      if (k > min && (css[k - 1] === '.' || css[k - 1] === '#')) {
        pos = k - 1;
      } else if (k > min && allPseudo && css[k - 1] === ':' && !(k - 2 >= min && css[k - 2] === ':')) {
        pos = k - 1;
      } else {
        pos = k;
      }
      continue;
    }
    break;
  }
  return pos;
}

/** `[name="x"]` / `[name=x]` inside a slot compound. */
const SLOT_NAME_RE = /\[name=(['"]?)([^'"\]]+)\1\]/;

/**
 * Rewrite every `::slotted(...)` to its flattened light-DOM form.
 */
function rewriteSlotted(css) {
  const TOKEN = '::slotted(';
  let out = '';
  let i = 0; // start of the run not yet copied to `out`
  let at = 0; // scan cursor

  while (at < css.length) {
    if (css[at] === '/' && css[at + 1] === '*') {
      const end = css.indexOf('*/', at + 2);
      at = end === -1 ? css.length : end + 2;
      continue;
    }
    if (css[at] === '"' || css[at] === "'") {
      at = skipCssString(css, at);
      continue;
    }
    if (!css.startsWith(TOKEN, at)) {
      at++;
      continue;
    }

    const parenEnd = findMatchingParen(css, at + TOKEN.length);
    if (parenEnd === -1) break;

    const sel = css.slice(at + TOKEN.length, parenEnd).trim();
    const compoundStart = trailingSlotCompoundStart(css, i, at);
    const compound = css.slice(compoundStart, at);

    const named = compound.match(SLOT_NAME_RE);
    let replacement;
    if (named) {
      const slotName = named[2];
      replacement = !sel || sel === '*' ? `[slot="${slotName}"]` : `${sel}[slot="${slotName}"]`;
    } else {
      replacement = sel || '*';
    }

    out += css.slice(i, compoundStart) + replacement;
    i = parenEnd + 1;
    at = i;
  }

  return out + css.slice(i);
}

/**
 * Rewrite bare custom-element tag selectors matching `${prefix}-*` inside a
 * selector string into class selectors `.${prefix}-*` (never rewriting inside
 * `[...]`, strings, or already-prefixed `.` / `#` / `:` tokens).
 */
function rewriteChildCustomTags(sel, prefix) {
  if (!prefix) return sel;
  const tagRe = new RegExp(`(?<![.#:\\w-])(${escapeRegExp(prefix)}-[a-z0-9-]+)(?![\\w-])`, 'g');
  let out = '';
  let bracket = 0;
  let quote = null;
  let segmentStart = 0;

  const flush = (end) => {
    if (end > segmentStart) {
      out += sel.slice(segmentStart, end).replace(tagRe, '.$1');
    }
  };

  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) {
        quote = null;
        out += sel.slice(segmentStart, i + 1);
        segmentStart = i + 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (bracket === 0) flush(i);
      else out += sel.slice(segmentStart, i);
      quote = ch;
      segmentStart = i;
      continue;
    }
    if (ch === '[') {
      if (bracket === 0) {
        flush(i);
        segmentStart = i;
      }
      bracket++;
    } else if (ch === ']' && bracket > 0) {
      bracket--;
      if (bracket === 0) {
        out += sel.slice(segmentStart, i + 1);
        segmentStart = i + 1;
      }
    }
  }
  if (bracket === 0 && !quote) flush(sel.length);
  else out += sel.slice(segmentStart);
  return out;
}

/**
 * Prefix every style-rule selector in `css` with `.tag `, leaving selectors that
 * are already scoped, nested CSS rules, at-rule preludes, and @keyframes steps
 * untouched. Skips comments and CSS strings so braces inside `content: "{"` or
 * SVG data URIs cannot corrupt rule boundaries.
 */
function scopeSelectors(css, tag, prefix) {
  // Matches a selector already anchored on the component class, either at the
  // start (`.arc-button`) or after `:host-context(...)` (`[data-theme] .arc-button`).
  const scopedRe = new RegExp('(?:^|[\\s>+~])\\.' + escapeRegExp(tag) + '(?![\\w-])');

  let out = '';
  let buf = '';
  // Stack of enclosing at-rule names (null = a plain style-rule block).
  const context = [];

  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      const stop = end === -1 ? css.length : end + 2;
      buf += css.slice(i, stop);
      i = stop - 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const stop = skipCssString(css, i);
      buf += css.slice(i, stop);
      i = stop - 1;
      continue;
    }
    if (ch === ';' && !context.includes(null)) {
      // Flush statement at-rules (`@layer base, comp;`, `@import ...;`) so
      // they never merge into the prelude of the style rule that follows.
      out += buf + ';';
      buf = '';
    } else if (ch === '{') {
      const prelude = buf;
      const trimmed = stripLead(prelude).trim();
      if (trimmed.startsWith('@')) {
        const name = trimmed.slice(1).split(/[\s(]/)[0].toLowerCase();
        context.push(name);
        out += prelude + '{';
      } else {
        const parent = context[context.length - 1];
        // Skip scoping inside @keyframes OR anywhere inside an already-scoped
        // style rule (CSS Nesting, including `.card { @media (...) { .x {} } }`).
        const skipScope =
          parent === 'keyframes' ||
          parent === '-webkit-keyframes' ||
          context.includes(null);
        out += (skipScope ? prelude : scopeSelectorList(prelude, tag, scopedRe, prefix)) + '{';
        context.push(null);
      }
      buf = '';
    } else if (ch === '}') {
      out += buf + '}';
      buf = '';
      context.pop();
    } else {
      buf += ch;
    }
  }
  return out + buf;
}

/** Scope each comma-separated selector in a rule's prelude. */
function scopeSelectorList(prelude, tag, scopedRe, prefix) {
  return splitTopLevel(prelude, ',')
    .map((part) => {
      const lead = part.match(LEAD_RE)[0];
      let sel = part.slice(lead.length);
      const trail = sel.match(/\s*$/)[0];
      sel = sel.slice(0, sel.length - trail.length);
      if (!sel || sel.startsWith('@')) return part;
      const rewritten = rewriteChildCustomTags(sel, prefix);
      if (scopedRe.test(rewritten)) return `${lead}${rewritten}${trail}`;
      return `${lead}.${tag} ${rewritten}${trail}`;
    })
    .join(',');
}

/**
 * Namespace `@keyframes` names declared in this stylesheet by `${tag}-` and
 * rewrite matching `animation` / `animation-name` references so bundled CSS
 * cannot suffer cross-component `@keyframes spin` collisions.
 */
function namespaceKeyframes(css, tag) {
  const names = new Set();
  const kfRe = /@(?:-webkit-)?keyframes\s+([A-Za-z_-][\w-]*)/g;
  let m;
  while ((m = kfRe.exec(css)) !== null) {
    if (!m[1].startsWith(`${tag}-`)) names.add(m[1]);
  }
  if (names.size === 0) return css;

  let out = css.replace(
    /(@(?:-webkit-)?keyframes\s+)([A-Za-z_-][\w-]*)/g,
    (whole, pre, name) => (names.has(name) ? `${pre}${tag}-${name}` : whole)
  );

  out = out.replace(
    /((?:animation|animation-name)\s*:)([^;{}]*)/g,
    (_whole, prop, val) => {
      let nextVal = val;
      for (const name of names) {
        const tokenRe = new RegExp(`(?<![\\w-])${escapeRegExp(name)}(?![\\w-])`, 'g');
        nextVal = nextVal.replace(tokenRe, `${tag}-${name}`);
      }
      return prop + nextVal;
    }
  );
  return out;
}

/** Split on a delimiter, ignoring delimiters inside (), [], quotes, or comments. */
function splitTopLevel(str, delim) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < str.length) {
        cur += str[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && str[i + 1] === '*') {
      const end = str.indexOf('*/', i + 2);
      const stop = end === -1 ? str.length : end + 2;
      cur += str.slice(i, stop);
      i = stop - 1;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    if (ch === delim && depth === 0) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}
