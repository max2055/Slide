import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const srcRoot = resolve(__dirname, "../..");

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)) out.push(full);
  }
  return out;
}

describe("shared select styling contract", () => {
  it("suppresses native and customizable-select arrows, prevents wrapping, and keeps state overrides safe", () => {
    const css = readFileSync(resolve(__dirname, "shared-field-styles.css"), "utf8");
    expect(css).toContain("-webkit-appearance: none;");
    expect(css).toContain("appearance: none;");
    expect(css).toContain("::picker-icon");
    expect(css).not.toMatch(/::picker-icon\s*\{[^}]*content:/);
    expect(css).toContain("white-space: nowrap;");
    expect(css).toContain(':hover:not(:disabled):not([aria-invalid="true"])');
    expect(css).toContain("@media (forced-colors: active)");

    // Disabled opacity/cursor must live inside :where(...) so .chat-composer-select select { opacity: 0 }
    // and specialized disabled cursors/opacities are not overridden by higher specificity.
    const whereDisabled = css.match(/:where\(select:not\(\[multiple\]\):not\(\[size\]\):disabled\)\s*\{([^}]*)\}/);
    expect(whereDisabled?.[1]).toContain("opacity:");
    expect(whereDisabled?.[1]).toContain("cursor: not-allowed;");

    const highSpecDisabled = css.match(/(?<!:where\()select:not\(\[multiple\]\):not\(\[size\]\):disabled\s*\{([^}]*)\}/);
    expect(highSpecDisabled?.[1] ?? "").not.toMatch(/\bopacity\s*:/);
    expect(highSpecDisabled?.[1] ?? "").not.toMatch(/\bcursor\s*:/);

    const whereBase = css.match(/:where\(select:not\(\[multiple\]\):not\(\[size\]\)\)\s*\{([^}]*)\}/);
    expect(whereBase?.[1]).toContain("cursor: pointer;");
    const highSpecBase = css.match(/(?<!:where\()select:not\(\[multiple\]\):not\(\[size\]\)\s*\{([^}]*)\}/);
    expect(highSpecBase?.[1] ?? "").not.toMatch(/\bcursor\s*:/);
  });

  it("wires sharedFieldStyles into static styles of every Shadow DOM LitElement that renders <select>", () => {
    const missing: string[] = [];
    for (const file of walkFiles(srcRoot)) {
      const content = readFileSync(file, "utf8");
      if (!content.includes("<select")) continue;
      if (!/class\s+\w+\s+extends\s+LitElement/.test(content)) continue;
      if (/createRenderRoot\s*\(\s*\)\s*\{[^}]*return\s+this/.test(content)) continue;
      const staticStyleBlocks = [...content.matchAll(/static\s+(?:override\s+)?styles\s*=\s*(\[[\s\S]*?(?:\bcss`|\])|[^\n;]+)/g)]
        .map((m) => m[1])
        .join("\n");
      const inlineStyleBlocks = [...content.matchAll(/<style>[\s\S]*?<\/style>/g)]
        .map((m) => m[0])
        .join("\n");
      const wired = /\b(sharedFieldStyles|operationsStyles|listBrowserStyles)\b/.test(staticStyleBlocks)
        || /\$\{\s*(sharedFieldStyles|operationsStyles|listBrowserStyles)\b/.test(inlineStyleBlocks);
      if (!wired) missing.push(relative(srcRoot, file));
    }
    expect(missing).toEqual([]);
  });

  it("keeps toolbar filter selects auto-sized and prevents background shorthand from wiping the chevron", () => {
    const toolbar = readFileSync(resolve(__dirname, "shared-resource-toolbar-styles.ts"), "utf8");
    const filterBlock = toolbar.match(/\.resource-toolbar \.filter-select,\s*\.resource-toolbar \.resource-filter\s*\{([^}]*)\}/);
    expect(filterBlock).not.toBeNull();
    expect(filterBlock![1]).not.toMatch(/\bwidth:\s*140px/);
    expect(filterBlock![1]).toContain("background-color:");
    expect(filterBlock![1]).not.toMatch(/\bbackground\s*:/);

    const components = readFileSync(resolve(__dirname, "components.css"), "utf8");
    const lightFieldBlock = components.match(/:root\[data-theme-mode="light"\] \.field select\s*\{([^}]*)\}/);
    expect(lightFieldBlock).not.toBeNull();
    expect(lightFieldBlock![1]).toContain("background-color:");
    expect(lightFieldBlock![1]).not.toMatch(/\bbackground\s*:/);

    const baseFieldBlock = components.match(/\.field input,\s*\.field textarea,\s*\.field select\s*\{([^}]*)\}/);
    expect(baseFieldBlock).not.toBeNull();
    expect(baseFieldBlock![1]).toContain("background-color:");
    expect(baseFieldBlock![1]).not.toMatch(/\bbackground\s*:/);
  });
});
