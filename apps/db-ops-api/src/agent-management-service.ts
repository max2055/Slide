import { createHash } from 'node:crypto';
import type { ToolSchema } from '@slide/agent-core';
import { skillRegistry } from './skills/loader.js';
import { getAgentEngine } from './adapter/get-agent-engine.js';
import type { SkillEntry } from './skills/types.js';
import { isSkillEnabled, setSkillEnabled } from './skills/runtime-policy.js';
import { getToolSecurityDefinition, type ToolSecurityDefinition } from './tools/security-catalog.js';
import { dbConnection } from './db-connection.js';

export interface SkillInfo {
  name: string; description: string; filePath: string; enabled: boolean;
  frontmatter: Record<string, unknown>; source: string; digest: string; trusted: boolean;
}
export interface ToolInfo {
  name: string; description: string; parameters: Record<string, unknown>; security: ToolSecurityDefinition | null;
  metadata: { readOnly?: boolean; scope?: string[]; ownerOnly?: boolean; group?: string; pluginId?: string; requiresApproval?: boolean; dangerLevel?: number };
}
export type AgentExtensionKind = 'tool' | 'skill';
export type AgentExtensionStatus = 'draft' | 'published' | 'archived';
export interface AgentExtensionInput { kind: AgentExtensionKind; name: string; description?: string; definition?: Record<string, unknown>; sourceText?: string | null; }
export interface AgentExtensionRecord extends AgentExtensionInput {
  id: number; description: string; definition: Record<string, unknown>; sourceText: string | null;
  status: AgentExtensionStatus; version: number; digest: string; createdBy: number; updatedBy: number;
  publishedBy: number | null; publishedAt: string | null; createdAt: string; updatedAt: string;
}

const extensionName = (n: unknown): n is string => typeof n === 'string' && /^[a-zA-Z][a-zA-Z0-9._-]{0,127}$/.test(n);
const normalizeExtensionText = (v: unknown, limit: number): string => String(v).slice(0, limit).replace(/\p{Surrogate}/gu, '\uFFFD');

function extensionDefinition(kind: AgentExtensionKind, def: Record<string, unknown>): void {
  if (kind === 'tool') {
    if (typeof def.parameters !== 'object' || !def.parameters || Array.isArray(def.parameters)) throw new Error('AGENT_EXTENSION_SCHEMA_INVALID');
    if (def.handler !== undefined || def.code !== undefined) throw new Error('AGENT_EXTENSION_EXECUTION_FORBIDDEN');
  } else if (def.frontmatter !== undefined && (typeof def.frontmatter !== 'object' || !def.frontmatter)) {
    throw new Error('AGENT_EXTENSION_FRONTMATTER_INVALID');
  }
}

function extensionDigest(content: Pick<AgentExtensionRecord, 'kind' | 'name' | 'description' | 'definition' | 'sourceText'>): string {
  const ordered = { kind: content.kind, name: content.name, description: content.description, definition: content.definition, sourceText: content.sourceText };
  const json = JSON.stringify(ordered, (_k, v: unknown) => {
    if (v === ordered || !v || typeof v !== 'object' || Array.isArray(v)) return v;
    const obj = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]]));
  });
  return createHash('sha256').update(json, 'utf8').digest('hex');
}

function mapExtension(row: any): AgentExtensionRecord {
  let def: Record<string, unknown> = {};
  if (typeof row.definition_json === 'string') { try { def = JSON.parse(row.definition_json); } catch { def = {}; } }
  else if (row.definition_json && typeof row.definition_json === 'object' && !Array.isArray(row.definition_json)) def = row.definition_json;
  return {
    id: Number(row.id), kind: row.kind, name: row.name, description: row.description || '',
    definition: def, sourceText: row.source_text ?? null, status: row.status, version: Number(row.version),
    digest: row.digest, createdBy: Number(row.created_by), updatedBy: Number(row.updated_by),
    publishedBy: row.published_by == null ? null : Number(row.published_by), publishedAt: row.published_at ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function requireExtensionPool() {
  const pool = dbConnection.getPool();
  if (!pool) throw new Error('AGENT_EXTENSION_STORE_UNAVAILABLE');
  return pool;
}

export class AgentManagementService {
  listSkills(): SkillInfo[] {
    return skillRegistry.getAll().map((e: SkillEntry) => ({
      name: e.skill.name, description: e.skill.description || '', filePath: e.skill.filePath || '',
      enabled: isSkillEnabled(e.skill.name), frontmatter: (e.frontmatter as Record<string, unknown>) || {},
      source: e.security?.source ?? 'temporary', digest: e.security?.digest ?? '', trusted: e.security?.trusted === true,
    }));
  }

  toggleSkill(name: string, enabled: boolean): boolean {
    if (!skillRegistry.has(name)) return false;
    setSkillEnabled(name, enabled);
    return true;
  }

  isSkillEnabled(name: string): boolean { return isSkillEnabled(name); }

  async listTools(): Promise<ToolInfo[]> {
    return (await getAgentEngine()).listTools().map((t: ToolSchema) => ({
      name: t.name, description: t.description || '', parameters: (t.parameters as Record<string, unknown>) || {},
      security: getToolSecurityDefinition(t.name) ?? null,
      metadata: {
        readOnly: t.metadata?.readOnly, scope: t.metadata?.scope, ownerOnly: t.metadata?.ownerOnly,
        group: t.metadata?.group, pluginId: t.metadata?.pluginId, requiresApproval: t.metadata?.requiresApproval, dangerLevel: t.metadata?.dangerLevel,
      },
    }));
  }

  async listExtensions(kind?: AgentExtensionKind, includeArchived = false): Promise<AgentExtensionRecord[]> {
    const pool = requireExtensionPool(), where = [includeArchived ? '1=1' : "status <> 'archived'"], values: any[] = [];
    if (kind) { where.push('kind = ?'); values.push(kind); }
    const [rows] = await pool.execute(`SELECT * FROM agent_extensions WHERE ${where.join(' AND ')} ORDER BY kind, name, version DESC`, values);
    return (rows as any[]).map(mapExtension);
  }

  async createExtension(input: AgentExtensionInput, actorId: number): Promise<AgentExtensionRecord> {
    if (!['tool', 'skill'].includes(input.kind) || !extensionName(input.name)) throw new Error('AGENT_EXTENSION_INPUT_INVALID');
    const definition = input.definition && typeof input.definition === 'object' && !Array.isArray(input.definition) ? input.definition : {};
    extensionDefinition(input.kind, definition);
    const description = normalizeExtensionText(input.description ?? '', 2000);
    const sourceText = input.sourceText == null ? null : normalizeExtensionText(input.sourceText, 256 * 1024);
    const digest = extensionDigest({ kind: input.kind, name: input.name, description, definition, sourceText });
    const pool = requireExtensionPool();
    const [res] = await pool.execute(
      `INSERT INTO agent_extensions (kind, name, description, definition_json, source_text, status, version, digest, created_by, updated_by)
       SELECT ?, ?, ?, ?, ?, 'draft', COALESCE(MAX(version), 0) + 1, ?, ?, ? FROM agent_extensions WHERE kind = ? AND name = ?`,
      [input.kind, input.name, description, JSON.stringify(definition), sourceText, digest, actorId, actorId, input.kind, input.name],
    );
    const [rows] = await pool.execute('SELECT * FROM agent_extensions WHERE id = ?', [Number((res as any).insertId)]);
    return mapExtension((rows as any[])[0]);
  }

  async updateExtension(id: number, input: Partial<AgentExtensionInput>, actorId: number): Promise<AgentExtensionRecord | null> {
    const pool = requireExtensionPool();
    const [existingRows] = await pool.execute("SELECT * FROM agent_extensions WHERE id = ? AND status = 'draft'", [id]);
    const existing = (existingRows as any[])[0];
    if (!existing) return null;
    const cur = mapExtension(existing);
    const name = input.name ?? cur.name, definition = input.definition ?? cur.definition;
    if (!extensionName(name)) throw new Error('AGENT_EXTENSION_INPUT_INVALID');
    extensionDefinition(cur.kind, definition);
    const description = normalizeExtensionText(input.description ?? cur.description, 2000);
    const rawSrc = input.sourceText === undefined ? cur.sourceText : input.sourceText;
    const sourceText = rawSrc == null ? null : normalizeExtensionText(rawSrc, 256 * 1024);
    const digest = extensionDigest({ kind: cur.kind, name, description, definition, sourceText });
    await pool.execute("UPDATE agent_extensions SET name = ?, description = ?, definition_json = ?, source_text = ?, digest = ?, updated_by = ? WHERE id = ? AND status = 'draft'", [name, description, JSON.stringify(definition), sourceText, digest, actorId, id]);
    const [rows] = await pool.execute('SELECT * FROM agent_extensions WHERE id = ?', [id]);
    return mapExtension((rows as any[])[0]);
  }

  async setExtensionStatus(id: number, status: 'published' | 'archived', actorId: number): Promise<AgentExtensionRecord | null> {
    const pool = requireExtensionPool();
    const [res] = await pool.execute(
      status === 'published'
        ? "UPDATE agent_extensions SET status = 'published', published_by = ?, published_at = NOW(), updated_by = ? WHERE id = ? AND status = 'draft'"
        : "UPDATE agent_extensions SET status = 'archived', updated_by = ? WHERE id = ? AND status <> 'archived'",
      status === 'published' ? [actorId, actorId, id] : [actorId, id],
    );
    if (Number((res as any).affectedRows) !== 1) return null;
    const [rows] = await pool.execute('SELECT * FROM agent_extensions WHERE id = ?', [id]);
    return mapExtension((rows as any[])[0]);
  }
}

export const agentManagementService = new AgentManagementService();
