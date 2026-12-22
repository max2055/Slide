import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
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
  createReadPostgresActivityTool,
  readPostgresActivityTool,
  sanitizePostgresApplicationName,
  summarizePostgresLockWaitChains,
  type PostgresLockWaitEdge,
} from './postgres-activity-tool.js';

function makeEdge(
  waitingPid: number,
  blockingPid: number,
  overrides: Partial<PostgresLockWaitEdge> = {},
): PostgresLockWaitEdge {
  return {
    waiting_pid: waitingPid,
    waiting_state: 'active',
    waiting_wait_event_type: 'Lock',
    waiting_wait_event: 'transactionid',
    waiting_xact_age_seconds: 15,
    waiting_query_age_seconds: 14,
    waiting_application_name: 'orders-api',
    blocking_pid: blockingPid,
    blocking_state: 'idle in transaction',
    blocking_wait_event_type: 'Client',
    blocking_wait_event: 'ClientRead',
    blocking_xact_started: '2026-12-22T00:00:00.000Z',
    blocking_xact_age_seconds: 120,
    blocking_query_age_seconds: 95,
    blocking_application_name: 'batch-worker',
    lock_type: 'transactionid',
    lock_mode: 'ShareLock',
    ...overrides,
  };
}

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: 42,
    username: 'ops-engineer',
    roles: ['dba'],
    requestId: 'req-pg-1236',
    principalKind: 'user',
    sessionVersion: 1,
    permissions: ['instance:query', 'instance:view'],
    instanceScopes: { 101: 'read-only' },
    resourceBoundary: {
      instanceIds: [101],
      serverIds: [],
      networkDeviceIds: [],
    },
    ...overrides,
  };
}

function makeContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    sessionId: 'sess-1236',
    investigationId: 'inv-1236',
    actor: makeActor(),
    policyDecision: { allow: true, reasonCode: 'ALLOW' } as ToolExecutionContext['policyDecision'],
    ...overrides,
  };
}

describe('summarizePostgresLockWaitChains (pure order-independent graph analyzer)', () => {
  it('identifies a single-level idle in transaction root blocker with full metadata', () => {
    const edge = makeEdge(201, 101, {
      blocking_state: 'idle in transaction',
      blocking_wait_event_type: 'Client',
      blocking_wait_event: 'ClientRead',
      blocking_xact_age_seconds: 184.5,
      blocking_query_age_seconds: 180.2,
      blocking_application_name: 'checkout-svc',
      lock_type: 'relation',
      lock_mode: 'AccessExclusiveLock',
    });

    const summary = summarizePostgresLockWaitChains([edge], false);
    expect(summary.has_cycle).toBe(false);
    expect(summary.truncated).toBe(false);
    expect(summary.graph_complete).toBe(true);
    expect(summary.uncertainty_note).toBeUndefined();
    expect(summary.edges).toHaveLength(1);
    expect(summary.root_blockers).toEqual([
      {
        pid: 101,
        state: 'idle in transaction',
        wait_event_type: 'Client',
        wait_event: 'ClientRead',
        xact_started: '2026-12-22T00:00:00.000Z',
        xact_age_seconds: 184.5,
        query_age_seconds: 180.2,
        application_name: 'checkout-svc',
        blocked_session_count: 1,
        lock_types: ['relation'],
        lock_modes: ['AccessExclusiveLock'],
      },
    ]);
  });

  it('deduplicates multi-level fan-in edges and counts distinct blocked PIDs without conflating edge counts', () => {
    // 7 waiting PIDs (201..207) forming a 28-edge fan-in DAG onto idle in transaction (aborted) root PID 101, plus duplicates
    const edges: PostgresLockWaitEdge[] = [];
    for (let i = 1; i <= 7; i++) {
      edges.push(makeEdge(200 + i, 101, {
        blocking_state: 'idle in transaction (aborted)',
        blocking_xact_age_seconds: 240 + i * 0.01,
        lock_type: 'transactionid',
        lock_mode: 'ShareLock',
      }));
      for (let j = 1; j < i; j++) {
        edges.push(makeEdge(200 + i, 200 + j, {
          blocking_state: 'active',
          blocking_wait_event_type: 'Lock',
          blocking_wait_event: 'transactionid',
        }));
      }
    }
    // Add duplicate edge with sparser metadata
    edges.push(makeEdge(201, 101, {
      blocking_state: null,
      lock_type: null,
      lock_mode: null,
    }));

    expect(edges).toHaveLength(29);
    const forward = summarizePostgresLockWaitChains(edges, false);
    const reversed = summarizePostgresLockWaitChains([...edges].reverse(), false);

    expect(forward).toEqual(reversed);
    expect(forward.edges).toHaveLength(28);
    expect(forward.has_cycle).toBe(false);
    expect(forward.graph_complete).toBe(true);
    expect(forward.root_blockers).toHaveLength(1);
    expect(forward.root_blockers[0]).toMatchObject({
      pid: 101,
      state: 'idle in transaction (aborted)',
      blocked_session_count: 7,
      xact_age_seconds: 240.07,
      lock_types: ['transactionid'],
      lock_modes: ['ShareLock'],
    });
  });

  it('sorts multiple root blockers by blocked_session_count DESC then numeric PID ASC', () => {
    const edges = [
      makeEdge(501, 100),
      makeEdge(502, 9),
      makeEdge(503, 20),
      makeEdge(504, 20),
    ];
    const summary = summarizePostgresLockWaitChains(edges);
    expect(summary.root_blockers.map(r => [r.pid, r.blocked_session_count])).toEqual([
      [20, 2],
      [9, 1],
      [100, 1],
    ]);
  });

  it('detects pure lock cycles and self-loops deterministically without fabricating a root blocker', () => {
    const twoCycle = [makeEdge(10, 20), makeEdge(20, 10)];
    const twoSummary = summarizePostgresLockWaitChains(twoCycle, false);
    expect(twoSummary.has_cycle).toBe(true);
    expect(twoSummary.root_blockers).toEqual([]);

    const threeCycle = [makeEdge(30, 10), makeEdge(10, 20), makeEdge(20, 30)];
    const threeSummary = summarizePostgresLockWaitChains(threeCycle, false);
    expect(threeSummary.has_cycle).toBe(true);
    expect(threeSummary.root_blockers).toEqual([]);

    const selfLoop = [makeEdge(55, 55)];
    const selfSummary = summarizePostgresLockWaitChains(selfLoop, false);
    expect(selfSummary.has_cycle).toBe(true);
    expect(selfSummary.root_blockers).toEqual([]);
  });

  it('stays invariant under edge permutations for mixed cycle + root graphs and flags truncation uncertainty', () => {
    const e1 = makeEdge(300, 200, { blocking_state: 'active' });
    const e2 = makeEdge(200, 300, { blocking_state: 'active' });
    const e3 = makeEdge(200, 100, { blocking_state: 'idle in transaction', lock_type: 'tuple', lock_mode: 'ExclusiveLock' });

    const permutations = [
      [e1, e2, e3],
      [e3, e2, e1],
      [e2, e3, e1],
      [e1, e3, e2],
    ];
    const baseline = summarizePostgresLockWaitChains(permutations[0]!, false);
    expect(baseline.has_cycle).toBe(true);
    expect(baseline.root_blockers).toHaveLength(1);
    expect(baseline.root_blockers[0]).toMatchObject({
      pid: 100,
      state: 'idle in transaction',
      blocked_session_count: 2,
      lock_types: ['tuple'],
      lock_modes: ['ExclusiveLock'],
    });
    for (const perm of permutations.slice(1)) {
      expect(summarizePostgresLockWaitChains(perm, false)).toEqual(baseline);
    }

    const truncated = summarizePostgresLockWaitChains([e3], true);
    expect(truncated.truncated).toBe(true);
    expect(truncated.graph_complete).toBe(false);
    expect(truncated.uncertainty_note).toBe('WAIT_GRAPH_TRUNCATED_COUNTS_AND_CYCLES_MAY_BE_INCOMPLETE');
  });

  it('returns clean empty graph and filters malformed non-positive PIDs', () => {
    expect(summarizePostgresLockWaitChains([])).toEqual({
      edges: [],
      root_blockers: [],
      has_cycle: false,
      truncated: false,
      graph_complete: true,
    });
    const invalid = [
      makeEdge(0, 101),
      makeEdge(-5, 101),
      makeEdge(201, Number.NaN),
    ];
    expect(summarizePostgresLockWaitChains(invalid)).toEqual({
      edges: [],
      root_blockers: [],
      has_cycle: false,
      truncated: false,
      graph_complete: true,
    });
  });
});

describe('sanitizePostgresApplicationName', () => {
  it('strips control chars, redacts credentials/URLs/tokens, and truncates long values safely', () => {
    const synthA = randomBytes(6).toString('hex');
    const synthB = randomBytes(6).toString('hex');
    const synthC = randomBytes(6).toString('hex');
    const synthD = randomBytes(6).toString('hex');
    const synthJwt = `${randomBytes(8).toString('base64url')}.${randomBytes(8).toString('base64url')}`;
    const synthUrl = ['postgres', '://admin:', synthA, '@10.0.0.8:5432/prod'].join('');
    const synthBearer = ['api ', 'Bear', 'er ', synthJwt].join('');

    expect(sanitizePostgresApplicationName('orders-worker\r\n\t\x00v2')).toBe('orders-worker v2');
    expect(sanitizePostgresApplicationName(synthUrl)).toBe(
      'postgres://[REDACTED]@10.0.0.8:5432/prod',
    );
    const redactedVariants = [
      sanitizePostgresApplicationName(`app clientSecret=${synthB}`),
      sanitizePostgresApplicationName(`svc x-api-key:${synthC}`),
      sanitizePostgresApplicationName(`cli subscription-key=${synthD}`),
      sanitizePostgresApplicationName(synthBearer),
    ];
    for (const [idx, secret] of [synthB, synthC, synthD, synthJwt].entries()) {
      expect(redactedVariants[idx]).not.toContain(secret);
      expect(redactedVariants[idx]).toContain('[REDACTED]');
    }
    const longName = `worker-${'a'.repeat(100)}`;
    const truncated = sanitizePostgresApplicationName(longName);
    expect(truncated).toHaveLength(64);
    expect(truncated?.endsWith('...')).toBe(true);
    expect(sanitizePostgresApplicationName('   \n\t  ')).toBeNull();
    expect(sanitizePostgresApplicationName(null)).toBeNull();
  });

  it('closes adversarial redaction bypasses from PR #1242 review (Bearer/Basic inside KV, quoted spaces, @ in URL password, bare JWT, JSON, percent-encoded/query URLs)', () => {
    const s1 = randomBytes(6).toString('hex');
    const s2 = randomBytes(6).toString('hex');
    const s3 = randomBytes(6).toString('hex');
    const s4 = randomBytes(6).toString('hex');
    const s5 = randomBytes(6).toString('hex');
    const s6 = randomBytes(6).toString('hex');
    const jwtHeader = 'eyJhbGciOiJIUzI1NiJ9';
    const jwtPayload = Buffer.from(`{"sub":"${s1}"}`).toString('base64url');
    const jwtSig = randomBytes(8).toString('base64url');
    const basicB64 = Buffer.from(`user:${s2}`).toString('base64');
    const bearerWord = ['Bear', 'er'].join('');
    const basicWord = ['Bas', 'ic'].join('');

    // 1. Bearer / Basic schemes nested inside KV assignments (must NOT lose scheme before token redaction)
    const kvBearer = sanitizePostgresApplicationName(`app auth=${bearerWord} ${jwtHeader}.${jwtPayload}`);
    expect(kvBearer).toBe('app auth=[REDACTED]');
    expect(kvBearer).not.toContain(jwtHeader);
    expect(kvBearer).not.toContain(jwtPayload);

    const subBearer = sanitizePostgresApplicationName(`svc subscription-key=${bearerWord} ${jwtHeader}.${jwtPayload}`);
    expect(subBearer).toBe('svc subscription-key=[REDACTED]');
    expect(subBearer).not.toContain(jwtPayload);

    const kvBasic = sanitizePostgresApplicationName(`svc x-auth: ${basicWord} ${basicB64}`);
    expect(kvBasic).toBe('svc x-auth: [REDACTED]');
    expect(kvBasic).not.toContain(basicB64);

    // 2. Standalone Basic auth and bare 2-part / 3-part JWTs
    const standaloneBasic = sanitizePostgresApplicationName(`${basicWord} ${basicB64}`);
    expect(standaloneBasic).toBe('[REDACTED]');
    expect(standaloneBasic).not.toContain(basicB64);

    const bareJwt3 = sanitizePostgresApplicationName(`worker ${jwtHeader}.${jwtPayload}.${jwtSig}`);
    expect(bareJwt3).toBe('worker [REDACTED]');
    expect(bareJwt3).not.toContain(jwtPayload);
    expect(bareJwt3).not.toContain(jwtSig);

    const bareJwt2 = sanitizePostgresApplicationName(`worker ${jwtHeader}.${jwtPayload}`);
    expect(bareJwt2).toBe('worker [REDACTED]');
    expect(bareJwt2).not.toContain(jwtPayload);

    // 3. Quoted values with spaces (closed & unterminated)
    const quotedDouble = sanitizePostgresApplicationName(`app key="my ${s3} val"`);
    expect(quotedDouble).toBe('app key="[REDACTED]"');
    expect(quotedDouble).not.toContain(s3);
    expect(quotedDouble).not.toContain('val');

    const quotedSingle = sanitizePostgresApplicationName(`app key='my ${s3} val'`);
    expect(quotedSingle).toBe("app key='[REDACTED]'");
    expect(quotedSingle).not.toContain(s3);

    const quotedUnterminated = sanitizePostgresApplicationName(`app key="my ${s3} val`);
    expect(quotedUnterminated).toBe('app key="[REDACTED]"');
    expect(quotedUnterminated).not.toContain(s3);

    // 4. JSON (full & embedded/truncated) with subscription-key and auth
    const jsonSub = sanitizePostgresApplicationName(JSON.stringify({ 'subscription-key': s4, app: 'db' }));
    expect(jsonSub).toBe('{"subscription-key":"[REDACTED]","app":"db"}');
    expect(jsonSub).not.toContain(s4);

    const jsonAuth = sanitizePostgresApplicationName(JSON.stringify({ auth: s5, app: 'orders' }));
    expect(jsonAuth).toBe('{"auth":"[REDACTED]","app":"orders"}');
    expect(jsonAuth).not.toContain(s5);

    const jsonEmbedded = sanitizePostgresApplicationName(`svc {"subscription-key":"${s4}","auth":"${s5}"}`);
    expect(jsonEmbedded).not.toContain(s4);
    expect(jsonEmbedded).not.toContain(s5);
    expect(jsonEmbedded).toContain('"subscription-key":"[REDACTED]"');

    // 5. URL password containing `@` (greedy userinfo must not leak suffix after first `@`)
    const atInPassUrl = ['postgres', '://admin:p@', s6, '@10.0.0.8:5432/prod'].join('');
    const cleanAtUrl = sanitizePostgresApplicationName(atInPassUrl);
    expect(cleanAtUrl).toBe('postgres://[REDACTED]@10.0.0.8:5432/prod');
    expect(cleanAtUrl).not.toContain(s6);

    // 6. URL query strings (percent-encoded `=` and arbitrary query params / fragments)
    const pctUrl = `https://h/cb?clientSecret%3D${s4}&sig=${s5}#frag=${s6}`;
    const cleanPctUrl = sanitizePostgresApplicationName(pctUrl);
    expect(cleanPctUrl).toBe('https://h/cb');
    expect(cleanPctUrl).not.toContain(s4);
    expect(cleanPctUrl).not.toContain(s5);
    expect(cleanPctUrl).not.toContain(s6);

    // 7. Bare percent-encoded secret assignment outside URL
    const barePct = sanitizePostgresApplicationName(`worker clientSecret%3D${s4}`);
    expect(barePct).toBe('worker clientSecret%3D[REDACTED]');
    expect(barePct).not.toContain(s4);

    // 8. Benign key_count metadata preserved
    expect(sanitizePostgresApplicationName('orders-worker key_count=5')).toBe('orders-worker key_count=5');
  });
});

describe('createReadPostgresActivityTool execution, compatibility, and security boundaries', () => {
  let connectSpy: ReturnType<typeof vi.spyOn>;
  let querySpy: ReturnType<typeof vi.spyOn>;
  let endSpy: ReturnType<typeof vi.spyOn>;
  let issuedQueries: string[];
  let synthPass: string;
  let synthBlockerSecret: string;
  let synthWaiterToken: string;
  let synthClientSecret: string;

  beforeEach(() => {
    issuedQueries = [];
    synthPass = randomBytes(8).toString('hex');
    synthBlockerSecret = randomBytes(8).toString('hex');
    synthWaiterToken = randomBytes(8).toString('hex');
    synthClientSecret = randomBytes(8).toString('hex');
    vi.spyOn(hertzBeatRuntime, 'isCachedDbEnabled').mockReturnValue(true);
    vi.spyOn(hertzBeatRuntime, 'resolve').mockResolvedValue({ mode: 'db' } as never);
    vi.spyOn(databaseService, 'isOnDemandMode').mockReturnValue(false);
    vi.spyOn(databaseSnapshots, 'databaseMonitoringApp').mockResolvedValue('postgresql');
    vi.spyOn(actorContextService, 'revalidateActor').mockImplementation(async (actor) => actor);
    vi.spyOn(instanceAccessLifecycle, 'track').mockImplementation(async (_id, fn) => fn());
    vi.spyOn(instanceAccessLifecycle, 'assertAvailable').mockResolvedValue(undefined);
    vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
      id: 101,
      db_type: 'postgresql',
      host: '10.10.0.5',
      port: 5432,
      database_name: 'orders',
      username: 'slide_ro',
    } as never);
    vi.spyOn(instanceDatabaseService, 'getInstancePassword').mockResolvedValue(synthPass);
    vi.spyOn(targetPolicy, 'authorizeDatabaseTarget').mockResolvedValue({
      address: '10.10.0.5',
      port: 5432,
    } as never);

    connectSpy = vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined as never);
    endSpy = vi.spyOn(Client.prototype, 'end').mockResolvedValue(undefined as never);
    querySpy = vi.spyOn(Client.prototype, 'query').mockImplementation((async (sql: unknown) => {
      const text = String(sql);
      issuedQueries.push(text);
      if (text === 'BEGIN READ ONLY' || text.startsWith('SAVEPOINT ') || text.startsWith('RELEASE SAVEPOINT ') || text.startsWith('ROLLBACK TO SAVEPOINT ')) {
        return { rows: [] };
      }
      if (text.includes('pg_blocking_pids')) {
        return {
          rows: [
            {
              waiting_pid: 202,
              waiting_state: 'active',
              waiting_wait_event_type: 'Lock',
              waiting_wait_event: 'transactionid',
              waiting_xact_age_seconds: 12.5,
              waiting_query_age_seconds: 12.1,
              waiting_application_name: `orders-api token=${synthWaiterToken}`,
              blocking_pid: 201,
              blocking_state: 'active',
              blocking_wait_event_type: 'Lock',
              blocking_wait_event: 'relation',
              blocking_xact_started: new Date('2026-12-22T00:01:00.000Z'),
              blocking_xact_age_seconds: 25.0,
              blocking_query_age_seconds: 24.0,
              blocking_application_name: 'orders-api',
              lock_type: 'transactionid',
              lock_mode: 'ShareLock',
              query: 'UPDATE orders SET status = $1 -- MUST NEVER LEAK',
              extra_secret_field: synthPass,
            },
            {
              waiting_pid: 201,
              waiting_state: 'active',
              waiting_wait_event_type: 'Lock',
              waiting_wait_event: 'relation',
              waiting_xact_age_seconds: 25.0,
              waiting_query_age_seconds: 24.0,
              waiting_application_name: 'orders-api',
              blocking_pid: 101,
              blocking_state: 'idle in transaction',
              blocking_wait_event_type: 'Client',
              blocking_wait_event: 'ClientRead',
              blocking_xact_started: new Date('2026-12-22T00:00:00.000Z'),
              blocking_xact_age_seconds: 98.4,
              blocking_query_age_seconds: 96.0,
              blocking_application_name: ['postgres', '://dba:', synthBlockerSecret, '@10.10.0.5/orders'].join(''),
              lock_type: 'relation',
              lock_mode: 'AccessExclusiveLock',
              query: 'SELECT * FROM secret_table',
            },
          ],
        };
      }
      if (text.includes('GROUP BY COALESCE(state')) {
        return {
          rows: [
            { state: 'active', wait_event_type: 'Lock', session_count: '2', max_state_age_seconds: 25, max_xact_age_seconds: 25 },
            { state: 'idle in transaction', wait_event_type: 'Client', session_count: 1, max_state_age_seconds: 96, max_xact_age_seconds: 98.4 },
            { state: 'idle', wait_event_type: 'Client', session_count: 10, max_state_age_seconds: 300, max_xact_age_seconds: null },
          ],
        };
      }
      return {
        rows: [
          {
            pid: 201,
            database_name: 'orders',
            state: 'active',
            wait_event_type: 'Lock',
            wait_event: 'relation',
            duration_seconds: 24.0,
            xact_age_seconds: 25.0,
            application_name: `orders-api clientSecret=${synthClientSecret}`,
            query: 'ALTER TABLE orders ADD COLUMN secret text',
            usename: 'postgres',
          },
        ],
      };
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps strict v3 compatibility on default readPostgresActivityTool without extended queries', async () => {
    const res = await readPostgresActivityTool.handler({ instance_id: 101 }, makeContext());
    expect(res.success).toBe(true);
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(issuedQueries).toHaveLength(2);
    expect(issuedQueries[0]).toBe('BEGIN READ ONLY');
    expect(issuedQueries[1]).not.toMatch(/\bquery\b(?!_start)/i);
    expect(issuedQueries.some(q => q.includes('pg_blocking_pids'))).toBe(false);
    expect(res.data).toMatchObject({
      instanceId: 101,
      source: 'database_direct',
      truncated: false,
      rows: [
        {
          pid: 201,
          database_name: 'orders',
          state: 'active',
          wait_event_type: 'Lock',
          wait_event: 'relation',
          duration_seconds: 24,
        },
      ],
    });
    expect(res.data).not.toHaveProperty('session_states');
    expect(res.data).not.toHaveProperty('lock_wait_chains');
    expect(JSON.stringify(res)).not.toContain('ALTER TABLE');
    expect(JSON.stringify(res)).not.toContain('usename');
  });

  it('v5 extended tool captures session_states, pg_blocking_pids chains, idle in transaction root blocker, and zero SQL/secret leakage', async () => {
    const tool = createReadPostgresActivityTool({ profileVersion: 5 });
    expect(tool.readOnly).toBe(true);
    expect(tool.description).toContain('pg_blocking_pids');
    expect(tool.description).toContain('idle in transaction');

    const res = await tool.handler({ instance_id: 101 }, makeContext());
    expect(res.success).toBe(true);
    expect(issuedQueries[0]).toBe('BEGIN READ ONLY');
    expect(issuedQueries.some(q => q.includes('SAVEPOINT sp_session_states'))).toBe(true);
    expect(issuedQueries.some(q => q.includes('SAVEPOINT sp_lock_wait_chains'))).toBe(true);
    expect(issuedQueries.some(q => q.includes('pg_catalog.pg_blocking_pids(w.pid)'))).toBe(true);
    // Verify none of the SQL queries select raw SQL `query` column
    for (const sql of issuedQueries) {
      expect(sql).not.toMatch(/(?:^|[\s.,(])query(?:\s|,|$)/i);
    }

    const data = res.data as any;
    expect(data.instanceId).toBe(101);
    expect(data.source).toBe('database_direct');
    expect(data.truncated).toBe(false);
    expect(data.degraded_sections).toBeUndefined();
    expect(data.rows[0]).toEqual({
      pid: 201,
      database_name: 'orders',
      state: 'active',
      wait_event_type: 'Lock',
      wait_event: 'relation',
      duration_seconds: 24,
      xact_age_seconds: 25,
      application_name: 'orders-api clientSecret=[REDACTED]',
    });
    expect(data.session_states).toEqual([
      { state: 'active', wait_event_type: 'Lock', session_count: 2, max_state_age_seconds: 25, max_xact_age_seconds: 25 },
      { state: 'idle in transaction', wait_event_type: 'Client', session_count: 1, max_state_age_seconds: 96, max_xact_age_seconds: 98.4 },
      { state: 'idle', wait_event_type: 'Client', session_count: 10, max_state_age_seconds: 300, max_xact_age_seconds: null },
    ]);
    expect(data.lock_wait_chains.has_cycle).toBe(false);
    expect(data.lock_wait_chains.graph_complete).toBe(true);
    expect(data.lock_wait_chains.edges).toHaveLength(2);
    expect(data.lock_wait_chains.root_blockers).toEqual([
      {
        pid: 101,
        state: 'idle in transaction',
        wait_event_type: 'Client',
        wait_event: 'ClientRead',
        xact_started: '2026-12-22T00:00:00.000Z',
        xact_age_seconds: 98.4,
        query_age_seconds: 96,
        application_name: 'postgres://[REDACTED]@10.10.0.5/orders',
        blocked_session_count: 2,
        lock_types: ['relation'],
        lock_modes: ['AccessExclusiveLock'],
      },
    ]);

    const serialized = JSON.stringify(res);
    expect(serialized).not.toMatch(/MUST NEVER LEAK|secret_table|ALTER TABLE/);
    expect(serialized).not.toContain(synthPass);
    expect(serialized).not.toContain(synthBlockerSecret);
    expect(serialized).not.toContain(synthWaiterToken);
    expect(serialized).not.toContain(synthClientSecret);
  });

  it('marks lock_wait_chains truncated and graph_complete=false when edge rows exceed LOCK_EDGE_LIMIT (64)', async () => {
    querySpy.mockImplementation((async (sql: unknown) => {
      const text = String(sql);
      if (text === 'BEGIN READ ONLY' || text.startsWith('SAVEPOINT ') || text.startsWith('RELEASE SAVEPOINT ')) {
        return { rows: [] };
      }
      if (text.includes('pg_blocking_pids')) {
        return {
          rows: Array.from({ length: 65 }, (_, idx) => ({
            waiting_pid: 1000 + idx,
            waiting_state: 'active',
            waiting_wait_event_type: 'Lock',
            waiting_wait_event: 'transactionid',
            waiting_xact_age_seconds: 10,
            waiting_query_age_seconds: 10,
            waiting_application_name: 'worker',
            blocking_pid: 101,
            blocking_state: 'idle in transaction',
            blocking_wait_event_type: 'Client',
            blocking_wait_event: 'ClientRead',
            blocking_xact_started: '2026-12-22T00:00:00.000Z',
            blocking_xact_age_seconds: 60,
            blocking_query_age_seconds: 55,
            blocking_application_name: 'holder',
            lock_type: 'transactionid',
            lock_mode: 'ShareLock',
          })),
        };
      }
      if (text.includes('GROUP BY COALESCE(state')) return { rows: [] };
      return { rows: [] };
    }) as never);

    const tool = createReadPostgresActivityTool({ profileVersion: 5 });
    const res = await tool.handler({ instance_id: 101 }, makeContext());
    expect(res.success).toBe(true);
    const data = res.data as any;
    expect(data.truncated).toBe(true);
    expect(data.lock_wait_chains.edges).toHaveLength(64);
    expect(data.lock_wait_chains.truncated).toBe(true);
    expect(data.lock_wait_chains.graph_complete).toBe(false);
    expect(data.lock_wait_chains.uncertainty_note).toBe('WAIT_GRAPH_TRUNCATED_COUNTS_AND_CYCLES_MAY_BE_INCOMPLETE');
  });

  it('isolates session_states failure via SAVEPOINT so lock_wait_chains still succeeds with sanitized error code', async () => {
    querySpy.mockImplementation((async (sql: unknown) => {
      const text = String(sql);
      issuedQueries.push(text);
      if (text === 'BEGIN READ ONLY' || text.startsWith('SAVEPOINT ') || text.startsWith('RELEASE SAVEPOINT ') || text.startsWith('ROLLBACK TO SAVEPOINT ')) {
        return { rows: [] };
      }
      if (text.includes('GROUP BY COALESCE(state')) {
        const err = Object.assign(new Error('permission denied: password=do-not-leak'), { code: '42501' });
        throw err;
      }
      if (text.includes('pg_blocking_pids')) {
        return {
          rows: [
            {
              waiting_pid: 201,
              waiting_state: 'active',
              waiting_wait_event_type: 'Lock',
              waiting_wait_event: 'tuple',
              waiting_xact_age_seconds: 5,
              waiting_query_age_seconds: 5,
              waiting_application_name: 'app',
              blocking_pid: 101,
              blocking_state: 'idle in transaction',
              blocking_wait_event_type: 'Client',
              blocking_wait_event: 'ClientRead',
              blocking_xact_started: '2026-12-22T00:00:00.000Z',
              blocking_xact_age_seconds: 50,
              blocking_query_age_seconds: 48,
              blocking_application_name: 'holder',
              lock_type: 'tuple',
              lock_mode: 'ExclusiveLock',
            },
          ],
        };
      }
      return { rows: [] };
    }) as never);

    const tool = createReadPostgresActivityTool({ profileVersion: 5 });
    const res = await tool.handler({ instance_id: 101 }, makeContext());
    expect(res.success).toBe(true);
    expect(issuedQueries).toContain('ROLLBACK TO SAVEPOINT sp_session_states');
    const data = res.data as any;
    expect(data.degraded_sections).toEqual([{ section: 'session_states', reason: '42501' }]);
    expect(data.lock_wait_chains.root_blockers).toHaveLength(1);
    expect(JSON.stringify(res)).not.toContain('do-not-leak');
  });

  it('sets lock_wait_chains=null when pg_blocking_pids query fails and never fakes empty lock graph', async () => {
    querySpy.mockImplementation((async (sql: unknown) => {
      const text = String(sql);
      if (text === 'BEGIN READ ONLY' || text.startsWith('SAVEPOINT ') || text.startsWith('RELEASE SAVEPOINT ') || text.startsWith('ROLLBACK TO SAVEPOINT ')) {
        return { rows: [] };
      }
      if (text.includes('pg_blocking_pids')) {
        throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      }
      return { rows: [] };
    }) as never);

    const tool = createReadPostgresActivityTool({ profileVersion: 5 });
    const res = await tool.handler({ instance_id: 101 }, makeContext());
    expect(res.success).toBe(true);
    const data = res.data as any;
    expect(data.lock_wait_chains).toBeNull();
    expect(data.degraded_sections).toEqual([{ section: 'lock_wait_chains', reason: '57014' }]);
  });

  it('allows on-demand mode for v5 while keeping v3 gated on HertzBeat/synced PG', async () => {
    vi.spyOn(hertzBeatRuntime, 'isCachedDbEnabled').mockReturnValue(false);
    vi.spyOn(hertzBeatRuntime, 'resolve').mockResolvedValue(null as never);
    vi.spyOn(databaseSnapshots, 'databaseMonitoringApp').mockResolvedValue(undefined);
    vi.spyOn(databaseService, 'isOnDemandMode').mockReturnValue(true);

    const v3Res = await createReadPostgresActivityTool({ profileVersion: 3 }).handler({ instance_id: 101 }, makeContext());
    expect(v3Res).toMatchObject({ success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' });

    const v5Res = await createReadPostgresActivityTool({ profileVersion: 5 }).handler({ instance_id: 101 }, makeContext());
    expect(v5Res.success).toBe(true);
  });

  it('fails closed on unauthorized actors, service principals, out-of-boundary IDs, invalid inputs, and TOCTOU changes', async () => {
    const tool = createReadPostgresActivityTool({ profileVersion: 5 });

    // Service principal denied
    expect(await tool.handler({ instance_id: 101 }, makeContext({ actor: makeActor({ principalKind: 'service' }) })))
      .toMatchObject({ success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' });

    // Missing session/investigation/policy allow
    expect(await tool.handler({ instance_id: 101 }, makeContext({ sessionId: '' })))
      .toMatchObject({ success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' });
    expect(await tool.handler({ instance_id: 101 }, makeContext({ investigationId: undefined })))
      .toMatchObject({ success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' });
    expect(await tool.handler({ instance_id: 101 }, makeContext({ policyDecision: { allow: false } as never })))
      .toMatchObject({ success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' });

    // Out-of-boundary instance ID or missing resourceBoundary
    expect(await tool.handler({ instance_id: 202 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' });
    expect(await tool.handler({ instance_id: 101 }, makeContext({ actor: makeActor({ resourceBoundary: undefined }) })))
      .toMatchObject({ success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' });

    // Missing instance:query permission or read-only instance scope
    expect(await tool.handler({ instance_id: 101 }, makeContext({ actor: makeActor({ permissions: ['instance:view'] }) })))
      .toMatchObject({ success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' });
    expect(await tool.handler({ instance_id: 101 }, makeContext({ actor: makeActor({ instanceScopes: {} }) })))
      .toMatchObject({ success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' });

    // Invalid instance_id inputs
    for (const badId of [0, -1, 1.5, '101', null, Number.NaN]) {
      expect(await tool.handler({ instance_id: badId }, makeContext()))
        .toMatchObject({ success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' });
    }
    expect(connectSpy).not.toHaveBeenCalled();

    // Non-postgresql instance denied
    vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValueOnce({
      id: 101, db_type: 'mysql', host: '10.10.0.5', port: 3306, database_name: 'orders', username: 'u',
    } as never);
    expect(await tool.handler({ instance_id: 101 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' });

    // Metadata TOCTOU drift between 1st and 2nd lookup denied before connecting
    vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata')
      .mockResolvedValueOnce({ id: 101, db_type: 'postgresql', host: '10.10.0.5', port: 5432, database_name: 'orders', username: 'slide_ro' } as never)
      .mockResolvedValueOnce({ id: 101, db_type: 'postgresql', host: '10.10.0.99', port: 5432, database_name: 'orders', username: 'slide_ro' } as never);
    expect(await tool.handler({ instance_id: 101 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' });
    expect(connectSpy).not.toHaveBeenCalled();

    // Missing credential returns explicit sanitized code
    vi.spyOn(instanceDatabaseService, 'getInstancePassword').mockResolvedValueOnce(null as never);
    expect(await tool.handler({ instance_id: 101 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE' });

    // Live permission revocation after queries denies returning data
    const actor = makeActor();
    vi.spyOn(actorContextService, 'revalidateActor')
      .mockResolvedValueOnce(actor)
      .mockResolvedValueOnce(actor)
      .mockResolvedValueOnce({ ...actor, permissions: [] });
    expect(await tool.handler({ instance_id: 101 }, makeContext({ actor })))
      .toMatchObject({ success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN' });

    // Driver auth failure returns sanitized DB auth error code without leaking connection string/password
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const rawConnErr = ['authentication failed for postgres', '://slide_ro:', synthPass, '@10.10.0.5:5432/orders'].join('');
    connectSpy.mockRejectedValueOnce(new Error(rawConnErr));
    const failed = await tool.handler({ instance_id: 101 }, makeContext());
    expect(failed).toMatchObject({
      success: false,
      errorCode: 'INVESTIGATION_DB_AUTH_FAILED',
      details: { category: 'db_auth_failed', dbType: 'postgresql' },
    });
    expect(JSON.stringify(failed)).not.toContain(synthPass);
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(synthPass);

    // Pre-aborted signal fails closed without connecting
    const preAborted = new AbortController();
    preAborted.abort(new Error('INVESTIGATION_CANCELLED'));
    connectSpy.mockClear();
    expect(await tool.handler({ instance_id: 101 }, makeContext({ signal: preAborted.signal })))
      .toMatchObject({ success: false, errorCode: 'INVESTIGATION_ABORTED', details: { category: 'aborted', dbType: 'postgresql' } });
    expect(connectSpy).not.toHaveBeenCalled();

    // Abort triggered during optional session_states query escalates to INVESTIGATION_ABORTED (never partial success)
    const midAbort = new AbortController();
    querySpy.mockImplementationOnce(async () => ({ rows: [] }) as never) // BEGIN READ ONLY
      .mockImplementationOnce(async () => ({ rows: [] }) as never) // active rows
      .mockImplementationOnce(async () => ({ rows: [] }) as never) // SAVEPOINT sp_session_states
      .mockImplementationOnce((async () => {
        midAbort.abort(new Error('INVESTIGATION_CANCELLED'));
        throw new Error('query canceled by abort');
      }) as never);
    endSpy.mockClear();
    expect(await tool.handler({ instance_id: 101 }, makeContext({ signal: midAbort.signal })))
      .toMatchObject({ success: false, errorCode: 'INVESTIGATION_ABORTED', details: { category: 'aborted', dbType: 'postgresql' } });
    expect(endSpy).toHaveBeenCalled();
  });

  it('aligns non-prod loopback policy, stays fail-closed in prod/metadata, and classifies PG failure categories with zero secret leakage', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const secretSql = `SELECT ssn FROM pg_secret_${randomBytes(4).toString('hex')}`;
    const secretDsn = ['postgres', '://slide_ro:', synthPass, '@priv-pg.corp:5432/orders'].join('');
    // Restore real authorizeDatabaseTarget so dev/prod loopback & metadata rules run end-to-end
    vi.mocked(targetPolicy.authorizeDatabaseTarget).mockRestore();
    const tool = createReadPostgresActivityTool({ profileVersion: 5 });

    try {
      // Non-production allows localhost and 127.0.0.1
      process.env.NODE_ENV = 'test';
      for (const host of ['localhost', '127.0.0.1']) {
        vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
          id: 101, db_type: 'postgresql', host, port: 5432, database_name: 'orders', username: 'slide_ro',
        } as never);
        const res = await tool.handler({ instance_id: 101 }, makeContext());
        expect(res.success, `non-prod ${host}`).toBe(true);
      }

      // Production strictly denies localhost & 127.0.0.1; metadata 169.254.169.254 denied in both envs
      for (const [env, host, expectedCode] of [
        ['production', 'localhost', 'DB_TARGET_INVALID_HOST'],
        ['production', '127.0.0.1', 'DB_TARGET_ADDRESS_DENIED'],
        ['test', '169.254.169.254', 'DB_TARGET_ADDRESS_DENIED'],
        ['production', '169.254.169.254', 'DB_TARGET_ADDRESS_DENIED'],
      ] as const) {
        process.env.NODE_ENV = env;
        connectSpy.mockClear();
        vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
          id: 101, db_type: 'postgresql', host, port: 5432, database_name: 'orders', username: 'slide_ro',
        } as never);
        const deniedRes = await tool.handler({ instance_id: 101 }, makeContext());
        expect(deniedRes, `${env}:${host}`).toMatchObject({
          success: false,
          errorCode: expectedCode,
          details: { category: 'target_policy_denied', dbType: 'postgresql', reasonCode: expectedCode },
        });
        expect(connectSpy).not.toHaveBeenCalled();
      }

      // Failure categories on routable target with injected secrets in error messages
      process.env.NODE_ENV = 'test';
      vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
        id: 101, db_type: 'postgresql', host: '10.10.0.5', port: 5432, database_name: 'orders', username: 'slide_ro',
      } as never);

      const cases: Array<{
        phase: 'connect' | 'query';
        err: Error;
        code: string;
        category: string;
        reason?: string;
      }> = [
        {
          phase: 'query',
          err: Object.assign(new Error(`permission denied for view pg_stat_activity (${secretSql})`), { code: '42501' }),
          code: 'INVESTIGATION_VIEW_OR_PRIVILEGE_UNAVAILABLE',
          category: 'view_or_privilege_unavailable',
          reason: '42501',
        },
        {
          phase: 'query',
          err: new Error(`Query read timeout (${secretDsn})`),
          code: 'INVESTIGATION_TIMEOUT',
          category: 'timeout',
        },
        {
          phase: 'connect',
          err: Object.assign(new Error(`connect ECONNREFUSED 10.10.0.5:5432 ${secretDsn}`), { code: 'ECONNREFUSED' }),
          code: 'INVESTIGATION_NETWORK_UNREACHABLE',
          category: 'network_unreachable',
          reason: 'ECONNREFUSED',
        },
        {
          phase: 'connect',
          err: Object.assign(new Error(`password authentication failed for ${secretDsn}`), { code: '28P01' }),
          code: 'INVESTIGATION_DB_AUTH_FAILED',
          category: 'db_auth_failed',
          reason: '28P01',
        },
        {
          phase: 'query',
          err: new Error(`unexpected internal error ${secretDsn} ${secretSql}`),
          code: 'POSTGRES_INVESTIGATION_UNAVAILABLE',
          category: 'unknown',
        },
      ];

      for (const tc of cases) {
        warnSpy.mockClear();
        if (tc.phase === 'connect') {
          connectSpy.mockRejectedValueOnce(tc.err);
        } else {
          querySpy.mockImplementationOnce(async () => ({ rows: [] }) as never).mockRejectedValueOnce(tc.err);
        }
        const res = await tool.handler({ instance_id: 101 }, makeContext());
        expect(res).toMatchObject({
          success: false,
          errorCode: tc.code,
          details: {
            category: tc.category,
            dbType: 'postgresql',
            ...(tc.reason ? { reasonCode: tc.reason } : {}),
          },
        });
        expect(warnSpy).toHaveBeenCalledTimes(1);
        const combined = JSON.stringify({ res, logs: warnSpy.mock.calls });
        expect(combined).not.toContain(synthPass);
        expect(combined).not.toContain(secretDsn);
        expect(combined).not.toContain(secretSql);
      }
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });
});
