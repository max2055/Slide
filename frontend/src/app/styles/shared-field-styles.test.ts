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
  it("suppresses native and customizable-select arrows and prevents wrapping", () => {
    const css = readFileSync(resolve(__dirname, "shared-field-styles.css"), "utf8");
    expect(css).toContain("-webkit-appearance: none;");
    expect(css).toContain("appearance: none;");
    expect(css).toContain("::picker-icon");
    expect(css).toContain("white-space: nowrap;");
    expect(css).toContain("@media (forced-colors: active)");
  });

  it("includes sharedFieldStyles in every Shadow DOM LitElement that renders <select>", () => {
    const missing: string[] = [];
    for (const file of walkFiles(srcRoot)) {
      const content = readFileSync(file, "utf8");
      if (!content.includes("<select")) continue;
      if (!/class\s+\w+\s+extends\s+LitElement/.test(content)) continue;
      if (/createRenderRoot\s*\(\s*\)\s*\{[^}]*return\s+this/.test(content)) continue;
      const usesShared = content.includes("sharedFieldStyles") || content.includes("operationsStyles");
      if (!usesShared) missing.push(relative(srcRoot, file));
    }
    expect(missing).toEqual([]);
  });

  it("keeps toolbar filter selects auto-sized and prevents background shorthand from wiping the chevron", () => {
    const toolbar = readFileSync(resolve(__dirname, "shared-resource-toolbar-styles.ts"), "utf8");
    expect(toolbar).not.toMatch(/\.filter-select[\s\S]*?width:\s*140px/);
    expect(toolbar).toContain("background-color: var(--input-bg, var(--card));");

    const components = readFileSync(resolve(__dirname, "components.css"), "utf8");
    expect(components).toMatch(/:root\[data-theme-mode="light"\] \.field select\s*\{\s*background-color:/);
  });
});
