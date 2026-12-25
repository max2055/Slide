import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

const SKILLS_DIR = resolve(import.meta.dirname, '.');
const SKILL_FILES = [
  { name: 'check_health', path: 'check_health/SKILL.md' },
  { name: 'alert-rca', path: 'alert-rca/SKILL.md' },
  { name: 'fault-diagnosis', path: 'fault-diagnosis/SKILL.md' },
  { name: 'topsql-analysis', path: 'topsql-analysis/SKILL.md' },
];
const FORBIDDEN_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['check_health_health', /\bcheck_health_health\b/], ['check_health_instance', /\bcheck_health_instance\b/],
  ['check_health_metrics', /\bcheck_health_metrics\b/], ['db_check_health', /\bdb_check_health\b/],
  ['db_get_instance', /\bdb_get_instance\b/], ['db_get_metrics', /\bdb_get_metrics\b/],
  ['db_health_check', /\bdb_health_check\b/], ['db_slow_queries', /\bdb_slow_queries\b/],
  ['slide_complete_analysis', /\bslide_complete_analysis\b/], ['slide_add_database', /\bslide_add_database(?:_batch)?\b/],
  ['slide_test_connection', /\bslide_test_connection\b/], ['slow_queries', /\bslow_queries\b/],
  ['qps', /\bqps\b/i], ['cpu_usage', /\bcpu_usage\b/], ['memory_usage', /\bmemory_usage\b/],
  ['disk_usage', /\bdisk_usage\b/], ['active_transactions', /\bactive_transactions\b/],
];

function parseFrontmatter(content: string): { frontmatter: Record<string, any>; body: string } | null {
  const m = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) return null;
  try { return { frontmatter: parseYaml(m[1]) || {}, body: m[2] }; }
  catch {
    const f: Record<string, any> = {};
    for (const line of m[1].split('\n')) { const kv = line.match(/^(\w[\w-]*):\s*(.*)$/); if (kv) f[kv[1]] = kv[2].trim(); }
    return { frontmatter: f, body: m[2] };
  }
}

describe('Built-in generated Agent SKILL.md files', () => {
  it('removes check_health/tools.ts and validates frontmatter, required sections, real monitoring tools, and forbidden patterns across all 4 skills', () => {
    expect(existsSync(resolve(SKILLS_DIR, 'check_health/tools.ts'))).toBe(false);
    for (const skill of SKILL_FILES) {
      const fullPath = resolve(SKILLS_DIR, skill.path);
      expect(existsSync(fullPath), skill.path).toBe(true);
      const content = readFileSync(fullPath, 'utf-8');
      expect(content.split('\n').length, skill.path).toBeGreaterThanOrEqual(30);
      const parsed = parseFrontmatter(content);
      expect(parsed, skill.path).not.toBeNull();
      expect([parsed!.frontmatter.name, typeof parsed!.frontmatter.description, parsed!.frontmatter.description.length > 0, typeof parsed!.frontmatter.metadata]).toEqual([skill.name, 'string', true, 'object']);
      for (const req of ['## Tool Flow', '## Output Format', '## Completion', 'list_resources', 'query_metrics', "mode='discover'"]) {
        expect(content, `${skill.path}:${req}`).toContain(req);
      }
      expect(content, skill.path).toMatch(/get_evidence_bundle|get_resource_observations/);
      for (const [label, pat] of FORBIDDEN_PATTERNS) expect(content, `${skill.path}:${label}`).not.toMatch(pat);
    }
  });
});
