import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { createTestActor } from '../../tests/helpers/index.js';
import type { ActorContext } from '../auth/actor-context.js';
import { actorContextService } from '../auth/actor-context.js';
import { databaseService } from '../database-service.js';
import { instanceDatabaseService } from '../instance-database-service.js';
import * as databaseSnapshots from '../monitoring/hertzbeat/database-snapshots.js';
import { hertzBeatRuntime } from '../monitoring/hertzbeat/runtime.js';
import { instanceAccessLifecycle } from '../resources/instance-access-lifecycle.js';
import * as targetPolicy from '../security/database-target-policy.js';
import type { ToolExecutionContext } from '../tools/types.js';
import {
  createReadPostgresActivityTool, readPostgresActivityTool, sanitizePostgresApplicationName,
  summarizePostgresLockWaitChains, type PostgresLockWaitEdge,
} from './postgres-activity-tool.js';

const mkEdge = (waitingPid: number, blockingPid: number, ov: Partial<PostgresLockWaitEdge> = {}): PostgresLockWaitEdge => ({
  waiting_pid: waitingPid, waiting_state: 'active', waiting_wait_event_type: 'Lock', waiting_wait_event: 'transactionid',
  waiting_xact_age_seconds: 15, waiting_query_age_seconds: 14, waiting_application_name: 'orders-api',
  blocking_pid: blockingPid, blocking_state: 'idle in transaction', blocking_wait_event_type: 'Client',
  blocking_wait_event: 'ClientRead', blocking_xact_started: '2026-12-22T00:00:00.000Z',
  blocking_xact_age_seconds: 120, blocking_query_age_seconds: 95, blocking_application_name: 'batch-worker',
  lock_type: 'transactionid', lock_mode: 'ShareLock', ...ov,
});

const mkActor = (ov: Partial<ActorContext> = {}): ActorContext => createTestActor({
  userId: 42, username: 'ops-engineer', roles: ['dba'], requestId: 'req-pg-1236',
  permissions: ['instance:query', 'instance:view'], instanceScopes: { 101: 'read-only' },
  resourceBoundary: { instanceIds: [101], serverIds: [], networkDeviceIds: [] }, ...ov,
});

const mkCtx = (ov: Partial<ToolExecutionContext> = {}): ToolExecutionContext => ({
  sessionId: 'sess-1236', investigationId: 'inv-1236', actor: mkActor(),
  policyDecision: { allow: true, reasonCode: 'ALLOW' } as ToolExecutionContext['policyDecision'], ...ov,
});

const mkMeta = (ov: Record<string, unknown> = {}) => ({
  id: 101, db_type: 'postgresql', host: '10.10.0.5', port: 5432, database_name: 'orders', username: 'slide_ro', ...ov,
});

const isTxCtrl = (s: string) => s === 'BEGIN READ ONLY' || /^(?:SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) /.test(s);

describe('summarizePostgresLockWaitChains (pure order-independent graph analyzer)', () => {
  it('identifies a single-level idle in transaction root blocker with full metadata', () => {
    const summary = summarizePostgresLockWaitChains([mkEdge(201, 101, {
      blocking_state: 'idle in transaction', blocking_wait_event_type: 'Client', blocking_wait_event: 'ClientRead',
      blocking_xact_age_seconds: 184.5, blocking_query_age_seconds: 180.2, blocking_application_name: 'checkout-svc',
      lock_type: 'relation', lock_mode: 'AccessExclusiveLock',
    })], false);
    expect(summary).toMatchObject({ has_cycle: false, truncated: false, graph_complete: true });
    expect(summary.uncertainty_note).toBeUndefined(); expect(summary.edges).toHaveLength(1);
    expect(summary.root_blockers).toEqual([{
      pid: 101, state: 'idle in transaction', wait_event_type: 'Client', wait_event: 'ClientRead',
      xact_started: '2026-12-22T00:00:00.000Z', xact_age_seconds: 184.5, query_age_seconds: 180.2,
      application_name: 'checkout-svc', blocked_session_count: 1, lock_types: ['relation'], lock_modes: ['AccessExclusiveLock'],
    }]);
  });

  it('deduplicates multi-level fan-in edges and counts distinct blocked PIDs without conflating edge counts', () => {
    const edges: PostgresLockWaitEdge[] = [];
    for (let i = 1; i <= 7; i++) {
      edges.push(mkEdge(200 + i, 101, { blocking_state: 'idle in transaction (aborted)', blocking_xact_age_seconds: 240 + i * 0.01, lock_type: 'transactionid', lock_mode: 'ShareLock' }));
      for (let j = 1; j < i; j++) edges.push(mkEdge(200 + i, 200 + j, { blocking_state: 'active', blocking_wait_event_type: 'Lock', blocking_wait_event: 'transactionid' }));
    }
    edges.push(mkEdge(201, 101, { blocking_state: null, lock_type: null, lock_mode: null }));
    expect(edges).toHaveLength(29);
    const forward = summarizePostgresLockWaitChains(edges, false);
    expect(forward).toEqual(summarizePostgresLockWaitChains([...edges].reverse(), false));
    expect(forward.edges).toHaveLength(28); expect(forward).toMatchObject({ has_cycle: false, graph_complete: true });
    expect(forward.root_blockers).toHaveLength(1);
    expect(forward.root_blockers[0]).toMatchObject({ pid: 101, state: 'idle in transaction (aborted)', blocked_session_count: 7, xact_age_seconds: 240.07, lock_types: ['transactionid'], lock_modes: ['ShareLock'] });
  });

  it('sorts multiple root blockers by blocked_session_count DESC then numeric PID ASC', () => {
    const summary = summarizePostgresLockWaitChains([mkEdge(501, 100), mkEdge(502, 9), mkEdge(503, 20), mkEdge(504, 20)]);
    expect(summary.root_blockers.map(r => [r.pid, r.blocked_session_count])).toEqual([[20, 2], [9, 1], [100, 1]]);
  });

  it('detects pure lock cycles and self-loops deterministically without fabricating a root blocker', () => {
    for (const cyc of [[mkEdge(10, 20), mkEdge(20, 10)], [mkEdge(30, 10), mkEdge(10, 20), mkEdge(20, 30)], [mkEdge(55, 55)]]) {
      const s = summarizePostgresLockWaitChains(cyc, false);
      expect(s.has_cycle).toBe(true); expect(s.root_blockers).toEqual([]);
    }
  });

  it('stays invariant under edge permutations for mixed cycle + root graphs and flags truncation uncertainty', () => {
    const e1 = mkEdge(300, 200, { blocking_state: 'active' }), e2 = mkEdge(200, 300, { blocking_state: 'active' });
    const e3 = mkEdge(200, 100, { blocking_state: 'idle in transaction', lock_type: 'tuple', lock_mode: 'ExclusiveLock' });
    const perms = [[e1, e2, e3], [e3, e2, e1], [e2, e3, e1], [e1, e3, e2]], baseline = summarizePostgresLockWaitChains(perms[0]!, false);
    expect(baseline.has_cycle).toBe(true); expect(baseline.root_blockers).toHaveLength(1);
    expect(baseline.root_blockers[0]).toMatchObject({ pid: 100, state: 'idle in transaction', blocked_session_count: 2, lock_types: ['tuple'], lock_modes: ['ExclusiveLock'] });
    for (const perm of perms.slice(1)) expect(summarizePostgresLockWaitChains(perm, false)).toEqual(baseline);
    expect(summarizePostgresLockWaitChains([e3], true)).toMatchObject({ truncated: true, graph_complete: false, uncertainty_note: 'WAIT_GRAPH_TRUNCATED_COUNTS_AND_CYCLES_MAY_BE_INCOMPLETE' });
  });

  it('returns clean empty graph and filters malformed non-positive PIDs', () => {
    const empty = { edges: [], root_blockers: [], has_cycle: false, truncated: false, graph_complete: true };
    expect(summarizePostgresLockWaitChains([])).toEqual(empty);
    expect(summarizePostgresLockWaitChains([mkEdge(0, 101), mkEdge(-5, 101), mkEdge(201, Number.NaN)])).toEqual(empty);
  });
});

describe('sanitizePostgresApplicationName', () => {
  it('strips control chars, redacts credentials/URLs/tokens, and truncates long values safely', () => {
    const [a, b, c, d] = Array.from({ length: 4 }, () => randomBytes(6).toString('hex'));
    const synthJwt = `${randomBytes(8).toString('base64url')}.${randomBytes(8).toString('base64url')}`;
    expect(sanitizePostgresApplicationName('orders-worker\r\n\t\x00v2')).toBe('orders-worker v2');
    expect(sanitizePostgresApplicationName(['postgres', '://admin:', a, '@10.0.0.8:5432/prod'].join(''))).toBe('postgres://[REDACTED]@10.0.0.8:5432/prod');
    const redactedVariants = [
      sanitizePostgresApplicationName(`app clientSecret=${b}`), sanitizePostgresApplicationName(`svc x-api-key:${c}`),
      sanitizePostgresApplicationName(`cli subscription-key=${d}`), sanitizePostgresApplicationName(['api ', 'Bear', 'er ', synthJwt].join('')),
    ];
    for (const [idx, val] of [b, c, d, synthJwt].entries()) { expect(redactedVariants[idx]).not.toContain(val); expect(redactedVariants[idx]).toContain('[REDACTED]'); }
    const truncated = sanitizePostgresApplicationName(`worker-${'a'.repeat(100)}`);
    expect(truncated).toHaveLength(64); expect(truncated?.endsWith('...')).toBe(true);
    expect(sanitizePostgresApplicationName('   \n\t  ')).toBeNull(); expect(sanitizePostgresApplicationName(null)).toBeNull();
  });

  it('closes adversarial redaction bypasses from PR #1242 review (Bearer/Basic inside KV, quoted spaces, @ in URL password, bare JWT, JSON, percent-encoded/query URLs)', () => {
    const [s1, s2, s3, s4, s5, s6] = Array.from({ length: 6 }, () => randomBytes(6).toString('hex'));
    const jwtHeader = 'eyJhbGciOiJIUzI1NiJ9', jwtPayload = Buffer.from(`{"sub":"${s1}"}`).toString('base64url'), jwtSig = randomBytes(8).toString('base64url');
    const basicB64 = Buffer.from(`user:${s2}`).toString('base64'), bearerWord = ['Bear', 'er'].join(''), basicWord = ['Bas', 'ic'].join('');

    const exactCases: Array<[string, string, string[]]> = [
      [`app auth=${bearerWord} ${jwtHeader}.${jwtPayload}`, 'app auth=[REDACTED]', [jwtHeader, jwtPayload]],
      [`svc subscription-key=${bearerWord} ${jwtHeader}.${jwtPayload}`, 'svc subscription-key=[REDACTED]', [jwtPayload]],
      [`svc x-auth: ${basicWord} ${basicB64}`, 'svc x-auth: [REDACTED]', [basicB64]],
      [`${basicWord} ${basicB64}`, '[REDACTED]', [basicB64]],
      [`worker ${jwtHeader}.${jwtPayload}.${jwtSig}`, 'worker [REDACTED]', [jwtPayload, jwtSig]],
      [`worker ${jwtHeader}.${jwtPayload}`, 'worker [REDACTED]', [jwtPayload]],
      [`app key="my ${s3} val"`, 'app key="[REDACTED]"', [s3, 'val']],
      [`app key='my ${s3} val'`, "app key='[REDACTED]'", [s3]],
      [`app key="my ${s3} val`, 'app key="[REDACTED]"', [s3]],
      [JSON.stringify({ 'subscription-key': s4, app: 'db' }), '{"subscription-key":"[REDACTED]","app":"db"}', [s4]],
      [JSON.stringify({ auth: s5, app: 'orders' }), '{"auth":"[REDACTED]","app":"orders"}', [s5]],
      [['postgres', '://admin:p@', s6, '@10.0.0.8:5432/prod'].join(''), 'postgres://[REDACTED]@10.0.0.8:5432/prod', [s6]],
      [`https://h/cb?clientSecret%3D${s4}&sig=${s5}#frag=${s6}`, 'https://h/cb', [s4, s5, s6]],
      [`worker clientSecret%3D${s4}`, 'worker clientSecret%3D[REDACTED]', [s4]],
    ];
    for (const [input, expected, forbidden] of exactCases) {
      const out = sanitizePostgresApplicationName(input);
      expect(out).toBe(expected); for (const f of forbidden) expect(out).not.toContain(f);
    }
    const jsonEmbedded = sanitizePostgresApplicationName(`svc {"subscription-key":"${s4}","auth":"${s5}"}`);
    expect(jsonEmbedded).not.toContain(s4); expect(jsonEmbedded).not.toContain(s5); expect(jsonEmbedded).toContain('"subscription-key":"[REDACTED]"');
    expect(sanitizePostgresApplicationName('orders-worker key_count=5')).toBe('orders-worker key_count=5');
  });
});

describe('createReadPostgresActivityTool execution, compatibility, and security boundaries', () => {
  let connectSpy: ReturnType<typeof vi.spyOn>, querySpy: ReturnType<typeof vi.spyOn>, endSpy: ReturnType<typeof vi.spyOn>;
  let issuedQueries: string[], synthPwd: string, synthBlockerCred: string, synthWaiterTok: string, synthClientCred: string;

  beforeEach(() => {
    issuedQueries = [];
    [synthPwd, synthBlockerCred, synthWaiterTok, synthClientCred] = Array.from({ length: 4 }, () => randomBytes(8).toString('hex'));
    vi.spyOn(hertzBeatRuntime, 'isCachedDbEnabled').mockReturnValue(true);
    vi.spyOn(hertzBeatRuntime, 'resolve').mockResolvedValue({ mode: 'db' } as never);
    vi.spyOn(databaseService, 'isOnDemandMode').mockReturnValue(false);
    vi.spyOn(databaseSnapshots, 'databaseMonitoringApp').mockResolvedValue('postgresql');
    vi.spyOn(actorContextService, 'revalidateActor').mockImplementation(async (actor) => actor);
    vi.spyOn(instanceAccessLifecycle, 'track').mockImplementation(async (_id, fn) => fn());
    vi.spyOn(instanceAccessLifecycle, 'assertAvailable').mockResolvedValue(undefined);
    vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue(mkMeta() as never);
    vi.spyOn(instanceDatabaseService, 'getInstancePassword').mockResolvedValue(synthPwd);
    vi.spyOn(targetPolicy, 'authorizeDatabaseTarget').mockResolvedValue({ address: '10.10.0.5', port: 5432 } as never);

    connectSpy = vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined as never);
    endSpy = vi.spyOn(Client.prototype, 'end').mockResolvedValue(undefined as never);
    querySpy = vi.spyOn(Client.prototype, 'query').mockImplementation((async (sql: unknown) => {
      const text = String(sql); issuedQueries.push(text);
      if (isTxCtrl(text)) return { rows: [] };
      if (text.includes('pg_blocking_pids')) return {
        rows: [
          { ...mkEdge(202, 201, { waiting_xact_age_seconds: 12.5, waiting_query_age_seconds: 12.1, waiting_application_name: `orders-api token=${synthWaiterTok}`, blocking_state: 'active', blocking_wait_event_type: 'Lock', blocking_wait_event: 'relation', blocking_xact_started: new Date('2026-12-22T00:01:00.000Z') as unknown as string, blocking_xact_age_seconds: 25.0, blocking_query_age_seconds: 24.0, blocking_application_name: 'orders-api' }), query: 'UPDATE orders SET status = $1 -- MUST NEVER LEAK', extra_secret_field: synthPwd },
          { ...mkEdge(201, 101, { waiting_wait_event: 'relation', waiting_xact_age_seconds: 25.0, waiting_query_age_seconds: 24.0, blocking_xact_started: new Date('2026-12-22T00:00:00.000Z') as unknown as string, blocking_xact_age_seconds: 98.4, blocking_query_age_seconds: 96.0, blocking_application_name: ['postgres', '://dba:', synthBlockerCred, '@10.10.0.5/orders'].join(''), lock_type: 'relation', lock_mode: 'AccessExclusiveLock' }), query: 'SELECT * FROM secret_table' },
        ],
      };
      if (text.includes('GROUP BY COALESCE(state')) return {
        rows: [
          { state: 'active', wait_event_type: 'Lock', session_count: '2', max_state_age_seconds: 25, max_xact_age_seconds: 25 },
          { state: 'idle in transaction', wait_event_type: 'Client', session_count: 1, max_state_age_seconds: 96, max_xact_age_seconds: 98.4 },
          { state: 'idle', wait_event_type: 'Client', session_count: 10, max_state_age_seconds: 300, max_xact_age_seconds: null },
        ],
      };
      return { rows: [{ pid: 201, database_name: 'orders', state: 'active', wait_event_type: 'Lock', wait_event: 'relation', duration_seconds: 24.0, xact_age_seconds: 25.0, application_name: `orders-api clientSecret=${synthClientCred}`, query: 'ALTER TABLE orders ADD COLUMN secret text', usename: 'postgres' }] };
    }) as never);
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('keeps strict v3 compatibility on default readPostgresActivityTool without extended queries', async () => {
    const res = await readPostgresActivityTool.handler({ instance_id: 101 }, mkCtx());
    expect(res.success).toBe(true); expect(connectSpy).toHaveBeenCalledTimes(1); expect(endSpy).toHaveBeenCalledTimes(1);
    expect(issuedQueries).toHaveLength(2); expect(issuedQueries[0]).toBe('BEGIN READ ONLY');
    expect(issuedQueries[1]).not.toMatch(/\bquery\b(?!_start)/i); expect(issuedQueries.some(q => q.includes('pg_blocking_pids'))).toBe(false);
    expect(res.data).toMatchObject({ instanceId: 101, source: 'database_direct', truncated: false, rows: [{ pid: 201, database_name: 'orders', state: 'active', wait_event_type: 'Lock', wait_event: 'relation', duration_seconds: 24 }] });
    expect(res.data).not.toHaveProperty('session_states'); expect(res.data).not.toHaveProperty('lock_wait_chains');
    expect(JSON.stringify(res)).not.toContain('ALTER TABLE'); expect(JSON.stringify(res)).not.toContain('usename');
  });

  it('v5 extended tool captures session_states, pg_blocking_pids chains, idle in transaction root blocker, and zero SQL/secret leakage', async () => {
    const tool = createReadPostgresActivityTool({ profileVersion: 5 });
    expect(tool.readOnly).toBe(true); expect(tool.description).toContain('pg_blocking_pids'); expect(tool.description).toContain('idle in transaction');
    const res = await tool.handler({ instance_id: 101 }, mkCtx());
    expect(res.success).toBe(true); expect(issuedQueries[0]).toBe('BEGIN READ ONLY');
    for (const s of ['SAVEPOINT sp_session_states', 'SAVEPOINT sp_lock_wait_chains', 'pg_catalog.pg_blocking_pids(w.pid)']) expect(issuedQueries.some(q => q.includes(s))).toBe(true);
    for (const sql of issuedQueries) expect(sql).not.toMatch(/(?:^|[\s.,(])query(?:\s|,|$)/i);

    const data = res.data as any;
    expect(data).toMatchObject({ instanceId: 101, source: 'database_direct', truncated: false });
    expect(data.degraded_sections).toBeUndefined();
    expect(data.rows[0]).toEqual({ pid: 201, database_name: 'orders', state: 'active', wait_event_type: 'Lock', wait_event: 'relation', duration_seconds: 24, xact_age_seconds: 25, application_name: 'orders-api clientSecret=[REDACTED]' });
    expect(data.session_states).toEqual([
      { state: 'active', wait_event_type: 'Lock', session_count: 2, max_state_age_seconds: 25, max_xact_age_seconds: 25 },
      { state: 'idle in transaction', wait_event_type: 'Client', session_count: 1, max_state_age_seconds: 96, max_xact_age_seconds: 98.4 },
      { state: 'idle', wait_event_type: 'Client', session_count: 10, max_state_age_seconds: 300, max_xact_age_seconds: null },
    ]);
    expect(data.lock_wait_chains).toMatchObject({ has_cycle: false, graph_complete: true });
    expect(data.lock_wait_chains.edges).toHaveLength(2);
    expect(data.lock_wait_chains.root_blockers).toEqual([{
      pid: 101, state: 'idle in transaction', wait_event_type: 'Client', wait_event: 'ClientRead',
      xact_started: '2026-12-22T00:00:00.000Z', xact_age_seconds: 98.4, query_age_seconds: 96,
      application_name: 'postgres://[REDACTED]@10.10.0.5/orders', blocked_session_count: 2, lock_types: ['relation'], lock_modes: ['AccessExclusiveLock'],
    }]);
    const serialized = JSON.stringify(res);
    expect(serialized).not.toMatch(/MUST NEVER LEAK|secret_table|ALTER TABLE/);
    for (const s of [synthPwd, synthBlockerCred, synthWaiterTok, synthClientCred]) expect(serialized).not.toContain(s);
  });

  it('marks lock_wait_chains truncated and graph_complete=false when edge rows exceed LOCK_EDGE_LIMIT (64)', async () => {
    querySpy.mockImplementation((async (sql: unknown) => String(sql).includes('pg_blocking_pids') ? {
      rows: Array.from({ length: 65 }, (_, idx) => mkEdge(1000 + idx, 101, { waiting_xact_age_seconds: 10, waiting_query_age_seconds: 10, waiting_application_name: 'worker', blocking_xact_age_seconds: 60, blocking_query_age_seconds: 55, blocking_application_name: 'holder' })),
    } : { rows: [] }) as never);
    const res = await createReadPostgresActivityTool({ profileVersion: 5 }).handler({ instance_id: 101 }, mkCtx());
    expect(res.success).toBe(true);
    const data = res.data as any;
    expect(data.truncated).toBe(true); expect(data.lock_wait_chains.edges).toHaveLength(64);
    expect(data.lock_wait_chains).toMatchObject({ truncated: true, graph_complete: false, uncertainty_note: 'WAIT_GRAPH_TRUNCATED_COUNTS_AND_CYCLES_MAY_BE_INCOMPLETE' });
  });

  it('isolates session_states failure via SAVEPOINT so lock_wait_chains still succeeds with sanitized error code', async () => {
    querySpy.mockImplementation((async (sql: unknown) => {
      const text = String(sql); issuedQueries.push(text);
      if (isTxCtrl(text)) return { rows: [] };
      if (text.includes('GROUP BY COALESCE(state')) throw Object.assign(new Error('permission denied: password=do-not-leak'), { code: '42501' });
      if (text.includes('pg_blocking_pids')) return { rows: [mkEdge(201, 101, { waiting_wait_event: 'tuple', waiting_xact_age_seconds: 5, waiting_query_age_seconds: 5, waiting_application_name: 'app', blocking_xact_age_seconds: 50, blocking_query_age_seconds: 48, blocking_application_name: 'holder', lock_type: 'tuple', lock_mode: 'ExclusiveLock' })] };
      return { rows: [] };
    }) as never);
    const res = await createReadPostgresActivityTool({ profileVersion: 5 }).handler({ instance_id: 101 }, mkCtx());
    expect(res.success).toBe(true); expect(issuedQueries).toContain('ROLLBACK TO SAVEPOINT sp_session_states');
    expect((res.data as any).degraded_sections).toEqual([{ section: 'session_states', reason: '42501' }]);
    expect((res.data as any).lock_wait_chains.root_blockers).toHaveLength(1); expect(JSON.stringify(res)).not.toContain('do-not-leak');
  });

  it('sets lock_wait_chains=null when pg_blocking_pids query fails and never fakes empty lock graph', async () => {
    querySpy.mockImplementation((async (sql: unknown) => {
      if (String(sql).includes('pg_blocking_pids')) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      return { rows: [] };
    }) as never);
    const res = await createReadPostgresActivityTool({ profileVersion: 5 }).handler({ instance_id: 101 }, mkCtx());
    expect(res.success).toBe(true); expect(res.data).toMatchObject({ lock_wait_chains: null, degraded_sections: [{ section: 'lock_wait_chains', reason: '57014' }] });
  });

  it('allows on-demand mode for v5 while keeping v3 gated on HertzBeat/synced PG', async () => {
    vi.spyOn(hertzBeatRuntime, 'isCachedDbEnabled').mockReturnValue(false); vi.spyOn(hertzBeatRuntime, 'resolve').mockResolvedValue(null as never);
    vi.spyOn(databaseSnapshots, 'databaseMonitoringApp').mockResolvedValue(undefined); vi.spyOn(databaseService, 'isOnDemandMode').mockReturnValue(true);
    expect(await createReadPostgresActivityTool({ profileVersion: 3 }).handler({ instance_id: 101 }, mkCtx())).toMatchObject({ success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' });
    expect((await createReadPostgresActivityTool({ profileVersion: 5 }).handler({ instance_id: 101 }, mkCtx())).success).toBe(true);
  });

  it('fails closed on unauthorized actors, service principals, out-of-boundary IDs, invalid inputs, and TOCTOU changes', async () => {
    const tool = createReadPostgresActivityTool({ profileVersion: 5 }), forbidden = { success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' };
    const deniedCalls: Array<[Record<string, unknown>, Partial<ToolExecutionContext>]> = [
      [{ instance_id: 101 }, { actor: mkActor({ principalKind: 'service' }) }], [{ instance_id: 101 }, { sessionId: '' }],
      [{ instance_id: 101 }, { investigationId: undefined }], [{ instance_id: 101 }, { policyDecision: { allow: false } as never }],
      [{ instance_id: 202 }, {}], [{ instance_id: 101 }, { actor: mkActor({ resourceBoundary: undefined }) }],
      [{ instance_id: 101 }, { actor: mkActor({ permissions: ['instance:view'] }) }], [{ instance_id: 101 }, { actor: mkActor({ instanceScopes: {} }) }],
      ...[0, -1, 1.5, '101', null, Number.NaN].map((badId): [Record<string, unknown>, Partial<ToolExecutionContext>] => [{ instance_id: badId }, {}]),
    ];
    for (const [args, ctxOv] of deniedCalls) expect(await tool.handler(args, mkCtx(ctxOv))).toMatchObject(forbidden);
    expect(connectSpy).not.toHaveBeenCalled();

    vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValueOnce(mkMeta({ db_type: 'mysql', port: 3306, username: 'u' }) as never);
    expect(await tool.handler({ instance_id: 101 }, mkCtx())).toMatchObject(forbidden);

    vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValueOnce(mkMeta() as never).mockResolvedValueOnce(mkMeta({ host: '10.10.0.99' }) as never);
    expect(await tool.handler({ instance_id: 101 }, mkCtx())).toMatchObject(forbidden); expect(connectSpy).not.toHaveBeenCalled();

    vi.spyOn(instanceDatabaseService, 'getInstancePassword').mockResolvedValueOnce(null as never);
    expect(await tool.handler({ instance_id: 101 }, mkCtx())).toMatchObject({ success: false, errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE' });

    const actor = mkActor();
    vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValueOnce(actor).mockResolvedValueOnce(actor).mockResolvedValueOnce({ ...actor, permissions: [] });
    expect(await tool.handler({ instance_id: 101 }, mkCtx({ actor }))).toMatchObject(forbidden);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    connectSpy.mockRejectedValueOnce(new Error(['authentication failed for postgres', '://slide_ro:', synthPwd, '@10.10.0.5:5432/orders'].join('')));
    const failed = await tool.handler({ instance_id: 101 }, mkCtx());
    expect(failed).toMatchObject({ success: false, errorCode: 'INVESTIGATION_DB_AUTH_FAILED', details: { category: 'db_auth_failed', dbType: 'postgresql' } });
    expect(JSON.stringify(failed)).not.toContain(synthPwd); expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(synthPwd);

    const preAborted = new AbortController(); preAborted.abort(new Error('INVESTIGATION_CANCELLED')); connectSpy.mockClear();
    expect(await tool.handler({ instance_id: 101 }, mkCtx({ signal: preAborted.signal }))).toMatchObject({ success: false, errorCode: 'INVESTIGATION_ABORTED', details: { category: 'aborted', dbType: 'postgresql' } });
    expect(connectSpy).not.toHaveBeenCalled();

    const midAbort = new AbortController();
    querySpy.mockImplementationOnce(async () => ({ rows: [] }) as never).mockImplementationOnce(async () => ({ rows: [] }) as never)
      .mockImplementationOnce(async () => ({ rows: [] }) as never)
      .mockImplementationOnce((async () => { midAbort.abort(new Error('INVESTIGATION_CANCELLED')); throw new Error('query canceled by abort'); }) as never);
    endSpy.mockClear();
    expect(await tool.handler({ instance_id: 101 }, mkCtx({ signal: midAbort.signal }))).toMatchObject({ success: false, errorCode: 'INVESTIGATION_ABORTED', details: { category: 'aborted', dbType: 'postgresql' } });
    expect(endSpy).toHaveBeenCalled();
  });

  it('aligns non-prod loopback policy, stays fail-closed in prod/metadata, and classifies PG failure categories with zero secret leakage', async () => {
    const originalNodeEnv = process.env.NODE_ENV, warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sensSql = `SELECT ssn FROM pg_secret_${randomBytes(4).toString('hex')}`, sensDsn = ['postgres', '://slide_ro:', synthPwd, '@priv-pg.corp:5432/orders'].join('');
    vi.mocked(targetPolicy.authorizeDatabaseTarget).mockRestore();
    const tool = createReadPostgresActivityTool({ profileVersion: 5 });

    try {
      process.env.NODE_ENV = 'test';
      for (const host of ['localhost', '127.0.0.1']) {
        vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue(mkMeta({ host }) as never);
        expect((await tool.handler({ instance_id: 101 }, mkCtx())).success, `non-prod ${host}`).toBe(true);
      }
      for (const [env, host, expectedCode] of [['production', 'localhost', 'DB_TARGET_INVALID_HOST'], ['production', '127.0.0.1', 'DB_TARGET_ADDRESS_DENIED'], ['test', '169.254.169.254', 'DB_TARGET_ADDRESS_DENIED'], ['production', '169.254.169.254', 'DB_TARGET_ADDRESS_DENIED']] as const) {
        process.env.NODE_ENV = env; connectSpy.mockClear();
        vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue(mkMeta({ host }) as never);
        expect(await tool.handler({ instance_id: 101 }, mkCtx()), `${env}:${host}`).toMatchObject({ success: false, errorCode: expectedCode, details: { category: 'target_policy_denied', dbType: 'postgresql', reasonCode: expectedCode } });
        expect(connectSpy).not.toHaveBeenCalled();
      }
      process.env.NODE_ENV = 'test'; vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue(mkMeta() as never);
      const cases: Array<{ phase: 'connect' | 'query'; err: Error; code: string; category: string; reason?: string }> = [
        { phase: 'query', err: Object.assign(new Error(`permission denied for view pg_stat_activity (${sensSql})`), { code: '42501' }), code: 'INVESTIGATION_VIEW_OR_PRIVILEGE_UNAVAILABLE', category: 'view_or_privilege_unavailable', reason: '42501' },
        { phase: 'query', err: new Error(`Query read timeout (${sensDsn})`), code: 'INVESTIGATION_TIMEOUT', category: 'timeout' },
        { phase: 'connect', err: Object.assign(new Error(`connect ECONNREFUSED 10.10.0.5:5432 ${sensDsn}`), { code: 'ECONNREFUSED' }), code: 'INVESTIGATION_NETWORK_UNREACHABLE', category: 'network_unreachable', reason: 'ECONNREFUSED' },
        { phase: 'connect', err: Object.assign(new Error(`password authentication failed for ${sensDsn}`), { code: '28P01' }), code: 'INVESTIGATION_DB_AUTH_FAILED', category: 'db_auth_failed', reason: '28P01' },
        { phase: 'query', err: new Error(`unexpected internal error ${sensDsn} ${sensSql}`), code: 'POSTGRES_INVESTIGATION_UNAVAILABLE', category: 'unknown' },
      ];
      for (const tc of cases) {
        warnSpy.mockClear();
        if (tc.phase === 'connect') connectSpy.mockRejectedValueOnce(tc.err);
        else querySpy.mockImplementationOnce(async () => ({ rows: [] }) as never).mockRejectedValueOnce(tc.err);
        const res = await tool.handler({ instance_id: 101 }, mkCtx());
        expect(res).toMatchObject({ success: false, errorCode: tc.code, details: { category: tc.category, dbType: 'postgresql', ...(tc.reason ? { reasonCode: tc.reason } : {}) } });
        expect(warnSpy).toHaveBeenCalledTimes(1);
        const combined = JSON.stringify({ res, logs: warnSpy.mock.calls });
        for (const s of [synthPwd, sensDsn, sensSql]) expect(combined).not.toContain(s);
      }
    } finally { process.env.NODE_ENV = originalNodeEnv; }
  });
});
