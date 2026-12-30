import { afterEach, describe, expect, it, vi } from 'vitest';
import { skillRegistry } from '../../skills/loader.js';
import { setSkillEnabled } from '../../skills/runtime-policy.js';
import type { SkillEntry } from '../../skills/types.js';
import { loadSkillTool } from './load_skill.js';

const mkEntry = (name: string, description: string, source: string, trusted = true): SkillEntry => ({
  skill: { name, description, filePath: `/trusted/${name}/SKILL.md`, source },
  frontmatter: { name, description },
  metadata: {},
  security: { trusted, source: 'bundled' },
} as unknown as SkillEntry);

describe('slide_load_skill on-demand skill loader', () => {
  afterEach(() => {
    setSkillEnabled('topsql-analysis', true);
    vi.restoreAllMocks();
  });

  it('loads trusted enabled skills case-insensitively and blocks untrusted, disabled, or missing skills', async () => {
    vi.spyOn(skillRegistry, 'getAll').mockReturnValue([
      mkEntry('topsql-analysis', 'Slow SQL SOP', '# TopSQL Steps\n1. Run slide_get_db_snapshots', true),
      mkEntry('alert-rca', 'Alert RCA SOP', '# Alert RCA Steps', true),
      mkEntry('untrusted-skill', 'Untrusted', 'SHOULD_NEVER_LEAK', false),
    ]);

    const loaded = await loadSkillTool.handler({ name: 'TopSQL-Analysis' }, {});
    expect(loaded.success).toBe(true);
    expect(loaded.data).toMatchObject({
      name: 'topsql-analysis',
      description: 'Slow SQL SOP',
      content: '# TopSQL Steps\n1. Run slide_get_db_snapshots',
    });

    // Untrusted skills fail closed and never appear in availableSkills or leak body
    const untrusted = await loadSkillTool.handler({ name: 'untrusted-skill' }, {});
    expect(untrusted.success).toBe(false);
    expect(untrusted.errorCode).toBe('SKILL_NOT_FOUND');
    expect(JSON.stringify(untrusted.data)).not.toContain('untrusted-skill');
    expect(JSON.stringify(untrusted)).not.toContain('SHOULD_NEVER_LEAK');

    // Disabled skills fail closed
    setSkillEnabled('topsql-analysis', false);
    const disabled = await loadSkillTool.handler({ name: 'topsql-analysis' }, {});
    expect(disabled.success).toBe(false);
    expect(disabled.errorCode).toBe('SKILL_NOT_FOUND');
    expect((disabled.data as any).availableSkills).toEqual([{ name: 'alert-rca', description: 'Alert RCA SOP' }]);

    // Empty name returns INVALID_ARGUMENTS with available catalog
    const empty = await loadSkillTool.handler({ name: '   ' }, {});
    expect(empty.success).toBe(false);
    expect(empty.errorCode).toBe('INVALID_ARGUMENTS');
  });
});
