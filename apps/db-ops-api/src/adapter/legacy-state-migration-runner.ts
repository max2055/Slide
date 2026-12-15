import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { PartStatus, SessionEntry } from '@slide/agent-core';
import {
  legacySessionJsonlPath,
  migrateLegacySessionJsonl,
  migrateLegacyStructuredMemoryToMySql,
  parseLegacySessionKey,
  readLegacyJsonlSessionSync,
  stableCheckpointHash,
  type LegacyCheckpointDisposition,
  type LegacyJsonlSessionSnapshot,
  type LegacyMemoryMigrationResult,
  type LegacySessionAtomicMigrationTargetResult,
  type LegacySessionMigrationResult,
} from './legacy-state-migration.js';
import { isCanonicalFactSuccessor } from './canonical-store.js';
import { persistedMessageParts } from './message-parts.js';
import { MySqlMemoryStore } from './mysql-memory-store.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function decodeJsonObject(raw: unknown): Record<string, unknown> {
  if (raw === null || raw === undefined) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isPlainObject(raw) ? structuredClone(raw) : {};
}

const MIN_MYSQL_DATETIME_MS = Date.UTC(1000, 0, 1, 0, 0, 0);
const MAX_MYSQL_DATETIME_MS = Date.UTC(9999, 11, 31, 23, 59, 59);

function formatUtcMysqlDatetime(utcSec: number): string {
  const d = new Date(utcSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

export function parseLegacyMessageTimestamp(msg: Record<string, unknown>): {
  mysqlDatetime: string | null;
  utcSec: number | null;
  warningKind: 'missing' | 'invalid' | null;
  rawValue: string | number | null;
} {
  const raw = msg.timestamp ?? msg.created_at ?? msg.createdAt;
  if (raw === undefined || raw === null || raw === '') {
    return { mysqlDatetime: null, utcSec: null, warningKind: 'missing', rawValue: null };
  }
  let ms = Number.NaN;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    ms = Math.abs(raw) >= 1e11 ? raw : raw * 1000;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(trimmed)) {
      const normalized = trimmed.includes('T') || trimmed.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(trimmed)
        ? trimmed
        : `${trimmed.replace(' ', 'T')}Z`;
      ms = Date.parse(normalized);
    } else if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      ms = Math.abs(num) >= 1e11 ? num : num * 1000;
    }
  }
  if (!Number.isFinite(ms) || ms < MIN_MYSQL_DATETIME_MS || ms > MAX_MYSQL_DATETIME_MS) {
    return {
      mysqlDatetime: null,
      utcSec: null,
      warningKind: 'invalid',
      rawValue: typeof raw === 'string' || typeof raw === 'number' ? raw : String(raw),
    };
  }
  const utcSec = Math.floor(ms / 1000);
  return {
    mysqlDatetime: formatUtcMysqlDatetime(utcSec),
    utcSec,
    warningKind: null,
    rawValue: typeof raw === 'string' || typeof raw === 'number' ? raw : String(raw),
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function isJsonlDurableBoundary(boundary: unknown, expectedRef: string): boundary is Record<string, unknown> {
  if (!isPlainObject(boundary)) return false;
  if (boundary.status === 'failed' || boundary.status === 'discarded') return false;
  if (!isPlainObject(boundary.durable)) return false;
  return boundary.durable.kind === 'jsonl' && boundary.durable.reference === expectedRef;
}

function isCheckpointDurableBoundary(boundary: unknown, expectedRef: string): boundary is Record<string, unknown> {
  if (!isPlainObject(boundary)) return false;
  if (!isPlainObject(boundary.durable)) return false;
  return boundary.durable.kind === 'checkpoint' && boundary.durable.reference === expectedRef;
}

/**
 * Verifies whether a legacy actor-cache (`db:<userId>:<sessionId>`) JSONL tool
 * fact reconciles cleanly with MySQL's authoritative `agent_canonical_facts` row.
 *
 * Only two exact, proven dual-write differences between the old JSONL cache writer
 * and MySQL `CanonicalStore` are accepted:
 *   1. Durability acknowledgement & checkpoint projection (`jsonl` -> `checkpoint`,
 *      including tool-result fallback `turnId` / `projectionMessageId` / `generation`
 *      performed by `persistedMessageParts(..., 'checkpoint')`).
 *   2. Monotonic tool lifecycle advancement (`planned` -> `persisted`, settlement
 *      outcome/preview/timestamps) governed by `isCanonicalFactSuccessor()`.
 *
 * Any difference in fact ID, role, content, tool call arguments, tool_call_id,
 * settled outcome/preview, or stage rollback fails closed as a conflict.
 */
export function isCompatibleActorCacheToolFact(
  sourceFact: Record<string, unknown>,
  targetFact: Record<string, unknown>,
): boolean {
  if (canonicalJson(sourceFact) === canonicalJson(targetFact)) return true;
  if (sourceFact.id !== targetFact.id || sourceFact.role !== targetFact.role) return false;
  if (typeof sourceFact.id !== 'string' || sourceFact.id.length === 0) return false;
  if (sourceFact.role !== 'tool' && sourceFact.role !== 'assistant') return false;

  const factId = sourceFact.id;
  const targetParts = targetFact.messageParts;
  if (!isCheckpointDurableBoundary(targetParts, factId)) return false;
  if (!Array.isArray(targetParts.parts)) return false;
  if (!targetParts.parts.every(part => isCheckpointDurableBoundary(part, factId))) return false;

  const sourceParts = sourceFact.messageParts;
  let sourceRequestedStatus: PartStatus | undefined;
  if (sourceParts !== undefined) {
    if (!isJsonlDurableBoundary(sourceParts, factId)) return false;
    if (!Array.isArray(sourceParts.parts)) return false;
    if (!sourceParts.parts.every(part => isJsonlDurableBoundary(part, factId))) return false;
    sourceRequestedStatus = sourceParts.status as PartStatus;
  }

  const projectedSource = persistedMessageParts(
    structuredClone(sourceFact) as unknown as SessionEntry,
    'checkpoint',
    sourceRequestedStatus,
  );
  const projectedSourceCanonical = canonicalJson(projectedSource);
  if (projectedSourceCanonical === canonicalJson(targetFact)) return true;
  if (isCanonicalFactSuccessor(projectedSource, targetFact as unknown as SessionEntry)) return true;

  const projectedTarget = persistedMessageParts(
    structuredClone(targetFact) as unknown as SessionEntry,
    'checkpoint',
    targetParts.status as PartStatus,
  );
  if (projectedSourceCanonical === canonicalJson(projectedTarget)) return true;
  if (isCanonicalFactSuccessor(projectedSource, projectedTarget)) return true;

  return false;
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
 * Real single-transaction MySQL target for `migrateLegacySessionJsonl`.
 * Resolves legacy actor cache keys (`db:<userId>:<sessionId>`) against the
 * authoritative logical `chat_sessions.session_id` + `user_id`, preserves original
 * message timestamps (`created_at`), locks `chat_sessions` + `agent_runs` to
 * protect active/newer checkpoints from repeat-migration overwrite, commits
 * session/messages/facts/checkpoint atomically in ONE transaction, and verifies
 * durability via independent read-back outside the write transaction.
 */
export function createMySqlLegacySessionTarget(
  pool: Pool,
  sourceKey: string,
  options?: MySqlLegacySessionTargetOptions,
) {
  const parsedKey = parseLegacySessionKey(sourceKey);
  const logicalSessionId = parsedKey.logicalSessionId;
  const sourceOwnerId = parsedKey.ownerUserId;
  const isActorCacheKey = parsedKey.isActorCacheKey;

  return {
    async migrateAtomic(
      snapshot: LegacyJsonlSessionSnapshot,
      opts?: { allowPendingToolMigration?: boolean },
    ): Promise<LegacySessionAtomicMigrationTargetResult> {
      if (
        isActorCacheKey
        && options?.ownerUserId !== undefined
        && options.ownerUserId !== sourceOwnerId
      ) {
        throw new Error(`LEGACY_SESSION_OWNER_MISMATCH:${sourceKey}:expected=${sourceOwnerId}:cli=${options.ownerUserId}`);
      }

      const conn: PoolConnection = await pool.getConnection();
      const expectedMessageIds: string[] = [];
      const expectedFactIds: string[] = [];
      const expectedMessageDatetimes = new Map<string, string>();
      const warnings: string[] = [];
      let verifySessionLastMessageAt = false;

      let targetOwnerUserId: number | null = sourceOwnerId;
      let checkpointMigrated = false;
      let checkpointDisposition: LegacyCheckpointDisposition = 'none';
      let expectedPostCommitCheckpointHash: string | null = null;
      let skipped = false;
      let skipReason: string | undefined;

      const sourceCpHash = snapshot.runtimeCheckpoint ? stableCheckpointHash(snapshot.runtimeCheckpoint) : null;

      try {
        await conn.beginTransaction();

        let [sessionRows] = await conn.query<RowDataPacket[]>(
          'SELECT session_id, user_id, metadata, message_count, last_message_at FROM chat_sessions WHERE session_id = ? FOR UPDATE',
          [logicalSessionId],
        );

        if (sessionRows.length === 0) {
          if (isActorCacheKey) {
            throw new Error(`LEGACY_ACTOR_SESSION_ORPHAN:${sourceKey}:${logicalSessionId}`);
          }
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
              [logicalSessionId, options.ownerUserId, 'Migrated Legacy Session'],
            );
            [sessionRows] = await conn.query<RowDataPacket[]>(
              'SELECT session_id, user_id, metadata, message_count, last_message_at FROM chat_sessions WHERE session_id = ? FOR UPDATE',
              [logicalSessionId],
            );
          } else {
            throw new Error(`LEGACY_SESSION_TARGET_NOT_FOUND:${logicalSessionId}`);
          }
        }

        const sessionRow = sessionRows[0];
        const actualOwnerId = sessionRow.user_id !== null && sessionRow.user_id !== undefined
          ? Number(sessionRow.user_id)
          : null;
        if (isActorCacheKey && actualOwnerId !== sourceOwnerId) {
          throw new Error(`LEGACY_SESSION_OWNER_MISMATCH:${sourceKey}:expected=${sourceOwnerId}:actual=${actualOwnerId}`);
        }
        targetOwnerUserId = actualOwnerId;

        // Lock agent_runs under the session row lock so active/completed runs are inspected consistently.
        const [runRows] = await conn.query<RowDataPacket[]>(
          'SELECT id, state, idempotency_key FROM agent_runs WHERE session_id = ? FOR UPDATE',
          [logicalSessionId],
        );
        const activeRuns = runRows.filter(r => r.state === 'running');
        const terminalRuns = runRows.filter(r => r.state !== 'running');

        const existingMeta = decodeJsonObject(sessionRow.metadata);
        const existingCheckpoint = isPlainObject(existingMeta.canonicalRuntimeCheckpoint)
          ? existingMeta.canonicalRuntimeCheckpoint
          : null;
        const existingCpHash = existingCheckpoint ? stableCheckpointHash(existingCheckpoint) : null;
        const existingImports = isPlainObject(existingMeta.legacySessionImports)
          ? { ...existingMeta.legacySessionImports }
          : {};
        const priorImport = isPlainObject(existingImports[sourceKey])
          ? existingImports[sourceKey] as Record<string, unknown>
          : null;
        const alreadyImportedExact = Boolean(priorImport && priorImport.contentHash === snapshot.contentHash);

        // Pre-validate every source message/fact against MySQL before mutating anything.
        interface PreparedFact {
          kind: 'fact';
          idx: number;
          rawId: string;
          entryPayload: Record<string, unknown>;
          exists: boolean;
        }
        interface PreparedMessage {
          kind: 'message';
          idx: number;
          rawId: string;
          role: string;
          contentStr: string;
          msg: Record<string, unknown>;
          ts: ReturnType<typeof parseLegacyMessageTimestamp>;
          exists: boolean;
          existingRowId: number | null;
          existingCreatedAtFmt: string | null;
          existingMetadata: Record<string, unknown> | null;
          existingLegacyMigrated: boolean;
        }
        const prepared: Array<PreparedFact | PreparedMessage> = [];
        let missingEntriesCount = 0;

        for (let idx = 0; idx < snapshot.messages.length; idx++) {
          const msg = snapshot.messages[idx];
          const role = String(msg.role);
          const isToolFact = role === 'tool'
            || (role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0);

          if (isToolFact) {
            const rawId = typeof msg.id === 'string' && msg.id.trim().length > 0 && msg.id.length <= 100
              ? msg.id
              : deterministicId('legacy_fact', [logicalSessionId, idx, role, msg]);
            const entryPayload = { ...msg, id: rawId, role };
            const entryCanonical = canonicalJson(entryPayload);
            const [existingFacts] = await conn.query<RowDataPacket[]>(
              'SELECT entry_json FROM agent_canonical_facts WHERE session_id = ? AND message_id = ?',
              [logicalSessionId, rawId],
            );
            if (existingFacts.length > 0) {
              const prior = typeof existingFacts[0].entry_json === 'string'
                ? JSON.parse(existingFacts[0].entry_json)
                : existingFacts[0].entry_json;
              const factMatches = canonicalJson(prior) === entryCanonical
                || (isActorCacheKey && isPlainObject(prior) && isCompatibleActorCacheToolFact(entryPayload, prior));
              if (!factMatches) {
                throw new Error(`LEGACY_SESSION_FACT_CONFLICT:${rawId}`);
              }
              prepared.push({ kind: 'fact', idx, rawId, entryPayload, exists: true });
            } else {
              missingEntriesCount += 1;
              prepared.push({ kind: 'fact', idx, rawId, entryPayload, exists: false });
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
              : deterministicId('legacy_msg', [logicalSessionId, idx, role, contentStr]);
            const [existingMsgs] = await conn.query<RowDataPacket[]>(
              `SELECT id, session_id, role, content, metadata,
                      DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at_fmt
               FROM chat_messages
               WHERE message_id = ?`,
              [rawId],
            );
            const ts = parseLegacyMessageTimestamp(msg);
            if (existingMsgs.length > 0) {
              const existing = existingMsgs[0];
              if (existing.session_id !== logicalSessionId || existing.role !== role || String(existing.content) !== contentStr) {
                throw new Error(`LEGACY_SESSION_MESSAGE_CONFLICT:${rawId}`);
              }
              const existingMsgMeta = decodeJsonObject(existing.metadata);
              prepared.push({
                kind: 'message',
                idx,
                rawId,
                role,
                contentStr,
                msg,
                ts,
                exists: true,
                existingRowId: Number(existing.id),
                existingCreatedAtFmt: existing.created_at_fmt !== null && existing.created_at_fmt !== undefined
                  ? String(existing.created_at_fmt)
                  : null,
                existingMetadata: existingMsgMeta,
                existingLegacyMigrated: existingMsgMeta.legacyMigrated === true,
              });
            } else {
              missingEntriesCount += 1;
              prepared.push({
                kind: 'message',
                idx,
                rawId,
                role,
                contentStr,
                msg,
                ts,
                exists: false,
                existingRowId: null,
                existingCreatedAtFmt: null,
                existingMetadata: null,
                existingLegacyMigrated: false,
              });
            }
            expectedMessageIds.push(rawId);
          }
        }

        const timestampRepairCandidates: PreparedMessage[] = [];
        if (!isActorCacheKey) {
          for (const item of prepared) {
            if (item.kind !== 'message' || !item.exists || !item.existingLegacyMigrated) continue;
            if (item.ts.mysqlDatetime === null) continue;
            expectedMessageDatetimes.set(item.rawId, item.ts.mysqlDatetime);
            verifySessionLastMessageAt = true;
            if (item.existingCreatedAtFmt !== item.ts.mysqlDatetime) {
              timestampRepairCandidates.push(item);
            }
          }
        }

        const alreadyImportedViaMarker = snapshot.migratedMarkerExists && missingEntriesCount === 0;
        const isRepeatOfExactImport = alreadyImportedExact || alreadyImportedViaMarker;

        // Enforce pending-tool reconciliation under DB lock (a forged marker without DB proof never bypasses).
        if (snapshot.pendingToolCalls.length > 0 && !opts?.allowPendingToolMigration && !isRepeatOfExactImport) {
          throw new Error('LEGACY_CHECKPOINT_RECONCILIATION_REQUIRED');
        }

        let shouldWriteCheckpoint = false;
        let shouldWriteMessages = false;

        if (isActorCacheKey) {
          // Legacy `db:<userId>:<sessionId>` JSONL files are disposable caches of actor-owned
          // MySQL sessions and must never promote unpersisted entries into MySQL authority.
          if (missingEntriesCount > 0) {
            throw new Error(`LEGACY_ACTOR_CACHE_UNPERSISTED_MESSAGES:${sourceKey}:missing=${missingEntriesCount}`);
          }
          if (activeRuns.length > 0 && !isRepeatOfExactImport) {
            throw new Error(`LEGACY_SESSION_TARGET_ACTIVE_RUN:${logicalSessionId}`);
          }
          if (!snapshot.runtimeCheckpoint) {
            checkpointDisposition = 'none';
            checkpointMigrated = false;
            expectedPostCommitCheckpointHash = existingCpHash;
          } else if (existingCpHash === sourceCpHash) {
            checkpointDisposition = 'already_present';
            checkpointMigrated = true;
            expectedPostCommitCheckpointHash = existingCpHash;
          } else if (existingCheckpoint !== null || terminalRuns.length > 0 || isRepeatOfExactImport) {
            checkpointDisposition = 'preserved_existing';
            checkpointMigrated = false;
            expectedPostCommitCheckpointHash = existingCpHash;
          } else if (snapshot.pendingToolCalls.length > 0 && opts?.allowPendingToolMigration) {
            checkpointDisposition = 'migrated';
            checkpointMigrated = true;
            shouldWriteCheckpoint = true;
            expectedPostCommitCheckpointHash = sourceCpHash;
          } else {
            checkpointDisposition = 'preserved_existing';
            checkpointMigrated = false;
            expectedPostCommitCheckpointHash = existingCpHash;
          }
          skipped = !shouldWriteCheckpoint;
          if (skipped) {
            skipReason = isRepeatOfExactImport
              ? (activeRuns.length > 0
                ? 'already_imported_target_run_active'
                : existingCpHash !== sourceCpHash
                  ? 'already_imported_target_checkpoint_advanced'
                  : 'already_imported')
              : 'actor_cache_already_persisted';
          }
        } else if (isRepeatOfExactImport) {
          if (missingEntriesCount > 0) {
            throw new Error(`LEGACY_SESSION_TARGET_DRIFT:${logicalSessionId}:missing=${missingEntriesCount}`);
          }
          skipped = true;
          if (!snapshot.runtimeCheckpoint) {
            checkpointDisposition = 'none';
            checkpointMigrated = false;
            expectedPostCommitCheckpointHash = existingCpHash;
            skipReason = activeRuns.length > 0 ? 'already_imported_target_run_active' : 'already_imported';
          } else if (existingCpHash === sourceCpHash) {
            checkpointDisposition = 'already_present';
            checkpointMigrated = true;
            expectedPostCommitCheckpointHash = existingCpHash;
            skipReason = activeRuns.length > 0 ? 'already_imported_target_run_active' : 'already_imported';
          } else {
            // Target has moved ahead (e.g., an active awaiting_tools run or a newer completed run):
            // strictly preserve MySQL's live checkpoint without overwriting.
            checkpointDisposition = 'preserved_existing';
            checkpointMigrated = false;
            expectedPostCommitCheckpointHash = existingCpHash;
            skipReason = activeRuns.length > 0
              ? 'already_imported_target_run_active'
              : 'already_imported_target_checkpoint_advanced';
          }
        } else {
          // First-time or modified non-actor legacy session import: fail closed on active runs or checkpoint conflict.
          if (activeRuns.length > 0) {
            throw new Error(`LEGACY_SESSION_TARGET_ACTIVE_RUN:${logicalSessionId}`);
          }
          if (!snapshot.runtimeCheckpoint) {
            checkpointDisposition = 'none';
            checkpointMigrated = false;
            expectedPostCommitCheckpointHash = existingCpHash;
          } else if (existingCheckpoint === null) {
            checkpointDisposition = 'migrated';
            checkpointMigrated = true;
            shouldWriteCheckpoint = true;
            expectedPostCommitCheckpointHash = sourceCpHash;
          } else if (existingCpHash === sourceCpHash) {
            checkpointDisposition = 'already_present';
            checkpointMigrated = true;
            expectedPostCommitCheckpointHash = existingCpHash;
          } else {
            throw new Error(`LEGACY_SESSION_CHECKPOINT_CONFLICT:${logicalSessionId}`);
          }
          shouldWriteMessages = missingEntriesCount > 0;
        }

        if (shouldWriteMessages) {
          let lastUserSeq = 0;
          let lastUserMessageId: string | null = null;
          for (const item of prepared) {
            if (item.kind === 'fact') {
              if (!item.exists) {
                await conn.query(
                  `INSERT INTO agent_canonical_facts (session_id, message_id, turn_sequence, ordinal, entry_json)
                   VALUES (?, ?, ?, ?, ?)`,
                  [logicalSessionId, item.rawId, lastUserSeq, item.idx + 1, JSON.stringify(item.entryPayload)],
                );
              }
            } else {
              let rowId: number;
              if (item.exists && item.existingRowId !== null) {
                rowId = item.existingRowId;
              } else {
                const parentId = item.role === 'assistant' ? lastUserMessageId : null;
                const metadataObj: Record<string, unknown> = {
                  legacyMigrated: true,
                  legacyContentHash: snapshot.contentHash,
                  legacyIndex: item.idx,
                };
                if (item.msg.messageParts && typeof item.msg.messageParts === 'object') {
                  metadataObj.messageParts = item.msg.messageParts;
                }
                if (item.ts.warningKind === 'missing') {
                  warnings.push(`LEGACY_MESSAGE_TIMESTAMP_MISSING:${item.rawId}`);
                  metadataObj.legacyTimestampMissing = true;
                } else if (item.ts.warningKind === 'invalid') {
                  warnings.push(`LEGACY_MESSAGE_TIMESTAMP_INVALID:${item.rawId}`);
                  metadataObj.legacyInvalidTimestamp = item.ts.rawValue;
                } else if (item.ts.rawValue !== null) {
                  metadataObj.legacyTimestamp = item.ts.rawValue;
                }

                if (item.ts.mysqlDatetime !== null && item.ts.utcSec !== null) {
                  const [inserted] = await conn.query<ResultSetHeader>(
                    `INSERT INTO chat_messages (session_id, message_id, parent_id, role, content, metadata, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`,
                    [logicalSessionId, item.rawId, parentId, item.role, item.contentStr, JSON.stringify(metadataObj), item.ts.mysqlDatetime],
                  );
                  rowId = Number(inserted.insertId);
                  expectedMessageDatetimes.set(item.rawId, item.ts.mysqlDatetime);
                  verifySessionLastMessageAt = true;
                } else {
                  const [inserted] = await conn.query<ResultSetHeader>(
                    `INSERT INTO chat_messages (session_id, message_id, parent_id, role, content, metadata)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                    [logicalSessionId, item.rawId, parentId, item.role, item.contentStr, JSON.stringify(metadataObj)],
                  );
                  rowId = Number(inserted.insertId);
                }
              }
              if (item.role === 'user') {
                lastUserSeq = rowId;
                lastUserMessageId = item.rawId;
              }
            }
          }
        }

        let repairedTimestampCount = 0;
        if (timestampRepairCandidates.length > 0) {
          if (activeRuns.length > 0) {
            warnings.push(`LEGACY_MESSAGE_TIMESTAMP_MISMATCH_DEFERRED_ACTIVE_RUN:count=${timestampRepairCandidates.length}`);
          } else {
            for (const item of timestampRepairCandidates) {
              if (item.existingRowId === null || item.ts.mysqlDatetime === null) continue;
              const repairedMeta: Record<string, unknown> = {
                ...(item.existingMetadata ?? {}),
                legacyMigrated: true,
              };
              if (item.ts.rawValue !== null) {
                repairedMeta.legacyTimestamp = item.ts.rawValue;
              }
              if (item.existingCreatedAtFmt !== null) {
                repairedMeta.legacyTimestampRepairedFrom = item.existingCreatedAtFmt;
              }
              await conn.query(
                `UPDATE chat_messages
                 SET created_at = ?, metadata = CAST(? AS JSON)
                 WHERE id = ? AND session_id = ?`,
                [item.ts.mysqlDatetime, JSON.stringify(repairedMeta), item.existingRowId, logicalSessionId],
              );
              repairedTimestampCount += 1;
            }
            if (repairedTimestampCount > 0) {
              skipped = false;
              skipReason = undefined;
              warnings.push(`LEGACY_MESSAGE_TIMESTAMPS_REPAIRED:count=${repairedTimestampCount}`);
            }
          }
        }

        const shouldUpdateSessionMetadata = !alreadyImportedExact || shouldWriteCheckpoint || repairedTimestampCount > 0;
        if (shouldWriteMessages || shouldUpdateSessionMetadata) {
          const nextImports = {
            ...existingImports,
            [sourceKey]: {
              sourceKey,
              targetSessionId: logicalSessionId,
              contentHash: snapshot.contentHash,
              checkpointHash: sourceCpHash,
              checkpointDisposition,
              importedAt: (priorImport && typeof priorImport.importedAt === 'string')
                ? priorImport.importedAt
                : new Date().toISOString(),
            },
          };
          const nextMeta: Record<string, unknown> = {
            ...existingMeta,
            legacySessionImports: nextImports,
          };
          if (shouldWriteCheckpoint && snapshot.runtimeCheckpoint) {
            nextMeta.canonicalRuntimeCheckpoint = snapshot.runtimeCheckpoint;
          }

          if (shouldWriteMessages || repairedTimestampCount > 0) {
            await conn.query(
              `UPDATE chat_sessions
               SET message_count = (SELECT COUNT(*) FROM chat_messages WHERE session_id = ?),
                   last_message_at = COALESCE((SELECT MAX(created_at) FROM chat_messages WHERE session_id = ?), last_message_at),
                   metadata = CAST(? AS JSON)
               WHERE session_id = ?`,
              [logicalSessionId, logicalSessionId, JSON.stringify(nextMeta), logicalSessionId],
            );
          } else {
            await conn.query(
              `UPDATE chat_sessions
               SET metadata = CAST(? AS JSON)
               WHERE session_id = ?`,
              [JSON.stringify(nextMeta), logicalSessionId],
            );
          }
        }

        await conn.commit();
      } catch (error) {
        try { await conn.rollback(); } catch { /* preserve primary error */ }
        throw error;
      } finally {
        conn.release();
      }

      // Independent post-commit read-back verification outside the write transaction.
      let verifiedCount = 0;
      let timestampsVerified = true;
      const uniqueMsgIds = [...new Set(expectedMessageIds)];
      if (uniqueMsgIds.length > 0) {
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT message_id, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at_fmt
           FROM chat_messages
           WHERE session_id = ? AND message_id IN (${uniqueMsgIds.map(() => '?').join(',')})`,
          [logicalSessionId, ...uniqueMsgIds],
        );
        verifiedCount += rows.length;
        const byId = new Map(rows.map(r => [String(r.message_id), String(r.created_at_fmt ?? '')]));
        for (const [msgId, expectedDatetime] of expectedMessageDatetimes.entries()) {
          if (byId.get(msgId) !== expectedDatetime) {
            timestampsVerified = false;
            warnings.push(`LEGACY_MESSAGE_TIMESTAMP_MISMATCH:${msgId}:stored=${byId.get(msgId) ?? 'null'}:expected=${expectedDatetime}`);
          }
        }
      }
      if (verifySessionLastMessageAt && timestampsVerified) {
        const [lastAtRows] = await pool.query<RowDataPacket[]>(
          `SELECT DATE_FORMAT(s.last_message_at, '%Y-%m-%d %H:%i:%s') AS session_last_at,
                  DATE_FORMAT((SELECT MAX(m.created_at) FROM chat_messages m WHERE m.session_id = s.session_id), '%Y-%m-%d %H:%i:%s') AS max_msg_at
           FROM chat_sessions s
           WHERE s.session_id = ?`,
          [logicalSessionId],
        );
        const sessionLastAt = lastAtRows[0]?.session_last_at !== null && lastAtRows[0]?.session_last_at !== undefined
          ? String(lastAtRows[0].session_last_at)
          : null;
        const maxMsgAt = lastAtRows[0]?.max_msg_at !== null && lastAtRows[0]?.max_msg_at !== undefined
          ? String(lastAtRows[0].max_msg_at)
          : null;
        if (maxMsgAt !== null && sessionLastAt !== maxMsgAt) {
          timestampsVerified = false;
          warnings.push(`LEGACY_SESSION_LAST_MESSAGE_AT_MISMATCH:stored=${sessionLastAt ?? 'null'}:expected=${maxMsgAt}`);
        }
      }
      const uniqueFactIds = [...new Set(expectedFactIds)];
      if (uniqueFactIds.length > 0) {
        const [rows] = await pool.query<RowDataPacket[]>(
          `SELECT COUNT(*) AS n FROM agent_canonical_facts WHERE session_id = ? AND message_id IN (${uniqueFactIds.map(() => '?').join(',')})`,
          [logicalSessionId, ...uniqueFactIds],
        );
        verifiedCount += Number(rows[0]?.n ?? 0);
      }

      const [sessionVerifyRows] = await pool.query<RowDataPacket[]>(
        'SELECT metadata FROM chat_sessions WHERE session_id = ?',
        [logicalSessionId],
      );
      const postMeta = sessionVerifyRows.length > 0 ? decodeJsonObject(sessionVerifyRows[0].metadata) : null;
      const postCheckpoint = postMeta && isPlainObject(postMeta.canonicalRuntimeCheckpoint)
        ? postMeta.canonicalRuntimeCheckpoint
        : null;
      const postCpHash = postCheckpoint ? stableCheckpointHash(postCheckpoint) : null;
      const postImports = postMeta && isPlainObject(postMeta.legacySessionImports)
        ? postMeta.legacySessionImports
        : {};
      const postImportRecord = isPlainObject(postImports[sourceKey])
        ? postImports[sourceKey] as Record<string, unknown>
        : null;

      const checkpointReadbackVerified = postCpHash === expectedPostCommitCheckpointHash;
      const importLedgerVerified = Boolean(postImportRecord && postImportRecord.contentHash === snapshot.contentHash);

      return {
        targetSessionId: logicalSessionId,
        ownerUserId: targetOwnerUserId,
        verifiedCount,
        checkpointMigrated,
        checkpointDisposition,
        skipped,
        skipReason,
        warnings,
        verified: timestampsVerified && checkpointReadbackVerified && importLedgerVerified,
      };
    },
  };
}

/**
 * Resolves explicit `--session-key` inputs against on-disk legacy `.jsonl` files,
 * supporting both literal cache keys (`db:<userId>:<sessionId>`) and logical
 * MySQL session IDs (`<sessionId>`). Fails closed if a logical ID maps to multiple
 * actor-scoped legacy files.
 */
async function resolveRequestedSessionKeys(workspace: string, requestedKeys: string[]): Promise<string[]> {
  const uniqueRequested = [...new Set(requestedKeys)];
  const resolved: string[] = [];
  let discoveredCache: string[] | null = null;

  for (const key of uniqueRequested) {
    if (fs.existsSync(legacySessionJsonlPath(workspace, key))) {
      resolved.push(key);
      continue;
    }
    if (discoveredCache === null) {
      discoveredCache = await discoverLegacySessionKeys(workspace);
    }
    const matches = discoveredCache.filter(discovered => {
      const parsed = parseLegacySessionKey(discovered);
      return parsed.isActorCacheKey && parsed.logicalSessionId === key;
    });
    if (matches.length === 1) {
      resolved.push(matches[0]);
    } else if (matches.length > 1) {
      throw new Error(`LEGACY_SESSION_KEY_AMBIGUOUS:${key}:${matches.join(',')}`);
    } else {
      resolved.push(key);
    }
  }
  return [...new Set(resolved)];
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
      ? await resolveRequestedSessionKeys(workspace, options.sessionKeys)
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
