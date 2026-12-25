import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import type { SkillEntry, SkillCommandSpec } from './types.js';
import { parseSkillFrontmatter, buildSkillEntry, extractCommandDispatch } from './frontmatter.js';

const SKILL_FILENAME = 'SKILL.md';
const MAX_DEPTH = 3;
const MAX_SKILL_BYTES = 256 * 1024;
type SkillSource = 'bundled' | 'operator' | 'temporary';

export async function loadSkillsFromDirectory(
  rootDir: string,
  options?: { recursive?: boolean; maxDepth?: number; skillFilter?: string[]; source?: SkillSource; expectedDigests?: Readonly<Record<string, string>> },
): Promise<SkillEntry[]> {
  const skills: SkillEntry[] = [];
  const recursive = options?.recursive ?? true, maxDepth = options?.maxDepth ?? MAX_DEPTH, source = options?.source ?? 'temporary';
  let trustedRoot: string;

  async function scanDirectory(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch (error) { console.warn(`[SkillLoader] 无法读取目录：${dir}`, error); return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === SKILL_FILENAME) {
        const skillEntry = await loadSkillFromFile(fullPath, { trustedRoot, source, expectedDigests: options?.expectedDigests });
        if (skillEntry && (!options?.skillFilter || options.skillFilter.includes(skillEntry.skill.name))) skills.push(skillEntry);
        continue;
      }
      if (entry.isDirectory() && recursive) await scanDirectory(fullPath, depth + 1);
    }
  }

  try {
    trustedRoot = await fs.promises.realpath(rootDir);
    await scanDirectory(rootDir, 0);
  } catch (error) { console.error('[SkillLoader] 加载技能失败:', error); }
  return skills;
}

export async function loadSkillFromFile(
  filePath: string,
  securityOptions?: { trustedRoot?: string; source?: SkillSource; expectedDigests?: Readonly<Record<string, string>> },
): Promise<SkillEntry | null> {
  try {
    const stat = await fs.promises.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SKILL_BYTES) return null;
    const realPath = await fs.promises.realpath(filePath);
    const trustedRoot = securityOptions?.trustedRoot ? await fs.promises.realpath(securityOptions.trustedRoot) : path.dirname(realPath);
    const rel = path.relative(trustedRoot, realPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;

    const content = await fs.promises.readFile(realPath, 'utf-8');
    const digest = createHash('sha256').update(content, 'utf8').digest('hex');
    const { frontmatter, body, valid, error } = parseSkillFrontmatter(content);
    if (!valid) { console.warn(`[SkillLoader] Frontmatter 解析失败 (${filePath}): ${error}`); return null; }

    const built = buildSkillEntry(filePath, frontmatter, body);
    const source = securityOptions?.source ?? 'temporary';
    const trusted = source === 'bundled' || (source === 'operator' && securityOptions?.expectedDigests?.[built.skill.name] === digest);
    if (source === 'operator' && !trusted) { console.warn(`[SkillLoader] Skill digest mismatch or missing: ${built.skill.name}`); return null; }
    return { ...built, security: { source, digest, trusted, root: trustedRoot } };
  } catch (error: unknown) { console.error(`[SkillLoader] 加载技能失败 (${filePath}):`, error); return null; }
}

const sanitizeCommandName = (name: string) =>
  name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'skill';

function resolveUniqueCommandName(base: string, used: Set<string>): string {
  if (!used.has(base.toLowerCase())) return base;
  for (let i = 2; i < 100; i++) {
    const candidate = `${base.slice(0, 30 - i.toString().length)}_${i}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return `${base.slice(0, 30)}_x`;
}

export function buildSkillCommandSpecs(entries: SkillEntry[]): SkillCommandSpec[] {
  const specs: SkillCommandSpec[] = [];
  const usedNames = new Set<string>();
  for (const entry of entries) {
    if (entry.invocation?.userInvocable === false) continue;
    const uniqueName = resolveUniqueCommandName(sanitizeCommandName(entry.skill.name), usedNames);
    usedNames.add(uniqueName.toLowerCase());
    const dispatch = extractCommandDispatch(entry.frontmatter);
    const spec: SkillCommandSpec = { name: uniqueName, skillName: entry.skill.name, description: entry.skill.description };
    if (dispatch.kind === 'tool') spec.dispatch = { kind: 'tool', toolName: dispatch.toolName!, argMode: dispatch.argMode };
    else if (dispatch.kind === 'prompt') spec.promptTemplate = dispatch.promptTemplate;
    specs.push(spec);
  }
  return specs;
}

class SkillRegistry {
  private skills = new Map<string, SkillEntry>();
  register(entry: SkillEntry): void {
    const key = entry.skill.name.toLowerCase();
    if (this.skills.has(key)) { console.warn(`[SkillRegistry] 技能已存在，跳过注册：${key}`); return; }
    this.skills.set(key, entry);
    console.log(`[SkillRegistry] 技能注册成功：${key}`);
  }
  registerAll(entries: SkillEntry[]): void { for (const entry of entries) this.register(entry); }
  get(name: string): SkillEntry | undefined { return this.skills.get(name.toLowerCase()); }
  getAll(): SkillEntry[] { return Array.from(this.skills.values()); }
  getSkillNames(): string[] { return Array.from(this.skills.keys()); }
  has(name: string): boolean { return this.skills.has(name.toLowerCase()); }
  clear(): void { this.skills.clear(); }
}

export const skillRegistry = new SkillRegistry();

export const PREDEFINED_SKILL_DIRS = [
  path.resolve(path.dirname(fileURLToPath(import.meta.url))),
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../db-ops-skills'),
];

export async function loadPredefinedSkills(): Promise<SkillEntry[]> {
  const allSkills: SkillEntry[] = [];
  for (const dir of PREDEFINED_SKILL_DIRS) {
    if (fs.existsSync(dir)) allSkills.push(...await loadSkillsFromDirectory(dir, { source: 'bundled' }));
  }
  const operatorDirs = (process.env.AGENT_SKILL_DIRS || '').split(',').map((d) => d.trim()).filter(Boolean);
  if (operatorDirs.length > 0) {
    let expectedDigests: Record<string, string> = {};
    try { expectedDigests = JSON.parse(process.env.AGENT_SKILL_DIGESTS || '{}') as Record<string, string>; }
    catch { console.warn('[SkillLoader] AGENT_SKILL_DIGESTS is not valid JSON; operator skills disabled'); }
    for (const dir of operatorDirs) allSkills.push(...await loadSkillsFromDirectory(path.resolve(dir), { source: 'operator', expectedDigests }));
  }
  return allSkills;
}
