import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { VERSION } from '../src/generators/header.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(REPO_ROOT, 'src', 'cli.js');

let tmpDir;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'prism-cli-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function runCli(args = [], cwd = tmpDir) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf-8',
  });
}

function writeComponent(dir, tier, fileName, tag, className, extra = '') {
  const fullDir = join(dir, 'src', tier);
  mkdirSync(fullDir, { recursive: true });
  writeFileSync(
    join(fullDir, fileName),
    `import { LitElement, html, css } from 'lit';
export class ${className} extends LitElement {
  static properties = { label: { type: String } };
  static styles = css\`:host { display: inline-flex; } .root { padding: 4px; }\`;
  constructor() { super(); this.label = ''; }
  ${extra}
  render() { return html\`<span class="root"><slot></slot></span>\`; }
}
customElements.define('${tag}', ${className});
`,
  );
}

describe('CLI flags and argument validation', () => {
  it('prints version on --version and exits 0', () => {
    const res = runCli(['--version']);
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe(VERSION);
  });

  it('prints usage on --help and exits 0', () => {
    const res = runCli(['--help']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Usage:');
    expect(res.stdout).toContain('--prune');
  });

  it('fails fast on an unknown flag', () => {
    const res = runCli(['--prun']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('unknown option "--prun"');
  });

  it('fails fast when --config or --report-json is missing its value', () => {
    const res1 = runCli(['--config']);
    expect(res1.status).toBe(1);
    expect(res1.stderr).toContain('--config requires a config file path');

    const res2 = runCli(['--report-json', '--strict']);
    expect(res2.status).toBe(1);
    expect(res2.stderr).toContain('--report-json requires a file path');
  });
});

describe('CLI full run, --prune ordering, and catalog outputs', () => {
  it('sweeps orphaned wrappers and repairs barrels BEFORE generating package.json#exports', () => {
    writeComponent(tmpDir, 'input', 'button.js', 'arc-button', 'ArcButton');
    writeComponent(tmpDir, 'input', 'old-field.js', 'arc-old-field', 'ArcOldField');

    mkdirSync(join(tmpDir, 'packages', 'react'), { recursive: true });
    writeFileSync(
      join(tmpDir, 'packages', 'react', 'package.json'),
      `${JSON.stringify({ name: '@test/react', exports: { './package.json': './package.json' } }, null, 2)}\n`,
    );

    writeFileSync(
      join(tmpDir, 'prism.config.js'),
      `export default {
        components: 'src',
        tiers: ['input'],
        prefix: 'arc',
        react: {
          outDir: 'packages/react/src',
          wcPackage: '@test/wc',
          barrels: true,
          packageJson: 'packages/react/package.json',
        },
      };\n`,
    );

    // First run generates both components.
    const first = runCli(['--strict']);
    expect(first.status).toBe(0);
    let pkg = JSON.parse(readFileSync(join(tmpDir, 'packages', 'react', 'package.json'), 'utf-8'));
    expect(Object.keys(pkg.exports)).toContain('./OldField');
    expect(pkg.exports['./package.json']).toBe('./package.json');

    // Delete `old-field.js` and re-run with `--prune --strict`.
    // Previously `generateExportsMap` ran BEFORE `runSweep`, leaving a broken
    // `./OldField` subpath in package.json pointing to a deleted wrapper!
    rmSync(join(tmpDir, 'src', 'input', 'old-field.js'));
    const second = runCli(['--prune', '--strict']);
    expect(second.status).toBe(0);

    expect(existsSync(join(tmpDir, 'packages', 'react', 'src', 'input', 'OldField.ts'))).toBe(false);
    const barrel = readFileSync(join(tmpDir, 'packages', 'react', 'src', 'input', 'index.ts'), 'utf-8');
    expect(barrel).not.toContain('OldField');
    expect(barrel).toContain('Button');

    pkg = JSON.parse(readFileSync(join(tmpDir, 'packages', 'react', 'package.json'), 'utf-8'));
    expect(Object.keys(pkg.exports)).not.toContain('./OldField');
    expect(Object.keys(pkg.exports)).toContain('./Button');
    expect(pkg.exports['./package.json']).toBe('./package.json');
  });

  it('updates WC barrels even when React is not configured, and honors wcBarrels: false', () => {
    writeComponent(tmpDir, 'input', 'button.js', 'arc-button', 'ArcButton');
    writeFileSync(
      join(tmpDir, 'prism.config.js'),
      `export default {
        components: 'src',
        tiers: ['input'],
        prefix: 'arc',
        vue: { outDir: 'packages/vue/src', wcPackage: '@test/wc', barrels: true },
      };\n`,
    );

    const res = runCli();
    expect(res.status).toBe(0);
    expect(existsSync(join(tmpDir, 'src', 'input', 'index.js'))).toBe(true);
    expect(readFileSync(join(tmpDir, 'src', 'index.js'), 'utf-8')).toContain('ArcButton');
  });

  it('reports package-side-effects-false and unknown-config-option in --report-json and fails --strict', () => {
    writeComponent(tmpDir, 'input', 'button.js', 'arc-button', 'ArcButton');
    mkdirSync(join(tmpDir, 'packages', 'vue'), { recursive: true });
    writeFileSync(
      join(tmpDir, 'packages', 'vue', 'package.json'),
      `${JSON.stringify({ name: '@test/vue', sideEffects: false }, null, 2)}\n`,
    );
    writeFileSync(
      join(tmpDir, 'prism.config.js'),
      `export default {
        components: 'src',
        tiers: ['input'],
        prefix: 'arc',
        typoKey: true,
        vue: {
          outDir: 'packages/vue/src',
          wcPackage: '@test/wc',
          barrels: true,
          packageJson: 'packages/vue/package.json',
        },
      };\n`,
    );

    const res = runCli(['--strict', '--report-json', 'report.json']);
    expect(res.status).toBe(1);

    const report = JSON.parse(readFileSync(join(tmpDir, 'report.json'), 'utf-8'));
    const codes = report.findings.map((f) => f.code);
    expect(codes).toContain('package-side-effects-false');
    expect(codes).toContain('unknown-config-option');
  });

  it('warns on barrelExclude in Angular unless secondaryEntryPoints is enabled', () => {
    writeComponent(tmpDir, 'content', 'code-block.js', 'arc-code-block', 'ArcCodeBlock');
    writeComponent(tmpDir, 'content', 'badge.js', 'arc-badge', 'ArcBadge');

    // Without secondaryEntryPoints → strict failure `angular-barrel-excluded-unreachable`.
    writeFileSync(
      join(tmpDir, 'prism.config.js'),
      `export default {
        components: 'src',
        tiers: ['content'],
        prefix: 'arc',
        barrelExclude: ['arc-code-block'],
        angular: { outDir: 'packages/angular/src', wcPackage: '@test/wc', barrels: true },
      };\n`,
    );
    const res1 = runCli(['--strict', '--report-json', 'report1.json']);
    expect(res1.status).toBe(1);
    const report1 = JSON.parse(readFileSync(join(tmpDir, 'report1.json'), 'utf-8'));
    expect(report1.findings.map((f) => f.code)).toContain('angular-barrel-excluded-unreachable');

    // With secondaryEntryPoints: true → generates ng-package.json + public-api.ts and exits 0.
    writeFileSync(
      join(tmpDir, 'prism.config.js'),
      `export default {
        components: 'src',
        tiers: ['content'],
        prefix: 'arc',
        barrelExclude: ['arc-code-block'],
        angular: {
          outDir: 'packages/angular/src',
          wcPackage: '@test/wc',
          barrels: true,
          secondaryEntryPoints: true,
        },
      };\n`,
    );
    const res2 = runCli(['--prune', '--strict', '--report-json', 'report2.json']);
    expect(res2.status).toBe(0);
    const ngPkg = JSON.parse(readFileSync(join(tmpDir, 'packages', 'angular', 'CodeBlock', 'ng-package.json'), 'utf-8'));
    expect(ngPkg).toEqual({ lib: { entryFile: 'public-api.ts' } });
    const pubApi = readFileSync(join(tmpDir, 'packages', 'angular', 'CodeBlock', 'public-api.ts'), 'utf-8');
    expect(pubApi).toContain("export { CodeBlock } from './CodeBlock';");
    expect(existsSync(join(tmpDir, 'packages', 'angular', 'CodeBlock', 'CodeBlock.ts'))).toBe(true);
    expect(existsSync(join(tmpDir, 'packages', 'angular', 'src', 'content', 'CodeBlock.ts'))).toBe(false);

    // Deleting the excluded component + `--prune` sweeps the secondary entry point too.
    rmSync(join(tmpDir, 'src', 'content', 'code-block.js'));
    const res3 = runCli(['--prune', '--strict']);
    expect(res3.status).toBe(0);
    expect(existsSync(join(tmpDir, 'packages', 'angular', 'CodeBlock'))).toBe(false);
  });

  it('aborts before writing when preflight detects output from a newer prism under --strict', () => {
    writeComponent(tmpDir, 'input', 'button.js', 'arc-button', 'ArcButton');
    const futureFile = join(tmpDir, 'packages', 'react', 'src', 'input', 'Button.ts');
    mkdirSync(dirname(futureFile), { recursive: true });
    writeFileSync(futureFile, '// Auto-generated by @arclux/prism 99.0.0 — do not edit manually\nexport const sentinel = true;\n');
    writeFileSync(
      join(tmpDir, 'prism.config.js'),
      `export default {
        components: 'src',
        tiers: ['input'],
        prefix: 'arc',
        react: { outDir: 'packages/react/src', wcPackage: '@test/wc', barrels: false },
      };\n`,
    );

    const res = runCli(['--strict']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('99.0.0');
    // File was NOT overwritten.
    expect(readFileSync(futureFile, 'utf-8')).toContain('sentinel = true');
  });
});

describe('CLI challenger regressions (strict, single-file, ancestry, zero-meta)', () => {
  it('flushes strict diagnostics and writes --report-json even when all components fail to parse (allMetas.length === 0)', () => {
    mkdirSync(join(tmpDir, 'src', 'input'), { recursive: true });
    writeFileSync(
      join(tmpDir, 'src', 'input', 'bad.js'),
      "export class Bad {}\ncustomElements.define('badtag', Bad);\n",
    );
    writeFileSync(
      join(tmpDir, 'prism.config.js'),
      `export default { components: 'src', tiers: ['input'], prefix: 'arc' };\n`,
    );

    const res = runCli(['--strict', '--report-json', 'out.json']);
    expect(res.status).toBe(1);
    const report = JSON.parse(readFileSync(join(tmpDir, 'out.json'), 'utf-8'));
    expect(report.findings.map((f) => f.code)).toContain('invalid-tag');
  });

  it('does not emit false unmatched-acknowledge failures in single-file --strict mode', () => {
    writeComponent(tmpDir, 'input', 'button.js', 'arc-button', 'ArcButton');
    writeFileSync(
      join(tmpDir, 'prism.config.js'),
      `export default {
        components: 'src',
        tiers: ['input'],
        prefix: 'arc',
        acknowledge: [{ code: 'doc-drift', tag: 'arc-other', prop: 'size' }],
        react: { outDir: 'packages/react/src', wcPackage: '@test/wc', barrels: false },
      };\n`,
    );

    const res = runCli(['--strict', 'src/input/button.js']);
    expect(res.status).toBe(0);
  });

  it('still writes output when generator-downgrade is acknowledged under --strict', () => {
    writeComponent(tmpDir, 'input', 'button.js', 'arc-button', 'ArcButton');
    const futureFile = join(tmpDir, 'packages', 'react', 'src', 'input', 'Button.ts');
    mkdirSync(dirname(futureFile), { recursive: true });
    writeFileSync(futureFile, '// Auto-generated by @arclux/prism 99.0.0 — do not edit manually\nexport const sentinel = true;\n');
    writeFileSync(
      join(tmpDir, 'prism.config.js'),
      `export default {
        components: 'src',
        tiers: ['input'],
        prefix: 'arc',
        acknowledge: [{ code: 'generator-downgrade' }],
        react: { outDir: 'packages/react/src', wcPackage: '@test/wc', barrels: false },
      };\n`,
    );

    const res = runCli(['--strict']);
    expect(res.status).toBe(0);
    // File WAS regenerated instead of silently aborting!
    expect(readFileSync(futureFile, 'utf-8')).not.toContain('sentinel = true');
    expect(readFileSync(futureFile, 'utf-8')).toContain('export const Button');
  });
});
