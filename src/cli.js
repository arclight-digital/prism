#!/usr/bin/env node
/**
 * @arclux/prism CLI
 * Auto-generate React wrappers and HTML/CSS from Lit web components.
 *
 * Usage:
 *   prism                          # Generate all (reports stale output)
 *   prism --prune                  # Generate all, delete stale output
 *   prism --strict                 # Exit 1 if anything was reported
 *   prism --report-json out.json   # Write findings as JSON
 *   prism --watch                  # Watch mode
 *   prism --config ./my.config.js  # Custom config
 *   prism path/to/component.js     # Single component
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve, relative, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseComponent } from './parser.js';
import { normalizeConfig, isIgnored, discoverComponents as _discoverComponents } from './config.js';
import { generateReact } from './generators/react.js';
import { generateVue } from './generators/vue.js';
import { generateSvelte } from './generators/svelte.js';
import { generateAngular, generateAngularEntryPoints } from './generators/angular.js';
import { generateSolid } from './generators/solid.js';
import { generatePreact } from './generators/preact.js';
import { generateHTML } from './generators/html.js';
import { generateCSS, generateCSSBundle } from './generators/css.js';
import { sweepOrphans } from './generators/prune.js';
import { reservedCollisions, slotSnippetNames } from './generators/identifiers.js';
import {
  verifyWrapper, describeMissing, verifyRegistration, describeMissingRegister,
  verifyAccessor, describeMissingAccessor,
  verifyHandle, describeMissingHandle,
} from './verify.js';
import { registerImport } from './generators/imports.js';
import { VERSION } from './generators/header.js';
import { formBinding } from './generators/form-control.js';
import { scanForNewerOutput, downgradeFinding, describeDowngrade } from './preflight.js';
import { resolveRuntimeProps } from './runtime-props.js';
import { inheritFrom } from './inherit.js';
import { generateJSXTypes } from './generators/jsx-types.js';
import { generateExportsMap, EXPORTABLE } from './generators/exports-map.js';
import {
  outputSummary, misclassified, formatBytes, strictFailures, groupDiagnostics,
  partitionAcknowledged,
} from './report.js';
import {
  updateWCBarrel,
  updateReactTierBarrel,
  updateReactRootBarrel,
  updateWCRootBarrel,
  updateVueTierBarrel,
  updateVueRootBarrel,
  updateSvelteTierBarrel,
  updateSvelteRootBarrel,
  updateAngularTierBarrel,
  updateAngularRootBarrel,
  updateSolidTierBarrel,
  updateSolidRootBarrel,
  updatePreactTierBarrel,
  updatePreactRootBarrel,
  pruneBarrels,
} from './generators/barrel.js';

// ── Parse CLI args ──────────────────────────────────────────
const args = process.argv.slice(2);
let watchMode = false;
let configPath = null;
let singleFile = null;
// Stale output is reported but kept unless --prune is passed: prism can no
// longer regenerate these files, so deleting them is irreversible outside
// version control — too destructive to be implicit.
let prune = false;
// Turn everything prism reports into an exit code — the only signal a caller
// that pipes stdout and ignores it on success can observe.
let strict = false;
// Machine-readable findings. The human block is prose that changes between
// releases; this is the contract that doesn't move.
let reportJsonPath = null;

// What the component classes themselves said, when `config.runtime` is on:
// file path → the classes that module exports. Resolved once before parsing —
// the parser is synchronous and importing is not.
let runtimeProps = new Map();

// Diagnostics collected from every parse this run. Passing a collector to
// parseComponent suppresses its own console output, so these print once, here,
// grouped, instead of interleaved through hundreds of per-component lines.
const diagnostics = [];

// Paths the pre-flight already reported as written by a newer prism — the
// per-file check reads the same stamp, so without this each downgraded file
// would be reported twice.
const reportedDowngrades = new Set();

const USAGE = `Usage:
  prism                          Generate all (reports stale output)
  prism --prune                  Generate all, delete stale output
  prism --strict                 Exit 1 if anything was reported
  prism --report-json <file>     Write findings as JSON
  prism --watch                  Watch mode
  prism --config <file>          Custom config file
  prism <path/to/component.js>   Single component
  prism --version                Print prism version
  prism --help                   Show this help`;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--help' || arg === '-h') {
    console.log(USAGE);
    process.exit(0);
  } else if (arg === '--version' || arg === '-v') {
    console.log(VERSION);
    process.exit(0);
  } else if (arg === '--watch' || arg === '-w') {
    watchMode = true;
  } else if (arg === '--prune') {
    prune = true;
  } else if (arg === '--strict') {
    strict = true;
  } else if (arg === '--report-json') {
    if (i + 1 >= args.length || args[i + 1].startsWith('-')) {
      console.error('Error: --report-json requires a file path');
      process.exit(1);
    }
    reportJsonPath = args[++i];
  } else if (arg === '--config' || arg === '-c') {
    if (i + 1 >= args.length || args[i + 1].startsWith('-')) {
      console.error(`Error: ${arg} requires a config file path`);
      process.exit(1);
    }
    configPath = args[++i];
  } else if (arg.startsWith('-')) {
    console.error(`Error: unknown option "${arg}"\n\n${USAGE}`);
    process.exit(1);
  } else if (arg) {
    singleFile = arg;
  }
}

/** Report stale/removed paths from a generator result. */
function reportStale(paths, removedPaths) {
  for (const p of paths) {
    const done = removedPaths.includes(p);
    console.log(`  ${done ? 'pruned' : 'stale'}: ${relative(root, p)}${done ? '' : ' (run with --prune to remove)'}`);
  }
}

// ── Load config ─────────────────────────────────────────────
const root = process.cwd();

async function loadConfig() {
  const searchPaths = configPath
    ? [resolve(root, configPath)]
    : [
        join(root, 'prism.config.js'),
      ];

  for (const p of searchPaths) {
    // Distinguish "no config here" from "config exists but is broken": only the
    // former should fall through to the next path. A syntax error or throwing
    // import must surface its real cause instead of the generic not-found below.
    if (!existsSync(p)) continue;
    try {
      const mod = await import(pathToFileURL(p).href);
      return mod.default;
    } catch (err) {
      console.error(`Error: failed to load config at ${p}:\n  ${err.message}`);
      process.exit(1);
    }
  }

  console.error('Error: No prism.config.js found');
  process.exit(1);
}

// ── Discover component files ────────────────────────────────
function discoverComponents(config) {
  return _discoverComponents(config, root);
}

/**
 * Parse one file, and fold in whatever it inherits from the component it
 * extends.
 *
 * The ancestor is parsed on demand and cached, rather than the whole run being
 * restructured into parse-everything-then-generate. There are few ancestors, a
 * parse is cheap, and a subclass is generated correctly whether or not its base
 * class happened to come first in the file list.
 *
 * `seen` breaks a chain that would otherwise recurse: JavaScript cannot express
 * a prototype cycle, but a stale runtime record could still name one.
 */
const parsedCache = new Map();
function parseWithAncestry(filePath, config, sink, { isAncestor = false, seen = new Set() } = {}) {
  const cached = parsedCache.get(filePath);
  if (cached) {
    // When a subclass sorts alphabetically before its base class, the base was
    // first parsed as an ancestor with diagnostics deferred in `cached.diags`.
    // Emit those diagnostics once when the base is later processed directly.
    if (!isAncestor && !cached.emitted) {
      cached.emitted = true;
      sink.push(...cached.diags);
    }
    return cached.meta;
  }

  const ownDiags = [];
  const runtime = runtimeProps.get(filePath);
  const meta = parseComponent(
    readFileSync(filePath, 'utf-8'), filePath, config.prefix, config.interactivity, ownDiags,
    { propsFrom: config.propsFrom, formAssociated: config.formAssociated, runtime }
  );
  if (!meta) {
    if (!isAncestor) sink.push(...ownDiags);
    return null;
  }

  const from = runtime?.classes?.get(meta.className)?.inheritsFrom;
  if (from && !seen.has(filePath)) {
    seen.add(filePath);
    const ancestor = parseWithAncestry(from.file, config, sink, { isAncestor: true, seen });
    if (ancestor) {
      const { inherited } = inheritFrom(meta, ancestor);
      if (inherited.length > 0) {
        console.log(`  inherits from ${ancestor.tag}: ${inherited.join(', ')}`);
      }
    }
  }

  const entry = { meta, diags: ownDiags, emitted: !isAncestor };
  parsedCache.set(filePath, entry);
  if (!isAncestor) sink.push(...ownDiags);
  return meta;
}

/** Record a per-file downgrade warning when overwriting output from a newer prism. */
function recordDowngrade(label, result, sink = diagnostics, tag = undefined) {
  if (!result?.written || !result.priorVersion || reportedDowngrades.has(result.path)) return;
  reportedDowngrades.add(result.path);
  sink.push({
    code: 'generator-downgrade',
    message:
      `${tag ? `${tag}: ` : ''}the ${label} output on disk was generated by prism ${result.priorVersion}, ` +
      `and this run has rewritten it with ${VERSION}. A downgrade does not fail — it reverts, so ` +
      'everything the newer generator emitted into this file is now gone. Check the diff before ' +
      `committing: install ${result.priorVersion} or later if the generator is what went backwards, ` +
      'or reset this file to its committed state if the output is what came forward.',
    file: result.path,
    ...(tag ? { tag } : {}),
    framework: label,
    priorVersion: result.priorVersion,
    version: VERSION,
  });
}

// ── Process a single component file ─────────────────────────
function processFile(filePath, config) {
  const meta = parseWithAncestry(filePath, config, diagnostics);

  if (!meta) {
    console.log(`  skip: ${relative(root, filePath)} (no component found)`);
    return null;
  }

  // Only frameworks actually being generated are checked — a React collision
  // isn't a finding for a project that doesn't emit React wrappers.
  const enabled = ['react', 'vue', 'svelte', 'angular', 'solid', 'preact'].filter((f) => config[f]);
  for (const { prop, frameworks } of reservedCollisions(meta.props, enabled)) {
    // The remedy is an alias, not a rename — the prop works everywhere else,
    // and a second name the component falls back to breaks nobody.
    const unaffected = enabled.filter((f) => !frameworks.includes(f));
    const stillWorks = unaffected.length > 0
      ? ` It still works in ${unaffected.join(', ')}, so prefer adding an alias prop the component falls back to over renaming.`
      : '';
    diagnostics.push({
      code: 'framework-reserved',
      message:
        `${meta.tag} prop "${prop}" is reserved by ${frameworks.join(', ')} — ` +
        'it is intercepted before the component sees it, so the prop silently ' +
        `does nothing there.${stillWorks} Prism cannot work around this in the wrapper.`,
      file: filePath,
      tag: meta.tag,
      prop,
      frameworks,
      unaffected,
    });
  }

  // Slot names the Svelte wrapper had to rename: `icon-left` is a legal slot
  // name but not a legal identifier, so the snippet prop is `iconLeft` and the
  // legacy `<x slot="icon-left">` form has no prop to route to — worth saying
  // out loud, since it fails silently.
  if (config.svelte && meta.slots.length > 0) {
    const propNames = new Set(meta.props.map((p) => p.name));
    for (const [slot, ident] of slotSnippetNames(meta.slots, meta.props)) {
      if (slot === ident) continue;
      // Two causes, and only the first has a fix worth making: a non-identifier
      // slot name can reasonably be renamed; a slot sharing its name with a
      // prop is usually a deliberate pairing, and renaming it would change the
      // public HTML API of six frameworks to satisfy one.
      const collides = propNames.has(slot);
      diagnostics.push(collides ? {
        code: 'slot-name-collides-with-prop',
        message:
          `${meta.tag} slot "${slot}" shares its name with a prop, so the Svelte wrapper exposes ` +
          `the snippet as \`${ident}\`. No action needed — the slot keeps its real name everywhere ` +
          `else; Svelte consumers write \`{#snippet ${ident}()}\`.`,
        file: filePath,
        tag: meta.tag,
        slot,
        prop: ident,
      } : {
        code: 'slot-name-not-identifier',
        message:
          `${meta.tag} slot "${slot}" is not a valid identifier, so the Svelte wrapper exposes it ` +
          `as \`${ident}\`. \`{#snippet ${ident}()}\` reaches it; \`slot="${slot}"\` on a child does ` +
          'not, because Svelte takes the prop name from the attribute verbatim. Rename the slot to ' +
          `"${ident}" on the component if both forms need to work.`,
        file: filePath,
        tag: meta.tag,
        slot,
        prop: ident,
      });
    }
  }

  // Wrappers that advertise `children` for an element with no default slot to
  // put them in. Reported rather than acted on: the only evidence is that no
  // `<slot>` was found in this file, and a default slot rendered by a base
  // class, mixin or helper looks exactly the same from here. The call belongs
  // to someone who can see the whole component; `@slot none` records it.
  if (
    !meta.hasDefaultSlot &&
    !meta.noDefaultSlot &&
    (meta.slotsInMarkup?.length ?? 0) === 0 &&
    enabled.length > 0
  ) {
    diagnostics.push({
      code: 'children-without-default-slot',
      message:
        `${meta.tag} has no default <slot> that prism could find, but its wrappers still accept ` +
        '`children` — content passed there lands unassigned in the light DOM and renders nothing. ' +
        'If the component really has no default slot, document `@slot none` and the wrappers will ' +
        'stop accepting children; if it inherits one, this is expected and needs nothing.',
      file: filePath,
      tag: meta.tag,
    });
  }

  // A form-associated element whose wrapper cannot take a ControlValueAccessor
  // — a failure that is otherwise silent: the binding compiles and does
  // nothing. Angular-gated, like the reserved-name check above, and computed by
  // the same function the generator uses so report and output can't disagree.
  if (config.angular) {
    const form = formBinding(meta, config.angular);
    if (form?.problem) {
      diagnostics.push({
        code: 'form-control-unbindable',
        message: form.problem,
        file: filePath,
        tag: meta.tag,
      });
    }
  }

  // `@slot none` next to a rendered `<slot>`. The markup wins — children are
  // kept — but one of the two is wrong and only the author knows which.
  if (meta.hasDefaultSlot && meta.noDefaultSlot) {
    diagnostics.push({
      code: 'slot-none-contradicted',
      message:
        `${meta.tag} documents \`@slot none\` but renders a default <slot>. The markup wins and the ` +
        'wrappers still accept children — either the tag is stale, or the slot is.',
      file: filePath,
      tag: meta.tag,
    });
  }

  // Read each wrapper back and check it still carries what the component
  // declares — the input-side checks can all pass while the output is wrong.
  const slotIdents = slotSnippetNames(meta.slots ?? [], meta.props);
  const verifyGenerated = (framework, result) => {
    if (!result?.written) return result;   // manual file — not ours to judge

    // The file just overwritten carried a *newer* version stamp than this
    // generator — a downgrade, which reverts rather than errors. This run is
    // the only one that can say so: the files now carry the older stamp, so the
    // next run has nothing left to notice.
    recordDowngrade(`${framework} wrapper`, result, diagnostics, meta.tag);

    const content = readFileSync(result.path, 'utf-8');
    const missing = verifyWrapper(framework, content, meta, slotIdents);
    if (missing.length > 0) {
      diagnostics.push({
        code: 'wrapper-missing-slot',
        message: describeMissing(framework, meta, missing),
        file: result.path,
        tag: meta.tag,
        framework,
        missing,
      });
    }

    const accessor = verifyAccessor(framework, content, formBinding(meta, config[framework]));
    if (accessor) {
      diagnostics.push({
        code: 'wrapper-missing-accessor',
        message: describeMissingAccessor(meta),
        file: result.path,
        tag: meta.tag,
        framework,
        marker: accessor,
      });
    }

    const handle = verifyHandle(framework, content, meta, config[framework]);
    if (handle) {
      diagnostics.push({
        code: 'wrapper-missing-handle',
        message: describeMissingHandle(framework, meta),
        file: result.path,
        tag: meta.tag,
        framework,
        marker: handle,
      });
    }

    // The framework key is the config section's name, so the register subpath
    // is derived from the same config the generator was handed.
    const marker = verifyRegistration(framework, content, meta, registerImport(meta, config[framework]));
    if (marker) {
      diagnostics.push({
        code: 'wrapper-missing-register',
        message: describeMissingRegister(framework, meta, marker),
        file: result.path,
        tag: meta.tag,
        framework,
        marker,
      });
    }
    return result;
  };

  const componentsDir = join(root, config.components);

  // React wrapper
  if (config.react) {
    const reactResult = verifyGenerated('react', generateReact(meta, config.react, root));
    if (reactResult.written) {
      console.log(`  react: ${relative(root, reactResult.path)}`);
    } else {
      console.log(`  react: ${relative(root, reactResult.path)} (skipped — manual file)`);
    }
  }

  // Vue wrapper
  if (config.vue) {
    const vueResult = verifyGenerated('vue', generateVue(meta, config.vue, root));
    if (vueResult.written) {
      console.log(`  vue:   ${relative(root, vueResult.path)}`);
    } else {
      console.log(`  vue:   ${relative(root, vueResult.path)} (skipped — manual file)`);
    }
  }

  // Svelte wrapper
  if (config.svelte) {
    const svelteResult = verifyGenerated('svelte', generateSvelte(meta, config.svelte, root));
    if (svelteResult.written) {
      console.log(`  svelte: ${relative(root, svelteResult.path)}`);
    } else {
      console.log(`  svelte: ${relative(root, svelteResult.path)} (skipped — manual file)`);
    }
  }

  // Angular wrapper
  if (config.angular) {
    const angularResult = verifyGenerated('angular', generateAngular(meta, config.angular, root));
    if (angularResult.written) {
      console.log(`  angular: ${relative(root, angularResult.path)}`);
    } else {
      console.log(`  angular: ${relative(root, angularResult.path)} (skipped — manual file)`);
    }
  }

  // Solid wrapper
  if (config.solid) {
    const solidResult = verifyGenerated('solid', generateSolid(meta, config.solid, root));
    if (solidResult.written) {
      console.log(`  solid:  ${relative(root, solidResult.path)}`);
    } else {
      console.log(`  solid:  ${relative(root, solidResult.path)} (skipped — manual file)`);
    }
  }

  // Preact wrapper
  if (config.preact) {
    const preactResult = verifyGenerated('preact', generatePreact(meta, config.preact, root));
    if (preactResult.written) {
      console.log(`  preact: ${relative(root, preactResult.path)}`);
    } else {
      console.log(`  preact: ${relative(root, preactResult.path)} (skipped — manual file)`);
    }
  }

  // HTML example files
  if (config.html) {
    const htmlOut = generateHTML(meta, config.html, root, { prune });
    if (htmlOut.skipped) {
      const shortTag = meta.tag.startsWith(`${config.prefix}-`)
        ? meta.tag.slice(config.prefix.length + 1)
        : meta.tag;
      console.log(`  skip: ${shortTag} (interactive — use WC or React import)`);
      reportStale(htmlOut.stale, htmlOut.removed);
    } else {
      const hybridTag = meta.interactivity === 'hybrid' ? ' (hybrid)' : '';
      for (const r of htmlOut.results) {
        recordDowngrade('html', r, diagnostics, meta.tag);
        if (r.written) {
          console.log(`  html:  ${relative(root, r.path)}${hybridTag}`);
        } else {
          console.log(`  html:  ${relative(root, r.path)} (skipped — manual file)`);
        }
      }
    }
  }

  // Per-component CSS files
  if (config.css) {
    const cssOut = generateCSS(meta, config.css, root, { prune });
    if (cssOut.skipped) {
      reportStale(cssOut.stale, cssOut.removed);
    } else {
      for (const r of cssOut.results) {
        recordDowngrade('css', r, diagnostics, meta.tag);
        if (r.written) {
          console.log(`  css:   ${relative(root, r.path)}`);
        } else {
          console.log(`  css:   ${relative(root, r.path)} (skipped — manual file)`);
        }
      }
    }
  }

  // Barrel updates (only for new components)
  // …except a component config.barrelExclude keeps out of them: its dependency
  // must not become everyone's just by being reachable from the barrel. The
  // component is still generated; it is reached by its own subpath.
  const inBarrels = !(config.barrelExclude ?? []).includes(meta.tag);

  // WC barrels are updated whenever WC barrels are explicitly enabled or any
  // framework has barrels enabled (unless `config.wcBarrels === false`),
  // decoupled from whether React specifically is configured.
  const anyFrameworkBarrels = ['react', 'vue', 'svelte', 'angular', 'solid', 'preact']
    .some((fw) => config[fw]?.barrels);
  const shouldUpdateWCBarrels = config.wcBarrels === true
    || (config.wcBarrels !== false && anyFrameworkBarrels);
  if (inBarrels && shouldUpdateWCBarrels) {
    const wcBarrel = updateWCBarrel(meta, componentsDir, config.prefix);
    if (wcBarrel.updated) {
      console.log(`  barrel: ${relative(root, wcBarrel.path)} (added ${meta.className})`);
    }

    const wcRootBarrel = updateWCRootBarrel(meta, componentsDir);
    if (wcRootBarrel.updated) {
      console.log(`  barrel: ${relative(root, wcRootBarrel.path)} (added ${meta.className})`);
    }
  }

  // React barrel updates
  if (inBarrels && config.react && config.react.barrels) {
    const reactDir = join(root, config.react.outDir);

    const reactTierBarrel = updateReactTierBarrel(meta, reactDir);
    if (reactTierBarrel.updated) {
      console.log(`  barrel: ${relative(root, reactTierBarrel.path)} (added ${meta.pascalName})`);
    }

    const reactRootBarrel = updateReactRootBarrel(meta, reactDir);
    if (reactRootBarrel.updated) {
      console.log(`  barrel: ${relative(root, reactRootBarrel.path)} (added ${meta.pascalName})`);
    }
  }

  // Vue barrel updates
  if (inBarrels && config.vue && config.vue.barrels) {
    const vueDir = join(root, config.vue.outDir);

    const vueTierBarrel = updateVueTierBarrel(meta, vueDir);
    if (vueTierBarrel.updated) {
      console.log(`  barrel: ${relative(root, vueTierBarrel.path)} (added ${meta.pascalName})`);
    }

    const vueRootBarrel = updateVueRootBarrel(meta, vueDir);
    if (vueRootBarrel.updated) {
      console.log(`  barrel: ${relative(root, vueRootBarrel.path)} (added ${meta.pascalName})`);
    }
  }

  // Svelte barrel updates
  if (inBarrels && config.svelte && config.svelte.barrels) {
    const svelteDir = join(root, config.svelte.outDir);

    const svelteTierBarrel = updateSvelteTierBarrel(meta, svelteDir);
    if (svelteTierBarrel.updated) {
      console.log(`  barrel: ${relative(root, svelteTierBarrel.path)} (added ${meta.pascalName})`);
    }

    const svelteRootBarrel = updateSvelteRootBarrel(meta, svelteDir);
    if (svelteRootBarrel.updated) {
      console.log(`  barrel: ${relative(root, svelteRootBarrel.path)} (added ${meta.pascalName})`);
    }
  }

  // Angular barrel updates
  if (inBarrels && config.angular && config.angular.barrels) {
    const angularDir = join(root, config.angular.outDir);

    const angularTierBarrel = updateAngularTierBarrel(meta, angularDir);
    if (angularTierBarrel.updated) {
      console.log(`  barrel: ${relative(root, angularTierBarrel.path)} (added ${meta.pascalName})`);
    }

    const angularRootBarrel = updateAngularRootBarrel(meta, angularDir);
    if (angularRootBarrel.updated) {
      console.log(`  barrel: ${relative(root, angularRootBarrel.path)} (added ${meta.pascalName})`);
    }
  }

  // Solid barrel updates
  if (inBarrels && config.solid && config.solid.barrels) {
    const solidDir = join(root, config.solid.outDir);

    const solidTierBarrel = updateSolidTierBarrel(meta, solidDir);
    if (solidTierBarrel.updated) {
      console.log(`  barrel: ${relative(root, solidTierBarrel.path)} (added ${meta.pascalName})`);
    }

    const solidRootBarrel = updateSolidRootBarrel(meta, solidDir);
    if (solidRootBarrel.updated) {
      console.log(`  barrel: ${relative(root, solidRootBarrel.path)} (added ${meta.pascalName})`);
    }
  }

  // Preact barrel updates
  if (inBarrels && config.preact && config.preact.barrels) {
    const preactDir = join(root, config.preact.outDir);

    const preactTierBarrel = updatePreactTierBarrel(meta, preactDir);
    if (preactTierBarrel.updated) {
      console.log(`  barrel: ${relative(root, preactTierBarrel.path)} (added ${meta.pascalName})`);
    }

    const preactRootBarrel = updatePreactRootBarrel(meta, preactDir);
    if (preactRootBarrel.updated) {
      console.log(`  barrel: ${relative(root, preactRootBarrel.path)} (added ${meta.pascalName})`);
    }
  }

  return meta;
}

/**
 * Import the component modules and read their classes, if `config.runtime` is
 * on; a no-op otherwise. Findings go through the same collector as everything
 * else, so a module that wouldn't import is reported alongside the run it
 * degraded.
 */
async function loadRuntimeProps(files, config) {
  if (!config.runtime) return;
  const warn = (code, message, extra = {}) => diagnostics.push({ code, message, ...extra });
  runtimeProps = await resolveRuntimeProps(
    files,
    // Resolved against the project root here, so the config file can say
    // './scripts/dom-shim.js' and mean the same thing every other path there
    // means.
    { ...config.runtime, setup: config.runtime.setup && resolve(root, config.runtime.setup) },
    warn
  );
  const resolved = runtimeProps.size;
  if (resolved > 0) {
    console.log(`runtime: ${resolved} of ${files.length} component modules resolved from the class\n`);
  }
}

/**
 * Look for output written by a newer prism before writing anything, and decide
 * whether this run should happen at all. Only for the modes that rewrite the
 * whole tree — single-file mode is left to the per-file check.
 *
 * Under `--strict` this refuses rather than reports — the only version of the
 * check that prevents anything; every other route reports the revert after
 * making it. Not in watch mode, where exiting a long-running watcher on a
 * finding would be hostile.
 *
 * @returns {boolean} true if the run should stop before generating
 */
function preflight(config) {
  const scan = scanForNewerOutput(config, root);
  if (scan.newer.length === 0) return false;

  const findings = scan.newer.map((entry) => downgradeFinding(entry, relative(root, entry.path)));
  const { active } = partitionAcknowledged(findings, config.acknowledge);
  // Only abort under `--strict` when at least one downgrade finding is NOT
  // waived by `config.acknowledge`; otherwise aborting and waiving would exit
  // 0 having written nothing.
  const aborting = strict && !watchMode && strictFailures(active).length > 0;
  console.error(describeDowngrade(scan, aborting));
  for (let i = 0; i < scan.newer.length; i++) {
    reportedDowngrades.add(scan.newer[i].path);
    diagnostics.push(findings[i]);
  }
  return aborting;
}

/**
 * Output that describes the whole catalog rather than one component: the JSX
 * declaration files and the wrapper packages' export maps.
 *
 * Both need the complete meta set, so like the CSS bundle and the orphan sweep
 * they never run in single-file mode — where every component except one would
 * look as though it had been deleted.
 *
 * @param {import('./parser.js').ComponentMeta[]} metas
 * @param {object} config - normalized config
 * @param {import('./parser.js').Diagnostic[]} sink - where findings go; a
 *   throwaway array on the incidental rebuilds that only exist to refresh output
 */
function generateCatalogOutputs(metas, config, sink) {
  if (config.jsxTypes) {
    for (const r of generateJSXTypes(metas, config.jsxTypes, root)) {
      console.log(r.written
        ? `jsx:   ${relative(root, r.path)} (${r.framework}, ${r.tags} tags)`
        : `jsx:   ${relative(root, r.path)} (skipped — not prism's; delete it to hand the file over)`);

      // A finding, not just a log line — unlike the identical skip on a
      // wrapper. Hand-writing a wrapper is a standing arrangement; configuring
      // `jsxTypes` says prism should produce these files, so a foreign file at
      // one of those paths is near-certainly an unfinished migration, and left
      // as a log line the pipeline stays green while the pre-migration copy
      // ships indefinitely. `config.acknowledge` records a decision to keep
      // your own file.
      if (!r.written) {
        sink.push({
          code: 'jsx-types-not-written',
          message:
            `${relative(root, r.path)} already exists and prism did not write it, so it was left ` +
            'alone — its content is whatever produced it, not this catalog. If you are moving off ' +
            'your own generator, delete the file and prism owns it from the next run; until then ' +
            'every run is green while the pre-migration copy is what ships. If you meant to keep ' +
            'your own, acknowledge `jsx-types-not-written`.',
          file: r.path,
          framework: r.framework,
        });
      } else if (r.priorVersion && !reportedDowngrades.has(r.path)) {
        reportedDowngrades.add(r.path);
        sink.push({
          code: 'generator-downgrade',
          message:
            `the ${r.framework} JSX declaration file on disk was generated by prism ${r.priorVersion}, ` +
            `and this run has rewritten it with ${VERSION}.`,
          file: r.path,
          framework: r.framework,
          priorVersion: r.priorVersion,
          version: VERSION,
        });
      }
    }
  }

  // Angular secondary entry points for `barrelExclude` components, or a warning
  // when excluded components have no secondary entry point and are therefore
  // unreachable from a published ng-packagr library.
  if (config.angular && (config.barrelExclude?.length ?? 0) > 0) {
    const excludedSet = new Set(config.barrelExclude);
    const excludedMetas = metas.filter((m) => excludedSet.has(m.tag));
    if (config.angular.secondaryEntryPoints) {
      for (const r of generateAngularEntryPoints(metas, config, root)) {
        recordDowngrade('angular secondary entry point', r, sink, r.tag);
        console.log(r.written
          ? `angular-entry: ${relative(root, r.path)} (${r.tag})`
          : `angular-entry: ${relative(root, r.path)} (skipped — manual file)`);
      }
    } else {
      for (const m of excludedMetas) {
        sink.push({
          code: 'angular-barrel-excluded-unreachable',
          message:
            `${m.tag} is in config.barrelExclude, so it is omitted from the Angular barrels, and ` +
            'ng-packagr does not publish a manual exports map — consumers cannot import this ' +
            'component from the Angular package. Set `angular.secondaryEntryPoints: true` to emit ' +
            `an ng-packagr secondary entry point for ${m.pascalName}, or acknowledge this finding.`,
          tag: m.tag,
          framework: 'angular',
        });
      }
    }
  }

  for (const framework of EXPORTABLE) {
    const section = config[framework];
    if (!section?.packageJson) continue;
    const r = generateExportsMap(framework, section, config, root);
    console.log(`exports: ${relative(root, r.path)} (${r.subpaths} subpaths)`);
    if (r.sideEffectsFalse) {
      sink.push({
        code: 'package-side-effects-false',
        message:
          `${framework}: ${relative(root, r.path)} sets "sideEffects": false, but generated ` +
          'wrappers rely on bare side-effect imports to register custom elements and the web ' +
          'components package could not be verified as declaring side effects. Bundlers may ' +
          'tree-shake the registration and leave un-upgraded elements at runtime. Declare the ' +
          'registration modules in the web components package\'s "sideEffects" array, or remove ' +
          '"sideEffects": false from this wrapper package.',
        file: r.path,
        framework,
      });
    }
    for (const target of r.missing) {
      // A subpath pointing at source that isn't there — published, that is a
      // consumer's `ERR_MODULE_NOT_FOUND`. Only source targets are checked; a
      // dist target names a file the package build has yet to produce.
      sink.push({
        code: 'exports-target-missing',
        message:
          `${framework}: the exports map names ${target}, which does not exist. Published, that ` +
          'subpath resolves to nothing for anyone who imports it.',
        file: r.path,
        framework,
      });
    }
    for (const subpath of r.collisions) {
      sink.push({
        code: 'exports-subpath-collision',
        message:
          `${framework}: two components want the subpath ${subpath}. Subpaths are named after the ` +
          'component rather than its tier, so only one of them can have it and the other is ' +
          'unreachable by name — rename one of the components.',
        file: r.path,
        framework,
      });
    }
  }
}

/**
 * State what the run did not produce. Skipping is normal, but the aggregate is
 * never visible per-component, and a component silently contributing nothing to
 * the package is exactly how a shipped-with-no-button-styles bug survives.
 */
function reportOutput(metas) {
  const s = outputSummary(metas);
  if (s.skipped === 0) return;
  console.log(
    `\n${s.emitting} of ${s.total} components produce HTML/CSS; ` +
    `${s.skipped} are interactive (${formatBytes(s.skippedCSSBytes)} of component CSS reaches no output).`
  );

  const suspects = misclassified(metas);
  if (suspects.length === 0) return;
  // Capped: this prints on every run, and a wall of 30 lines trains people to
  // scroll past it. Sorted by stylesheet size, so the truncated tail is always
  // the least consequential.
  const SHOWN = 10;
  console.log(
    `\n${suspects.length} of those ${suspects.length === 1 ? 'looks' : 'look'} presentational` +
    ' — few handlers on a substantial stylesheet:'
  );
  for (const m of suspects.slice(0, SHOWN)) {
    const sig = m.classification.signals;
    const on = sig.handlers.length ? `@${sig.handlers.join(', @')}` : 'a dispatched event';
    console.log(`  ${m.tag} — ${formatBytes(m.css.length)} CSS, classified interactive by ${on}`);
  }
  if (suspects.length > SHOWN) {
    console.log(`  … and ${suspects.length - SHOWN} more with smaller stylesheets`);
  }
  console.log("  Pin any that render without JS: config.interactivity: { '<tag>': 'hybrid' }");
}

/**
 * Warn about `config.interactivity` keys that matched no component. A renamed
 * or deleted component silently drops its override otherwise — the entry just
 * sits in the config looking authoritative while auto-detection quietly decides
 * instead. Needs the full component set, so it runs alongside the sweep.
 */
/**
 * Acknowledge entries this version doesn't recognise. Reported, never fatal —
 * see normalizeConfig. Not a strict failure: a rollback for bisection must be
 * able to run a config written for a newer release.
 */
function warnUnknownAcknowledgeCodes(config) {
  for (const code of config.unknownAcknowledgeCodes ?? []) {
    diagnostics.push({
      code: 'unknown-acknowledge-code',
      message:
        `config.acknowledge names "${code}", which this version of prism does not emit — ` +
        'entry ignored. Expected if the config was written for a newer release.',
    });
  }
}

function warnUnknownConfigKeys(config) {
  for (const key of config.unknownConfigKeys ?? []) {
    diagnostics.push({
      code: 'unknown-config-option',
      message: `config has unknown option "${key}" — ignored; check for a typo.`,
    });
  }
}

function warnUnmatchedOverrides(metas, config) {
  const seen = new Set(metas.map((m) => m.tag));
  for (const tag of Object.keys(config.interactivity)) {
    if (!seen.has(tag)) {
      diagnostics.push({
        code: 'unmatched-override',
        message: `config.interactivity has "${tag}" but no such component was found`,
        tag,
      });
    }
  }
}

/**
 * Print everything the parse turned up, grouped and capped, and set the exit
 * code under --strict. Capped because a wall of lines on every run trains
 * people to scroll past it; the count is always stated in full.
 */
function flushDiagnostics(config, { checkStaleAck = true } = {}) {
  const LABELS = {
    'slot-name-not-identifier': 'slot names that are not valid identifiers',
    'slot-name-collides-with-prop': 'slots sharing a name with a prop — informational, no action',
    'unparsed-prop-declaration': "declared props prism's reader could not type — missing from every wrapper",
    'doc-prop-undeclared': 'documented @prop names with no reactive property behind them',
    'invalid-props-from': 'config.propsFrom returning something prism could not use',
    'props-from-under-reports': 'config.propsFrom answering with fewer props than the file documents',
    'invalid-form-associated': 'config.formAssociated returning something prism could not use',
    'runtime-unavailable': 'component modules that would not import — read from source instead',
    'runtime-methods-unreadable': "components whose methods fell back to the file, because the class's base could not be found",
    'runtime-defaults-unreadable': 'components prism could not construct — defaults read from the constructor source instead',
    'runtime-default-unstable': 'computed defaults left out of wrappers — informational, the element computes its own',
    'form-control-unbindable': 'form-associated elements whose wrappers get no ControlValueAccessor',
    'generator-downgrade': 'generated files written by a newer prism than the one running',
    'framework-reserved': 'prop names a framework reserves — silently dropped at runtime',
    'doc-drift': 'documented @prop unions contradicted by the CSS or the default',
    'unportable-doc-type': 'documented @prop types naming symbols prism cannot import',
    'unusable-doc-type': 'documented @prop types prism could not emit safely',
    'unmatched-override': 'config.interactivity entries matching no component',
    'unmatched-acknowledge': 'config.acknowledge entries matching no finding',
    'wrapper-missing-register': 'generated wrappers that never register their element — inert at runtime',
    'wrapper-missing-slot': 'generated wrappers missing an outlet the component declares',
    'wrapper-missing-accessor': 'form controls whose Angular wrapper lost its ControlValueAccessor',
    'wrapper-missing-handle': 'components driven by methods whose wrapper hands back no element',
    'exports-target-missing': 'exports-map subpaths pointing at files that do not exist',
    'exports-subpath-collision': 'components whose names want the same package subpath',
    'jsx-types-not-written': 'configured JSX declaration files something else already owns',
    'children-without-default-slot': 'wrappers accepting children for elements with no default slot',
    'slot-none-contradicted': '`@slot none` on components that do render a default slot',
    'unknown-acknowledge-code': 'config.acknowledge codes this version does not emit — ignored',
    'invalid-tag': 'components skipped for an invalid tag name',
    'invalid-event': 'events dropped for an invalid name',
    'invalid-detail-key': 'detail keys dropped for an invalid name',
    'invalid-slot': 'slots dropped for an invalid name',
    'package-side-effects-false': 'wrapper packages marking "sideEffects": false despite side-effect registrations',
    'angular-barrel-excluded-unreachable': 'barrel-excluded components unreachable in Angular without secondary entry points',
    'unknown-config-option': 'unrecognized top-level prism.config.js keys',
  };
  const SHOWN = 10;

  const { active, accepted, stale: rawStale } = partitionAcknowledged(diagnostics, config.acknowledge);
  // Partial runs (single-file, incremental watch edits, preflight aborts) only
  // see a subset of components, so entries targeting other files must not be
  // flagged as stale `unmatched-acknowledge` failures.
  const stale = checkStaleAck ? rawStale : [];
  const open = [...active, ...stale];

  // Every heading carries the literal `prism: warning:` prefix — the part
  // downstream filters can rely on; the prose after it changes between
  // releases. `--report-json` is the sturdier answer still.
  for (const { code, entries } of groupDiagnostics(open)) {
    console.log(`\nprism: warning: ${entries.length} ${LABELS[code] ?? code}:`);
    for (const d of entries.slice(0, SHOWN)) console.log(`  ${d.message}`);
    if (entries.length > SHOWN) console.log(`  … and ${entries.length - SHOWN} more`);
  }

  // Accepted findings are stated, not hidden — an allowlist that makes output
  // disappear is how a regression shelters behind an old decision. One line
  // each, since nothing is being asked of you.
  if (accepted.length > 0) {
    console.log(`\nprism: accepted: ${accepted.length} known finding(s) waived by config.acknowledge:`);
    for (const d of accepted.slice(0, SHOWN)) {
      const where = [d.tag, d.prop].filter(Boolean).join('.');
      console.log(`  ${d.code}${where ? ` ${where}` : ''}${d.note ? ` — ${d.note}` : ''}`);
    }
    if (accepted.length > SHOWN) console.log(`  … and ${accepted.length - SHOWN} more`);
  }

  writeReportJson({ active, accepted, stale });

  const failures = strictFailures(open);
  // Cleared once printed: in watch mode this runs on every reconcile, and a
  // growing array would re-report the same drift on each pass.
  diagnostics.length = 0;
  if (failures.length === 0) return;

  // Exiting a long-running watcher on a warning would be hostile, and an exit
  // code nothing reads is not a signal — so --strict is a no-op in watch mode.
  if (!strict || watchMode) {
    if (!strict) console.log('\nRun with --strict to fail the build on the above.');
    return;
  }
  // Not process.exit() — that can truncate buffered stdout on a pipe, which is
  // exactly the configuration this flag exists to serve.
  console.error(`\nprism: --strict — ${failures.length} issue(s) reported above.`);
  process.exitCode = 1;
}

/**
 * Write the run's findings as JSON, if asked. The stable shape for automation:
 * `code` is the contract, the rest is detail.
 */
function writeReportJson({ active, accepted, stale }) {
  if (!reportJsonPath) return;
  const payload = {
    version: 1,
    strict,
    findings: [...active, ...stale].map((d) => ({ ...d, accepted: false })),
    accepted: accepted.map((d) => ({ ...d, accepted: true })),
  };
  const out = resolve(root, reportJsonPath);
  try {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(payload, null, 2)}\n`);
    console.log(`\nreport: ${relative(root, out)}`);
  } catch (err) {
    // A failed report must not take the generate run down with it.
    console.error(`prism: could not write ${reportJsonPath}: ${err.message}`);
  }
}

/**
 * Remove output for components that no longer exist. Safe only with the full
 * component set — never call this from single-file mode, where every component
 * except one would look deleted.
 */
function runSweep(metas, config) {
  const { stale, removed } = sweepOrphans(metas, config, root, { apply: prune });
  if (stale.length > 0) {
    console.log(prune ? '\nRemoved orphaned output:' : '\nOrphaned output (no matching component):');
    reportStale(stale, removed);
  }

  // Barrels after the sweep, never before: `pruneBarrels` asks the filesystem
  // whether each specifier still resolves, so it must see the tree the sweep
  // leaves behind — run first, every orphan still resolves and is then deleted
  // underneath barrels that still name it. Unconditional, unlike the sweep: a
  // barrel export whose file is gone breaks the build of whoever imports it
  // (TS2307), which is not something to leave behind --prune.
  for (const barrel of pruneBarrels(config, root, metas)) {
    console.log(`  barrel: ${relative(root, barrel.path)} (removed ${barrel.removed.join(', ')})`);
  }
}

// ── Main ────────────────────────────────────────────────────
async function main() {
  const config = normalizeConfig(await loadConfig());

  if (singleFile) {
    console.log(`@arclux/prism — processing ${singleFile}`);
    // The whole set (plus the explicitly named file), not just the one file,
    // when runtime resolution is on: ancestry resolves against imported
    // classes, and a subclass whose base wasn't loaded silently loses its
    // inherited events and slots.
    const targetFile = resolve(root, singleFile);
    const runtimeFiles = config.runtime
      ? [...new Set([...discoverComponents(config), targetFile])]
      : [targetFile];
    await loadRuntimeProps(runtimeFiles, config);
    processFile(targetFile, config);
    warnUnknownAcknowledgeCodes(config);
    warnUnknownConfigKeys(config);
    flushDiagnostics(config, { checkStaleAck: false });
    console.log('Done.');
    return;
  }

  if (watchMode) {
    console.log('@arclux/prism — watch mode');
    preflight(config);
    const files = discoverComponents(config);
    await loadRuntimeProps(files, config);
    console.log(`Found ${files.length} components, generating...`);
    const allMetas = [];
    for (const f of files) {
      console.log(`\n${relative(root, f)}:`);
      const meta = processFile(f, config);
      if (meta) allMetas.push(meta);
    }

    // Initial CSS bundle
    if (config.css && allMetas.length > 0) {
      const bundleResults = generateCSSBundle(allMetas, config.css, root);
      for (const r of bundleResults) {
        recordDowngrade('css bundle', r);
        console.log(r.written
          ? `\nbundle: ${relative(root, r.path)}`
          : `\nbundle: ${relative(root, r.path)} (skipped — manual file)`);
      }
    }

    // Sweep orphans and repair barrels BEFORE generating catalog outputs so
    // package.json#exports never includes deleted/pruned component subpaths.
    runSweep(allMetas, config);
    if (allMetas.length > 0) {
      generateCatalogOutputs(allMetas, config, diagnostics);
    }
    warnUnknownAcknowledgeCodes(config);
    warnUnknownConfigKeys(config);
    warnUnmatchedOverrides(allMetas, config);
    flushDiagnostics(config);
    if (allMetas.length > 0) reportOutput(allMetas);

    console.log('\nWatching for changes...');

    const { watch } = await import('chokidar');
    const componentsDir = join(root, config.components);
    // Chokidar v4+ removed glob support: watch tier directories directly with
    // `depth: 0` and filter `.js` files in the handlers below.
    const watcher = watch(
      config.tiers.map((t) => join(componentsDir, t)),
      { ignoreInitial: true, depth: 0 }
    );

    // Re-discovers every component, so it doubles as the place to reconcile
    // orphaned output — the only point in watch mode with a complete meta set.
    const rebuildBundle = ({ sweep = false } = {}) => {
      const currentFiles = discoverComponents(config);
      // These re-parses are incidental — they exist to rebuild the bundle, and
      // their diagnostics duplicate what the changed file already reported. They
      // go to a throwaway collector unless this is the full reconcile.
      const sink = sweep ? diagnostics : [];
      const metas = currentFiles
        .map((f) => parseWithAncestry(f, config, sink))
        .filter(Boolean);
      if (config.css && metas.length > 0) {
        const bundleResults = generateCSSBundle(metas, config.css, root);
        for (const r of bundleResults) {
          recordDowngrade('css bundle', r, sink);
          console.log(r.written
            ? `  bundle: ${relative(root, r.path)}`
            : `  bundle: ${relative(root, r.path)} (skipped — manual file)`);
        }
      }
      if (sweep) {
        runSweep(metas, config);
      }
      if (metas.length > 0) {
        generateCatalogOutputs(metas, config, sink);
      }
      if (sweep) {
        warnUnknownAcknowledgeCodes(config);
        warnUnknownConfigKeys(config);
        warnUnmatchedOverrides(metas, config);
        // `rebuildBundle` parses without running wrapper checks, so skip stale-ack checks.
        flushDiagnostics(config, { checkStaleAck: false });
        if (metas.length > 0) reportOutput(metas);
      }
    };

    // Serialize watch events so rapid saves or branch switches never interleave
    // shared mutable state (`parsedCache`, `runtimeProps`, `diagnostics`).
    let watchQueue = Promise.resolve();
    const enqueueWatch = (fn) => {
      watchQueue = watchQueue.then(fn, fn);
      return watchQueue;
    };

    // Handlers run outside the main() promise chain, so an unguarded throw here
    // (a malformed file, a write/permission error) would be an uncaught
    // exception that kills the whole watcher. Catch, log, and keep watching.
    const handleChange = async (label, filePath) => {
      if (!filePath.endsWith('.js')) return;
      const rel = relative(root, filePath);
      const fileName = filePath.split(/[/\\]/).pop();
      if (isIgnored(fileName, filePath, config.ignore)) return;
      console.log(`\n${label}: ${rel}`);
      // Parses are cached so a base class is read once per run rather than once
      // per subclass; in watch mode "the run" ends at every change.
      parsedCache.clear();
      try {
        // Re-import the edited module before re-reading it — Node caches
        // modules for the life of the process, so without this the watcher
        // keeps reporting on the class as it was at startup. `loadModule`
        // cache-busts by mtime.
        if (config.runtime) {
          if (label === 'New') {
            // Re-resolve the full set on `add` so a newly added subclass links
            // to any existing base class immediately.
            await loadRuntimeProps(discoverComponents(config), config);
          } else {
            const previous = runtimeProps.get(filePath);
            const fresh = await resolveRuntimeProps(
              [filePath],
              { ...config.runtime, setup: undefined },
              (code, message, extra = {}) => diagnostics.push({ code, message, ...extra }),
              { bust: true }
            );
            const entry = fresh.get(filePath);
            if (entry) {
              // A re-imported module resolves its imports to the already-cached
              // modules, so its base class is a different object and the fresh
              // read finds no parent. The link doesn't change when a body is
              // edited, so the known one is carried forward — otherwise a
              // subclass would shed its inherited events on the first keystroke.
              for (const [name, klass] of entry.classes) {
                klass.inheritsFrom ??= previous?.classes?.get(name)?.inheritsFrom;
              }
              runtimeProps.set(filePath, entry);
            } else {
              runtimeProps.delete(filePath);
            }
          }
        }
        processFile(filePath, config);

        // Rebuild all transitive subclasses (children, grandchildren, ...) when
        // a base class changes so inherited props, events, and slots stay in sync.
        const rebuilt = new Set([filePath]);
        const bfs = [filePath];
        while (bfs.length > 0) {
          const parentFile = bfs.shift();
          for (const [subFile, entry] of runtimeProps) {
            if (rebuilt.has(subFile) || !existsSync(subFile)) continue;
            const inheritsParent = [...(entry.classes?.values() ?? [])]
              .some((k) => k.inheritsFrom?.file === parentFile);
            if (inheritsParent) {
              rebuilt.add(subFile);
              bfs.push(subFile);
              console.log(`  rebuilding subclass: ${relative(root, subFile)}`);
              processFile(subFile, config);
            }
          }
        }

        // Flushed per change, so an edit that introduces drift says so at the
        // moment it's made rather than waiting for the next full reconcile.
        flushDiagnostics(config, { checkStaleAck: false });
        rebuildBundle();
      } catch (err) {
        console.error(`  error processing ${rel}: ${err.message}`);
      }
    };

    watcher.on('change', (filePath) => enqueueWatch(() => handleChange('Changed', filePath)));
    watcher.on('add', (filePath) => enqueueWatch(() => handleChange('New', filePath)));

    // Removing a component drops its styles from the rebuilt bundle and leaves
    // its per-framework wrappers orphaned — sweep so both stay in step.
    watcher.on('unlink', (filePath) => enqueueWatch(() => {
      if (!filePath.endsWith('.js')) return;
      const rel = relative(root, filePath);
      const fileName = filePath.split(/[/\\]/).pop();
      if (isIgnored(fileName, filePath, config.ignore)) return;
      console.log(`\nRemoved: ${rel}`);
      parsedCache.clear();
      runtimeProps.delete(filePath);
      try {
        rebuildBundle({ sweep: true });
      } catch (err) {
        console.error(`  error rebuilding bundle: ${err.message}`);
      }
    }));

    watcher.on('error', (err) => {
      console.error('Watch error:', err.message);
    });
  } else {
    console.log('@arclux/prism — generating all');
    // Before the first write, not after the last one.
    if (preflight(config)) {
      flushDiagnostics(config, { checkStaleAck: false });
      return;
    }
    const files = discoverComponents(config);
    console.log(`Found ${files.length} components\n`);
    await loadRuntimeProps(files, config);

    const allMetas = [];
    for (const f of files) {
      console.log(`${relative(root, f)}:`);
      const meta = processFile(f, config);
      if (meta) allMetas.push(meta);
      console.log('');
    }

    // Generate CSS bundle (prefix-ui.css)
    if (config.css && allMetas.length > 0) {
      const bundleResults = generateCSSBundle(allMetas, config.css, root);
      for (const r of bundleResults) {
        recordDowngrade('css bundle', r);
        console.log(r.written
          ? `bundle: ${relative(root, r.path)}`
          : `bundle: ${relative(root, r.path)} (skipped — manual file)`);
      }
      console.log('');
    }

    // Sweep orphans and repair barrels BEFORE generating catalog outputs so
    // package.json#exports never includes deleted/pruned component subpaths.
    runSweep(allMetas, config);
    if (allMetas.length > 0) {
      generateCatalogOutputs(allMetas, config, diagnostics);
    }
    warnUnknownAcknowledgeCodes(config);
    warnUnknownConfigKeys(config);
    warnUnmatchedOverrides(allMetas, config);
    flushDiagnostics(config);
    if (allMetas.length > 0) reportOutput(allMetas);

    console.log('\nDone.');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
