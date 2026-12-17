/**
 * Generates the opt-in JSX declaration files for consumers who render the
 * custom elements *directly* — `<arc-input value="…">` — rather than through a
 * wrapper package. Prism knows both halves: the per-component surface, from
 * the same parse the wrappers come from, and the per-framework attribute
 * conventions, from writing six wrappers against them.
 *
 * The base attribute set is per framework, and that is where the content is:
 * one shared shape would type `className` for Solid (where it does nothing)
 * and miss Solid 2's `prop:` property bindings and `HTMLAttributes` `class`
 * array/object form. Both React 19 and Preact 10/11 pass lowercase-prefixed
 * custom events (`onarc-change`) through to `addEventListener` verbatim, so
 * both get per-event typed handlers alongside the `on${string}` fallback.
 *
 * The activation instruction written into each file's header is load-bearing:
 * a tsconfig `types` entry and a `/// <reference types=…>` both look right and
 * both silently do nothing, because TypeScript resolves a `types` entry as a
 * *package* and never follows an export-map subpath — with no diagnostic.
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { HEADER, claimOutput } from './header.js';
import { tsType, customEventType } from './types.js';

/* Shared across all three: every framework passes data-* and aria-* through
   untouched, and none of them validates the value. */
const OPEN_ATTRS =
  '} & { [attr: `data-${string}`]: unknown } & { [attr: `aria-${string}`]: unknown } & {';

/**
 * The frameworks this generator knows how to write for, and the module each one
 * resolves `JSX.IntrinsicElements` through.
 */
const TARGETS = {
  react: {
    file: 'react-jsx.d.ts',
    module: 'react',
    label: 'React 19',
    /* React accepts `class` on a custom element and `className` on everything,
       and both are spelled out because consumers write both. */
    base: [
      '  children?: unknown;',
      '  key?: string | number | null;',
      '  ref?: { current: HTMLElement | null } | ((el: HTMLElement | null) => void) | null;',
      '  class?: string;',
      '  className?: string;',
      '  style?: string | Record<string, string | number>;',
      '  id?: string;',
      '  slot?: string;',
      '  part?: string;',
      '  hidden?: boolean;',
      '  title?: string;',
      '  role?: string;',
      '  tabIndex?: number;',
      OPEN_ATTRS,
      '  [attr: `on${string}`]: unknown;',
    ],
  },
  preact: {
    file: 'preact-jsx.d.ts',
    module: 'preact',
    label: 'Preact 10/11',
    /* Preact sets a DOM property when one exists and falls back to an attribute,
       so both spellings of class and tabindex are real. Lowercase-prefixed
       custom events (`onarc-*`) attach verbatim via `addEventListener`. */
    base: [
      '  children?: unknown;',
      '  key?: string | number | null;',
      '  ref?: { current: HTMLElement | null } | ((el: HTMLElement | null) => void) | null;',
      '  class?: string;',
      '  className?: string;',
      '  style?: string | Record<string, string | number>;',
      '  id?: string;',
      '  slot?: string;',
      '  part?: string;',
      '  hidden?: boolean;',
      '  title?: string;',
      '  role?: string;',
      '  tabIndex?: number;',
      '  tabindex?: number;',
      '  dangerouslySetInnerHTML?: { __html: string };',
      OPEN_ATTRS,
      '  [attr: `on${string}`]: unknown;',
    ],
  },
  solid: {
    file: 'solid-jsx.d.ts',
    /* Solid 2 moved DOM/JSX types from `solid-js/jsx-runtime` into `@solidjs/web`
       (under `jsxImportSource: "@solidjs/web"`). Augmenting `@solidjs/web`
       merges directly into Solid 2's JSX.IntrinsicElements under both
       `"jsx": "preserve"` and `"jsx": "react-jsx"`. */
    module: '@solidjs/web',
    label: 'Solid 2',
    imports: ["import type { JSX as SolidJSX } from '@solidjs/web';"],
    baseTypeExpr: 'SolidJSX.HTMLAttributes<HTMLElement>',
    note: [
      '// Solid 2 requires `"jsxImportSource": "@solidjs/web"`. Legacy `on:`,',
      '// `attr:`, `bool:`, `use:`, and `classList` directives were removed in',
      '// Solid 2 — use `prop:<name>` for direct DOM properties, `class` arrays/',
      '// objects for conditional classes, and a `ref` callback calling',
      '// `addEventListener` for hyphenated custom events (or use the Solid wrapper).',
    ],
  },
};

/** Frameworks `config.jsxTypes.frameworks` may name. */
export const JSX_FRAMEWORKS = Object.keys(TARGETS);

/**
 * The type of a prop as written in *markup*. A documented union stays a union
 * — a wrong enum value being a compile error is most of what these files are
 * worth. A number widens to accept its string form (`count="3"` is not wrong);
 * everything else is the wrapper's own type, since all three frameworks set a
 * DOM property when the element has one.
 */
function jsxType(prop) {
  if (!prop.docType && !(prop.values?.length > 0) && prop.type === 'Number') {
    return 'number | string';
  }
  return tsType(prop);
}

/** An interface key, quoted and escaped only when it has to be. */
function key(name) {
  return /^[A-Za-z_$][\w$]*$/.test(name)
    ? name
    : `'${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/**
 * The named (non-index-signature) keys present on each target's base type.
 * Whenever a component declares a prop sharing one of these names (e.g.
 * `title`, `role`, `hidden`, `tabIndex`), the element entry omits the
 * colliding keys from BaseAttributes before intersecting so incompatible types
 * never collapse to `never`.
 */
function baseNamedKeys(target) {
  if (!target.base) return null;
  const keys = new Set();
  for (const line of target.base) {
    const m = line.match(/^\s*([A-Za-z_$][\w$]*)\??:/);
    if (m) keys.add(m[1]);
  }
  return keys;
}

/**
 * The members for one element: its attribute spellings, plus the property
 * spelling wherever the two differ. Both are emitted because both work —
 * `confirmLabel` is `confirmlabel` as an attribute (Lit lowercases, it does
 * not kebab-case), and the camelCase form sets the DOM property. Typing only
 * one makes the other a compile error against an element that handles it fine.
 */
function elementMembers(meta, framework, indent) {
  const lines = [];
  const seen = new Set();
  for (const prop of meta.props) {
    const type = jsxType(prop);
    if (prop.attribute && !seen.has(prop.attribute)) {
      seen.add(prop.attribute);
      lines.push(`${indent}${key(prop.attribute)}?: ${type};`);
    }
    if (!seen.has(prop.name)) {
      seen.add(prop.name);
      lines.push(`${indent}${key(prop.name)}?: ${type};`);
    }
    if (framework === 'solid') {
      const propKey = `prop:${prop.name}`;
      if (!seen.has(propKey)) {
        seen.add(propKey);
        lines.push(`${indent}${key(propKey)}?: ${tsType(prop)};`);
      }
    }
  }
  // Extra observed attributes discovered outside `elementProperties`
  // (e.g. negative boolean flags like `no-border` in `observedAttributes`).
  for (const attr of meta.extraAttributes ?? []) {
    if (!seen.has(attr)) {
      seen.add(attr);
      lines.push(`${indent}${key(attr)}?: boolean;`);
    }
  }
  // Typed custom event bindings where the framework supports them directly on
  // custom elements. (Solid 2 removed `on:` and lowercases camelCase `on*`, so
  // hyphenated Lit events are bound via `ref` + `addEventListener` or wrappers.)
  for (const ev of meta.events ?? []) {
    const evType = customEventType(meta, ev);
    if (framework === 'react' || framework === 'preact') {
      const k = `on${ev}`;
      if (!seen.has(k)) {
        seen.add(k);
        lines.push(`${indent}${key(k)}?: (e: ${evType}) => void;`);
      }
    }
  }
  return { lines, seen };
}

/** The header block that says how to actually apply the file. */
function activation(target, packageName, typesDir) {
  const published = `${packageName}/${typesDir}/${target.file}`;
  const subpath = `${packageName}/${target.file.replace(/\.d\.ts$/, '')}`;
  return [
    HEADER,
    `// Opt-in JSX typings for using these custom elements directly in ${target.label}`,
    '// — no wrapper. The wrapper package is the other supported path; both are.',
    '//',
    ...(target.note ? [...target.note, '//'] : []),
    '// Add this file to your program. Either in tsconfig:',
    '//',
    `//   { "include": ["src", "node_modules/${published}"] }`,
    '//',
    '// or from one file in the project:',
    '//',
    `//   /// <reference path="./node_modules/${published}" />`,
    '//',
    `// NOT \`{ "types": ["${subpath}"] }\` and NOT`,
    `// \`/// <reference types="${subpath}" />\`. Both look right and both`,
    '// silently do nothing: TypeScript resolves a `types` entry as a *package*',
    '// — node_modules/@types/<name>, or <name>/package.json#types — and never',
    '// follows an export-map subpath. Nothing resolves, nothing is included,',
    '// every tag stays untyped, and there is no diagnostic. A `files` entry',
    '// pointing outside the consuming project is a third silent no-op.',
    '',
    ...(target.imports ?? []),
    // Makes the file a module, which is what a `declare module` augmentation
    // requires; without it the block below declares a new module instead of
    // augmenting the framework's.
    'export {};',
    '',
  ];
}

/**
 * Write the JSX declaration files for every configured framework.
 *
 * Whole-catalog output, like the CSS bundle: one file per framework naming every
 * tag, so it needs the complete meta set and never runs in single-file mode.
 *
 * @param {import('../parser.js').ComponentMeta[]} metas
 * @param {object} config - the `jsxTypes` config section
 * @param {string} root - project root
 * @returns {Array<{ path: string, written: boolean, framework: string, tags: number }>}
 */
export function generateJSXTypes(metas, config, root) {
  const outDir = join(root, config.outDir);
  const frameworks = config.frameworks ?? JSX_FRAMEWORKS;
  const packageName = config.wcPackage || `@${config.prefix}/${config.prefix}-ui`;
  // The directory as the *package* publishes it, which is the last segment of
  // outDir — `packages/web-components/types` is shipped as `<pkg>/types`.
  const typesDir = basename(config.outDir);
  // Named from the prefix, like everything else prism emits — a project whose
  // components are `<ui-button>` gets `UiBaseAttributes`, and a hyphenated
  // prefix like `my-ui` gets `MyUiBaseAttributes`.
  const pascalPrefix = config.prefix
    .split('-')
    .filter(Boolean)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join('');
  const baseType = `${pascalPrefix}BaseAttributes`;

  // Sorted by tag: these files are one long list, and the order components
  // happen to be discovered in would otherwise churn the diff on every rename.
  const elements = [...metas].sort((a, b) => a.tag.localeCompare(b.tag));

  const results = [];
  for (const framework of frameworks) {
    const target = TARGETS[framework];
    if (!target) continue;

    const outPath = join(outDir, target.file);
    const claim = claimOutput(outPath);
    if (!claim.ours) {
      results.push({ path: outPath, written: false, framework, tags: elements.length });
      continue;
    }
    mkdirSync(outDir, { recursive: true });

    const baseDecl = target.baseTypeExpr
      ? [`type ${baseType} = ${target.baseTypeExpr};`]
      : [`type ${baseType} = {`, ...target.base, '};'];
    const lines = [
      ...activation(target, packageName, typesDir),
      ...baseDecl,
      '',
      `declare module '${target.module}' {`,
      '  namespace JSX {',
      '    interface IntrinsicElements {',
    ];

    const namedBase = baseNamedKeys(target);
    for (const meta of elements) {
      const { lines: members, seen } = elementMembers(meta, framework, '        ');
      if (members.length === 0) {
        lines.push(`      '${meta.tag}': ${baseType};`);
        continue;
      }
      // When `base` is an imported framework interface (`namedBase === null`,
      // e.g. Solid 2's `HTMLAttributes`), omit every non-namespaced member key
      // so any overlap with standard HTML attributes never collapses to `never`.
      const colliding = namedBase
        ? [...seen].filter((k) => namedBase.has(k))
        : [...seen].filter((k) => !k.startsWith('data-') && !k.startsWith('aria-') && !k.startsWith('prop:'));
      const baseExpr = colliding.length > 0
        ? `Omit<${baseType}, ${colliding.map((k) => `'${k.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`).join(' | ')}>`
        : baseType;
      lines.push(`      '${meta.tag}': ${baseExpr} & {`);
      lines.push(...members);
      lines.push('      };');
    }

    lines.push('    }', '  }', '}', '');

    writeFileSync(outPath, lines.join('\n'));
    results.push({
      path: outPath,
      written: true,
      framework,
      tags: elements.length,
      priorVersion: claim.priorVersion,
    });
  }

  return results;
}
