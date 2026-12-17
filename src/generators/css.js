/**
 * Generates standalone CSS files from ComponentMeta.
 * Per-component files + a bundled <prefix>-ui.css (+ optional base.css).
 * Interactive components are skipped entirely.
 */

import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { HEADER_CSS as HEADER, claimOutput, removeGenerated } from './header.js';
import { shadowToLight } from '../css-transform.js';

/** Strip `<prefix>-` from a tag safely without dynamic RegExp pitfalls. */
function tagBase(tag, prefix) {
  const lead = `${prefix}-`;
  return tag.startsWith(lead) ? tag.slice(lead.length) : tag;
}

/**
 * Extract token, layer, and theme rules (`@layer ...;` statements, `:root`,
 * `html`, `[data-theme=…]`, `[data-density=…]`, theme/surface classes setting
 * `--*` custom properties or `color-scheme`, and `@layer` / `@media` /
 * `@supports` blocks containing them) from `baseCSS` with balanced braces so
 * light/auto/density/fixed themes and progressive enhancements all survive into
 * the standalone bundle while unrelated page resets (`body { margin: 0; }`) are
 * left out.
 */
function extractBaseTokensAndThemes(css) {
  const blocks = [];
  let i = 0;

  const isThemeOrTokenPrelude = (cleanPrelude) => {
    if (!cleanPrelude) return false;
    if (/^@media\b[\s\S]*prefers-color-scheme/i.test(cleanPrelude)) return true;
    return cleanPrelude.split(',').some((sel) => {
      const s = sel.trim();
      return /^(?::root|html)(?![\w-])/i.test(s) || /^\[data-(?:theme|density|mode|contrast)/i.test(s);
    });
  };

  const definesTokensOrColorScheme = (body) => {
    const clean = body.replace(/\/\*[\s\S]*?\*\//g, '');
    return /(?:^|[;{\s])--[A-Za-z0-9_-]+\s*:/.test(clean) || /(?:^|[;{\s])color-scheme\s*:/.test(clean);
  };

  while (i < css.length) {
    // Skip leading whitespace and comments before next rule
    while (i < css.length) {
      if (/\s/.test(css[i])) { i++; continue; }
      if (css[i] === '/' && css[i + 1] === '*') {
        const end = css.indexOf('*/', i + 2);
        i = end === -1 ? css.length : end + 2;
        continue;
      }
      break;
    }
    if (i >= css.length) break;

    const start = i;
    let preludeEnd = -1;
    let semiEnd = -1;
    while (i < css.length) {
      const ch = css[i];
      if (ch === '/' && css[i + 1] === '*') {
        const end = css.indexOf('*/', i + 2);
        i = end === -1 ? css.length : end + 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const q = ch;
        i++;
        while (i < css.length && css[i] !== q) { if (css[i] === '\\') i++; i++; }
        i++;
        continue;
      }
      if (ch === ';') { semiEnd = i; i++; break; }
      if (ch === '{') { preludeEnd = i; i++; break; }
      i++;
    }
    if (semiEnd !== -1) {
      const stmt = css.slice(start, semiEnd + 1).trim();
      const cleanStmt = stmt.replace(/\/\*[\s\S]*?\*\//g, '').trim();
      if (/^@layer\b/i.test(cleanStmt)) blocks.push(stmt);
      continue;
    }
    if (preludeEnd === -1) continue;

    // Balance to matching closing brace
    let depth = 1;
    while (i < css.length && depth > 0) {
      const ch = css[i];
      if (ch === '/' && css[i + 1] === '*') {
        const end = css.indexOf('*/', i + 2);
        i = end === -1 ? css.length : end + 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const q = ch;
        i++;
        while (i < css.length && css[i] !== q) { if (css[i] === '\\') i++; i++; }
        i++;
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      i++;
    }

    const prelude = css.slice(start, preludeEnd);
    const cleanPrelude = prelude.replace(/\/\*[\s\S]*?\*\//g, '').trim();
    const fullBlock = css.slice(start, i).trim();
    const inner = css.slice(preludeEnd + 1, i - 1);

    if (/^@media\b[\s\S]*prefers-color-scheme/i.test(cleanPrelude)) {
      blocks.push(fullBlock);
    } else if (/^@(?:layer|media|supports)\b/i.test(cleanPrelude)) {
      const innerExtracted = extractBaseTokensAndThemes(inner);
      if (innerExtracted) blocks.push(`${prelude.trim()} {\n${innerExtracted}\n}`);
    } else if (isThemeOrTokenPrelude(cleanPrelude) || definesTokensOrColorScheme(inner)) {
      blocks.push(fullBlock);
    }
  }

  return blocks.join('\n\n');
}

/**
 * Generate a per-component CSS file.
 * @param {import('../parser.js').ComponentMeta} meta
 * @param {object} config - css config section
 * @param {string} root - project root
 * @param {{ prune?: boolean }} [opts] - actually delete stale output (default: report only)
 * @returns {{ results: Array<{ path: string, written: boolean, priorVersion?: string|null }>, skipped: boolean, stale: string[], removed: string[] }}
 */
export function generateCSS(meta, config, root, { prune = false } = {}) {
  const outDir = join(root, config.outDir);
  const prefix = config.prefix;
  const fileName = `${tagBase(meta.tag, prefix)}.css`;
  const outPath = join(outDir, fileName);

  // Interactive components get no CSS. The bundle already drops them, so a
  // per-component file left over from when this component was static would be
  // the only place those styles still ship.
  if (meta.interactivity === 'interactive') {
    const p = removeGenerated(outPath, { apply: prune });
    return {
      results: [],
      skipped: true,
      stale: p.stale ? [p.path] : [],
      removed: p.removed ? [p.path] : [],
    };
  }

  // Safety: never overwrite files without our header, and report downgrades.
  const claim = claimOutput(outPath);
  if (!claim.ours) {
    return { results: [{ path: outPath, written: false }], skipped: false, stale: [], removed: [] };
  }

  mkdirSync(outDir, { recursive: true });

  // Prefer runtimeStyles (assembled `Ctor.elementStyles`, imported shared
  // style modules and superclass styles included), matching html.js.
  const componentCSS = shadowToLight(meta.runtimeStyles ?? meta.css, meta.tag, {
    prefix,
    namespaceKeyframes: true,
  });

  const lines = [
    HEADER,
    '',
    `/* ${meta.tag} */`,
    componentCSS.trim(),
    '',
  ];

  writeFileSync(outPath, lines.join('\n'));
  return {
    results: [{ path: outPath, written: true, priorVersion: claim.priorVersion }],
    skipped: false,
    stale: [],
    removed: [],
  };
}

/**
 * Generate the bundled <prefix>-ui.css from all component metas (plus
 * standalone baseCSS when present so HTML examples referencing it resolve).
 * Interactive components are excluded from the bundle.
 * @param {import('../parser.js').ComponentMeta[]} metas - all parsed components
 * @param {object} config - css config section
 * @param {string} root - project root
 * @returns {Array<{ path: string, written: boolean, priorVersion?: string|null }>}
 */
export function generateCSSBundle(metas, config, root) {
  const outDir = join(root, config.outDir);
  mkdirSync(outDir, { recursive: true });

  // Filter out interactive components (static + hybrid get CSS) and sort by tag
  // so bundle output is deterministic across filesystems.
  const staticMetas = metas
    .filter((m) => m.interactivity !== 'interactive')
    .sort((a, b) => a.tag.localeCompare(b.tag));

  const prefix = config.prefix;
  const tokensPath = join(outDir, `${prefix}-ui.css`);
  const results = [];

  let tokenBlock = '';
  let rawBaseCSS = null;
  const baseCSSPath = config.baseCSS ? join(root, config.baseCSS) : null;
  if (baseCSSPath && existsSync(baseCSSPath)) {
    rawBaseCSS = readFileSync(baseCSSPath, 'utf-8');
    const extracted = extractBaseTokensAndThemes(rawBaseCSS);
    if (extracted) tokenBlock = `${extracted}\n`;
  }

  // Emit standalone baseCSS (e.g. `base.css` / `tokens.css`) alongside the
  // component CSS files when configured, since external HTML examples reference
  // `<component>.css + <baseName>`.
  if (rawBaseCSS !== null && config.emitBaseCSS !== false) {
    const baseOutPath = join(outDir, basename(baseCSSPath));
    if (baseOutPath !== tokensPath) {
      const baseClaim = claimOutput(baseOutPath);
      if (baseClaim.ours) {
        writeFileSync(baseOutPath, `${HEADER}\n\n${rawBaseCSS.trim()}\n`);
        results.push({ path: baseOutPath, written: true, priorVersion: baseClaim.priorVersion });
      } else {
        results.push({ path: baseOutPath, written: false });
      }
    }
  }

  const bundleClaim = claimOutput(tokensPath);
  if (!bundleClaim.ours) {
    results.push({ path: tokensPath, written: false });
    return results;
  }

  const bundleLines = [
    HEADER,
    '',
    '/* Design Tokens */',
    tokenBlock,
  ];

  for (const meta of staticMetas) {
    const componentCSS = shadowToLight(meta.runtimeStyles ?? meta.css, meta.tag, {
      prefix,
      namespaceKeyframes: true,
    });
    bundleLines.push(`/* ${meta.tag} */`);
    bundleLines.push(componentCSS.trim());
    bundleLines.push('');
  }

  writeFileSync(tokensPath, bundleLines.join('\n'));
  results.push({ path: tokensPath, written: true, priorVersion: bundleClaim.priorVersion });
  return results;
}
