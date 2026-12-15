/**
 * 技能加载器单元测试
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it, expect, beforeEach } from 'vitest';
import { parseSkillFrontmatter, normalizeFrontmatter, extractSlideSkillMetadata } from './frontmatter.js';
import { loadSkillFromFile, loadSkillsFromDirectory, PREDEFINED_SKILL_DIRS, skillRegistry } from './loader.js';
import type { SkillEntry } from './types.js';

const tempDirs: string[] = [];

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__slideSkillToolsExecuted;
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Skill Frontmatter', () => {
  describe('parseSkillFrontmatter', () => {
    it('应该解析有效的 frontmatter', () => {
      const content = `---
name: test-skill
description: 测试技能
---

这是技能内容`;

      const result = parseSkillFrontmatter(content);
      expect(result.valid).toBe(true);
      expect(result.frontmatter.name).toBe('test-skill');
      expect(result.frontmatter.description).toBe('测试技能');
      expect(result.body).toBe('这是技能内容');
    });

    it('应该拒绝缺少 name 的 frontmatter', () => {
      const content = `---
description: 测试技能
---

内容`;

      const result = parseSkillFrontmatter(content);
      expect(result.valid).toBe(false);
      expect(result.error).toContain('name');
    });

    it('应该拒绝缺少 description 的 frontmatter', () => {
      const content = `---
name: test-skill
---

内容`;

      const result = parseSkillFrontmatter(content);
      expect(result.valid).toBe(false);
      expect(result.error).toContain('description');
    });

    it('应该处理没有 frontmatter 的内容', () => {
      const content = '这是内容';
      const result = parseSkillFrontmatter(content);
      expect(result.valid).toBe(false);
    });

    it('应该解析数组字段', () => {
      const content = `---
name: test-skill
description: 测试技能
os:
  - linux
  - macos
---

内容`;

      const result = parseSkillFrontmatter(content);
      expect(result.valid).toBe(true);
      expect(result.frontmatter.os).toEqual(['linux', 'macos']);
    });

    it('应该解析行内数组', () => {
      const content = `---
name: test-skill
description: 测试技能
os: [linux, macos]
---

内容`;

      const result = parseSkillFrontmatter(content);
      expect(result.valid).toBe(true);
      expect(result.frontmatter.os).toEqual(['linux', 'macos']);
    });

    // Regression: #382 / OCR-0274, including the production metadata path.
    it.each([
      'os: [linux,\n  macos]',
      'os: [\n  linux,\n  macos,\n]',
      'os: [linux, macos]',
      'os:\n  - linux\n  - macos',
      'os: [linux, # first platform\n  macos] # platforms',
    ])('preserves all platforms and subsequent keys: %s', (yaml) => {
      const result = parseSkillFrontmatter(`---\nname: test-skill\ndescription: Test\n${yaml}\nalways: true\ncommand-tool: next_tool\n---\nBody`);
      expect(result.valid).toBe(true);
      expect(extractSlideSkillMetadata(result.frontmatter).os).toEqual(['linux', 'macos']);
      expect(result.frontmatter.always).toBe(true);
      expect(result.frontmatter['command-tool']).toBe('next_tool');
      expect(result.body).toBe('Body');
    });

    it.each([
      `os: ["linux,gnu", 'mac]os', "say \\"hi\\"", 'it''s unix']`,
      `os: ["linux,gnu",\n  'mac]os',\n  "say \\"hi\\"", 'it''s unix',\n]`,
    ])('preserves quoted commas, brackets and escaped quotes: %s', (yaml) => {
      const result = parseSkillFrontmatter(`---\nname: test\ndescription: Test\n${yaml}\nalways: false\n---\nBody`);
      expect(result.valid).toBe(true);
      expect(result.frontmatter.os).toEqual(['linux,gnu', 'mac]os', 'say "hi"', "it's unix"]);
      expect(result.frontmatter.always).toBe(false);
    });

    it.each([
      'os: [linux,\n  macos',
      'os: ["linux, macos]',
      'os: [linux, macos] trailing',
      'os: [linux,\nalways: true',
      '- name: test\n- description: Test',
    ])('returns an identifiable error for malformed YAML: %s', (yaml) => {
      const result = parseSkillFrontmatter(`---\nname: test\ndescription: Test\n${yaml}\n---\nBody`);
      expect(result.valid).toBe(false);
      expect(result.error).toContain('YAML');
      expect(result.body).toBe('Body');
    });

    it('应该解析布尔值', () => {
      const content = `---
name: test-skill
description: 测试技能
user-invocable: true
always: false
---

内容`;

      const result = parseSkillFrontmatter(content);
      expect(result.valid).toBe(true);
      expect(result.frontmatter['user-invocable']).toBe(true);
      expect(result.frontmatter.always).toBe(false);
    });

    it('应该解析数字', () => {
      const content = `---
name: test-skill
description: 测试技能
version: 1.0
---

内容`;

      const result = parseSkillFrontmatter(content);
      expect(result.valid).toBe(true);
      expect(result.frontmatter.version).toBe(1);
    });
  });

  describe('normalizeFrontmatter', () => {
    it('应该规范化 kebab-case 和 snake_case 混用', () => {
      const frontmatter = {
        name: 'test',
        'user-invocable': true,
      };

      const normalized = normalizeFrontmatter(frontmatter);
      expect(normalized.user_invocable).toBe(true);
      expect(normalized['user-invocable']).toBe(true);
    });

    it('应该规范化 command-工具字段', () => {
      const frontmatter = {
        name: 'test',
        'command-tool': 'my_tool',
      };

      const normalized = normalizeFrontmatter(frontmatter);
      expect(normalized.command_tool).toBe('my_tool');
      expect(normalized['command-tool']).toBe('my_tool');
    });

    it('应该保留原始值', () => {
      const frontmatter = {
        name: 'test',
        description: '描述',
      };

      const normalized = normalizeFrontmatter(frontmatter);
      expect(normalized.name).toBe('test');
      expect(normalized.description).toBe('描述');
    });
  });
});

describe('SkillRegistry', () => {
  beforeEach(() => {
    skillRegistry.clear();
  });

  it('应该注册技能', () => {
    const entry: SkillEntry = {
      skill: {
        name: 'test-skill',
        description: '测试技能',
        filePath: '/test/SKILL.md',
      },
      frontmatter: {
        name: 'test-skill',
        description: '测试技能',
      },
      invocation: {
        userInvocable: true,
        disableModelInvocation: false,
      },
      exposure: {
        includeInRuntimeRegistry: true,
        includeInAvailableSkillsPrompt: true,
        userInvocable: true,
      },
    };

    skillRegistry.register(entry);
    expect(skillRegistry.has('test-skill')).toBe(true);
  });

  it('应该返回已注册的技能', () => {
    const entry: SkillEntry = {
      skill: {
        name: 'test-skill',
        description: '测试技能',
        filePath: '/test/SKILL.md',
      },
      frontmatter: {
        name: 'test-skill',
        description: '测试技能',
      },
      invocation: {
        userInvocable: true,
        disableModelInvocation: false,
      },
      exposure: {
        includeInRuntimeRegistry: true,
        includeInAvailableSkillsPrompt: true,
        userInvocable: true,
      },
    };

    skillRegistry.register(entry);
    const retrieved = skillRegistry.get('test-skill');
    expect(retrieved).toBeDefined();
    expect(retrieved?.skill.name).toBe('test-skill');
  });

  it('应该批量注册技能', () => {
    const entries: SkillEntry[] = [
      {
        skill: { name: 'skill1', description: '技能 1', filePath: '/test/SKILL.md' },
        frontmatter: { name: 'skill1', description: '技能 1' },
        invocation: { userInvocable: true, disableModelInvocation: false },
        exposure: { includeInRuntimeRegistry: true, includeInAvailableSkillsPrompt: true, userInvocable: true },
      },
      {
        skill: { name: 'skill2', description: '技能 2', filePath: '/test/SKILL.md' },
        frontmatter: { name: 'skill2', description: '技能 2' },
        invocation: { userInvocable: true, disableModelInvocation: false },
        exposure: { includeInRuntimeRegistry: true, includeInAvailableSkillsPrompt: true, userInvocable: true },
      },
    ];

    skillRegistry.registerAll(entries);
    expect(skillRegistry.getAll().length).toBe(2);
  });

  it('应该处理大小写不敏感查询', () => {
    const entry: SkillEntry = {
      skill: {
        name: 'Test-Skill',
        description: '测试技能',
        filePath: '/test/SKILL.md',
      },
      frontmatter: {
        name: 'Test-Skill',
        description: '测试技能',
      },
      invocation: {
        userInvocable: true,
        disableModelInvocation: false,
      },
      exposure: {
        includeInRuntimeRegistry: true,
        includeInAvailableSkillsPrompt: true,
        userInvocable: true,
      },
    };

    skillRegistry.register(entry);
    expect(skillRegistry.has('test-skill')).toBe(true);
    expect(skillRegistry.has('TEST-SKILL')).toBe(true);
  });
});

describe('Skill code isolation', () => {
  it('loads SKILL.md metadata without importing adjacent tools.ts into the API process', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slide-skill-isolation-'));
    tempDirs.push(dir);
    const skillFile = path.join(dir, 'SKILL.md');
    fs.writeFileSync(skillFile, '---\nname: isolated\ndescription: isolated skill\n---\n\nInstructions');
    fs.writeFileSync(
      path.join(dir, 'tools.ts'),
      '(globalThis as any).__slideSkillToolsExecuted = true; export const generatedTools = [];',
    );

    const loaded = await loadSkillFromFile(skillFile);

    expect(loaded?.skill.name).toBe('isolated');
    expect((globalThis as Record<string, unknown>).__slideSkillToolsExecuted).toBeUndefined();
    expect((loaded as SkillEntry & { tools?: unknown[] })?.tools).toBeUndefined();
  });

  it('records a content digest and trusted source for validated skill metadata', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slide-skill-digest-'));
    tempDirs.push(dir);
    const skillDir = path.join(dir, 'trusted');
    fs.mkdirSync(skillDir);
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: trusted\ndescription: trusted skill\n---\nBody');

    const [loaded] = await loadSkillsFromDirectory(dir, { source: 'bundled' });

    expect(loaded.security).toMatchObject({ source: 'bundled', trusted: true });
    expect(loaded.security?.digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('does not follow a symlinked skill directory outside the trusted root', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slide-skill-root-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'slide-skill-outside-'));
    tempDirs.push(root, outside);
    fs.writeFileSync(path.join(outside, 'SKILL.md'), '---\nname: escaped\ndescription: escaped\n---\nBody');
    fs.symlinkSync(outside, path.join(root, 'escaped'));

    await expect(loadSkillsFromDirectory(root, { source: 'bundled' })).resolves.toEqual([]);
  });

  it('does not include mutable home-directory skills in production defaults', () => {
    expect(PREDEFINED_SKILL_DIRS.some((dir) => dir.startsWith('~'))).toBe(false);
  });

  it('packages the external bundled skills directory in the API image', () => {
    const dockerfile = fs.readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
    expect(dockerfile).toContain('COPY apps/db-ops-skills ./apps/db-ops-skills');
  });
});

// Exercise the real loader with task-owned files, without a database or Provider.
describe('#382 frontmatter loader regression', () => {
  it('loads multiline flow arrays and rejects an unterminated array', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slide-flow-array-'));
    tempDirs.push(root);
    const file = path.join(root, 'SKILL.md');
    fs.writeFileSync(file, '---\nname: flow-test\ndescription: Test\nos: [linux,\n  macos]\nalways: true\n---\nBody');
    const entry = await loadSkillFromFile(file);
    expect(entry?.metadata?.os).toEqual(['linux', 'macos']);
    expect(entry?.metadata?.always).toBe(true);
    expect(entry?.skill.source).toBe('Body');
    fs.writeFileSync(file, '---\nname: flow-test\ndescription: Test\nos: [linux,\n  macos\n---\nBody');
    expect(await loadSkillFromFile(file)).toBeNull();
  });

  it('loads every checked-in bundled SKILL.md through the production loader', async () => {
    const files: string[] = [];
    const scan = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory() && !entry.name.startsWith('.')) scan(fullPath);
        else if (entry.isFile() && entry.name === 'SKILL.md') files.push(fullPath);
      }
    };
    for (const dir of PREDEFINED_SKILL_DIRS) if (fs.existsSync(dir)) scan(dir);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const entry = await loadSkillFromFile(file, { source: 'bundled' });
      expect(entry, file).not.toBeNull();
      expect(entry?.skill.name).toBeTruthy();
      expect(entry?.skill.description).toBeTruthy();
      expect(entry?.security?.trusted).toBe(true);
    }
  });

  it('loads all 4 generated built-in skills without deleted tools, internal completion tool, or legacy metric IDs', async () => {
    const generatedRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'generated');
    const entries = await loadSkillsFromDirectory(generatedRoot, { source: 'bundled' });
    const names = entries.map((entry) => entry.skill.name).sort();
    expect(names).toEqual(['alert-rca', 'check_health', 'fault-diagnosis', 'topsql-analysis']);
    const forbidden = [
      /\bcheck_health_health\b/,
      /\bcheck_health_metrics\b/,
      /\bcheck_health_instance\b/,
      /\bslide_complete_analysis\b/,
      /\bslow_queries\b/,
      /\bqps\b/i,
      /\bcpu_usage\b/,
    ];
    for (const entry of entries) {
      const body = entry.skill.source ?? '';
      expect(body).toContain('query_metrics');
      expect(body).toContain("mode='discover'");
      for (const pattern of forbidden) {
        expect(body, `${entry.skill.name} must not match ${pattern}`).not.toMatch(pattern);
      }
    }
  });
});
