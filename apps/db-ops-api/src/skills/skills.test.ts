import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTempDirTracker } from '../../tests/helpers/index.js';
import { parseSkillFrontmatter, normalizeFrontmatter, extractSlideSkillMetadata } from './frontmatter.js';
import { loadSkillFromFile, loadSkillsFromDirectory, loadPredefinedSkills, PREDEFINED_SKILL_DIRS, skillRegistry } from './loader.js';
import { loadPlatformTools } from '../adapter/get-agent-engine.js';
import { getToolSecurityDefinition, isActorFacingTool } from '../tools/security-catalog.js';
import type { SkillEntry } from './types.js';

const tempDirs = createTempDirTracker('slide-skill-');
const makeEntry = (name: string, description = '测试技能'): SkillEntry => ({
  skill: { name, description, filePath: '/test/SKILL.md' },
  frontmatter: { name, description },
  invocation: { userInvocable: true, disableModelInvocation: false },
  exposure: { includeInRuntimeRegistry: true, includeInAvailableSkillsPrompt: true, userInvocable: true },
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__slideSkillToolsExecuted;
  tempDirs.cleanup();
});

describe('Skill Frontmatter', () => {
  it('parses valid frontmatter with arrays, booleans, and numbers, and rejects missing required fields', () => {
    const valid = parseSkillFrontmatter('---\nname: test-skill\ndescription: 测试技能\nos:\n  - linux\n  - macos\nuser-invocable: true\nalways: false\nversion: 1.0\n---\n\n这是技能内容');
    expect(valid).toMatchObject({ valid: true, body: '这是技能内容', frontmatter: { name: 'test-skill', description: '测试技能', os: ['linux', 'macos'], 'user-invocable': true, always: false, version: 1 } });

    const inlineArr = parseSkillFrontmatter('---\nname: test-skill\ndescription: 测试技能\nos: [linux, macos]\n---\n\n内容');
    expect(inlineArr.valid).toBe(true);
    expect(inlineArr.frontmatter.os).toEqual(['linux', 'macos']);

    expect(parseSkillFrontmatter('---\ndescription: 测试技能\n---\n\n内容')).toMatchObject({ valid: false, error: expect.stringContaining('name') });
    expect(parseSkillFrontmatter('---\nname: test-skill\n---\n\n内容')).toMatchObject({ valid: false, error: expect.stringContaining('description') });
    expect(parseSkillFrontmatter('这是内容').valid).toBe(false);
  });

  // Regression: #382 / OCR-0274, including the production metadata path.
  it.each([
    'os: [linux,\n  macos]', 'os: [\n  linux,\n  macos,\n]', 'os: [linux, macos]', 'os:\n  - linux\n  - macos', 'os: [linux, # first platform\n  macos] # platforms',
  ])('preserves all platforms and subsequent keys: %s', (yaml) => {
    const res = parseSkillFrontmatter(`---\nname: test-skill\ndescription: Test\n${yaml}\nalways: true\ncommand-tool: next_tool\n---\nBody`);
    expect(res.valid).toBe(true);
    expect(extractSlideSkillMetadata(res.frontmatter).os).toEqual(['linux', 'macos']);
    expect(res.frontmatter).toMatchObject({ always: true, 'command-tool': 'next_tool' });
    expect(res.body).toBe('Body');
  });

  it.each([
    `os: ["linux,gnu", 'mac]os', "say \\"hi\\"", 'it''s unix']`,
    `os: ["linux,gnu",\n  'mac]os',\n  "say \\"hi\\"", 'it''s unix',\n]`,
  ])('preserves quoted commas, brackets and escaped quotes: %s', (yaml) => {
    const res = parseSkillFrontmatter(`---\nname: test\ndescription: Test\n${yaml}\nalways: false\n---\nBody`);
    expect(res).toMatchObject({ valid: true, frontmatter: { os: ['linux,gnu', 'mac]os', 'say "hi"', "it's unix"], always: false } });
  });

  it.each([
    'os: [linux,\n  macos', 'os: ["linux, macos]', 'os: [linux, macos] trailing', 'os: [linux,\nalways: true', '- name: test\n- description: Test',
  ])('returns an identifiable error for malformed YAML: %s', (yaml) => {
    const res = parseSkillFrontmatter(`---\nname: test\ndescription: Test\n${yaml}\n---\nBody`);
    expect(res).toMatchObject({ valid: false, error: expect.stringContaining('YAML'), body: 'Body' });
  });

  it('normalizes kebab-case and snake_case keys while preserving original values', () => {
    expect(normalizeFrontmatter({ name: 'test', 'user-invocable': true, 'command-tool': 'my_tool', description: '描述' })).toMatchObject({
      name: 'test', description: '描述', user_invocable: true, 'user-invocable': true, command_tool: 'my_tool', 'command-tool': 'my_tool',
    });
  });
});

describe('SkillRegistry', () => {
  beforeEach(() => skillRegistry.clear());

  it('registers, retrieves, batch-registers, and matches skills case-insensitively', () => {
    skillRegistry.register(makeEntry('Test-Skill'));
    expect(skillRegistry.has('test-skill')).toBe(true);
    expect(skillRegistry.has('TEST-SKILL')).toBe(true);
    expect(skillRegistry.get('test-skill')?.skill.name).toBe('Test-Skill');

    skillRegistry.clear();
    skillRegistry.registerAll([makeEntry('skill1', '技能 1'), makeEntry('skill2', '技能 2')]);
    expect(skillRegistry.getAll()).toHaveLength(2);
  });
});

describe('Skill code isolation & #382 loader regressions', () => {
  it('loads SKILL.md without importing adjacent tools.ts, records digest, blocks symlinks, and packages bundled skills', async () => {
    const dir = tempDirs.make();
    const skillFile = path.join(dir, 'SKILL.md');
    fs.writeFileSync(skillFile, '---\nname: isolated\ndescription: isolated skill\n---\n\nInstructions');
    fs.writeFileSync(path.join(dir, 'tools.ts'), '(globalThis as any).__slideSkillToolsExecuted = true; export const generatedTools = [];');
    const loaded = await loadSkillFromFile(skillFile);
    expect(loaded?.skill.name).toBe('isolated');
    expect((globalThis as Record<string, unknown>).__slideSkillToolsExecuted).toBeUndefined();
    expect((loaded as SkillEntry & { tools?: unknown[] })?.tools).toBeUndefined();

    const digestDir = tempDirs.make();
    const trustedDir = path.join(digestDir, 'trusted');
    fs.mkdirSync(trustedDir);
    fs.writeFileSync(path.join(trustedDir, 'SKILL.md'), '---\nname: trusted\ndescription: trusted skill\n---\nBody');
    const [trusted] = await loadSkillsFromDirectory(digestDir, { source: 'bundled' });
    expect(trusted.security).toMatchObject({ source: 'bundled', trusted: true });
    expect(trusted.security?.digest).toMatch(/^[a-f0-9]{64}$/);

    const root = tempDirs.make(), outside = tempDirs.make();
    fs.writeFileSync(path.join(outside, 'SKILL.md'), '---\nname: escaped\ndescription: escaped\n---\nBody');
    fs.symlinkSync(outside, path.join(root, 'escaped'));
    await expect(loadSkillsFromDirectory(root, { source: 'bundled' })).resolves.toEqual([]);

    expect(PREDEFINED_SKILL_DIRS.some((d) => d.startsWith('~'))).toBe(false);
    const dockerfile = fs.readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
    expect(dockerfile).toContain('COPY apps/db-ops-api ./apps/db-ops-api');
    expect(dockerfile).not.toContain('apps/db-ops-skills');
  });

  it('loads multiline flow arrays, rejects unterminated arrays, and validates all checked-in and generated skills', async () => {
    const flowFile = path.join(tempDirs.make(), 'SKILL.md');
    fs.writeFileSync(flowFile, '---\nname: flow-test\ndescription: Test\nos: [linux,\n  macos]\nalways: true\n---\nBody');
    const entry = await loadSkillFromFile(flowFile);
    expect(entry?.metadata).toMatchObject({ os: ['linux', 'macos'], always: true });
    expect(entry?.skill.source).toBe('Body');
    fs.writeFileSync(flowFile, '---\nname: flow-test\ndescription: Test\nos: [linux,\n  macos\n---\nBody');
    expect(await loadSkillFromFile(flowFile)).toBeNull();

    const files: string[] = [];
    const scan = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory() && !e.name.startsWith('.')) scan(full);
        else if (e.isFile() && e.name === 'SKILL.md') files.push(full);
      }
    };
    for (const d of PREDEFINED_SKILL_DIRS) if (fs.existsSync(d)) scan(d);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const loaded = await loadSkillFromFile(file, { source: 'bundled' });
      expect(loaded, file).not.toBeNull();
      expect(loaded?.skill.name).toBeTruthy();
      expect(loaded?.skill.description).toBeTruthy();
      expect(loaded?.security?.trusted).toBe(true);
    }

    const generatedRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'generated');
    const generated = await loadSkillsFromDirectory(generatedRoot, { source: 'bundled' });
    expect(generated.map((e) => e.skill.name).sort()).toEqual(['alert-rca', 'check_health', 'fault-diagnosis', 'topsql-analysis']);
    const predefined = await loadPredefinedSkills();
    expect(predefined.map((e) => e.skill.name).sort()).toEqual(['alert-rca', 'check_health', 'fault-diagnosis', 'topsql-analysis']);

    // Drift guard: every tool referenced in Chat bundled skills must exist in Chat's Actor ToolRegistry.
    const actorRegistry = await loadPlatformTools();
    const actorToolNames = new Set(actorRegistry.toolNames);
    const toolLikeBacktickRe = /`((?:slide|execute|query|list|get|diagnose|collect|analyze|read|db|search|discover)_[a-z0-9_]+)`/g;
    const forbidden = [/\bcheck_health_health\b/, /\bcheck_health_metrics\b/, /\bcheck_health_instance\b/, /\bslide_complete_analysis\b/, /\bslow_queries\b/, /\bqps\b/i, /\bcpu_usage\b/, /\bread_mysql_activity\b/, /\bread_postgres_activity\b/];
    for (const e of predefined) {
      const body = e.skill.source ?? '';
      expect(body).toContain('query_metrics');
      expect(body).toContain("mode='discover'");
      for (const pat of forbidden) expect(body, `${e.skill.name} must not match ${pat}`).not.toMatch(pat);
      const referenced = [...body.matchAll(toolLikeBacktickRe)].map((m) => m[1]);
      expect(referenced.length, `${e.skill.name} should reference at least one Actor tool`).toBeGreaterThan(0);
      for (const toolName of referenced) {
        expect(actorToolNames.has(toolName), `${e.skill.name} references non-Actor or non-existent tool: ${toolName}`).toBe(true);
        expect(isActorFacingTool(toolName), `${toolName} must be actor-facing`).toBe(true);
        expect(getToolSecurityDefinition(toolName)).toBeDefined();
      }
    }
  });
});
