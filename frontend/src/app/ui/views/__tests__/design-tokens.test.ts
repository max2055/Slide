import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const cssContent = readFileSync(resolve(process.cwd(), 'src/app/styles/tokens.css'), 'utf8');
const VIEWS_DIR = resolve(process.cwd(), 'src/app/ui/views');
const EXPECTED_TOKENS: Record<string, string> = {
  '--text-xs': '11px', '--text-sm': '12px', '--text-base': '13px', '--text-md': '14px', '--text-lg': '16px',
  '--text-xl': '18px', '--text-2xl': '22px', '--space-xs': '4px', '--space-sm': '8px', '--space-md': '12px',
  '--space-lg': '16px', '--space-xl': '24px',
};
const MIGRATED_PAGES = [
  'dashboard.ts', 'approval-dashboard.ts', 'sql-console.ts', 'instance-detail.ts', 'instances-db.ts',
  'rbac-page.ts', 'users-management.ts', 'reports.ts', 'index-management.ts',
];

describe('UI-01: Design tokens', () => {
  it('defines each expected token once in :root without theme overrides', () => {
    const rootMatch = cssContent.match(/:root\s*\{([\s\S]*?)\}/);
    expect(rootMatch).not.toBeNull();
    for (const [token, value] of Object.entries(EXPECTED_TOKENS)) {
      expect(rootMatch![1]).toMatch(new RegExp(`${token}\\s*:\\s*${value}`));
      expect(cssContent.match(new RegExp(`${token}\\s*:`, 'g'))?.length ?? 0).toBe(1);
    }
  });

  it.each(MIGRATED_PAGES)('%s uses var(--text-*) or var(--space-*)', (page) => {
    const content = readFileSync(`${VIEWS_DIR}/${page}`, 'utf8')
      + (page === 'dashboard.ts' ? readFileSync(`${VIEWS_DIR}/dashboard-styles.ts`, 'utf8') : '');
    expect(/var\(--(?:text-(?:xs|sm|base|md|lg|xl|2xl)|space-(?:xs|sm|md|lg|xl))\)/.test(content)).toBe(true);
  });
});
