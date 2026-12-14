import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import {
  legacySessionJsonlPath,
  migrateLegacySessionJsonl,
  migrateLegacyStructuredMemoryToMySql,
  readLegacyJsonlSessionSync,
  stableCheckpointHash,
  type LegacyMemoryMigrationResult,
  type LegacySessionMigrationResult,
} from './legacy-state-migration.js';
import { MySqlMemoryStore } from './mysql-memory-store.js';

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function deterministicId(prefix: string, parts: unknown[]): string {
  const digest = createHash('sha256').update(canonicalJson(parts)).digest('hex').slice(0, 32);
  return `${prefix}_${digest}`;
}

export interface MySqlLegacySessionTargetOptions {
  createMissingSessions?: boolean;
  ownerUserId?: number;
}

export interface LegacyMaintenanceMigrationOptions extends MySqlLegacySessionTargetOptions {
  workspace: string;
  pool: Pool;
  workspaceId?: string;
  sessionKeys?: string[];
  discoverSessions?: boolean;
  memorySourcePath?: string;
  allowPendingToolMigration?: boolean;
  markMigrated?: boolean;
  skipMemory?: boolean;
  skipSessions?: boolean;
}

export interface LegacyMaintenanceMigrationReport {
  workspace: string;
  workspaceId: string;
  memory: LegacyMemoryMigrationResult | null;
  sessions: Array<{ sessionKey: string; result: LegacySessionMigrationResult }>;
  verified: boolean;
}

/**
 * Discovers all legacy `.slide/sessions/*.jsonl` files in a workspace and extracts
 * each file's verified sessionKey from its unique terminal footer. Fails closed if
 * any `.jsonl` file is corrupt, footerless, or mismatched against its hashed filename.
 */
export async function discoverLegacySessionKeys(workspace: string): Promise<string[]> {
  const sessionsDir = path.join(workspace, '.slide', 'sessions');
  let entries: string[];
  try {
    entries = await fsp.readdir(sessionsDir);
  } catch (error: any) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const jsonlFiles = entries.filter(name => name.endsWith('.jsonl')).sort();
  const keys: string[] = [];
  for (const filename of jsonlFiles) {
    const filePath = path.join(sessionsDir, filename);
    const raw = await fsp.readFile(filePath, 'utf8');
    const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length === 0) {
      throw new Error(`LEGACY_SESSION_DISCOVERY_CORRUPT:${filename}:empty`);
    }
    let foundKey: string | null = null;
    let footerCount = 0;
    for (let i = 0; i < lines.length; i++) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(lines[i]);
      } catch {
        throw new Error(`LEGACY_SESSION_DISCOVERY_CORRUPT:${filename}:line=${i + 1}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`LEGACY_SESSION_DISCOVERY_CORRUPT:${filename}:line=${i + 1}`);
      }
      const obj = parsed as Record<string, unknown>;
      if (obj._type === 'session' || obj.__meta__ === true) {
        footerCount += 1;
        if (footerCount > 1 || typeof obj.sessionKey !== 'string' || !obj.sessionKey.trim()) {
          throw new Error(`LEGACY_SESSION_DISCOVERY_CORRUPT:${filename}:footer`);
        }
        foundKey = obj.sessionKey;
      } else if (footerCount > 0) {
        throw new Error(`LEGACY_SESSION_DISCOVERY_CORRUPT:${filename}:trailing`);
      }
    }
    if (footerCount !== 1 || !foundKey) {
      throw new Error(`LEGACY_SESSION_DISCOVERY_CORRUPT:${filename}:missing_footer`);
    }
    const expectedPath = path.resolve(legacySessionJsonlPath(workspace, foundKey));
    if (path.resolve(filePath) !== expectedPath) {
      throw new Error(`LEGACY_SESSION_DISCOVERY_HASH_MISMATCH:${filename}`);
    }
    // Validate via the shared read-only parser before queuing
    const snap = readLegacyJsonlSessionSync(workspace, foundKey);
    if (!snap || snap.corruptLines.length > 0 || !snap.hasSessionMeta) {
      throw new Error(`LEGACY_SESSION_DISCOVERY_CORRUPT:${filename}`);
    }
    keys.push(foundKey);
  }
  return keys;
}

/**
 * Real transactional MySQL target for `migrateLegacySessionJsonl`.
 * Persists user/assistant/system turns into `chat_messages`, tool call/result
 * facts into `agent_canonical_facts`, and runtime checkpoints into
 * `chat_sessions.metadata.canonicalRuntimeCheckpoint`, then performs an
 * independent read-back verification outside the write transaction.
 */
export function createMySqlLegacySessionTarget(
  pool: Pool,
  sessionKey: string,
  options?: MySqlLegacySessionTargetOptions,
) {
  return {
    async importMessages(messages: Record<string, unknown>[], contentHash: string): Promise<{ verifiedCount: number }> {
      const conn: PoolConnection = await pool.getConnection();
      const expectedMessageIds: string[] = [];
      const expectedFactIds: string[] = [];
      try {
        await conn.beginTransaction();
        const [sessionRows] = await conn.query<RowDataPacket[]>(
          'SELECT session_id, user_id FROM chat_sessions WHERE session_id = ? FOR UPDATE',
          [sessionKey],
        );
        if (sessionRows.length === 0) {
          if (
            options?.createMissingSessions
            && typeof options.ownerUserId === 'number'
            && Number.isSafeInteger(options.ownerUserId)
            && options.ownerUserId > 0
          ) {
            const [userRows] = await conn.query<RowDataPacket[]>(
              'SELECT id FROM users WHERE id = ?',
              [options.ownerUserId],
            );
            if (userRows.length === 0) {
              throw new Error(`LEGACY_SESSION_OWNER_NOT_FOUND:${options.ownerUserId}`);
            }
            await conn.query(
              'INSERT INTO chat_sessions (session_id, user_id, title) VALUES (?, ?, ?)',
              [sessionKey, options.ownerUserId, 'Migrated Legacy Session'],
            );
            await conn.query(
              'SELECT session_id FROM chat_sessions WHERE session_id = ? FOR UPDATE',
              [sessionKey],
            );
          } else {
            throw new Error(`LEGACY_SESSION_TARGET_NOT_FOUND:${sessionKey}`);
          }
        }

        let lastUserSeq = 0;
        let lastUserMessageId: string | null = null;

        for (let idx = 0; idx < messages.length; idx++) {
          const msg = messages[idx];
          const role = String(msg.role);
          const isToolFact = role === 'tool'
            || (role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0);

          if (isToolFact) {
            const rawId = typeof msg.id === 'string' && msg.id.trim().length > 0 && msg.id.length <= 100
              ? msg.id
              : deterministicId('legacy_fact', [sessionKey, idx, role, msg]);
            const entryPayload = { ...msg, id: rawId, role };
            const entryCanonical = canonicalJson(entryPayload);
            const [existingFacts] = await conn.query<RowDataPacket[]>(
              'SELECT entry_json FROM agent_canonical_facts WHERE session_id = ? AND message_id = ?',
              [sessionKey, rawId],
            );
            if (existingFacts.length > 0) {
              const prior = typeof existingFacts[0].entry_json === 'string'
                ? JSON.parse(existingFacts[0].entry_json)
                : existingFacts[0].entry_json;
              if (canonicalJson(prior) !== entryCanonical) {
                throw new Error(`LEGACY_SESSION_FACT_CONFLICT:${rawId}`);
              }
            } else {
              await conn.query(
                `INSERT INTO agent_canonical_facts (session_id, message_id, turn_sequence, ordinal, entry_json)
                 VALUES (?, ?, ?, ?, ?)`,
                [sessionKey, rawId, lastUserSeq, idx + 1, JSON.stringify(entryPayload)],
              );
            }
            expectedFactIds.push(rawId);
          } else {
            const contentStr = typeof msg.content === 'string'
              ? msg.content
              : msg.content === null || msg.content === undefined
                ? ''
                : JSON.stringify(msg.content);
            const rawId = typeof msg.id === 'string' && msg.id.trim().length > 0 && msg.id.length <= 100
              ? msg.id
              : deterministicId('legacy_msg', [sessionKey, idx, role, contentStr]);
            const [existingMsgs] = await conn.query<RowDataPacket[]>(
              'SELECT id, session_id, role, content FROM chat_messages WHERE message_id = ?',
              [rawId],
            );
            let rowId: number;
            if (existingMsgs.length > 0) {
              const existing = existingMsgs[0];
              if (existing.session_id !== sessionKey || existing.role !== role || String(existing.content) !== contentStr) {
                throw new Error(`LEGACY_SESSION_MESSAGE_CONFLICT:${rawId}`);
              }
              rowId = Number(existing.id);
            } else {
              const parentId = role === 'assistant' ? lastUserMessageId : null;
              const metadataObj: Record<string, unknown> = {
                legacyMigrated: true,
                legacyContentHash: contentHash,
                legacyIndex: idx,
              };
              if (msg.messageParts && typeof msg.messageParts === 'object') {
                metadataObj.messageParts = msg.messageParts;
              }
              const [inserted] = await conn.query<ResultSetHeader>(
                `INSERT INTO chat_messages (session_id, message_id, parent_id, role, content, metadata)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [sessionKey, rawId, parentId, role, contentStr, JSON.stringify(metadataObj)],
              );
              rowId = Number(inserted.insertId);
            }
            if (role === 'user') {
              lastUserSeq = rowId;
              lastUserMessageId = rawId;
            }
            expectedMessageIds.push(rawId);
          }
        }

        await conn.query(
          `UPDATE chat_sessions
           SET message_count = (SELECT COUNT(*) FROM chat_messages WHERE session_id = ?),
               last_message_at = COALESCE((SELECT MAX(created_at) FROM chat_messages WHERE session_id = ?), last_message_at)
           WHERE session_id = ?`,
          [sessionKey, sessionKey, sessionKey],
        );

        await conn.commit();
      } catch (error) {
        try { await conn.rollback(); } catch { /* preserve primary error */ }
        throw error;
      } finally {
        conn.release();
      }

      // Independent read-back verification outside the write transaction
      let verifiedCount = 0;
      const uniqueMsgIds = [...new Set(expectedMessageIds)];
      if (uniqueMsgIds.length > 0) {
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ? AND message_id IN (${uniqueMsgIds.map(() => '?').join(',')})`,
          [sessionKey, ...uniqueMsgIds],
        );
        verifiedCount += Number(rows[0]?.n ?? 0);
      }
      const uniqueFactIds = [...new Set(expectedFactIds)];
      if (uniqueFactIds.length > 0) {
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT COUNT(*) AS n FROM agent_canonical_facts WHERE session_id = ? AND message_id IN (${uniqueFactIds.map(() => '?').join(',')})`,
          [sessionKey, ...uniqueFactIds],
        );
        verifiedCount += Number(rows[0]?.n ?? 0);
      }
      return { verifiedCount };
    },

    async saveCheckpoint(checkpoint: Record<string, unknown>): Promise<{ verified: boolean; checkpointHash: string }> {
      const checkpointHash = stableCheckpointHash(checkpoint);
      const conn: PoolConnection = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const [result] = await conn.query<ResultSetHeader>(
          `UPDATE chat_sessions
           SET metadata = JSON_SET(COALESCE(metadata, JSON_OBJECT()), '$.canonicalRuntimeCheckpoint', CAST(? AS JSON))
           WHERE session_id = ?`,
          [JSON.stringify(checkpoint), sessionKey],
        );
        if (result.affectedRows !== 1) {
          throw new Error(`LEGACY_SESSION_TARGET_NOT_FOUND:${sessionKey}`);
        }
        await conn.commit();
        return { verified: true, checkpointHash };
      } catch (error) {
        try { await conn.rollback(); } catch { /* preserve primary error */ }
        throw error;
      } finally {
        conn.release();
      }
    },

    async readCheckpoint(): Promise<Record<string, unknown> | null> {
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT JSON_EXTRACT(metadata, '$.canonicalRuntimeCheckpoint') AS cp FROM chat_sessions WHERE session_id = ?",
        [sessionKey],
      );
      if (rows.length === 0 || rows[0]?.cp === null || rows[0]?.cp === undefined) return null;
      const parsed = typeof rows[0].cp === 'string' ? JSON.parse(rows[0].cp) : rows[0].cp;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null;
    },
  };
}

/**
 * Formal maintenance-window runner that migrates legacy structured memory
 * (`memory-v1.json`) and legacy session JSONL files into MySQL using real
 * MySQL storage backends (`MySqlMemoryStore` + `chat_sessions`/`chat_messages`/
 * `agent_canonical_facts`). Never writes runtime `.jsonl` files.
 */
export async function runLegacyStateMaintenanceMigration(
  options: LegacyMaintenanceMigrationOptions,
): Promise<LegacyMaintenanceMigrationReport> {
  const workspace = path.resolve(options.workspace);
  const workspaceId = options.workspaceId ?? workspace;

  let memoryResult: LegacyMemoryMigrationResult | null = null;
  if (!options.skipMemory) {
    const memoryStore = new MySqlMemoryStore(workspaceId, () => options.pool);
    memoryResult = await migrateLegacyStructuredMemoryToMySql(workspace, memoryStore, {
      sourcePath: options.memorySourcePath,
      markMigrated: options.markMigrated,
    });
  }

  const sessionResults: Array<{ sessionKey: string; result: LegacySessionMigrationResult }> = [];
  if (!options.skipSessions) {
    const keys = options.sessionKeys && options.sessionKeys.length > 0
      ? [...new Set(options.sessionKeys)]
      : options.discoverSessions !== false
        ? await discoverLegacySessionKeys(workspace)
        : [];
    for (const sessionKey of keys) {
      const target = createMySqlLegacySessionTarget(options.pool, sessionKey, {
        createMissingSessions: options.createMissingSessions,
        ownerUserId: options.ownerUserId,
      });
      const result = await migrateLegacySessionJsonl(workspace, sessionKey, target, {
        allowPendingToolMigration: options.allowPendingToolMigration,
        markMigrated: options.markMigrated,
      });
      sessionResults.push({ sessionKey, result });
    }
  }

  const verified = (memoryResult === null || memoryResult.verified)
    && sessionResults.every(entry => entry.result.verified);

  return {
    workspace,
    workspaceId,
    memory: memoryResult,
    sessions: sessionResults,
    verified,
  };
}
