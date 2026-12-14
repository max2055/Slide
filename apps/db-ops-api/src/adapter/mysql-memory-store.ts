import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  assertMemoryScope,
  memoryHash,
  recordKey,
  scopeKey,
  subjectKey,
  unsafeMemoryText,
  validateVersionedMemoryImport,
  type MemoryJob,
  type MemoryKind,
  type MemoryRecord,
  type MemoryScope,
  type MemorySource,
  type MemoryState,
  type MemoryStoreBackend,
} from '@slide/agent-core';
import { dbConnection } from '../db-connection.js';

interface AgentMemoryRow extends RowDataPacket {
  id: string;
  workspace_id: string;
  actor_id: string;
  session_id: string;
  scope_hash: string;
  subject_key: string;
  kind: MemoryKind;
  subject: string;
  content: string;
  operation: MemoryRecord['operation'];
  confidence: number;
  evidence: MemoryRecord['evidence'];
  status: MemoryRecord['status'];
  sources_json: unknown;
  job_ids_json: unknown;
  supersedes_json: unknown;
  shared_with_json: unknown;
  invalid_source_ids_json: unknown;
  created_at: string;
  updated_at: string;
}

interface AgentMemoryMetaRow extends RowDataPacket {
  jobs_json: string;
  tombstones_json: string;
  budgets_json: string;
}

function parseJsonValue<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'string') {
    const parsed = JSON.parse(raw);
    return (parsed ?? fallback) as T;
  }
  return raw as T;
}

function rowToRecord(row: AgentMemoryRow): MemoryRecord {
  return {
    schemaVersion: 1,
    id: row.id,
    scope: {
      workspaceId: row.workspace_id,
      actorId: row.actor_id,
      sessionId: row.session_id,
    },
    kind: row.kind,
    subject: row.subject,
    content: row.content,
    sources: parseJsonValue<MemorySource[]>(row.sources_json, []),
    confidence: Number(row.confidence),
    operation: row.operation,
    evidence: row.evidence,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    jobIds: parseJsonValue<string[]>(row.job_ids_json, []),
    supersedes: parseJsonValue<string[]>(row.supersedes_json, []),
    sharedWith: parseJsonValue<string[]>(row.shared_with_json, []),
    invalidSourceIds: parseJsonValue<string[]>(row.invalid_source_ids_json, []),
  };
}

/**
 * MySQL-backed structured cross-session memory store (`agent_memories` + `agent_memory_state_meta`).
 *
 * Replaces runtime filesystem persistence (`memory-v1.json`, `MEMORY.md`, `.lock` files)
 * with ACID MySQL transactions. Never falls back to disk files when the database is unavailable.
 */
export class MySqlMemoryStore implements MemoryStoreBackend {
  constructor(
    private readonly workspaceId: string,
    private readonly getPool: () => Pool = () => dbConnection.getPool(),
  ) {}

  private pool(): Pool {
    const pool = this.getPool();
    if (!pool) throw new Error('MEMORY_STORAGE_UNAVAILABLE');
    return pool;
  }

  private assertWorkspaceConfigured(): string {
    const id = this.workspaceId?.trim();
    if (!id) throw new Error('MEMORY_WORKSPACE_ID_REQUIRED');
    return id;
  }

  async transaction<T>(action: (state: MemoryState) => T | Promise<T>): Promise<T> {
    const workspaceId = this.assertWorkspaceConfigured();
    const pool = this.pool();
    let conn: PoolConnection;
    try {
      conn = await pool.getConnection();
    } catch (error) {
      throw new Error(`MEMORY_STORAGE_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      await conn.beginTransaction();
      await conn.query(
        `INSERT IGNORE INTO agent_memory_state_meta (workspace_id, jobs_json, tombstones_json, budgets_json)
         VALUES (?, '[]', '[]', '{}')`,
        [workspaceId],
      );
      const [metaRows] = await conn.query<AgentMemoryMetaRow[]>(
        `SELECT jobs_json, tombstones_json, budgets_json
         FROM agent_memory_state_meta
         WHERE workspace_id = ?
         FOR UPDATE`,
        [workspaceId],
      );
      const [recordRows] = await conn.query<AgentMemoryRow[]>(
        `SELECT id, workspace_id, actor_id, session_id, scope_hash, subject_key,
                kind, subject, content, operation, confidence, evidence, status,
                sources_json, job_ids_json, supersedes_json, shared_with_json, invalid_source_ids_json,
                created_at, updated_at
         FROM agent_memories
         WHERE workspace_id = ?
         ORDER BY created_at ASC, id ASC
         FOR UPDATE`,
        [workspaceId],
      );

      const meta = metaRows[0];
      const originalRecords = recordRows.map(rowToRecord);
      const originalById = new Map(originalRecords.map(r => [r.id, JSON.stringify(r)]));
      const state: MemoryState = {
        schemaVersion: 1,
        records: structuredClone(originalRecords),
        jobs: parseJsonValue<MemoryJob[]>(meta?.jobs_json, []),
        tombstones: parseJsonValue<string[]>(meta?.tombstones_json, []),
        budgets: parseJsonValue<Record<string, { attempts: number; tokens: number }>>(meta?.budgets_json, {}),
      };

      const result = await action(state);

      // Reconcile deleted records
      const nextIds = new Set(state.records.map(r => r.id));
      const removedIds = [...originalById.keys()].filter(id => !nextIds.has(id));
      if (removedIds.length > 0) {
        const placeholders = removedIds.map(() => '?').join(', ');
        await conn.query(
          `DELETE FROM agent_memories WHERE workspace_id = ? AND id IN (${placeholders})`,
          [workspaceId, ...removedIds],
        );
      }

      // Upsert inserted or mutated records
      for (const r of state.records) {
        if (r.scope.workspaceId !== workspaceId) throw new Error('MEMORY_SCOPE_INVALID');
        const serialized = JSON.stringify(r);
        if (originalById.get(r.id) === serialized) continue;
        await conn.query(
          `INSERT INTO agent_memories (
             id, workspace_id, actor_id, session_id, scope_hash, subject_key,
             kind, subject, content, operation, confidence, evidence, status,
             sources_json, job_ids_json, supersedes_json, shared_with_json, invalid_source_ids_json,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             scope_hash = VALUES(scope_hash),
             subject_key = VALUES(subject_key),
             kind = VALUES(kind),
             subject = VALUES(subject),
             content = VALUES(content),
             operation = VALUES(operation),
             confidence = VALUES(confidence),
             evidence = VALUES(evidence),
             status = VALUES(status),
             sources_json = VALUES(sources_json),
             job_ids_json = VALUES(job_ids_json),
             supersedes_json = VALUES(supersedes_json),
             shared_with_json = VALUES(shared_with_json),
             invalid_source_ids_json = VALUES(invalid_source_ids_json),
             updated_at = VALUES(updated_at)`,
          [
            r.id,
            r.scope.workspaceId,
            r.scope.actorId,
            r.scope.sessionId,
            scopeKey(r.scope),
            recordKey(r),
            r.kind,
            r.subject,
            r.content,
            r.operation,
            r.confidence,
            r.evidence,
            r.status,
            JSON.stringify(r.sources),
            JSON.stringify(r.jobIds),
            JSON.stringify(r.supersedes),
            JSON.stringify(r.sharedWith),
            JSON.stringify(r.invalidSourceIds),
            r.createdAt,
            r.updatedAt,
          ],
        );
      }

      await conn.query(
        `UPDATE agent_memory_state_meta
         SET jobs_json = ?, tombstones_json = ?, budgets_json = ?
         WHERE workspace_id = ?`,
        [
          JSON.stringify(state.jobs),
          JSON.stringify(state.tombstones),
          JSON.stringify(state.budgets),
          workspaceId,
        ],
      );

      await conn.commit();
      return structuredClone(result);
    } catch (error) {
      try { await conn.rollback(); } catch { /* preserve primary error */ }
      throw error;
    } finally {
      conn.release();
    }
  }

  async list(scope: MemoryScope): Promise<MemoryRecord[]> {
    assertMemoryScope(scope);
    const workspaceId = this.assertWorkspaceConfigured();
    if (scope.workspaceId !== workspaceId) return [];
    const pool = this.pool();
    const [rows] = await pool.query<AgentMemoryRow[]>(
      `SELECT id, workspace_id, actor_id, session_id, scope_hash, subject_key,
              kind, subject, content, operation, confidence, evidence, status,
              sources_json, job_ids_json, supersedes_json, shared_with_json, invalid_source_ids_json,
              created_at, updated_at
       FROM agent_memories
       WHERE workspace_id = ?
       ORDER BY created_at ASC, id ASC`,
      [workspaceId],
    );
    return rows
      .map(rowToRecord)
      .filter(r =>
        (r.scope.actorId === scope.actorId && r.scope.sessionId === scope.sessionId)
        || r.sharedWith.includes(scope.actorId),
      );
  }

  async delete(scope: MemoryScope, id: string): Promise<void> {
    assertMemoryScope(scope);
    await this.transaction(state => {
      const record = state.records.find(r => r.id === id && scopeKey(r.scope) === scopeKey(scope));
      if (!record) throw new Error('MEMORY_NOT_FOUND');
      const key = recordKey(record);
      if (!state.tombstones.includes(key)) state.tombstones.push(key);
      state.records = state.records.filter(r => recordKey(r) !== key);
      for (const job of state.jobs.filter(j => scopeKey(j.scope) === scopeKey(scope) && j.state !== 'succeeded')) {
        job.state = 'cancelled';
      }
    });
  }

  async share(scope: MemoryScope, id: string, actors: string[]): Promise<void> {
    assertMemoryScope(scope);
    if (!Array.isArray(actors) || actors.length > 50 || actors.some(a => typeof a !== 'string' || !a.trim() || a.length > 256)) {
      throw new Error('MEMORY_SHARE_INVALID');
    }
    await this.transaction(state => {
      const r = state.records.find(rec => rec.id === id && scopeKey(rec.scope) === scopeKey(scope));
      if (!r) throw new Error('MEMORY_NOT_FOUND');
      r.sharedWith = [...new Set(actors.filter(a => a !== scope.actorId))];
      r.updatedAt = new Date().toISOString();
    });
  }

  async invalidate(scope: MemoryScope, live: Map<string, string>, ids: string[]): Promise<void> {
    assertMemoryScope(scope);
    const workspaceId = this.assertWorkspaceConfigured();
    if (scope.workspaceId !== workspaceId) return;
    const pool = this.pool();
    const own = scopeKey(scope);
    const [rows] = await pool.query<AgentMemoryRow[]>(
      `SELECT id, workspace_id, actor_id, session_id, scope_hash, subject_key,
              kind, subject, content, operation, confidence, evidence, status,
              sources_json, job_ids_json, supersedes_json, shared_with_json, invalid_source_ids_json,
              created_at, updated_at
       FROM agent_memories
       WHERE workspace_id = ? AND scope_hash = ?`,
      [workspaceId, own],
    );
    const [metaRows] = await pool.query<AgentMemoryMetaRow[]>(
      `SELECT jobs_json, tombstones_json, budgets_json FROM agent_memory_state_meta WHERE workspace_id = ?`,
      [workspaceId],
    );
    const jobs = parseJsonValue<MemoryJob[]>(metaRows[0]?.jobs_json, []);
    const sourceChanged = (s: { id: string; hash: string }) => ids.includes(s.id) && live.get(s.id) !== s.hash;
    const hasRecordChange = rows.map(rowToRecord).some(r => r.sources.some(sourceChanged));
    const hasJobChange = jobs.some(j => scopeKey(j.scope) === own && j.inputs.some(sourceChanged));
    if (!hasRecordChange && !hasJobChange) return;

    await this.transaction(state => {
      for (const r of state.records.filter(rec => scopeKey(rec.scope) === own)) {
        const changed = r.sources.filter(s => ids.includes(s.id) && live.get(s.id) !== s.hash).map(s => s.id);
        if (changed.length) {
          r.status = 'uncertain';
          r.invalidSourceIds = [...new Set([...r.invalidSourceIds, ...changed])];
          r.updatedAt = new Date().toISOString();
        }
      }
      for (const job of state.jobs.filter(j => scopeKey(j.scope) === own)) {
        if (job.inputs.some(s => ids.includes(s.id) && live.get(s.id) !== s.hash)) {
          job.state = 'obsolete';
          job.errorCode = 'MEMORY_SOURCE_CHANGED';
        }
      }
    });
  }

  async export(scope: MemoryScope): Promise<string> {
    return JSON.stringify({ schemaVersion: 1, records: await this.list(scope) });
  }

  async importVersioned(scope: MemoryScope, value: unknown): Promise<void> {
    const records = validateVersionedMemoryImport(scope, value);
    await this.transaction(state => {
      for (const r of records) {
        if (state.tombstones.includes(recordKey(r)) || state.records.some(existing => existing.id === r.id)) continue;
        state.records.push(r);
      }
    });
  }

  async importLegacy(scope: MemoryScope, text: string): Promise<void> {
    assertMemoryScope(scope);
    if (!text.trim() || text.length > 16000 || unsafeMemoryText(text)) throw new Error('MEMORY_LEGACY_UNSAFE');
    await this.transaction(state => {
      const id = 'legacy_' + memoryHash([scopeKey(scope), text]);
      if (state.records.some(r => r.id === id) || state.tombstones.includes(subjectKey(scope, 'fact', 'legacy MEMORY.md'))) return;
      const now = new Date().toISOString();
      state.records.push({
        id,
        schemaVersion: 1,
        scope,
        kind: 'fact',
        subject: 'legacy MEMORY.md',
        content: text,
        sources: [],
        confidence: 0,
        operation: 'new',
        evidence: 'legacy/unknown',
        status: 'uncertain',
        createdAt: now,
        updatedAt: now,
        jobIds: [],
        supersedes: [],
        sharedWith: [],
        invalidSourceIds: [],
      });
    });
  }
}
