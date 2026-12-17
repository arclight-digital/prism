/**
 * Writes each wrapper package's `exports` map from the file tree prism just
 * generated — prism decided that tree, so a second program re-inferring it
 * would only re-derive facts known at the point they were decided.
 *
 * Every component gets its own subpath (`@arclux/arc-ui-react/Button`), so a
 * consumer that can't tree-shake a large barrel imports one component without
 * the rest. Deliberately no `"./*"` wildcard: it publishes every internal file
 * as unversioned API and is exempt from the existence check below.
 *
 * Angular is absent on purpose: ng-packagr owns the published package.json for
 * an Angular library and copies a source `exports` map verbatim into dist,
 * where it ships broken — so prism refuses the configuration (see config.js).
 */

import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { createRequire } from 'node:module';

/**
 * What each package's build emits, and therefore what its subpaths point at.
 *
 *   dist        — tsc/vite output: a .d.ts beside a .js per module
 *   dist-vue    — vite preserveModules (X.vue.js) + vue-tsc (X.vue.d.ts)
 *   dist-svelte — svelte-package: the shipped .svelte plus svelte2tsx
 *                 declarations, under the `svelte` condition its tooling
 *                 resolves
 *   dist-solid  — compiled fallback and declarations, plus a `solid` condition
 *                 pointing at the source .tsx so Solid's own compiler — which
 *                 owns reactivity — processes the JSX rather than a prebuilt
 *                 copy of it
 *   src         — no build step; the source is what ships
 */
const MODES = {
  dist: (rel, base) => ({ types: `./dist/${base}.d.ts`, default: `./dist/${base}.js` }),
  'dist-solid': (rel, base, srcPrefix) => ({
    types: `./dist/${base}.d.ts`,
    solid: `${srcPrefix}${rel}`,
    default: `./dist/${base}.js`,
  }),
  'dist-svelte': (rel, base) => (rel.endsWith('.svelte')
    ? {
        types: `./dist/${base}.svelte.d.ts`,
        svelte: `./dist/${base}.svelte`,
        default: `./dist/${base}.svelte`,
      }
    : { types: `./dist/${base}.d.ts`, svelte: `./dist/${base}.js`, default: `./dist/${base}.js` }),
  'dist-vue': (rel, base) => (rel.endsWith('.vue')
    ? { types: `./dist/${base}.vue.d.ts`, default: `./dist/${base}.vue.js` }
    : { types: `./dist/${base}.d.ts`, default: `./dist/${base}.js` }),
  src: (rel, _base, srcPrefix) => ({ types: `${srcPrefix}${rel}`, default: `${srcPrefix}${rel}` }),
};

/** The default build mode and file extension per framework. */
const FRAMEWORKS = {
  react: { ext: '.ts', mode: 'dist' },
  preact: { ext: '.tsx', mode: 'dist' },
  solid: { ext: '.tsx', mode: 'dist-solid' },
  svelte: { ext: '.svelte', mode: 'dist-svelte' },
  vue: { ext: '.vue', mode: 'dist-vue' },
};

/** Frameworks an exports map can be written for. */
export const EXPORTABLE = Object.keys(FRAMEWORKS);
/** Modes `config.<framework>.exportsMode` may name. */
export const EXPORT_MODES = Object.keys(MODES);

const SOURCE_EXT = /\.(tsx|ts|svelte|vue)$/;

/** One subpath's target, in whichever shape the package's build produces. */
function entry(mode, rel, srcPrefix) {
  return MODES[mode](rel, rel.replace(SOURCE_EXT, ''), srcPrefix);
}

/**
 * Decide whether an existing subpath in `package.json#exports` looks like one
 * prism manages (root `.` or a configured tier `./tier` pointing at Prism's
 * barrel target, or a PascalCase component subpath `./Button` whose target sits
 * under a configured tier directory). User-owned entries — `./package.json`,
 * `./styles.css`, custom `./ThemeProvider`, or a custom `.` when `barrels: false`
 * — are preserved verbatim across regenerations.
 */
function isPrismManagedSubpath(subpath, target, tiers, srcPrefix, hasBarrels) {
  const def = target && typeof target === 'object' ? target.default : null;
  if (subpath === '.') {
    if (hasBarrels) return true;
    return typeof def === 'string' && (def === './dist/index.js' || def === `${srcPrefix}index.ts`);
  }
  for (const tier of tiers) {
    if (subpath === `./${tier}`) {
      if (hasBarrels) return true;
      return typeof def === 'string' && (def === `./dist/${tier}/index.js` || def === `${srcPrefix}${tier}/index.ts`);
    }
  }
  if (/^\.\/[A-Z][A-Za-z0-9]*$/.test(subpath) && typeof def === 'string') {
    const inTier = tiers.some(
      (t) => def.startsWith(`./dist/${t}/`) || def.startsWith(`${srcPrefix}${t}/`)
    );
    if (inTier && /\.(js|ts|tsx|svelte|vue)$/.test(def)) return true;
  }
  return false;
}

/**
 * Check whether the underlying web-components package marks its registration
 * modules as side-effectful. When `wcPackage` owns its own `sideEffects` (not
 * `false` and not `[]`), bundlers retain `@scope/wc/<component>` registration
 * imports even when a wrapper package sets `"sideEffects": false` to enable
 * full barrel tree-shaking.
 */
function wcPackageOwnsSideEffects(wcPackage, config, pkgJsonPath, root) {
  if (!wcPackage) return false;

  const inspect = (candidatePath) => {
    if (!existsSync(candidatePath)) return null;
    try {
      const pkg = JSON.parse(readFileSync(candidatePath, 'utf-8'));
      if (pkg?.name !== wcPackage) return null;
      return pkg.sideEffects !== false && !(Array.isArray(pkg.sideEffects) && pkg.sideEffects.length === 0);
    } catch {
      return null;
    }
  };

  // 1. Walk up from `config.components` inside the monorepo.
  if (config?.components) {
    let dir = resolve(root, config.components);
    const rootAbs = resolve(root);
    while (dir && (dir === rootAbs || dir.startsWith(`${rootAbs}/`) || dir.startsWith(`${rootAbs}\\`))) {
      const found = inspect(join(dir, 'package.json'));
      if (found !== null) return found;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  // 2. Fallback: resolve `wcPackage/package.json` from the wrapper package.
  try {
    const resolved = createRequire(pkgJsonPath).resolve(`${wcPackage}/package.json`);
    const found = inspect(resolved);
    if (found !== null) return found;
  } catch { /* wcPackage not installed / unresolvable here */ }

  return false;
}

/**
 * Build one package's exports map from the generated tree.
 *
 * @param {string} framework
 * @param {object} section - that framework's config section
 * @param {object} config - the normalized config, for `tiers`
 * @param {string} root - project root
 * @returns {{ path: string, written: boolean, subpaths: number, missing: string[],
 *   collisions: string[], sideEffectsFalse: boolean }}
 */
export function generateExportsMap(framework, section, config, root) {
  const spec = FRAMEWORKS[framework];
  const mode = section.exportsMode ?? spec.mode;
  const pkgJsonPath = join(root, section.packageJson);
  const pkgDir = dirname(pkgJsonPath);
  const srcDir = join(root, section.outDir);

  const relSrc = relative(pkgDir, srcDir).replace(/\\/g, '/').replace(/^\.\//, '');
  if (relSrc === '..' || relSrc.startsWith('../')) {
    throw new Error(
      `prism: ${framework}.outDir (${section.outDir}) must sit inside the package directory of ${section.packageJson}`
    );
  }
  const srcPrefix = relSrc ? `./${relSrc}/` : './';
  const hasBarrels = section.barrels !== false;

  const exports = {};
  if (hasBarrels || existsSync(join(srcDir, 'index.ts'))) {
    exports['.'] = entry(mode, 'index.ts', srcPrefix);
  }

  // Subpaths are named after the component, not its tier, so two components
  // sharing a name in different tiers want the same one — reported rather than
  // letting whichever tier scans last win silently.
  const collisions = [];

  for (const tier of config.tiers) {
    const tierDir = join(srcDir, tier);
    if (!existsSync(tierDir)) continue;
    if (hasBarrels || existsSync(join(tierDir, 'index.ts'))) {
      exports[`./${tier}`] = entry(mode, `${tier}/index.ts`, srcPrefix);
    }
    // Sorted, so a package.json diff shows what changed rather than what the
    // filesystem happened to hand back in what order.
    for (const file of readdirSync(tierDir).sort()) {
      if (file.startsWith('index.')) continue;
      if (!file.endsWith(spec.ext)) continue;
      const subpath = `./${file.replace(SOURCE_EXT, '')}`;
      if (subpath in exports) {
        collisions.push(`${subpath} (${tier}/${file})`);
        continue;
      }
      exports[subpath] = entry(mode, `${tier}/${file}`, srcPrefix);
    }
  }

  // Only source targets are checked — a dist target names a file that doesn't
  // exist until the package is built, and asserting it here would mean a clean
  // checkout could never generate.
  const missing = [];
  for (const [subpath, target] of Object.entries(exports)) {
    for (const t of Object.values(target)) {
      if (typeof t !== 'string' || t.startsWith('./dist/') || !t.startsWith(srcPrefix)) continue;
      if (!existsSync(join(pkgDir, t))) missing.push(`${subpath} → ${t}`);
    }
  }

  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'));

  // Preserve custom user-authored entries (e.g. `./package.json`, `./styles.css`,
  // `./ThemeProvider`) while still letting prism drop removed components cleanly.
  if (pkgJson.exports && typeof pkgJson.exports === 'object' && !Array.isArray(pkgJson.exports)) {
    for (const [subpath, target] of Object.entries(pkgJson.exports)) {
      if (subpath in exports) continue;
      if (isPrismManagedSubpath(subpath, target, config.tiers, srcPrefix, hasBarrels)) continue;
      exports[subpath] = target;
    }
  }

  pkgJson.exports = exports;
  if (mode !== 'src' && '.' in exports && !pkgJson.main && !pkgJson.module && !pkgJson.types
      || (mode !== 'src' && '.' in exports && isPrismManagedSubpath('.', exports['.'], config.tiers, srcPrefix, hasBarrels))) {
    pkgJson.main = 'dist/index.js';
    pkgJson.module = 'dist/index.js';
    pkgJson.types = 'dist/index.d.ts';
  }
  // Two spaces and a trailing newline, matching npm itself, so regeneration
  // never reformats the parts of the manifest prism doesn't own.
  writeFileSync(pkgJsonPath, `${JSON.stringify(pkgJson, null, 2)}\n`);

  const wcOwnsSideEffects = pkgJson.sideEffects === false
    && wcPackageOwnsSideEffects(section.wcPackage, config, pkgJsonPath, root);

  return {
    path: pkgJsonPath,
    written: true,
    subpaths: Object.keys(exports).length,
    missing,
    collisions,
    sideEffectsFalse: pkgJson.sideEffects === false && !wcOwnsSideEffects,
  };
}
