/**
 * Oracle Agent Tools -- ASH parameter verification (GAP-04 / CR-01)
 *
 * GAP-04: Verify oracle_ash_report.ts uses correct parameter name l_etime.
 *
 * These tests read source files directly via fs since importing the tool modules
 * triggers side-effect registration chains that require actual Oracle driver.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const TOOLS_DIR = path.resolve(__dirname, '../tools/generated/slide-self-mgmt');

function readToolSource(relativePath: string): string {
  return fs.readFileSync(path.resolve(TOOLS_DIR, relativePath), 'utf-8');
}

describe('GAP-04 / CR-01: oracle_ash_report.ts uses correct parameter name', () => {
  const ashReport = readToolSource('oracle_ash_report.ts');

  it('ASH_REPORT_HTML() 应使用 l_etime 参数', () => {
    expect(ashReport).toContain('l_etime');
  });

  it('ASH_REPORT_HTML() 不应包含 l_instime 参数', () => {
    expect(ashReport).not.toContain('l_instime');
  });
});
