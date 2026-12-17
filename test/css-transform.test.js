import { describe, it, expect } from 'vitest';
import { shadowToLight } from '../src/css-transform.js';

const tag = 'arc-button';

describe('shadowToLight', () => {
  it(':host → .tag', () => {
    const result = shadowToLight(':host { display: block; }', tag);
    expect(result).toContain('.arc-button { display: block; }');
  });

  it(':host([attr="val"]) → .tag[data-attr="val"]', () => {
    const result = shadowToLight(':host([variant="primary"]) { color: red; }', tag);
    expect(result).toContain('.arc-button[data-variant="primary"]');
  });

  it(':host([attr]) boolean → .tag[attr]', () => {
    const result = shadowToLight(':host([disabled]) { opacity: 0.5; }', tag);
    expect(result).toContain('.arc-button[disabled]');
  });

  it(':host(:hover) → .tag:hover', () => {
    const result = shadowToLight(':host(:hover) { color: blue; }', tag);
    expect(result).toContain('.arc-button:hover');
  });

  it(':host(::before) → .tag::before', () => {
    const result = shadowToLight(':host(::before) { content: ""; }', tag);
    expect(result).toContain('.arc-button::before');
  });

  it(':host(:not([attr="val"])) → .tag:not([data-attr="val"])', () => {
    const result = shadowToLight(
      ':host(:not([variant="primary"])) { border: 1px solid; }',
      tag,
    );
    expect(result).toContain('.arc-button:not([data-variant="primary"])');
  });

  it(':host with compound :not() chain → valid selector (no dropped rule)', () => {
    const result = shadowToLight(
      ':host(:not([href]):not([interactive])) .card:hover { transform: none; }',
      'arc-card',
    );
    // Boolean presence attrs stay unprefixed so `:host([href])` and `:host(:not([href]))`
    // match the same HTML attribute contract.
    expect(result).toContain('.arc-card:not([href]):not([interactive]) .card:hover');
    // Regression: previously emitted invalid `.arc-card(:not(...))`
    expect(result).not.toContain('.arc-card(');
  });

  it(':host with a valued :not() chain prefixes each attribute once', () => {
    // Regression: `.arc-button:not([data-data-size="lg"])`, which a large
    // button also matches, so the default size's rule applied to it.
    const result = shadowToLight(
      ':host(:not([size="lg"]):not([size="sm"])) .btn { height: 36px; }',
      'arc-button',
    );
    expect(result).toContain('.arc-button:not([data-size="lg"]):not([data-size="sm"]) .btn');
    expect(result).not.toContain('data-data-');
  });

  it(':host with mixed attr + pseudo compound', () => {
    const result = shadowToLight(
      ':host([variant="pills"]:hover) { color: red; }',
      tag,
    );
    expect(result).toContain('.arc-button[data-variant="pills"]:hover');
  });

  it('scopes inner selectors: .btn → .tag .btn', () => {
    const result = shadowToLight('.btn { border: none; }', tag);
    expect(result).toContain('.arc-button .btn');
  });

  it('preserves already-scoped selectors', () => {
    const input = '.arc-button .inner { color: red; }';
    const result = shadowToLight(input, tag);
    // Should not double-scope
    expect(result).not.toContain('.arc-button .arc-button');
  });

  it('scopes EVERY selector in a comma-separated list', () => {
    // Regression: only the first selector used to be scoped, leaking `.label`.
    const result = shadowToLight('.icon, .label { display: flex; }', tag);
    expect(result).toContain('.arc-button .icon');
    expect(result).toContain('.arc-button .label');
  });

  it('scopes bare element selectors, not just classes', () => {
    // Regression: `svg`/`a:hover` used to leak site-wide because scoping only
    // matched selectors beginning with `.`.
    const result = shadowToLight('svg { fill: currentColor; }', tag);
    expect(result).toContain('.arc-button svg');
  });

  it('scopes multiple rules on a single line', () => {
    const result = shadowToLight('.a { color: red; } .b { color: blue; }', tag);
    expect(result).toContain('.arc-button .a');
    expect(result).toContain('.arc-button .b');
  });

  it('does not scope @keyframes step selectors', () => {
    const input = '@keyframes spin { 0% { opacity: 0; } 100% { opacity: 1; } }';
    const result = shadowToLight(input, tag);
    expect(result).toContain('0% {');
    expect(result).toContain('100% {');
    expect(result).not.toContain('.arc-button 0%');
    expect(result).not.toContain('.arc-button 100%');
  });

  it('scopes rules nested inside @media', () => {
    const input = '@media (min-width: 600px) { .btn { padding: 1rem; } }';
    const result = shadowToLight(input, tag);
    expect(result).toContain('@media (min-width: 600px)');
    expect(result).toContain('.arc-button .btn');
  });

  it('does not scope an @media prelude that a comment sits above', () => {
    // Regression: the comment made the prelude look like a selector list, so
    // the at-rule was emitted as `.tag @media (…) {` — a selector prefixing an
    // at-rule, which is invalid, so the whole block never applied.
    const input = '/* Collapse below the nav breakpoint. */\n@media (max-width: 900px) { .menu-btn { display: flex; } }';
    const result = shadowToLight(input, tag);
    expect(result).toContain('@media (max-width: 900px)');
    expect(result).not.toContain('.arc-button @media');
    expect(result).toContain('/* Collapse below the nav breakpoint. */');
    expect(result).toContain('.arc-button .menu-btn');
  });

  it('does not scope @keyframes steps when a comment sits above the at-rule', () => {
    // Same misclassification: with the at-rule scoped as a selector, its name
    // never reached the context stack and `0%` was scoped like a real rule.
    const input = '/* Spinner. */\n@keyframes spin { 0% { opacity: 0; } 100% { opacity: 1; } }';
    const result = shadowToLight(input, tag);
    expect(result).toContain('@keyframes spin');
    expect(result).not.toContain('.arc-button @keyframes');
    expect(result).not.toContain('.arc-button 0%');
    expect(result).not.toContain('.arc-button 100%');
  });

  it('treats a same-prefixed class as a distinct, still-scopable selector', () => {
    // `.arc-button-icon` shares the tag as a string prefix but is a different
    // class token, so it must still be scoped.
    const result = shadowToLight('.arc-button-icon { width: 1em; }', tag);
    expect(result).toContain('.arc-button .arc-button-icon');
  });

  it('maps ::slotted(SEL) to a scoped descendant instead of dropping it', () => {
    // Regression: ::slotted() is inert in light DOM, so passing it through
    // verbatim silently lost the slotted content styles.
    const result = shadowToLight('::slotted(h1) { font-size: 2rem; }', 'arc-page-header');
    expect(result).toContain('.arc-page-header h1');
    expect(result).not.toContain('::slotted');
  });

  it('maps :host(...) ::slotted(SEL) with the host qualifier preserved', () => {
    const result = shadowToLight(
      ':host([variant="hero"]) ::slotted(h1) { font-size: 3rem; }',
      'arc-page-header',
    );
    expect(result).toContain('.arc-page-header[data-variant="hero"] h1');
    expect(result).not.toContain('::slotted');
  });

  it('preserves pseudo-classes trailing a ::slotted() selector', () => {
    const result = shadowToLight('::slotted(p):first-child { margin-top: 0; }', 'arc-page-header');
    expect(result).toContain('.arc-page-header p:first-child');
  });

  it('maps slot[name="x"]::slotted(*) to a scoped [slot="x"] attribute selector', () => {
    // Real page-header pattern: named-slot projected content carries slot="x"
    // in light DOM, so the selector must target that, not the (gone) slot element.
    const result = shadowToLight(
      `.page-header__heading,\nslot[name="heading"]::slotted(*) { font-weight: 700; }`,
      'arc-page-header',
    );
    expect(result).toContain('.arc-page-header .page-header__heading');
    expect(result).toContain('.arc-page-header [slot="heading"]');
    expect(result).not.toContain('::slotted');
    expect(result).not.toContain('slot[name');
  });

  it('maps slot[name="x"]::slotted(SEL) keeping the element selector', () => {
    const result = shadowToLight(
      `slot[name="heading"]::slotted(h1) { font-size: 2rem; }`,
      'arc-page-header',
    );
    expect(result).toContain('.arc-page-header h1[slot="heading"]');
  });

  it('does not glue a standalone comment onto the next selector', () => {
    // Regression: a comment before a :host([attr]) variant rule was prefixed
    // with `.tag ` and fused into the (already-scoped) selector, producing the
    // dead `.tag .tag[data-…]`.
    const result = shadowToLight(
      '.card { color: red; }\n/* Variants */\n:host([variant="primary"]) { background: blue; }',
      tag,
    );
    expect(result).toContain('/* Variants */');
    expect(result).toContain('.arc-button[data-variant="primary"]');
    expect(result).not.toContain('.arc-button .arc-button');
  });

  it('handles a comment containing braces without miscounting rules', () => {
    const result = shadowToLight('/* a { b } c */\n.btn { color: red; }', tag);
    expect(result).toContain('.arc-button .btn');
  });

  it('transforms :host() attributes written with single quotes', () => {
    const result = shadowToLight(":host([layout='centered']) { display: grid; }", 'arc-page-layout');
    expect(result).toContain('.arc-page-layout[data-layout="centered"]');
    expect(result).not.toContain("([layout='centered'])");
  });

  it('scopes every selector in a comma list (all combinators)', () => {
    const result = shadowToLight('.a:hover .x, .b:focus .x { color: red; }', tag);
    expect(result).toContain('.arc-button .a:hover .x');
    expect(result).toContain('.arc-button .b:focus .x');
  });

  it('transforms :host(.class) into a compound .tag.class selector', () => {
    const result = shadowToLight(':host(.dismissed) { display: none; }', 'arc-callout');
    expect(result).toContain('.arc-callout.dismissed');
    expect(result).not.toContain('.arc-callout(');
  });

  it('scopes a whole comma list preceded by a multi-line comment', () => {
    // Regression: a multi-line comment containing prose parens/commas
    // (e.g. "(never …), which") caused splitTopLevel to split *inside* the
    // comment, shattering it and leaving the first real selector unscoped while
    // the scope prefix leaked into the comment text.
    const css = `/* No-JS fallback (never in the template, so it can't leak), which
   disables this rule and leaves the delay in charge. */
.trigger:hover + .popup:not(.is-managed),
.trigger:focus-within + .popup:not(.is-managed) {
  opacity: 1;
}`;
    const result = shadowToLight(css, 'arc-tooltip');
    expect(result).toContain('.arc-tooltip .trigger:hover + .popup:not(.is-managed)');
    expect(result).toContain('.arc-tooltip .trigger:focus-within + .popup:not(.is-managed)');
    // Comment preserved intact, never scoped or injected into.
    expect(result).not.toContain('.arc-tooltip /*');
    const comment = result.match(/\/\*[\s\S]*?\*\//)[0];
    expect(comment).not.toContain('.arc-tooltip');
  });

  it('does not split or scope a comment whose prose contains a comma', () => {
    const css = '/* Scanners decode dark-on-light, both themes, regardless of --qr-fg */\n.qr { fill: black; }';
    const result = shadowToLight(css, 'arc-qr-code');
    expect(result).toContain('.arc-qr-code .qr');
    const comment = result.match(/\/\*[\s\S]*?\*\//)[0];
    expect(comment).not.toContain('.arc-qr-code');
  });
});

describe('shadowToLight — ::slotted', () => {
  it('drops a class-on-slot compound without slicing the class name', () => {
    // Regression: `.btn-slot::slotted(a)` contains the literal substring
    // `slot::slotted(`, so an unanchored rule ate the trailing `slot` and
    // produced `.arc-button .btn-a`.
    const result = shadowToLight('.btn-slot::slotted(a) { color: red; }', tag);
    expect(result).toContain('.arc-button a { color: red; }');
    expect(result).not.toContain('.btn-a');
    expect(result).not.toContain('.btn-slota');
  });

  it('drops a class-on-slot compound under a :host() prefix', () => {
    const result = shadowToLight(
      ':host([size="xs"]) .btn-slot::slotted(a) { width: 28px; }',
      'arc-icon-button'
    );
    expect(result).toContain('.arc-icon-button[data-size="xs"] a { width: 28px; }');
    expect(result).not.toContain('btn-a');
  });

  it('leaves an unrelated class ending in "slot" alone', () => {
    const result = shadowToLight('.btn-slot { display: contents; }', tag);
    expect(result).toContain('.arc-button .btn-slot');
  });

  it('bare slot element → projected selector', () => {
    const result = shadowToLight('slot::slotted(a) { color: red; }', tag);
    expect(result).toContain('.arc-button a { color: red; }');
  });

  it('bare ::slotted(<type>) → scoped type selector', () => {
    const result = shadowToLight('::slotted(h1) { font-size: 2rem; }', 'arc-prose');
    expect(result).toContain('.arc-prose h1 { font-size: 2rem; }');
  });

  it('::slotted(*) → scoped universal selector', () => {
    const result = shadowToLight('::slotted(*) { margin: 0; }', 'arc-button-group');
    expect(result).toContain('.arc-button-group * { margin: 0; }');
  });

  it('preserves attribute-selector ::slotted (named-slot static markup)', () => {
    const result = shadowToLight('::slotted([slot="prefix"]) { margin-right: 4px; }', tag);
    expect(result).toContain('.arc-button [slot="prefix"] { margin-right: 4px; }');
  });

  it('slot[name="x"]::slotted(SEL) → SEL[slot="x"]', () => {
    const result = shadowToLight('slot[name="icon"]::slotted(svg) { width: 16px; }', tag);
    expect(result).toContain('.arc-button svg[slot="icon"] { width: 16px; }');
  });

  it('slot[name="x"]::slotted(*) → [slot="x"]', () => {
    const result = shadowToLight('slot[name="icon"]::slotted(*) { width: 16px; }', tag);
    expect(result).toContain('.arc-button [slot="icon"] { width: 16px; }');
  });

  it('named slot on a class-bearing slot element still re-attaches [slot]', () => {
    const result = shadowToLight('.btn-slot[name="icon"]::slotted(svg) { width: 16px; }', tag);
    expect(result).toContain('.arc-button svg[slot="icon"] { width: 16px; }');
  });

  it('keeps nested parens in the projected selector balanced', () => {
    const result = shadowToLight(
      ':host([orientation="vertical"]) ::slotted(:not(:first-child)) { margin-top: 4px; }',
      'arc-button-group'
    );
    expect(result).toContain(
      '.arc-button-group[data-orientation="vertical"] :not(:first-child) { margin-top: 4px; }'
    );
  });

  it('handles a comma list of projected type selectors', () => {
    const css = '::slotted(input),\n::slotted(select) { border: none; }';
    const result = shadowToLight(css, 'arc-input-group');
    expect(result).toContain('.arc-input-group input');
    expect(result).toContain('.arc-input-group select');
  });

  it('passes an unbalanced ::slotted( through untouched', () => {
    const result = shadowToLight('::slotted(a { color: red; }', tag);
    expect(result).toContain('::slotted(a');
  });
});

describe('shadowToLight — ::slotted inside comments', () => {
  it('does not rewrite a selector that is only mentioned in a comment', () => {
    const css = '/* pair .btn with .btn-slot::slotted(a) rather than duplicating */\n.btn { color: red; }';
    const result = shadowToLight(css, tag);
    const comment = result.match(/\/\*[\s\S]*?\*\//)[0];
    expect(comment).toContain('.btn-slot::slotted(a)');
    expect(result).toContain('.arc-button .btn { color: red; }');
  });

  it('still rewrites real selectors that follow a comment', () => {
    const css = '/* see ::slotted(span) above */\n.btn-slot::slotted(a) { color: red; }';
    const result = shadowToLight(css, tag);
    expect(result).toContain('::slotted(span)');
    expect(result).toContain('.arc-button a { color: red; }');
  });

  it('handles an unterminated comment without dropping output', () => {
    const result = shadowToLight('.btn { color: red; }\n/* trailing', tag);
    expect(result).toContain('.arc-button .btn { color: red; }');
    expect(result).toContain('/* trailing');
  });
});

describe('shadowToLight — audit hardening', () => {
  it('handles pathological :host(...) without catastrophic backtracking (ReDoS guard)', () => {
    const malicious = `:host(${'[a="1"]'.repeat(2000)}) { color: red; }`;
    const start = Date.now();
    const result = shadowToLight(malicious, 'arc-stress');
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(200);
    expect(result).toContain('.arc-stress');
  });

  it('rewrites :host-context(...) and :host(.class:pseudo)', () => {
    const r1 = shadowToLight(':host-context(.dark) .btn { color: white; }', 'arc-button');
    expect(r1).toContain('.dark .arc-button .btn { color: white; }');

    const r2 = shadowToLight(':host(.active:hover) { opacity: 0.9; }', 'arc-button');
    expect(r2).toContain('.arc-button.active:hover { opacity: 0.9; }');
  });

  it('rewrites ::part(name) to descendant [part~="name"]', () => {
    const result = shadowToLight('.wrapper::part(label) { font-weight: 600; }', 'arc-button');
    expect(result).toContain('.arc-button .wrapper [part~="label"] { font-weight: 600; }');
  });

  it('does not break on braces inside CSS string literals or CSS nesting &', () => {
    const css = `.btn::after { content: "} { "; }
.card {
  color: red;
  &:hover { color: blue; }
}`;
    const result = shadowToLight(css, 'arc-card');
    expect(result).toContain('content: "} { ";');
    expect(result).toContain('&:hover { color: blue; }');
    expect(result).not.toContain('.arc-card &:hover');
  });

  it('rewrites child custom element tags when prefix option is provided', () => {
    const result = shadowToLight('arc-icon { width: 16px; }', 'arc-button', { prefix: 'arc' });
    expect(result).toContain('.arc-button .arc-icon { width: 16px; }');
  });

  it('namespaces @keyframes and animation references when namespaceKeyframes is true', () => {
    const css = `
      @keyframes pulse { 0% { opacity: 0; } 100% { opacity: 1; } }
      .dot { animation: pulse 2s ease-in-out infinite; animation-name: pulse; }
    `;
    const result = shadowToLight(css, 'arc-status', { namespaceKeyframes: true });
    expect(result).toContain('@keyframes arc-status-pulse');
    expect(result).toContain('animation: arc-status-pulse 2s ease-in-out infinite');
    expect(result).toContain('animation-name: arc-status-pulse');
  });
});

describe('shadowToLight — challenger edge cases', () => {
  it('handles statement at-rules (@layer a, b;), nested @media in CSS Nesting, :host(*), :host(div.foo), slot:not([name])::slotted(*), and repeated animation names', () => {
    const layered = shadowToLight('@layer base, comp;\n.btn { color: red; }', 'arc-button');
    expect(layered).toContain('@layer base, comp;');
    expect(layered).toContain('.arc-button .btn { color: red; }');

    const nestedMedia = shadowToLight(
      '.card { @media (max-width: 600px) { .title { color: red; } } }',
      'arc-card',
    );
    expect(nestedMedia).toContain('.arc-card .card { @media (max-width: 600px) { .title { color: red; } } }');

    expect(shadowToLight(':host(*) { display: block; }', 'arc-card')).toContain('.arc-card { display: block; }');
    expect(shadowToLight(':host(div.foo) { display: grid; }', 'arc-card')).toContain('div.arc-card.foo { display: grid; }');
    expect(shadowToLight('slot:not([name])::slotted(*) { margin: 0; }', 'arc-card')).toContain('.arc-card * { margin: 0; }');

    const multiAnim = shadowToLight(
      '@keyframes spin { from {} to {} } .el { animation: spin 1s, spin 2s; }',
      'arc-loader',
      { namespaceKeyframes: true },
    );
    expect(multiAnim).toContain('animation: arc-loader-spin 1s, arc-loader-spin 2s;');
  });

  it('handles long identifiers/comments before ::slotted() in linear time without backtracking', () => {
    const css = [
      '.input-group__prefix--empty { display: none; }',
      '.input-group__suffix--empty { display: none; }',
      `/* ${'x'.repeat(200)} */`,
      `.${'very-long-selector-token-'.repeat(8)}end { border-start-start-radius: 4px; }`,
      'slot[name="prefix"]:not([disabled])::slotted(span) { color: red; }',
      'slot:not(:has(.x))::slotted(*) { margin: 0; }',
      '/* comment */slot[name="a]b"]::slotted(em) { font-style: normal; }',
      '::slotted(span) { color: blue; }',
    ].join('\n');
    const start = Date.now();
    const out = shadowToLight(css, 'arc-input');
    expect(Date.now() - start).toBeLessThan(200);
    expect(out).toContain('.arc-input span[slot="prefix"] { color: red; }');
    expect(out).toContain('.arc-input * { margin: 0; }');
    expect(out).toContain('.arc-input span { color: blue; }');
    expect(out).toContain('/* comment */');
  });

  it('strips shadow-DOM universal resets and :where([popover]) without leaking into light-DOM CSS', () => {
    const css = `
      *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
      :where([popover]) { margin: 0; padding: 0; border: none; background: transparent; }
      *, .keep { color: red; }
      @media (prefers-reduced-motion: reduce) {
        *, *::before, *::after { animation-duration: 0.01ms !important; }
        .card { transition: none; }
      }
      ::slotted(*) { flex: 1; }
      .card { padding: 16px; }
    `;
    const out = shadowToLight(css, 'arc-card');
    expect(out).not.toMatch(/\.arc-card \*\s*\{[^}]*margin:\s*0/);
    expect(out).not.toContain(':where([popover])');
    expect(out).toContain('.arc-card .keep { color: red; }');
    expect(out).toContain('.arc-card .card { transition: none; }');
    expect(out).toContain('.arc-card * { flex: 1; }');
    expect(out).toContain('.arc-card .card { padding: 16px; }');
  });
});
