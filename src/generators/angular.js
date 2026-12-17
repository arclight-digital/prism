/**
 * Generates Angular standalone component (.ts) files from ComponentMeta.
 *
 * The component attaches to the custom element itself — element selector, no
 * inner element in the template. Boolean and number `@Input()` setters apply
 * top-level AOT-safe wrappers around Angular's `booleanAttribute` /
 * `numberAttribute` so bare HTML attributes (`<arc-button disabled>`) pass
 * `strictTemplates` while `undefined`/`null` never write `NaN` or clobber
 * default-true booleans.
 *
 * Events fire natively from the host, and both `xChange` two-way outputs and
 * `ControlValueAccessor` notifications (commit, live input, and `focusout`
 * touched tracking) are wired through Angular's `host` metadata so Angular
 * handles listener teardown and zoneless / `OnPush` change detection cleanly.
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { HEADER, claimOutput } from './header.js';
import { tsType, customEventType, projectsChildren } from './types.js';
import { deriveBindings, boundPropNames, handlerName } from './bindings.js';
import { formBinding } from './form-control.js';
import { needsHandle, methodPhrase, handleName, elementClassIdent } from './handles.js';
import { registerImport } from './imports.js';

/** Whether a TS type string is a two-member nullable primitive (`T | null`). */
function isNullablePrimitive(typeStr, base) {
  const parts = typeStr.split('|').map((s) => s.trim());
  return parts.length === 2 && parts.includes(base) && parts.includes('null');
}

/** Build the read-back expression for a CVA value. */
function cvaReadBack(cva) {
  return cva.composite
    ? `{ ${cva.parts.map((p) => `${p.name}: this._el.${p.name}`).join(', ')} }`
    : `this._el.${cva.parts[0].name}`;
}

/**
 * The ControlValueAccessor members, appended inside the class body.
 *
 * Listener wiring lives in `host` metadata (not `constructor()` `addEventListener`),
 * giving automatic teardown on destroy, zoneless/OnPush change detection,
 * live `arc-input` updates, and `focusout` → `_onTouchedFn()` tracking across
 * Shadow DOM boundaries.
 */
function accessorMembers(cva) {
  const { parts, composite, type, empty, event, liveEvent, disabled } = cva;
  const eventsDesc = liveEvent ? `\`${liveEvent}\` / \`${event}\`` : `\`${event}\``;

  const lines = [
    '',
    '  /* ── ControlValueAccessor ──',
    `     Bound to \`${parts.map((p) => p.name).join('` / `')}\`, updated on ${eventsDesc} and touched on \`focusout\`.`,
    '     writeValue deliberately does not call _onChangeFn: it is the form writing',
    '     into the element, and echoing it back would mark the control dirty. */',
    `  private _onChangeFn: (value: ${type}) => void = () => {};`,
    '  _onTouchedFn: () => void = () => {};',
    '',
    `  writeValue(value: ${type} | null | undefined): void {`,
  ];

  if (empty === null) {
    lines.push('    // No value this property\'s type admits as empty, so a reset leaves');
    lines.push('    // the element holding what it has rather than emitting a value that');
    lines.push('    // would not compile against its declared type.');
    lines.push('    if (value === null || value === undefined) return;');
    for (const p of parts) {
      if (composite && p.empty !== null) {
        lines.push(`    this._el.${p.name} = value.${p.name} ?? ${p.empty};`);
      } else {
        lines.push(`    this._el.${p.name} = value${composite ? `.${p.name}` : ''};`);
      }
    }
  } else {
    lines.push(`    const next = value ?? ${empty};`);
    for (const p of parts) {
      if (composite) {
        lines.push(`    this._el.${p.name} = next.${p.name} ?? ${p.empty};`);
      } else {
        lines.push(`    this._el.${p.name} = next;`);
      }
    }
  }

  lines.push(
    '  }',
    '',
    `  registerOnChange(fn: (value: ${type}) => void): void {`,
    '    this._onChangeFn = fn;',
    '  }',
    '',
    '  registerOnTouched(fn: () => void): void {',
    '    this._onTouchedFn = fn;',
    '  }',
  );

  if (disabled) {
    lines.push(
      '',
      '  setDisabledState(isDisabled: boolean): void {',
      '    this._el.disabled = isDisabled;',
      '  }',
    );
  } else {
    lines.push(
      '',
      '  /* No `disabled` property on this element, so a disabled form control',
      '     cannot be expressed here. The method is optional in the interface. */',
    );
  }

  return lines;
}

/**
 * Generate an Angular standalone component .ts file.
 * When `config.secondaryEntryPoints` is enabled and `meta.tag` is in
 * `config.barrelExclude`, the file is emitted directly inside its secondary
 * entry point directory (`<pkgDir>/<PascalName>/<PascalName>.ts`) so
 * `ng-packagr`'s `rootDir` boundary check compiles cleanly.
 *
 * @param {import('../parser.js').ComponentMeta} meta
 * @param {object} config - angular config section
 * @param {string} root - project root
 * @returns {{ path: string, written: boolean, priorVersion?: string|null }}
 */
export function generateAngular(meta, config, root) {
  const isSecondary = Boolean(
    config.secondaryEntryPoints && (config.barrelExclude ?? []).includes(meta.tag)
  );
  const outDir = isSecondary
    ? join(dirname(join(root, config.outDir)), meta.pascalName)
    : join(root, config.outDir, meta.tier);
  const outPath = join(outDir, `${meta.pascalName}.ts`);

  // Safety: never overwrite files without our header.
  const claim = claimOutput(outPath);
  if (!claim.ours) return { path: outPath, written: false };

  mkdirSync(outDir, { recursive: true });

  const register = registerImport(meta, config);
  const lines = [HEADER, ''];

  const twoWay = deriveBindings(meta, config);
  const boundProps = boundPropNames(twoWay);
  const propTypes = new Map(meta.props.map((p) => [p.name, tsType(p)]));

  const form = formBinding(meta, config);
  const cva = form && !form.problem ? form : null;
  const handle = needsHandle(meta, 'angular', config);
  const needsEl = meta.props.length > 0 || handle || Boolean(cva);

  const needsBoolTransform = meta.props.some((p) => propTypes.get(p.name) === 'boolean');
  const needsNullableBoolTransform = meta.props.some((p) => isNullablePrimitive(propTypes.get(p.name), 'boolean'));
  const needsNumTransform = meta.props.some((p) => propTypes.get(p.name) === 'number');
  const needsNullableNumTransform = meta.props.some((p) => isNullablePrimitive(propTypes.get(p.name), 'number'));

  // Alias any Angular symbol that collides with this component's class name.
  const alias = (name) => (name === meta.pascalName ? `Ng${name}` : name);
  const angularImports = ['Component'];
  if (needsEl) angularImports.push('ElementRef', 'inject');
  if (meta.props.length > 0) angularImports.push('Input');
  if (needsBoolTransform || needsNullableBoolTransform) angularImports.push('booleanAttribute');
  if (needsNumTransform || needsNullableNumTransform) angularImports.push('numberAttribute');
  if (boundProps.size > 0) angularImports.push('Output', 'EventEmitter');
  if (cva) angularImports.push('forwardRef');

  const ngName = new Map(angularImports.map((name) => [name, alias(name)]));
  const importSpecifiers = angularImports.map((name) =>
    ngName.get(name) === name ? name : `${name} as ${ngName.get(name)}`
  );

  const token = alias('NG_VALUE_ACCESSOR');
  const iface = alias('ControlValueAccessor');
  const reservedClassNames = new Set([
    ...ngName.values(),
    ...(cva ? [token, iface] : []),
  ]);
  const clsIdent = elementClassIdent(meta, reservedClassNames);

  lines.push(`import { ${importSpecifiers.join(', ')} } from '@angular/core';`);
  if (cva) {
    const specifiers = [
      token === 'NG_VALUE_ACCESSOR' ? token : `NG_VALUE_ACCESSOR as ${token}`,
      iface === 'ControlValueAccessor' ? `type ${iface}` : `type ControlValueAccessor as ${iface}`,
    ];
    lines.push(`import { ${specifiers.join(', ')} } from '@angular/forms';`);
  }
  lines.push(`import '${register}';`);
  if (needsEl) {
    lines.push(
      clsIdent === meta.className
        ? `import type { ${meta.className} } from '${register}';`
        : `import type { ${meta.className} as ${clsIdent} } from '${register}';`
    );
  }
  lines.push('');

  // Top-level AOT-safe transform functions: accept bare HTML attributes under
  // `strictTemplates` while leaving `undefined` untouched (and preserving
  // explicit `null` on nullable inputs so consumers can clear bounds back to
  // unbounded).
  if (needsBoolTransform) {
    lines.push(`function _booleanAttr(v: boolean | string | null | undefined): boolean | undefined {`);
    lines.push(`  return v == null ? undefined : ${ngName.get('booleanAttribute')}(v);`);
    lines.push('}');
  }
  if (needsNullableBoolTransform) {
    lines.push(`function _nullableBooleanAttr(v: boolean | string | null | undefined): boolean | null | undefined {`);
    lines.push('  if (v === null) return null;');
    lines.push(`  return v === undefined ? undefined : ${ngName.get('booleanAttribute')}(v);`);
    lines.push('}');
  }
  if (needsNumTransform) {
    lines.push(`function _numberAttr(v: number | string | null | undefined): number | undefined {`);
    lines.push(`  return v == null || v === '' ? undefined : ${ngName.get('numberAttribute')}(v);`);
    lines.push('}');
  }
  if (needsNullableNumTransform) {
    lines.push(`function _nullableNumberAttr(v: number | string | null | undefined): number | null | undefined {`);
    lines.push('  if (v === null) return null;');
    lines.push(`  return v === undefined || v === '' ? undefined : ${ngName.get('numberAttribute')}(v);`);
    lines.push('}');
  }
  if (needsBoolTransform || needsNullableBoolTransform || needsNumTransform || needsNullableNumTransform) {
    lines.push('');
  }

  const template = projectsChildren(meta) ? '<ng-content />' : '';

  // Unify every host event needing a handler: two-way `xChange` sync + CVA
  // commit/live events. Deduplicate method names via `handlerName`.
  const hostEventOrder = [...twoWay.keys()];
  if (cva) {
    if (!hostEventOrder.includes(cva.event)) hostEventOrder.push(cva.event);
    if (cva.liveEvent && !hostEventOrder.includes(cva.liveEvent)) hostEventOrder.push(cva.liveEvent);
  }
  const usedMethods = new Set([
    ...meta.props.map((p) => p.name),
    ...[...boundProps].map((p) => `${p}Change`),
    '_el', '_onChangeFn', '_onTouchedFn',
    'writeValue', 'registerOnChange', 'registerOnTouched', 'setDisabledState',
  ]);
  const eventMethods = hostEventOrder.map((event) => ({
    event,
    method: handlerName(event, usedMethods, '_on'),
    twoWayProps: twoWay.get(event) ?? null,
    isCommit: cva?.event === event,
    isLive: cva?.liveEvent === event,
  }));

  const hostListeners = eventMethods.map(({ event, method, twoWayProps }) => (
    twoWayProps
      ? `    '(${event})': '${method}($event)',`
      : `    '(${event})': '${method}()',`
  ));
  if (cva) {
    hostListeners.push(`    '(focusout)': '_onTouchedFn()',`);
  }

  // @Component decorator
  lines.push(`@${ngName.get('Component')}({`);
  lines.push(`  selector: '${meta.tag}',`);
  lines.push(`  standalone: true,`);
  lines.push(`  template: \`${template}\`,`);
  if (hostListeners.length > 0) {
    lines.push(`  host: {`);
    lines.push(...hostListeners);
    lines.push(`  },`);
  }
  if (cva) {
    lines.push(`  providers: [`);
    lines.push(`    { provide: ${token}, useExisting: ${ngName.get('forwardRef')}(() => ${meta.pascalName}), multi: true },`);
    lines.push(`  ],`);
  }
  lines.push(`})`);
  lines.push(`export class ${meta.pascalName}${cva ? ` implements ${iface}` : ''} {`);
  if (needsEl) {
    lines.push(`  private readonly _el: ${clsIdent} = ${ngName.get('inject')}(${ngName.get('ElementRef')}).nativeElement;`);
  }

  if (handle) {
    const methodsNote = meta.methods?.length ? `, for the methods it is driven by: ${methodPhrase(meta)}` : '';
    lines.push('');
    lines.push(`  /** The element${methodsNote}. */`);
    lines.push(`  get ${handleName(meta)}(): ${clsIdent} {`);
    lines.push('    return this._el;');
    lines.push('  }');
  }

  // @Input() accessor pairs forwarding to the host element's properties.
  for (const prop of meta.props) {
    const type = propTypes.get(prop.name);
    const isBool = type === 'boolean';
    const isNullableBool = isNullablePrimitive(type, 'boolean');
    const isNum = type === 'number';
    const isNullableNum = isNullablePrimitive(type, 'number');
    const inputArg = isBool
      ? '{ transform: _booleanAttr }'
      : isNullableBool
        ? '{ transform: _nullableBooleanAttr }'
        : isNum
          ? '{ transform: _numberAttr }'
          : isNullableNum
            ? '{ transform: _nullableNumberAttr }'
            : '';
    lines.push('');
    if (isBool || isNullableBool || isNum || isNullableNum) {
      lines.push(`  @${ngName.get('Input')}(${inputArg}) set ${prop.name}(value: ${type} | undefined) {`);
      lines.push(`    if (value !== undefined) this._el.${prop.name} = value;`);
      lines.push(`  }`);
    } else {
      lines.push(`  @${ngName.get('Input')}() set ${prop.name}(value: ${type}) {`);
      lines.push(`    this._el.${prop.name} = value;`);
      lines.push(`  }`);
    }
    lines.push(`  get ${prop.name}(): ${type} {`);
    lines.push(`    return this._el.${prop.name};`);
    lines.push(`  }`);
  }

  // `xChange` outputs — the second half of Angular's `[(x)]` two-way form.
  for (const prop of meta.props) {
    if (boundProps.has(prop.name)) {
      lines.push('');
      lines.push(`  @${ngName.get('Output')}() ${prop.name}Change = new ${ngName.get('EventEmitter')}<${propTypes.get(prop.name)}>();`);
    }
  }

  const readBack = cva ? cvaReadBack(cva) : null;
  for (const { event, method, twoWayProps, isCommit, isLive } of eventMethods) {
    const evType = customEventType(meta, event);
    lines.push('');
    // Type parameter as `Event` (not `CustomEvent`) so Angular 20+
    // `typeCheckHostBindings` compiles cleanly for native event names (`change`, `input`).
    lines.push(twoWayProps ? `  ${method}(event: Event) {` : `  ${method}() {`);
    if (twoWayProps) {
      lines.push(`    const detail = (event as ${evType}).detail as Record<string, unknown> | null;`);
      lines.push("    if (detail && typeof detail === 'object') {");
      for (const { prop, key } of twoWayProps) {
        lines.push(`      if ('${key}' in detail) {`);
        lines.push(`        this.${prop}Change.emit(detail.${key} as ${propTypes.get(prop)});`);
        lines.push('      }');
      }
      lines.push('    }');
    }
    if (isCommit) {
      lines.push(`    this._onChangeFn(${readBack});`);
      lines.push('    this._onTouchedFn();');
    } else if (isLive) {
      lines.push(`    this._onChangeFn(${readBack});`);
    }
    lines.push('  }');
  }

  if (cva) lines.push(...accessorMembers(cva));

  lines.push('}');
  lines.push('');

  writeFileSync(outPath, lines.join('\n'));
  return { path: outPath, written: true, priorVersion: claim.priorVersion };
}

/**
 * Generate ng-packagr secondary entry points (`<pkg>/<Pascal>/ng-package.json`
 * + `public-api.ts`) for components kept out of the Angular primary barrel via
 * `config.barrelExclude`. Because `generateAngular` places each excluded
 * component directly at `<pkg>/<Pascal>/<Pascal>.ts`, `public-api.ts` exports
 * `./${meta.pascalName}` strictly inside the secondary entry point's `rootDir`.
 *
 * @param {import('../parser.js').ComponentMeta[]} metas
 * @param {object} config - normalized config (needs `angular` and `barrelExclude`)
 * @param {string} root - project root
 * @returns {Array<{ path: string, ngPackagePath: string, tag: string, written: boolean, priorVersion?: string|null }>}
 */
export function generateAngularEntryPoints(metas, config, root) {
  const section = config.angular;
  if (!section?.secondaryEntryPoints) return [];
  const excluded = new Set(config.barrelExclude ?? []);
  if (excluded.size === 0) return [];

  const srcDir = join(root, section.outDir);
  const pkgDir = dirname(srcDir);
  const results = [];

  for (const meta of [...metas].sort((a, b) => a.tag.localeCompare(b.tag))) {
    if (!excluded.has(meta.tag)) continue;
    const entryDir = join(pkgDir, meta.pascalName);
    const publicApiPath = join(entryDir, 'public-api.ts');
    const ngPackagePath = join(entryDir, 'ng-package.json');

    const claim = claimOutput(publicApiPath);
    if (!claim.ours) {
      results.push({ path: publicApiPath, ngPackagePath, tag: meta.tag, written: false });
      continue;
    }

    mkdirSync(entryDir, { recursive: true });
    writeFileSync(publicApiPath, `${HEADER}\n\nexport { ${meta.pascalName} } from './${meta.pascalName}';\n`);
    writeFileSync(ngPackagePath, `${JSON.stringify({ lib: { entryFile: 'public-api.ts' } }, null, 2)}\n`);

    results.push({
      path: publicApiPath,
      ngPackagePath,
      tag: meta.tag,
      written: true,
      priorVersion: claim.priorVersion,
    });
  }

  return results;
}
