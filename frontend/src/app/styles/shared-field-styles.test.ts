import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const srcRoot = resolve(__dirname, '../..');
const walkFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const full = join(dir, e.name);
  return e.isDirectory() ? walkFiles(full) : /\.(ts|tsx)$/.test(e.name) && !/\.(test|spec)\./.test(e.name) ? [full] : [];
});

describe('shared select styling contract', () => {
  it('suppresses native and customizable-select arrows, prevents wrapping, and keeps state overrides safe', () => {
    const css = readFileSync(resolve(__dirname, 'shared-field-styles.css'), 'utf8');
    for (const token of ['-webkit-appearance: none;', 'appearance: none;', '::picker-icon', 'white-space: nowrap;', ':hover:not(:disabled):not([aria-invalid="true"])', '@media (forced-colors: active)']) {
      expect(css).toContain(token);
    }
    expect(css).not.toMatch(/::picker-icon\s*\{[^}]*content:/);

    const whereDisabled = css.match(/:where\(select:not\(\[multiple\]\):not\(\[size\]\):disabled\)\s*\{([^}]*)\}/);
    expect(whereDisabled?.[1]).toContain('opacity:'); expect(whereDisabled?.[1]).toContain('cursor: not-allowed;');
    const highSpecDisabled = css.match(/(?<!:where\()select:not\(\[multiple\]\):not\(\[size\]\):disabled\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(highSpecDisabled).not.toMatch(/\b(?:opacity|cursor)\s*:/);

    expect(css.match(/:where\(select:not\(\[multiple\]\):not\(\[size\]\)\)\s*\{([^}]*)\}/)?.[1]).toContain('cursor: pointer;');
    expect(css.match(/(?<!:where\()select:not\(\[multiple\]\):not\(\[size\]\)\s*\{([^}]*)\}/)?.[1] ?? '').not.toMatch(/\bcursor\s*:/);
  });

  it('wires sharedFieldStyles into static styles of every Shadow DOM LitElement that renders <select>', () => {
    const missing = walkFiles(srcRoot).filter((file) => {
      const content = readFileSync(file, 'utf8');
      if (!content.includes('<select') || !/class\s+\w+\s+extends\s+LitElement/.test(content) || /createRenderRoot\s*\(\s*\)\s*\{[^}]*return\s+this/.test(content)) return false;
      const staticBlocks = [...content.matchAll(/static\s+(?:override\s+)?styles\s*=\s*(\[[\s\S]*?(?:\bcss`|\])|[^\n;]+)/g)].map((m) => m[1]).join('\n');
      const inlineBlocks = [...content.matchAll(/<style>[\s\S]*?<\/style>/g)].map((m) => m[0]).join('\n');
      return !/\b(sharedFieldStyles|operationsStyles|listBrowserStyles)\b/.test(staticBlocks)
        && !/\$\{\s*(sharedFieldStyles|operationsStyles|listBrowserStyles)\b/.test(inlineBlocks);
    }).map((file) => relative(srcRoot, file));
    expect(missing).toEqual([]);
  });

  it('keeps toolbar filter selects auto-sized and prevents background shorthand from wiping the chevron', () => {
    const toolbar = readFileSync(resolve(__dirname, 'shared-resource-toolbar-styles.ts'), 'utf8');
    const components = readFileSync(resolve(__dirname, 'components.css'), 'utf8');
    for (const [text, pattern, noWidth] of [
      [toolbar, /\.resource-toolbar \.filter-select,\s*\.resource-toolbar \.resource-filter\s*\{([^}]*)\}/, true],
      [components, /:root\[data-theme-mode="light"\] \.field select\s*\{([^}]*)\}/, false],
      [components, /\.field input,\s*\.field textarea,\s*\.field select\s*\{([^}]*)\}/, false],
    ] as const) {
      const block = text.match(pattern);
      expect(block).not.toBeNull();
      if (noWidth) expect(block![1]).not.toMatch(/\bwidth:\s*140px/);
      expect(block![1]).toContain('background-color:');
      expect(block![1]).not.toMatch(/\bbackground\s*:/);
    }
  });
});
