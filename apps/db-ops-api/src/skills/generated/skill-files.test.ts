/**
 * Validation for built-in interactive Agent SKILL.md files.
 *
 * Verifies:
 * 1. All 4 built-in SKILL.md files exist: check_health, alert-rca, fault-diagnosis, topsql-analysis
 * 2. Orphan check_health/tools.ts is removed
 * 3. Each SKILL.md has valid parseable YAML frontmatter (name, description, metadata) and >= 30 lines
 * 4. Each SKILL.md has ## Tool Flow, ## Output Format, ## Completion sections
 * 5. None of the 4 SKILL.md files reference deleted tools, internal-only slide_complete_analysis,
 *    retired actor tools, or hardcoded legacy pre-HertzBeat metric IDs
 * 6. Each SKILL.md references real HertzBeat / Slide interactive monitoring tools
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { parse as parseYaml } from 'yaml';

const SKILLS_DIR = resolve(import.meta.dirname, '.');

const SKILL_FILES = [
  { name: 'check_health', path: 'check_health/SKILL.md' },
  { name: 'alert-rca', path: 'alert-rca/SKILL.md' },
  { name: 'fault-diagnosis', path: 'fault-diagnosis/SKILL.md' },
  { name: 'topsql-analysis', path: 'topsql-analysis/SKILL.md' },
];

const FORBIDDEN_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'deleted check_health_health tool', pattern: /\bcheck_health_health\b/ },
  { label: 'deleted check_health_instance tool', pattern: /\bcheck_health_instance\b/ },
  { label: 'deleted check_health_metrics tool', pattern: /\bcheck_health_metrics\b/ },
  { label: 'deleted db_check_health tool', pattern: /\bdb_check_health\b/ },
  { label: 'deleted db_get_instance tool', pattern: /\bdb_get_instance\b/ },
  { label: 'deleted db_get_metrics tool', pattern: /\bdb_get_metrics\b/ },
  { label: 'deleted db_health_check tool', pattern: /\bdb_health_check\b/ },
  { label: 'deleted db_slow_queries tool', pattern: /\bdb_slow_queries\b/ },
  { label: 'internal-only slide_complete_analysis tool', pattern: /\bslide_complete_analysis\b/ },
  { label: 'retired slide_add_database tool', pattern: /\bslide_add_database(?:_batch)?\b/ },
  { label: 'retired slide_test_connection tool', pattern: /\bslide_test_connection\b/ },
  { label: 'legacy metric ID slow_queries', pattern: /\bslow_queries\b/ },
  { label: 'legacy metric ID qps', pattern: /\bqps\b/i },
  { label: 'legacy metric ID cpu_usage', pattern: /\bcpu_usage\b/ },
  { label: 'legacy metric ID memory_usage', pattern: /\bmemory_usage\b/ },
  { label: 'legacy metric ID disk_usage', pattern: /\bdisk_usage\b/ },
  { label: 'legacy metric ID active_transactions', pattern: /\bactive_transactions\b/ },
];

/**
 * Extract YAML frontmatter between --- markers. Returns { frontmatter, body } or null.
 */
function parseFrontmatter(content: string): { frontmatter: Record<string, any>; body: string } | null {
  const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) return null;

  try {
    const frontmatter = parseYaml(match[1]);
    return { frontmatter: frontmatter || {}, body: match[2] };
  } catch {
    const lines = match[1].split('\n');
    const f: Record<string, any> = {};
    for (const line of lines) {
      const kv = line.match(/^(\w[\w-]*):\s*(.*)$/);
      if (kv) {
        f[kv[1]] = kv[2].trim();
      }
    }
    return { frontmatter: f, body: match[2] };
  }
}

describe('Built-in generated Agent SKILL.md files', () => {
  it('removes orphaned check_health/tools.ts', () => {
    expect(existsSync(resolve(SKILLS_DIR, 'check_health/tools.ts'))).toBe(false);
  });

  for (const skill of SKILL_FILES) {
    const fullPath = resolve(SKILLS_DIR, skill.path);

    describe(`${skill.name}/SKILL.md`, () => {
      it('file exists', () => {
        expect(existsSync(fullPath)).toBe(true);
      });

      if (!existsSync(fullPath)) return;

      const content = readFileSync(fullPath, 'utf-8');
      const lines = content.split('\n');
      const parsed = parseFrontmatter(content);

      it('has at least 30 lines', () => {
        expect(lines.length).toBeGreaterThanOrEqual(30);
      });

      it('has valid YAML frontmatter between --- markers', () => {
        expect(parsed).not.toBeNull();
      });

      if (!parsed) return;

      it('YAML frontmatter has matching name, description, and metadata', () => {
        expect(parsed.frontmatter.name).toBe(skill.name);
        expect(typeof parsed.frontmatter.description).toBe('string');
        expect(parsed.frontmatter.description.length).toBeGreaterThan(0);
        expect(parsed.frontmatter).toHaveProperty('metadata');
        expect(typeof parsed.frontmatter.metadata).toBe('object');
      });

      it('has ## Tool Flow, ## Output Format, and ## Completion sections', () => {
        expect(content).toContain('## Tool Flow');
        expect(content).toContain('## Output Format');
        expect(content).toContain('## Completion');
      });

      it('references real Slide / HertzBeat monitoring tools with discovery-first metric reads', () => {
        expect(content).toContain('list_resources');
        expect(content).toContain('query_metrics');
        expect(content).toContain("mode='discover'");
        expect(content).toMatch(/get_evidence_bundle|get_resource_observations/);
      });

      it('does not reference deleted tools, internal slide_complete_analysis, or legacy metric IDs', () => {
        for (const { label, pattern } of FORBIDDEN_PATTERNS) {
          expect(content, `${skill.path} must not contain ${label}`).not.toMatch(pattern);
        }
      });
    });
  }

  describe('cross-file consistency', () => {
    it('all 4 SKILL.md files share the required sections and current tool boundaries', () => {
      const requiredSections = ['## Tool Flow', '## Output Format', '## Completion'];
      for (const skill of SKILL_FILES) {
        const fullPath = resolve(SKILLS_DIR, skill.path);
        expect(existsSync(fullPath)).toBe(true);
        const content = readFileSync(fullPath, 'utf-8');
        for (const section of requiredSections) {
          expect(content).toContain(section);
        }
        expect(content).not.toContain('slide_complete_analysis');
        expect(content).not.toContain('check_health_health');
        expect(content).not.toContain('check_health_metrics');
      }
    });
  });
});
