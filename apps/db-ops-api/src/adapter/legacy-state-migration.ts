import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { recordKey, type MemoryJob, type MemoryRecord, type MemoryState, type MemoryStoreBackend } from '@slide/agent-core';

export interface LegacyJsonlSessionSnapshot {
  filePath: string;
  sessionKey: string;
  messages: Record<string, unknown>[];
  metadata: Record<string, unknown>;
  runtimeCheckpoint?: Record<string, unknown>;
  pendingToolCalls: unknown[];
  corruptLines: number[];
  hasSessionMeta: boolean;
  contentHash: string;
  migratedMarkerExists: boolean;
}

export interface LegacyMemoryMigrationResult {
  found: boolean;
  sourcePath: string;
  sourceHash: string | null;
  importedRecords: number;
  importedJobs: number;
  importedTombstones: number;
  importedBudgets: number;
  totalRecords: number;
  totalJobs: number;
  totalTombstones: number;
  totalBudgets: number;
  verified: boolean;
}

export interface LegacySessionMigrationResult {
  found: boolean;
  filePath: string;
  contentHash: string | null;
  messageCount: number;
  checkpointMigrated: boolean;
  verified: boolean;
}

export function legacySessionSafeKey(sessionKey: string): string {
  return createHash('sha256').update(sessionKey).digest('hex');
}

export function legacySessionJsonlPath(workspace: string, sessionKey: string): string {
  return path.join(workspace, '.slide', 'sessions', `${legacySessionSafeKey(sessionKey)}.jsonl`);
}

export function legacyStructuredMemoryPath(workspace: string): string {
  return path.join(workspace, '.slide', 'structured-memory', 'memory-v1.json');
}

function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableCanonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableCanonicalJson(v)}`).join(',')}}`;
}

export function stableCheckpointHash(checkpoint: Record<string, unknown>): string {
  return createHash('sha256').update(stableCanonicalJson(checkpoint)).digest('hex');
}

function stableRecordSignature(record: MemoryRecord): string {
  return createHash('sha256').update(JSON.stringify({
    id: record.id,
    scope: record.scope,
    kind: record.kind,
    subject: record.subject,
    content: record.content,
    operation: record.operation,
    evidence: record.evidence,
    status: record.status,
    sources: record.sources,
    sharedWith: record.sharedWith,
  })).digest('hex');
}

/**
 * Read-only inspection of a pre-upgrade `.slide/sessions/<sha256>.jsonl` file.
 * Never mutates the legacy file and never promotes unverified file history into
 * actor-owned MySQL authority.
 */
export function readLegacyJsonlSessionSync(workspace: string, sessionKey: string): LegacyJsonlSessionSnapshot | null {
  const filePath = legacySessionJsonlPath(workspace, sessionKey);
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  const contentHash = createHash('sha256').update(raw).digest('hex');
  const messages: Record<string, unknown>[] = [];
  const corruptLines: number[] = [];
  let hasSessionMeta = false;
  let metadata: Record<string, unknown> = {};
  const lines = raw.split('\n');
  for (let idx = 0; idx < lines.length; idx++) {
    const trimmed = lines[idx].trim();
    if (!trimmed) continue;
    const lineNumber = idx + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      corruptLines.push(lineNumber);
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      corruptLines.push(lineNumber);
      continue;
    }
    const obj = parsed as Record<string, unknown>;
    if (obj._type === 'session' || obj.__meta__ === true) {
      if (typeof obj.sessionKey === 'string' && obj.sessionKey !== sessionKey) {
        corruptLines.push(lineNumber);
        continue;
      }
      hasSessionMeta = true;
      if (obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)) {
        metadata = obj.metadata as Record<string, unknown>;
      } else if (obj.metadata !== undefined) {
        corruptLines.push(lineNumber);
      }
      continue;
    }
    if (typeof obj.role !== 'string' || !['user', 'assistant', 'system', 'tool'].includes(obj.role)) {
      corruptLines.push(lineNumber);
      continue;
    }
    messages.push(obj);
  }
  const runtimeCheckpoint = metadata.runtime_checkpoint && typeof metadata.runtime_checkpoint === 'object' && !Array.isArray(metadata.runtime_checkpoint)
    ? metadata.runtime_checkpoint as Record<string, unknown>
    : undefined;
  const rawPending = runtimeCheckpoint?.pendingToolCalls ?? runtimeCheckpoint?.pending_tool_calls;
  const pendingToolCalls = Array.isArray(rawPending) ? rawPending : [];
  // Marker is trusted ONLY when the source is intact, verified, bound to the exact
  // current source contentHash, and confirms checkpoint migration whenever a checkpoint exists.
  let migratedMarkerExists = false;
  const markerPath = `${filePath}.migrated.json`;
  if (corruptLines.length === 0 && (hasSessionMeta || messages.length === 0) && fs.existsSync(markerPath)) {
    try {
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Record<string, unknown>;
      const hashMatches = marker?.verified === true && marker?.contentHash === contentHash;
      const checkpointMatches = !runtimeCheckpoint
        || (marker?.checkpointMigrated === true
          && (marker?.checkpointHash === undefined
            || marker?.checkpointHash === stableCheckpointHash(runtimeCheckpoint)));
      migratedMarkerExists = hashMatches && checkpointMatches;
    } catch {
      migratedMarkerExists = false;
    }
  }
  return {
    filePath,
    sessionKey,
    messages,
    metadata,
    runtimeCheckpoint,
    pendingToolCalls,
    corruptLines,
    hasSessionMeta,
    contentHash,
    migratedMarkerExists,
  };
}

/**
 * Checks whether an unmigrated pre-upgrade JSONL checkpoint (or corrupted legacy
 * session footer that may have held one) exists for a session. Used on the live
 * runtime path to guarantee an unverified or truncated legacy session triggers
 * `LEGACY_CHECKPOINT_RECONCILIATION_REQUIRED` rather than silently running fresh.
 */
export function inspectLegacyPendingCheckpoint(
  workspace: string,
  sessionKey: string,
): { runtimeCheckpoint: Record<string, unknown>; pendingToolCalls: unknown[]; corruptLines?: number[] } | null {
  const snapshot = readLegacyJsonlSessionSync(workspace, sessionKey);
  if (!snapshot || snapshot.migratedMarkerExists) return null;
  if (snapshot.corruptLines.length > 0) {
    return {
      runtimeCheckpoint: { corrupted: true, corruptLines: snapshot.corruptLines },
      pendingToolCalls: [{ corrupted: true, corruptLines: snapshot.corruptLines }],
      corruptLines: snapshot.corruptLines,
    };
  }
  if (!snapshot.runtimeCheckpoint) return null;
  return {
    runtimeCheckpoint: snapshot.runtimeCheckpoint,
    pendingToolCalls: snapshot.pendingToolCalls,
  };
}

/**
 * Idempotent maintenance-window migration of legacy `.slide/structured-memory/memory-v1.json`
 * (records, jobs, tombstones, and budgets) into MySQL (`MySqlMemoryStore`), with
 * conflict detection and post-commit read-back verification.
 */
export async function migrateLegacyStructuredMemoryToMySql(
  workspace: string,
  store: Pick<MemoryStoreBackend, 'transaction'>,
  options?: { sourcePath?: string; markMigrated?: boolean },
): Promise<LegacyMemoryMigrationResult> {
  const sourcePath = options?.sourcePath ?? legacyStructuredMemoryPath(workspace);
  let raw: string;
  try {
    raw = await fsp.readFile(sourcePath, 'utf8');
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      return {
        found: false,
        sourcePath,
        sourceHash: null,
        importedRecords: 0,
        importedJobs: 0,
        importedTombstones: 0,
        importedBudgets: 0,
        totalRecords: 0,
        totalJobs: 0,
        totalTombstones: 0,
        totalBudgets: 0,
        verified: true,
      };
    }
    throw error;
  }

  const sourceHash = createHash('sha256').update(raw).digest('hex');
  const parsed = JSON.parse(raw) as Partial<MemoryState>;
  const legacyRecords: MemoryRecord[] = Array.isArray(parsed?.records) ? parsed.records : [];
  const legacyJobs: MemoryJob[] = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
  const legacyTombstones: string[] = Array.isArray(parsed?.tombstones) ? parsed.tombstones.filter(t => typeof t === 'string') : [];
  const legacyBudgets: Record<string, { attempts: number; tokens: number }> = parsed?.budgets && typeof parsed.budgets === 'object' && !Array.isArray(parsed.budgets)
    ? parsed.budgets as Record<string, { attempts: number; tokens: number }>
    : {};

  let importedRecords = 0;
  let importedJobs = 0;
  let importedTombstones = 0;
  let importedBudgets = 0;

  await store.transaction(state => {
    // 1. Reconcile tombstones and validate conflicts atomically before mutating any row.
    const existingById = new Map(state.records.map(r => [r.id, r]));
    const existingByKey = new Map(state.records.map(r => [recordKey(r), r]));
    const targetTombstoneSet = new Set(state.tombstones);
    const legacyTombstoneSet = new Set(legacyTombstones);
    const mergedTombstoneSet = new Set([...targetTombstoneSet, ...legacyTombstoneSet]);

    // Fail closed if a legacy tombstone contradicts a still-active MySQL record that has
    // not been tombstoned on the target side.
    for (const tombstone of legacyTombstoneSet) {
      if (targetTombstoneSet.has(tombstone)) continue;
      const liveTarget = existingByKey.get(tombstone);
      if (liveTarget) {
        throw new Error(`LEGACY_MEMORY_TOMBSTONE_CONFLICT:${liveTarget.id}`);
      }
    }

    for (const legacyRecord of legacyRecords) {
      const key = recordKey(legacyRecord);
      if (mergedTombstoneSet.has(key)) continue;
      const existing = existingById.get(legacyRecord.id);
      if (existing && stableRecordSignature(existing) !== stableRecordSignature(legacyRecord)) {
        throw new Error(`LEGACY_MEMORY_CONFLICT:${legacyRecord.id}`);
      }
    }

    // 2. Merge tombstones idempotently.
    for (const tombstone of legacyTombstoneSet) {
      if (!targetTombstoneSet.has(tombstone)) {
        targetTombstoneSet.add(tombstone);
        state.tombstones.push(tombstone);
        importedTombstones += 1;
      }
    }

    // 3. Merge records idempotently while strictly respecting tombstones on BOTH sides.
    for (const legacyRecord of legacyRecords) {
      const key = recordKey(legacyRecord);
      if (mergedTombstoneSet.has(key)) continue;
      if (existingById.has(legacyRecord.id) || existingByKey.has(key)) continue;
      state.records.push(structuredClone(legacyRecord));
      existingById.set(legacyRecord.id, legacyRecord);
      existingByKey.set(key, legacyRecord);
      importedRecords += 1;
    }

    // 4. Merge jobs idempotently.
    const existingJobIds = new Set(state.jobs.map(j => j.id));
    for (const legacyJob of legacyJobs) {
      if (existingJobIds.has(legacyJob.id)) continue;
      state.jobs.push(structuredClone(legacyJob));
      existingJobIds.add(legacyJob.id);
      importedJobs += 1;
    }

    // 5. Merge budgets conservatively (never lower already-recorded attempts or tokens).
    for (const [key, value] of Object.entries(legacyBudgets)) {
      if (!value || typeof value !== 'object') continue;
      const attempts = Number(value.attempts);
      const tokens = Number(value.tokens);
      if (!Number.isFinite(attempts) || attempts < 0 || !Number.isFinite(tokens) || tokens < 0) continue;
      const current = state.budgets[key];
      const next = {
        attempts: Math.max(current?.attempts ?? 0, attempts),
        tokens: Math.max(current?.tokens ?? 0, tokens),
      };
      if (!current || next.attempts !== current.attempts || next.tokens !== current.tokens) {
        state.budgets[key] = next;
        importedBudgets += 1;
      }
    }
  });

  // 6. Read-back verification inside a separate transaction to confirm durable commit.
  const verify = await store.transaction(state => {
    const byId = new Map(state.records.map(r => [r.id, r]));
    const byKey = new Map(state.records.map(r => [recordKey(r), r]));
    const tombstones = new Set(state.tombstones);
    const jobIds = new Set(state.jobs.map(j => j.id));
    const allRecordsConsistent = legacyRecords.every(r => {
      const key = recordKey(r);
      if (tombstones.has(key)) {
        // Deleted record must remain absent (never resurrected).
        return !byId.has(r.id) && !byKey.has(key);
      }
      const stored = byId.get(r.id);
      return Boolean(stored && stableRecordSignature(stored) === stableRecordSignature(r));
    });
    const allJobsPresent = legacyJobs.every(j => jobIds.has(j.id));
    const allTombstonesPresent = legacyTombstones.every(t => tombstones.has(t));
    const allBudgetsPresent = Object.entries(legacyBudgets).every(([k, v]) => {
      if (!v || typeof v !== 'object') return true;
      const stored = state.budgets[k];
      return Boolean(stored && stored.attempts >= v.attempts && stored.tokens >= v.tokens);
    });
    return {
      verified: allRecordsConsistent && allJobsPresent && allTombstonesPresent && allBudgetsPresent,
      totalRecords: state.records.length,
      totalJobs: state.jobs.length,
      totalTombstones: state.tombstones.length,
      totalBudgets: Object.keys(state.budgets).length,
    };
  });

  if (options?.markMigrated && verify.verified) {
    await fsp.writeFile(
      `${sourcePath}.migrated.json`,
      JSON.stringify({ sourceHash, migratedAt: new Date().toISOString(), verified: true }, null, 2),
      { mode: 0o600 },
    );
  }

  return {
    found: true,
    sourcePath,
    sourceHash,
    importedRecords,
    importedJobs,
    importedTombstones,
    importedBudgets,
    totalRecords: verify.totalRecords,
    totalJobs: verify.totalJobs,
    totalTombstones: verify.totalTombstones,
    totalBudgets: verify.totalBudgets,
    verified: verify.verified,
  };
}

/**
 * Idempotent maintenance-window migration of a legacy JSONL session into a
 * MySQL canonical store adapter, enforcing pending-tool reconciliation safety.
 */
export async function migrateLegacySessionJsonl(
  workspace: string,
  sessionKey: string,
  target: {
    importMessages: (messages: Record<string, unknown>[], contentHash: string) => Promise<{ verifiedCount: number }>;
    saveCheckpoint?: (checkpoint: Record<string, unknown>) => Promise<void | { verified?: boolean; checkpointHash?: string }>;
    readCheckpoint?: () => Promise<Record<string, unknown> | null>;
  },
  options?: { allowPendingToolMigration?: boolean; markMigrated?: boolean },
): Promise<LegacySessionMigrationResult> {
  const snapshot = readLegacyJsonlSessionSync(workspace, sessionKey);
  if (!snapshot) {
    return {
      found: false,
      filePath: legacySessionJsonlPath(workspace, sessionKey),
      contentHash: null,
      messageCount: 0,
      checkpointMigrated: false,
      verified: true,
    };
  }
  if (snapshot.corruptLines.length > 0) {
    throw new Error(`LEGACY_SESSION_SOURCE_CORRUPT:lines=${snapshot.corruptLines.join(',')}`);
  }
  if (snapshot.messages.length > 0 && !snapshot.hasSessionMeta) {
    throw new Error('LEGACY_SESSION_METADATA_MISSING');
  }
  if (snapshot.pendingToolCalls.length > 0 && !options?.allowPendingToolMigration) {
    throw new Error('LEGACY_CHECKPOINT_RECONCILIATION_REQUIRED');
  }
  // Fail closed: if a runtime checkpoint exists, a checkpoint writer MUST be supplied
  // so migration can never silently drop a checkpoint and report verified=true.
  if (snapshot.runtimeCheckpoint && !target.saveCheckpoint) {
    throw new Error('LEGACY_CHECKPOINT_WRITER_REQUIRED');
  }
  const { verifiedCount } = await target.importMessages(snapshot.messages, snapshot.contentHash);
  let checkpointMigrated = false;
  let checkpointHash: string | null = null;
  if (snapshot.runtimeCheckpoint && target.saveCheckpoint) {
    checkpointHash = stableCheckpointHash(snapshot.runtimeCheckpoint);
    const saveResult = await target.saveCheckpoint(snapshot.runtimeCheckpoint);
    // Require positive verification proof: either an authoritative read-back
    // matching the exact checkpoint digest, or a writer receipt returning the
    // matching checkpointHash (never accept a bare void return with no readback).
    const explicitRejection = Boolean(
      saveResult
      && typeof saveResult === 'object'
      && (saveResult.verified === false
        || (typeof saveResult.checkpointHash === 'string' && saveResult.checkpointHash !== checkpointHash)),
    );
    const receiptVerified = Boolean(
      saveResult
      && typeof saveResult === 'object'
      && saveResult.verified !== false
      && typeof saveResult.checkpointHash === 'string'
      && saveResult.checkpointHash === checkpointHash,
    );
    if (!explicitRejection && target.readCheckpoint) {
      const persisted = await target.readCheckpoint();
      checkpointMigrated = Boolean(persisted && stableCheckpointHash(persisted) === checkpointHash);
    } else if (!explicitRejection && receiptVerified) {
      checkpointMigrated = true;
    } else {
      checkpointMigrated = false;
    }
  }
  const verified = verifiedCount >= snapshot.messages.length
    && (!snapshot.runtimeCheckpoint || checkpointMigrated);
  if (options?.markMigrated && verified) {
    await fsp.writeFile(
      `${snapshot.filePath}.migrated.json`,
      JSON.stringify({
        sessionKey,
        contentHash: snapshot.contentHash,
        checkpointHash,
        messageCount: snapshot.messages.length,
        checkpointMigrated,
        migratedAt: new Date().toISOString(),
        verified: true,
      }, null, 2),
      { mode: 0o600 },
    );
  }
  return {
    found: true,
    filePath: snapshot.filePath,
    contentHash: snapshot.contentHash,
    messageCount: snapshot.messages.length,
    checkpointMigrated,
    verified,
  };
}
