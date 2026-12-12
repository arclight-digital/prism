/**
 * Generates React wrapper TypeScript files from ComponentMeta.
 * Uses @lit/react createComponent for proper property/attribute handling and SSR.
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HEADER, claimOutput } from './header.js';
import { tsType, customEventType, projectsChildren } from './types.js';
import { handlerName } from './bindings.js';
import { elementClassIdent } from './handles.js';
import { registerImport } from './imports.js';

/** Standard React HTML attributes exposed on generated Props interfaces. */
const REACT_HTML_ATTRS = [
  ['className', 'string'],
  ['style', 'React.CSSProperties'],
  ['id', 'string'],
  ['slot', 'string'],
  ['role', 'string'],
  ['title', 'string'],
  ['tabIndex', 'number'],
  ['hidden', 'boolean'],
];

/**
 * Generate a React wrapper .ts file for a component.
 * @param {import('../parser.js').ComponentMeta} meta
 * @param {object} config - react config section
 * @param {string} root - project root
 * @returns {{ path: string, written: boolean, priorVersion?: string|null }}
 */
export function generateReact(meta, config, root) {
  const outDir = join(root, config.outDir, meta.tier);
  const outPath = join(outDir, `${meta.pascalName}.ts`);

  // Safety: never overwrite files without our header.
  const claim = claimOutput(outPath);
  if (!claim.ours) return { path: outPath, written: false };

  mkdirSync(outDir, { recursive: true });

  const prefix = config.prefix;
  const register = registerImport(meta, config);

  const eventEntries = buildEventEntries(meta, prefix);
  const hasEvents = eventEntries.length > 0;

  const alias = (name) => (name === meta.pascalName ? `Lit${name}` : name);
  const reactIdent = meta.pascalName === 'React' ? 'ReactNS' : 'React';
  const createCompIdent = alias('createComponent');
  const eventNameIdent = alias('EventName');
  const clsIdent = elementClassIdent(meta, new Set([reactIdent, createCompIdent, eventNameIdent]));

  const lines = [HEADER];
  if (config.useClient) lines.push("'use client';");
  lines.push('');
  lines.push(`import * as ${reactIdent} from 'react';`);
  const litImports = [
    createCompIdent === 'createComponent' ? 'createComponent' : `createComponent as ${createCompIdent}`,
    ...(hasEvents ? [eventNameIdent === 'EventName' ? 'type EventName' : `type EventName as ${eventNameIdent}`] : []),
  ];
  lines.push(`import { ${litImports.join(', ')} } from '@lit/react';`);
  lines.push(
    clsIdent === meta.className
      ? `import { ${meta.className} } from '${register}';`
      : `import { ${meta.className} as ${clsIdent} } from '${register}';`
  );
  lines.push('');

  // Build props interface (exported for consumers)
  const declared = new Set(meta.props.map((p) => p.name));
  lines.push(`export interface ${meta.pascalName}Props {`);

  for (const prop of meta.props) {
    lines.push(`  ${prop.name}?: ${tsType(prop)};`);
  }

  for (const [name, type] of REACT_HTML_ATTRS) {
    if (!declared.has(name)) {
      const resolvedType = type.replace(/^React\./, `${reactIdent}.`);
      lines.push(`  ${name}?: ${resolvedType};`);
      declared.add(name);
    }
  }
  if (projectsChildren(meta) && !declared.has('children')) {
    lines.push(`  children?: ${reactIdent}.ReactNode;`);
    declared.add('children');
  }

  for (const { propName, eventType } of eventEntries) {
    if (!declared.has(propName)) {
      lines.push(`  ${propName}?: (e: ${eventType}) => void;`);
      declared.add(propName);
    }
  }
  lines.push('  [key: `data-${string}`]: unknown;');
  lines.push('  [key: `aria-${string}`]: unknown;');

  lines.push('}');
  lines.push('');

  // Build createComponent call
  lines.push(`export const ${meta.pascalName} = ${createCompIdent}({`);
  lines.push(`  tagName: '${meta.tag}',`);
  lines.push(`  elementClass: ${clsIdent},`);
  lines.push(`  react: ${reactIdent},`);

  if (hasEvents) {
    lines.push(`  events: {`);
    for (const { propName, eventName, eventType } of eventEntries) {
      lines.push(`    ${propName}: '${eventName}' as ${eventNameIdent}<${eventType}>,`);
    }
    lines.push(`  },`);
  }

  lines.push('});');
  lines.push('');

  writeFileSync(outPath, lines.join('\n'));
  return { path: outPath, written: true, priorVersion: claim.priorVersion };
}

/**
 * Build the event mapping for `@lit/react` `createComponent`.
 *
 * Deliberately does NOT synthesize `onClick: 'click' as EventName<Event>`:
 * `@lit/react` already inherits React's native `MouseEventHandler` for `onClick`
 * (carrying `e.metaKey`, `e.clientX`, etc.), and mapping it as `EventName<Event>`
 * downgrades that type to bare `Event`.
 */
function buildEventEntries(meta, prefix = 'arc') {
  const used = new Set(meta.props.map((p) => p.name));
  const entries = [];
  for (const eventName of meta.events) {
    const propName = handlerName(eventName, used);
    const hasCustomDetail =
      eventName.startsWith(`${prefix}-`) ||
      Boolean(meta.eventTypes?.[eventName]) ||
      (meta.eventDetails?.[eventName]?.length ?? 0) > 0;
    const eventType = hasCustomDetail ? customEventType(meta, eventName) : 'Event';
    entries.push({ propName, eventName, eventType });
  }
  return entries;
}
