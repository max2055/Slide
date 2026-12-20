import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MemoryState } from '@slide/agent-core';
import {
  inspectLegacyPendingCheckpoint,
  legacySessionJsonlPath,
  legacyStructuredMemoryPath,
  migrateLegacySessionJsonl,
  migrateLegacyStructuredMemoryToMySql,
  parseLegacySessionKey,
} from '../legacy-state-migration.js';

describe('legacy file-to-MySQL migration & checkpoint reconciliation guard (P1 #12)', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeWorkspace(): Promise<string> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'slide-legacy-mig-'));
    dirs.push(dir);
    return dir;
  }

  it('migrates records, jobs, tombstones, and budgets idempotently and verifies after removing legacy files', async () => {
    const workspace = await makeWorkspace();
    const memoryPath = legacyStructuredMemoryPath(workspace);
    await fsp.mkdir(path.dirname(memoryPath), { recursive: true });

    const legacyState: MemoryState = {
      schemaVersion: 1,
      records: [{
        schemaVersion: 1,
        id: 'mem-1',
        scope: { workspaceId: 'ws-1', actorId: '7', sessionId: 'sess-1' },
        kind: 'fact',
        subject: 'prod-mysql-port',
        content: 'MySQL listens on 3306',
        sources: [{ id: 'msg-1', hash: 'h'.repeat(64), quote: 'MySQL listens on 3306' }],
        confidence: 0.95,
        operation: 'new',
        evidence: 'user_statement',
        status: 'active',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        jobIds: ['job-1'],
        supersedes: [],
        sharedWith: [],
        invalidSourceIds: [],
      }],
      jobs: [{
        schemaVersion: 1,
        id: 'job-1',
        scope: { workspaceId: 'ws-1', actorId: '7', sessionId: 'sess-1' },
        boundary: 'run-1',
        state: 'succeeded',
        inputs: [{ id: 'msg-1', hash: 'h'.repeat(64), content: 'MySQL listens on 3306' }],
        limits: { maxMessages: 20, maxCandidates: 10, maxInputBytes: 16384, maxOutputTokens: 512, maxTotalTokens: 4096, maxProviderAttempts: 2, deadlineMs: 30000 },
        createdAt: 1764547200000,
        deadlineAt: 1764547230000,
        attempts: 1,
        usage: { input: 100, output: 50 },
        reservedTokens: 0,
        requests: [],
      }],
      tombstones: ['ws-1:7:sess-1:fact:old-deleted'],
      budgets: { 'ws-1:7:2026-12-01': { attempts: 2, tokens: 1200 } },
    };
    await fsp.writeFile(memoryPath, JSON.stringify(legacyState, null, 2), 'utf8');

    const dbState: MemoryState = { schemaVersion: 1, records: [], jobs: [], tombstones: [], budgets: {} };
    const store = {
      async transaction<T>(fn: (s: MemoryState) => T | Promise<T>): Promise<T> {
        const draft = structuredClone(dbState);
        const result = await fn(draft);
        Object.assign(dbState, draft);
        return result;
      },
    };

    const first = await migrateLegacyStructuredMemoryToMySql(workspace, store, { markMigrated: true });
    expect(first).toMatchObject({
      found: true,
      importedRecords: 1,
      importedJobs: 1,
      importedTombstones: 1,
      importedBudgets: 1,
      totalRecords: 1,
      totalJobs: 1,
      totalTombstones: 1,
      totalBudgets: 1,
      verified: true,
    });

    // Idempotent second run produces zero duplicate writes
    const second = await migrateLegacyStructuredMemoryToMySql(workspace, store);
    expect(second).toMatchObject({
      found: true,
      importedRecords: 0,
      importedJobs: 0,
      importedTombstones: 0,
      importedBudgets: 0,
      totalRecords: 1,
      totalJobs: 1,
      totalTombstones: 1,
      totalBudgets: 1,
      verified: true,
    });

    // Removing the legacy directory leaves MySQL state completely intact
    await fsp.rm(path.join(workspace, '.slide'), { recursive: true, force: true });
    expect(dbState.records).toHaveLength(1);
    expect(dbState.jobs).toHaveLength(1);
    expect(dbState.tombstones).toEqual(['ws-1:7:sess-1:fact:old-deleted']);
    expect(dbState.budgets).toEqual({ 'ws-1:7:2026-12-01': { attempts: 2, tokens: 1200 } });
  });

  it('aborts atomically on conflicting record content with the same ID', async () => {
    const workspace = await makeWorkspace();
    const memoryPath = legacyStructuredMemoryPath(workspace);
    await fsp.mkdir(path.dirname(memoryPath), { recursive: true });

    const baseRecord = {
      schemaVersion: 1 as const,
      id: 'mem-conflict',
      scope: { workspaceId: 'ws-1', actorId: '7', sessionId: 'sess-1' },
      kind: 'fact' as const,
      subject: 'host',
      content: 'legacy-value',
      sources: [],
      confidence: 0.9,
      operation: 'new' as const,
      evidence: 'user_statement' as const,
      status: 'active' as const,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      jobIds: [],
      supersedes: [],
      sharedWith: [],
      invalidSourceIds: [],
    };
    await fsp.writeFile(memoryPath, JSON.stringify({ schemaVersion: 1, records: [baseRecord], jobs: [], tombstones: ['t1'], budgets: {} }), 'utf8');

    const dbState: MemoryState = {
      schemaVersion: 1,
      records: [{ ...baseRecord, content: 'mysql-value' }],
      jobs: [],
      tombstones: [],
      budgets: {},
    };
    const store = {
      async transaction<T>(fn: (s: MemoryState) => T | Promise<T>): Promise<T> {
        const draft = structuredClone(dbState);
        const result = await fn(draft);
        Object.assign(dbState, draft);
        return result;
      },
    };

    await expect(migrateLegacyStructuredMemoryToMySql(workspace, store)).rejects.toThrow('LEGACY_MEMORY_CONFLICT:mem-conflict');
    expect(dbState.tombstones).toEqual([]);
  });

  it('detects unmigrated legacy JSONL pending tool checkpoints and refuses silent fresh execution', async () => {
    const workspace = await makeWorkspace();
    const sessionKey = 'sess-pending-42';
    const filePath = legacySessionJsonlPath(workspace, sessionKey);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });

    const lines = [
      JSON.stringify({ id: 'm1', role: 'user', content: 'diagnose mysql' }),
      JSON.stringify({
        _type: 'session',
        __meta__: true,
        sessionKey,
        metadata: {
          runtime_checkpoint: {
            phase: 'awaiting_tools',
            runtime_request_key: 'old-req-key',
            pendingToolCalls: [{ id: 'tc-1', type: 'function', function: { name: 'query_metrics', arguments: '{}' } }],
          },
        },
      }),
    ];
    await fsp.writeFile(filePath, lines.join('\n') + '\n', 'utf8');

    const detected = inspectLegacyPendingCheckpoint(workspace, sessionKey);
    expect(detected?.pendingToolCalls).toHaveLength(1);

    await expect(migrateLegacySessionJsonl(workspace, sessionKey, {
      importMessages: async (msgs) => ({ verifiedCount: msgs.length }),
    })).rejects.toThrow('LEGACY_CHECKPOINT_RECONCILIATION_REQUIRED');

    // Explicit allowPendingToolMigration without saveCheckpoint MUST fail closed and write no marker
    await expect(migrateLegacySessionJsonl(workspace, sessionKey, {
      importMessages: async (msgs) => ({ verifiedCount: msgs.length }),
    }, { allowPendingToolMigration: true, markMigrated: true })).rejects.toThrow('LEGACY_CHECKPOINT_WRITER_REQUIRED');
    expect(inspectLegacyPendingCheckpoint(workspace, sessionKey)?.pendingToolCalls).toHaveLength(1);

    // Bare void saveCheckpoint with no readback MUST NOT claim verified or write a marker
    const unverifiedVoid = await migrateLegacySessionJsonl(workspace, sessionKey, {
      importMessages: async (msgs) => ({ verifiedCount: msgs.length }),
      saveCheckpoint: async () => {},
    }, { allowPendingToolMigration: true, markMigrated: true });
    expect(unverifiedVoid).toMatchObject({ found: true, checkpointMigrated: false, verified: false });
    expect(inspectLegacyPendingCheckpoint(workspace, sessionKey)?.pendingToolCalls).toHaveLength(1);

    // Mismatched read-back checkpoint content must report verified=false and write no marker
    const mismatch = await migrateLegacySessionJsonl(workspace, sessionKey, {
      importMessages: async (msgs) => ({ verifiedCount: msgs.length }),
      saveCheckpoint: async () => {},
      readCheckpoint: async () => ({ phase: 'wrong_phase' }),
    }, { allowPendingToolMigration: true, markMigrated: true });
    expect(mismatch).toMatchObject({ found: true, checkpointMigrated: false, verified: false });
    expect(inspectLegacyPendingCheckpoint(workspace, sessionKey)?.pendingToolCalls).toHaveLength(1);

    // Explicit reconciliation with verified checkpoint round-trip writes hash-bound marker
    let savedCp: Record<string, unknown> | null = null;
    const migrated = await migrateLegacySessionJsonl(workspace, sessionKey, {
      importMessages: async (msgs) => ({ verifiedCount: msgs.length }),
      saveCheckpoint: async (cp) => { savedCp = structuredClone(cp); },
      readCheckpoint: async () => savedCp,
    }, { allowPendingToolMigration: true, markMigrated: true });
    expect(migrated).toMatchObject({ found: true, messageCount: 1, checkpointMigrated: true, verified: true });
    expect(savedCp).toMatchObject({ phase: 'awaiting_tools' });
    // After verified marker is written, live guard matches contentHash and allows execution
    expect(inspectLegacyPendingCheckpoint(workspace, sessionKey)).toBeNull();

    // Mutating the legacy source checkpoint MUST invalidate the old marker immediately
    const updatedLines = [
      lines[0],
      JSON.stringify({
        _type: 'session',
        __meta__: true,
        sessionKey,
        metadata: {
          runtime_checkpoint: {
            phase: 'awaiting_tools',
            runtime_request_key: 'old-req-key',
            pendingToolCalls: [{ id: 'tc-2-changed', type: 'function', function: { name: 'query_metrics', arguments: '{}' } }],
          },
        },
      }),
    ];
    await fsp.writeFile(filePath, updatedLines.join('\n') + '\n', 'utf8');
    const redetected = inspectLegacyPendingCheckpoint(workspace, sessionKey);
    expect(redetected?.pendingToolCalls).toHaveLength(1);
    expect((redetected?.pendingToolCalls[0] as any)?.id).toBe('tc-2-changed');
  });

  it('rejects truncated/corrupt legacy session JSONL without calling importer or writing verified marker (Round-9 P1-3)', async () => {
    const workspace = await makeWorkspace();
    const sessionKey = 'sess-truncated-meta';
    const filePath = legacySessionJsonlPath(workspace, sessionKey);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });

    const msg = JSON.stringify({ id: 'm1', role: 'user', content: 'test input' });
    const truncatedMeta = JSON.stringify({
      _type: 'session',
      __meta__: true,
      sessionKey,
      metadata: { runtime_checkpoint: { phase: 'awaiting_tools', pendingToolCalls: [{ id: 'tc-1' }] } },
      canonical_version: 1,
    }).slice(0, -8);
    const raw = `${msg}\n${truncatedMeta}\n`;
    await fsp.writeFile(filePath, raw, 'utf8');

    // Live guard fails closed on corrupted footer
    const detected = inspectLegacyPendingCheckpoint(workspace, sessionKey);
    expect(detected?.pendingToolCalls).toHaveLength(1);
    expect(detected?.corruptLines).toEqual([2]);

    let importCalls = 0;
    await expect(migrateLegacySessionJsonl(workspace, sessionKey, {
      importMessages: async (msgs) => { importCalls++; return { verifiedCount: msgs.length }; },
    }, { markMigrated: true })).rejects.toThrow('LEGACY_SESSION_SOURCE_CORRUPT:lines=2');

    expect(importCalls).toBe(0);
    expect(await fsp.stat(`${filePath}.migrated.json`).then(() => true, () => false)).toBe(false);
    expect(await fsp.readFile(filePath, 'utf8')).toBe(raw);
  });

  it('preserves user deletion tombstones on migration re-run and rejects ambiguous tombstone conflicts (Round-9 P1-4)', async () => {
    const workspace = await makeWorkspace();
    const memoryPath = legacyStructuredMemoryPath(workspace);
    await fsp.mkdir(path.dirname(memoryPath), { recursive: true });

    const record = {
      schemaVersion: 1 as const,
      id: 'mem-del-1',
      scope: { workspaceId: 'ws-1', actorId: '101', sessionId: 'sess-1' },
      kind: 'fact' as const,
      subject: 'timezone preference',
      content: 'UTC',
      sources: [],
      confidence: 0.9,
      operation: 'new' as const,
      evidence: 'user_statement' as const,
      status: 'active' as const,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      jobIds: [],
      supersedes: [],
      sharedWith: [],
      invalidSourceIds: [],
    };
    const { recordKey } = await import('@slide/agent-core');
    const key = recordKey(record);

    // 1. Target-side deleted record (tombstone present in target) must NOT be resurrected on re-migration
    await fsp.writeFile(memoryPath, JSON.stringify({ schemaVersion: 1, records: [record], jobs: [], tombstones: [], budgets: {} }), 'utf8');
    const dbState: MemoryState = { schemaVersion: 1, records: [], jobs: [], tombstones: [key], budgets: {} };
    const store = {
      async transaction<T>(fn: (s: MemoryState) => T | Promise<T>): Promise<T> {
        const draft = structuredClone(dbState);
        const result = await fn(draft);
        Object.assign(dbState, draft);
        return result;
      },
    };
    const rerun = await migrateLegacyStructuredMemoryToMySql(workspace, store, { markMigrated: true });
    expect(rerun).toMatchObject({ found: true, importedRecords: 0, totalRecords: 0, totalTombstones: 1, verified: true });
    expect(dbState.records).toHaveLength(0);

    // 2. Source-side tombstone alongside source record also keeps record deleted
    await fsp.writeFile(memoryPath, JSON.stringify({ schemaVersion: 1, records: [record], jobs: [], tombstones: [key], budgets: {} }), 'utf8');
    const freshDb: MemoryState = { schemaVersion: 1, records: [], jobs: [], tombstones: [], budgets: {} };
    const freshStore = {
      async transaction<T>(fn: (s: MemoryState) => T | Promise<T>): Promise<T> {
        const draft = structuredClone(freshDb);
        const result = await fn(draft);
        Object.assign(freshDb, draft);
        return result;
      },
    };
    const sourceDeleted = await migrateLegacyStructuredMemoryToMySql(workspace, freshStore);
    expect(sourceDeleted).toMatchObject({ found: true, importedRecords: 0, importedTombstones: 1, totalRecords: 0, verified: true });

    // 3. Legacy tombstone contradicting a live non-tombstoned target record aborts atomically
    const liveDb: MemoryState = { schemaVersion: 1, records: [record], jobs: [], tombstones: [], budgets: {} };
    const liveStore = {
      async transaction<T>(fn: (s: MemoryState) => T | Promise<T>): Promise<T> {
        const draft = structuredClone(liveDb);
        const result = await fn(draft);
        Object.assign(liveDb, draft);
        return result;
      },
    };
    await expect(migrateLegacyStructuredMemoryToMySql(workspace, liveStore)).rejects.toThrow('LEGACY_MEMORY_TOMBSTONE_CONFLICT:mem-del-1');
    expect(liveDb.records).toHaveLength(1);
    expect(liveDb.tombstones).toEqual([]);
  });

  it('preserves multi-version same-subject memory histories and rejects invalid legacy memory shapes (Round-10 P1-1 & P1-3)', async () => {
    const workspace = await makeWorkspace();
    const memoryPath = legacyStructuredMemoryPath(workspace);
    await fsp.mkdir(path.dirname(memoryPath), { recursive: true });

    const baseScope = { workspaceId: 'ws-1', actorId: '101', sessionId: 'sess-1' };
    const oldVer = {
      schemaVersion: 1 as const, id: 'mem-v1', scope: baseScope, kind: 'preference' as const,
      subject: 'maintenance-time', content: '01:00 UTC', sources: [], confidence: 0.9,
      operation: 'new' as const, evidence: 'user_statement' as const, status: 'superseded' as const,
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      jobIds: [], supersedes: [], sharedWith: [], invalidSourceIds: [],
    };
    const newVer = {
      ...oldVer, id: 'mem-v2', content: '04:00 UTC', operation: 'update' as const,
      status: 'active' as const, supersedes: ['mem-v1'],
    };

    // Both versions of the same subject MUST be imported (in either order)
    await fsp.writeFile(memoryPath, JSON.stringify({ schemaVersion: 1, records: [oldVer, newVer], jobs: [], tombstones: [], budgets: {} }), 'utf8');
    const dbState: MemoryState = { schemaVersion: 1, records: [], jobs: [], tombstones: [], budgets: {} };
    const store = {
      async transaction<T>(fn: (s: MemoryState) => T | Promise<T>): Promise<T> {
        const draft = structuredClone(dbState);
        const result = await fn(draft);
        Object.assign(dbState, draft);
        return result;
      },
    };
    const first = await migrateLegacyStructuredMemoryToMySql(workspace, store, { markMigrated: true });
    expect(first).toMatchObject({ importedRecords: 2, totalRecords: 2, verified: true });
    expect(dbState.records.map(r => r.id)).toEqual(['mem-v1', 'mem-v2']);

    // Re-running with partial existing state fills the missing version idempotently
    dbState.records = [structuredClone(oldVer)];
    const heal = await migrateLegacyStructuredMemoryToMySql(workspace, store);
    expect(heal).toMatchObject({ importedRecords: 1, totalRecords: 2, verified: true });

    // Malformed containers / wrong schemaVersion MUST fail with MEMORY_STORE_INVALID and write no marker
    for (const bad of [
      [],
      { schemaVersion: 2, records: [], jobs: [], tombstones: [], budgets: {} },
      { schemaVersion: 1, records: { items: [oldVer] }, jobs: [], tombstones: [], budgets: {} },
      { schemaVersion: 1, records: [oldVer], jobs: [], tombstones: { items: [] }, budgets: {} },
    ]) {
      const badDir = await makeWorkspace();
      const badPath = legacyStructuredMemoryPath(badDir);
      await fsp.mkdir(path.dirname(badPath), { recursive: true });
      await fsp.writeFile(badPath, JSON.stringify(bad), 'utf8');
      await expect(migrateLegacyStructuredMemoryToMySql(badDir, store, { markMigrated: true })).rejects.toThrow('MEMORY_STORE_INVALID');
      expect(await fsp.stat(`${badPath}.migrated.json`).then(() => true, () => false)).toBe(false);
    }
  });

  it('rejects bad checkpoints, duplicate footers, trailing messages, and empty session files across both maintenance and live inspection (Round-10 P1-2 & P1-3)', async () => {
    const msg = JSON.stringify({ id: 'm1', role: 'user', content: 'history' });
    const footer = (key: string, metadata: unknown) => JSON.stringify({ _type: 'session', __meta__: true, sessionKey: key, metadata, canonical_version: 1 });

    const cases: Array<[string, string, RegExp]> = [
      ['bad-checkpoint', `${msg}\n${footer('bad-checkpoint', { runtime_checkpoint: 'interrupted' })}\n`, /LEGACY_SESSION_SOURCE_CORRUPT/],
      ['malformed-calls', `${msg}\n${footer('malformed-calls', { runtime_checkpoint: { pendingToolCalls: 'malformed' } })}\n`, /LEGACY_SESSION_SOURCE_CORRUPT/],
      ['two-footers', `${msg}\n${footer('two-footers', { runtime_checkpoint: { pendingToolCalls: [{ id: 'tc-1' }] } })}\n${footer('two-footers', {})}\n`, /LEGACY_SESSION_SOURCE_CORRUPT/],
      ['meta-then-msg', `${footer('meta-then-msg', {})}\n${msg}\n`, /LEGACY_SESSION_SOURCE_CORRUPT/],
      ['no-footer', `${msg}\n`, /LEGACY_SESSION_METADATA_MISSING/],
      ['empty-file', '', /LEGACY_SESSION_METADATA_MISSING/],
    ];

    for (const [key, content, expectedErr] of cases) {
      const workspace = await makeWorkspace();
      const filePath = legacySessionJsonlPath(workspace, key);
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
      await fsp.writeFile(filePath, content, 'utf8');

      // Live guard MUST report a corruptReason & non-empty pendingToolCalls inside runtimeCheckpoint
      const live = inspectLegacyPendingCheckpoint(workspace, key);
      expect(live?.corruptReason).toMatch(expectedErr);
      expect(Array.isArray(live?.runtimeCheckpoint?.pendingToolCalls)).toBe(true);
      expect((live?.runtimeCheckpoint?.pendingToolCalls as unknown[]).length).toBeGreaterThan(0);

      // Maintenance path MUST refuse without importing or writing marker
      let calls = 0;
      await expect(migrateLegacySessionJsonl(workspace, key, {
        importMessages: async (msgs) => { calls++; return { verifiedCount: msgs.length }; },
      }, { markMigrated: true })).rejects.toThrow(expectedErr);
      expect(calls).toBe(0);
      expect(await fsp.stat(`${filePath}.migrated.json`).then(() => true, () => false)).toBe(false);
    }
  });

  it('handles canonical JSON key order, monotonic invalidation/obsolescence, and rejects malformed jobs/budgets/contradictory checkpoints (Round-11 P1-1/2/3)', async () => {
    // 1. Key-order invariance (MySQL JSON column reorders object keys) + monotonic source invalidation & job obsolescence
    const workspace = await makeWorkspace();
    const memoryPath = legacyStructuredMemoryPath(workspace);
    await fsp.mkdir(path.dirname(memoryPath), { recursive: true });

    const scopeReordered = { actorId: '101', sessionId: 'sess-r11', workspaceId: 'ws-r11' };
    const sourceReordered = { quote: 'Maybe use 13:45 UTC', hash: 'a'.repeat(64), id: 'msg-1' };
    const stateV1: MemoryState = {
      schemaVersion: 1,
      records: [{
        schemaVersion: 1,
        id: 'mem-r11',
        scope: scopeReordered,
        kind: 'preference',
        subject: 'Maintenance',
        content: 'Maybe use 13:45 UTC',
        sources: [sourceReordered],
        confidence: 0.9,
        operation: 'new',
        evidence: 'user_statement',
        status: 'uncertain',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        jobIds: ['job-r11'],
        supersedes: [],
        sharedWith: [],
        invalidSourceIds: [],
      }],
      jobs: [{
        schemaVersion: 1,
        id: 'job-r11',
        scope: scopeReordered,
        boundary: 'msg-1',
        state: 'succeeded',
        inputs: [{ id: 'msg-1', hash: 'a'.repeat(64), content: 'Maybe use 13:45 UTC' }],
        limits: { maxMessages: 1, maxCandidates: 1, maxInputBytes: 1024, maxOutputTokens: 512, maxTotalTokens: 1024, maxProviderAttempts: 1, deadlineMs: 1000 },
        createdAt: 1,
        deadlineAt: 1001,
        attempts: 1,
        usage: {},
        reservedTokens: 0,
        requests: [],
      }],
      tombstones: [],
      budgets: { 'k1': { attempts: 1, tokens: 100 } },
    };
    await fsp.writeFile(memoryPath, JSON.stringify(stateV1), 'utf8');

    // Simulate MySQL JSON column key reordering on persist/readback
    const dbState: MemoryState = { schemaVersion: 1, records: [], jobs: [], tombstones: [], budgets: {} };
    const store = {
      async transaction<T>(fn: (s: MemoryState) => T | Promise<T>): Promise<T> {
        const draft = structuredClone(dbState);
        const result = await fn(draft);
        // Canonicalize scope & source keys as MySQL JSON columns do
        for (const r of draft.records) {
          r.scope = { workspaceId: r.scope.workspaceId, actorId: r.scope.actorId, sessionId: r.scope.sessionId };
          r.sources = r.sources.map(s => ({ id: s.id, hash: s.hash, quote: s.quote }));
        }
        Object.assign(dbState, draft);
        return result;
      },
    };
    const pass1 = await migrateLegacyStructuredMemoryToMySql(workspace, store, { markMigrated: true });
    expect(pass1).toMatchObject({ importedRecords: 1, importedJobs: 1, verified: true });
    const pass2 = await migrateLegacyStructuredMemoryToMySql(workspace, store, { markMigrated: true });
    expect(pass2).toMatchObject({ importedRecords: 0, importedJobs: 0, verified: true });

    // Source invalidation + job obsolescence between runs propagates cleanly on re-run
    const stateV2 = structuredClone(stateV1);
    stateV2.records[0].invalidSourceIds = ['msg-1'];
    stateV2.jobs[0].state = 'obsolete';
    stateV2.jobs[0].errorCode = 'MEMORY_SOURCE_CHANGED';
    await fsp.writeFile(memoryPath, JSON.stringify(stateV2), 'utf8');
    const pass3 = await migrateLegacyStructuredMemoryToMySql(workspace, store, { markMigrated: true });
    expect(pass3.verified).toBe(true);
    expect(dbState.records[0].invalidSourceIds).toEqual(['msg-1']);
    expect(dbState.jobs[0].state).toBe('obsolete');

    // Malformed jobs, budgets, and record arrays fail closed before writing anything
    const badPayloads: unknown[] = [
      { ...structuredClone(stateV1), records: [{ ...structuredClone(stateV1.records[0]), invalidSourceIds: null }] },
      { ...structuredClone(stateV1), jobs: [{ id: 'job-r11' }] },
      { ...structuredClone(stateV1), jobs: [{ ...structuredClone(stateV1.jobs[0]), scope: null }] },
      { ...structuredClone(stateV1), budgets: { k1: null } },
      { ...structuredClone(stateV1), budgets: { k1: { attempts: 1 } } },
    ];
    for (const bad of badPayloads) {
      const badDir = await makeWorkspace();
      const badPath = legacyStructuredMemoryPath(badDir);
      await fsp.mkdir(path.dirname(badPath), { recursive: true });
      await fsp.writeFile(badPath, JSON.stringify(bad), 'utf8');
      await expect(migrateLegacyStructuredMemoryToMySql(badDir, store, { markMigrated: true })).rejects.toThrow('MEMORY_STORE_INVALID');
      expect(await fsp.stat(`${badPath}.migrated.json`).then(() => true, () => false)).toBe(false);
    }

    // Duplicate conflicting job IDs inside legacy file fail atomically on a fresh store
    const dupDir = await makeWorkspace();
    const dupPath = legacyStructuredMemoryPath(dupDir);
    await fsp.mkdir(path.dirname(dupPath), { recursive: true });
    const dupState = structuredClone(stateV1);
    dupState.jobs.push({ ...structuredClone(stateV1.jobs[0]), state: 'obsolete', errorCode: 'MEMORY_SOURCE_CHANGED' });
    await fsp.writeFile(dupPath, JSON.stringify(dupState), 'utf8');
    const emptyDb: MemoryState = { schemaVersion: 1, records: [], jobs: [], tombstones: [], budgets: {} };
    const emptyStore = {
      async transaction<T>(fn: (s: MemoryState) => T | Promise<T>): Promise<T> {
        const draft = structuredClone(emptyDb);
        const result = await fn(draft);
        Object.assign(emptyDb, draft);
        return result;
      },
    };
    await expect(migrateLegacyStructuredMemoryToMySql(dupDir, emptyStore, { markMigrated: true })).rejects.toThrow('LEGACY_MEMORY_CONFLICT:job-r11');
    expect(emptyDb.records).toHaveLength(0);
    expect(emptyDb.jobs).toHaveLength(0);

    // 2. Contradictory synonym checkpoint fields, omitted pending with unsettled tool call, bad sessionKey type, broken message content
    const msg = JSON.stringify({ id: 'm1', role: 'user', content: 'history' });
    const footer = (key: string, metadata: unknown) => JSON.stringify({ _type: 'session', __meta__: true, sessionKey: key, metadata, canonical_version: 1 });
    const unresolvedCall = [{ id: 'tc-1', type: 'function', function: { name: 'inspect', arguments: '{}' } }];
    const baseEvent = { phase: 'awaiting_tools', assistantMessage: { role: 'assistant', content: null, tool_calls: unresolvedCall }, completedToolResults: [] };

    const badSessionCases: Array<[string, string, RegExp]> = [
      ['dual-empty-first', `${msg}\n${footer('dual-empty-first', { runtime_checkpoint: { ...baseEvent, pendingToolCalls: [], pending_tool_calls: unresolvedCall } })}\n`, /LEGACY_SESSION_SOURCE_CORRUPT/],
      ['dual-empty-last', `${msg}\n${footer('dual-empty-last', { runtime_checkpoint: { ...baseEvent, pendingToolCalls: unresolvedCall, pending_tool_calls: [] } })}\n`, /LEGACY_SESSION_SOURCE_CORRUPT/],
      ['missing-pending', `${msg}\n${footer('missing-pending', { runtime_checkpoint: baseEvent })}\n`, /LEGACY_CHECKPOINT_RECONCILIATION_REQUIRED/],
      ['wrong-key-type', `${msg}\n${JSON.stringify({ _type: 'session', __meta__: true, sessionKey: 191, metadata: {}, canonical_version: 1 })}\n`, /LEGACY_SESSION_SOURCE_CORRUPT/],
      ['broken-msg', `${JSON.stringify({ id: 'm1', role: 'user', content: { foo: 28 } })}\n${footer('broken-msg', {})}\n`, /LEGACY_SESSION_SOURCE_CORRUPT/],
    ];
    for (const [key, content, expectedErr] of badSessionCases) {
      const dir = await makeWorkspace();
      const file = legacySessionJsonlPath(dir, key);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, content, 'utf8');
      const live = inspectLegacyPendingCheckpoint(dir, key);
      expect(live?.pendingToolCalls?.length ?? 0).toBeGreaterThan(0);
      await expect(migrateLegacySessionJsonl(dir, key, {
        importMessages: async (msgs) => ({ verifiedCount: msgs.length }),
        saveCheckpoint: async () => ({ verified: true }),
      }, { markMigrated: true })).rejects.toThrow(expectedErr);
    }

    // Completed tool results are NOT falsely flagged as pending
    const settledDir = await makeWorkspace();
    const settledKey = 'settled-ok';
    const settledFile = legacySessionJsonlPath(settledDir, settledKey);
    await fsp.mkdir(path.dirname(settledFile), { recursive: true });
    const settledCp = {
      phase: 'tools_completed',
      assistantMessage: { role: 'assistant', content: null, tool_calls: unresolvedCall },
      completedToolResults: [{ role: 'tool', tool_call_id: 'tc-1', content: 'done' }],
      pendingToolCalls: [],
    };
    await fsp.writeFile(settledFile, `${msg}\n${footer(settledKey, { runtime_checkpoint: settledCp })}\n`, 'utf8');
    expect(inspectLegacyPendingCheckpoint(settledDir, settledKey)?.pendingToolCalls).toEqual([]);
  });

  it('parses legacy actor cache keys (db:<userId>:<sessionId>)', () => {
    expect(parseLegacySessionKey('db:3:sess-uuid-123')).toEqual({
      sourceKey: 'db:3:sess-uuid-123',
      logicalSessionId: 'sess-uuid-123',
      ownerUserId: 3,
      isActorCacheKey: true,
    });
    expect(parseLegacySessionKey('db:42:nested:colons:id')).toEqual({
      sourceKey: 'db:42:nested:colons:id',
      logicalSessionId: 'nested:colons:id',
      ownerUserId: 42,
      isActorCacheKey: true,
    });
    expect(parseLegacySessionKey('plain-session')).toEqual({
      sourceKey: 'plain-session',
      logicalSessionId: 'plain-session',
      ownerUserId: null,
      isActorCacheKey: false,
    });
    expect(parseLegacySessionKey('db:0:bad-uid').isActorCacheKey).toBe(false);
    expect(parseLegacySessionKey('db:abc:bad-uid').isActorCacheKey).toBe(false);
  });
});
