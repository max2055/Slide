import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/;

export interface SkillMeta { name: string; description?: string; always?: boolean; requires?: Record<string, string[]>; [key: string]: unknown; }
export interface Skill { name: string; description: string; always: boolean; content: string; path: string; requires?: Record<string, string[]>; metadata?: Record<string, unknown>; }

export class SkillsLoader {
  private skillsDir: string;
  private _skillsCache: Skill[] | null = null;
  private disabledSkills: Set<string>;

  constructor(workspace: string, options?: { disabledSkills?: string[] }) {
    this.skillsDir = path.join(workspace, '.agents', 'skills');
    this.disabledSkills = new Set(options?.disabledSkills ?? []);
  }

  listSkills(filterUnavailable?: boolean): Skill[] {
    this._skillsCache ??= this._discoverSkills();
    return filterUnavailable ? this._skillsCache.filter(s => !this._isUnavailable(s)) : this._skillsCache;
  }
  invalidateCache(): void { this._skillsCache = null; }
  loadSkill(skillName: string): string | undefined { return this.listSkills().find(s => s.name === skillName)?.content; }
  getAlwaysSkills(): string[] { return this.listSkills().filter(s => s.always).map(s => s.name); }

  loadSkillsForContext(skillNames: string[]): string[] {
    const out: string[] = [];
    for (const s of this.listSkills()) if (s.always || skillNames.includes(s.name)) out.push(`Skill: ${s.name}`, s.content);
    return out;
  }

  buildSkillsSummary(): string {
    const skills = this.listSkills();
    return skills.length ? ['## Available Skills', ...skills.map(s => `- ${s.name}: ${s.description || 'No description'}`)].join('\n') : '';
  }

  getSkillMetadata(name: string): SkillMeta | undefined {
    const skillPath = path.join(this.skillsDir, name, 'SKILL.md');
    if (!fs.existsSync(skillPath)) return undefined;
    try { return this._parseFrontmatterMeta(fs.readFileSync(skillPath, 'utf-8')); } catch { return undefined; }
  }

  private _isUnavailable(skill: Skill): boolean {
    let reqs = skill.requires;
    if (!reqs || !Object.keys(reqs).length) {
      const meta = skill.metadata || {};
      const bins = meta.bins as string[] | undefined, env = meta.env as string[] | undefined;
      if (!bins && !env) return false;
      reqs = { ...(bins ? { bins } : {}), ...(env ? { env } : {}) };
    }
    return Object.keys(reqs).length > 0 && !this._checkRequirements(reqs);
  }

  private _discoverSkills(): Skill[] {
    if (!fs.existsSync(this.skillsDir)) return [];
    const results: Skill[] = [];
    for (const entry of fs.readdirSync(this.skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillPath = path.join(this.skillsDir, entry.name, 'SKILL.md');
      if (!fs.existsSync(skillPath)) continue;
      try {
        const full = fs.readFileSync(skillPath, 'utf-8');
        const meta = this._parseFrontmatterMeta(full);
        if (!meta?.name || this.disabledSkills.has(meta.name)) continue;
        const match = full.match(FRONTMATTER_RE);
        results.push({
          name: meta.name, description: meta.description || '', always: meta.always === true,
          content: match ? match[2].trim() : full.trim(), path: skillPath, requires: meta.requires, metadata: meta,
        });
      } catch { continue; }
    }
    return results;
  }

  private _parseFrontmatterMeta(content: string): SkillMeta | undefined {
    const match = content.match(FRONTMATTER_RE);
    if (!match) return undefined;
    const meta: Record<string, unknown> = {};
    for (const line of match[1].split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx === -1) continue;
      const key = trimmed.slice(0, colonIdx).trim();
      let value: unknown = trimmed.slice(colonIdx + 1).trim();
      if (typeof value === 'string' && value.startsWith('[') && value.endsWith(']')) {
        value = value.slice(1, -1).split(',').map(v => v.trim().replace(/^['"]|['"]$/g, ''));
      }
      if (value === 'true') value = true;
      else if (value === 'false') value = false;
      else if (/^\d+$/.test(value as string)) value = parseInt(value as string, 10);
      meta[key] = value;
    }
    const merged: Record<string, unknown> = { ...meta };
    for (const ns of ['desc', 'slide']) { if (meta[ns] && typeof meta[ns] === 'object') Object.assign(merged, meta[ns]); }
    return merged as unknown as SkillMeta;
  }

  private _checkRequirements(requires: Record<string, string[]>): boolean {
    for (const [key, values] of Object.entries(requires)) {
      if (key === 'bins') { for (const bin of values) { try { execFileSync('which', [bin], { stdio: 'ignore' }); } catch { return false; } } }
      else if (key === 'env') { for (const envVar of values) if (!process.env[envVar]) return false; }
    }
    return true;
  }
}
