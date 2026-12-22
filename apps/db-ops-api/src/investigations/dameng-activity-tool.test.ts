import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import { actorContextService } from '../auth/actor-context.js';
import { databaseService } from '../database-service.js';
import { instanceDatabaseService } from '../instance-database-service.js';
import { selectHertzBeatInvestigationProfileVersion } from '../monitoring/hertzbeat/events-investigations.js';
import { hertzBeatRuntime } from '../monitoring/hertzbeat/runtime.js';
import { instanceAccessLifecycle } from '../resources/instance-access-lifecycle.js';
import * as targetPolicy from '../security/database-target-policy.js';
import type { ToolExecutionContext } from '../tools/types.js';
import {
  buildDamengInvestigationConnectString,
  createReadDamengActivityTool,
  isDamengTrxWaiting,
  mapDamengIsolationLevel,
  sanitizeDamengMetadata,
  summarizeDamengLockWaitChains,
  type DamengConnectionLike,
  type DamengDriverLike,
  type DamengLockWaitEdge,
} from './dameng-activity-tool.js';

function makeEdge(
  waitingTrx: string,
  blockingTrx: string,
  overrides: Partial<DamengLockWaitEdge> = {},
): DamengLockWaitEdge {
  return {
    waiting_trx_id: waitingTrx,
    waiting_session_id: `sess_${waitingTrx}`,
    waiting_state: 'active',
    waiting_schema: 'FINANCE',
    waiting_app_name: 'orders-worker',
    wait_time_ms: 14_500,
    blocking_trx_id: blockingTrx,
    blocking_session_id: `sess_${blockingTrx}`,
    blocking_state: 'idle',
    blocking_schema: 'FINANCE',
    blocking_app_name: 'settlement-batch',
    blocking_trx_status: 'ACTIVE',
    blocking_session_age_seconds: 180,
    lock_type: 'TID',
    lock_mode: 'X',
    ...overrides,
  };
}

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: 52,
    username: 'dm-ops',
    roles: ['dba'],
    requestId: 'req-dm-1247',
    principalKind: 'user',
    sessionVersion: 1,
    permissions: ['instance:query', 'instance:view'],
    instanceScopes: { 301: 'read-only' },
    resourceBoundary: {
      instanceIds: [301],
      serverIds: [],
      networkDeviceIds: [],
    },
    ...overrides,
  };
}

function makeContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    sessionId: 'sess-1247',
    investigationId: 'inv-1247',
    actor: makeActor(),
    policyDecision: { allow: true, reasonCode: 'ALLOW' } as ToolExecutionContext['policyDecision'],
    ...overrides,
  };
}

describe('buildDamengInvestigationConnectString', () => {
  it('builds IPv4, unbracketed IPv6 (dmdb lastIndexOf semantics), and hostname connectStrings safely', () => {
    expect(buildDamengInvestigationConnectString('10.30.0.12', 5236)).toBe('10.30.0.12:5236');
    expect(buildDamengInvestigationConnectString('fd00::52', 5236)).toBe('fd00::52:5236');
    expect(buildDamengInvestigationConnectString('dm-primary.internal', 5236)).toBe('dm-primary.internal:5236');
  });

  it.each([
    ['', 5236],
    ['..', 5236],
    ['-bad.host', 5236],
    ['10.0.0.1:5236?loginEncrypt=false', 5236],
    ['10.0.0.1;evil', 5236],
    ['10.0.0.1/extra', 5236],
    ['10.0.0.1', 0],
    ['10.0.0.1', 70_000],
  ] as const)('rejects malformed host %s or port %d', (host, port) => {
    expect(() => buildDamengInvestigationConnectString(host, port)).toThrow('DAMENG_TARGET_INVALID');
  });
});

describe('mapDamengIsolationLevel & isDamengTrxWaiting', () => {
  it('maps DM8 integer ISOLATION codes and recognizes LOCK WAIT statuses and hex WAITING pointers (review #1247)', () => {
    expect(mapDamengIsolationLevel(0)).toBe('READ UNCOMMITTED');
    expect(mapDamengIsolationLevel(1)).toBe('READ COMMITTED');
    expect(mapDamengIsolationLevel('2')).toBe('REPEATABLE READ');
    expect(mapDamengIsolationLevel(3)).toBe('SERIALIZABLE');
    expect(mapDamengIsolationLevel('READ COMMITTED')).toBe('READ COMMITTED');
    expect(mapDamengIsolationLevel(null)).toBeNull();

    expect(isDamengTrxWaiting(null, 'LOCK WAIT')).toBe(true);
    expect(isDamengTrxWaiting(null, 'LOCK_WAIT')).toBe(true);
    expect(isDamengTrxWaiting('0x7f1a2c3d', 'ACTIVE')).toBe(true);
    expect(isDamengTrxWaiting('7F1A2C3D', 'ACTIVE')).toBe(true);
    expect(isDamengTrxWaiting('0x00000000', 'ACTIVE')).toBe(false);
    expect(isDamengTrxWaiting('0', 'ACTIVE')).toBe(false);
    expect(isDamengTrxWaiting(null, 'ACTIVE')).toBe(false);
  });
});

describe('sanitizeDamengMetadata', () => {
  it('redacts adversarial Dameng/JDBC/KV/JSON/header credentials without breaking normal APPNAME values', () => {
    const secret = `dm_${randomBytes(6).toString('hex')}`;
    const samples = [
      ['dm:', secret, '@10.30.0.12:5236'].join(''),
      ['jdbc:dm://10.30.0.12:5236?user=SYSDBA&pass', 'word=', secret].join(''),
      ['https://', 'ops', ':', secret, '@dm.internal/health?token=', secret].join(''),
      ['Bearer ', secret].join(''),
      ['Basic ', Buffer.from(['ops', ':', secret].join('')).toString('base64')].join(''),
      ['DSN=dm8;Pass', 'word=', secret, ';User=app'].join(''),
      ['{\\"app\\":\\"settlement\\",\\"client', 'Secret\\":\\"', secret, '\\"}'].join(''),
      ['worker a=1%26pass', 'word%3D', secret].join(''),
    ];
    for (const sample of samples) {
      const cleaned = sanitizeDamengMetadata(sample, 160);
      expect(cleaned, sample).not.toContain(secret);
    }
    expect(sanitizeDamengMetadata('disql', 64)).toBe('disql');
    expect(sanitizeDamengMetadata('DM Management Tool', 64)).toBe('DM Management Tool');
    expect(sanitizeDamengMetadata('  \x00\x1f ', 64)).toBeNull();
  });
});

describe('summarizeDamengLockWaitChains', () => {
  it('traces multi-level fan-in chains onto an IDLE root blocker independent of edge order and deduplicates edges', () => {
    const edges: DamengLockWaitEdge[] = [
      makeEdge('9003', '9002', {
        blocking_state: 'active',
        lock_type: 'TID',
        lock_mode: 'X',
      }),
      makeEdge('9002', '9001', {
        blocking_state: 'idle',
        blocking_session_age_seconds: 260,
        lock_type: 'TAB',
        lock_mode: 'IX',
      }),
      makeEdge('9004', '9001', {
        blocking_state: 'idle',
        blocking_session_age_seconds: 240,
        lock_type: 'TID',
        lock_mode: 'X',
      }),
      // Duplicate edge with sparser metadata
      makeEdge('9002', '9001', {
        blocking_state: null,
        lock_type: null,
        lock_mode: null,
      }),
    ];

    const forward = summarizeDamengLockWaitChains(edges, false);
    const reversed = summarizeDamengLockWaitChains([...edges].reverse(), false);
    expect(forward).toEqual(reversed);
    expect(forward.has_cycle).toBe(false);
    expect(forward.graph_complete).toBe(true);
    expect(forward.truncated).toBe(false);
    expect(forward.edges).toHaveLength(3);
    expect(forward.root_blockers).toHaveLength(1);
    expect(forward.root_blockers[0]).toMatchObject({
      trx_id: '9001',
      session_id: 'sess_9001',
      state: 'idle',
      session_age_seconds: 260,
      blocked_session_count: 3,
      lock_types: ['TAB', 'TID'],
      lock_modes: ['IX', 'X'],
    });
  });

  it('detects 2-cycles and 3-cycles and preserves truncation uncertainty', () => {
    const twoCycle = summarizeDamengLockWaitChains([
      makeEdge('101', '202'),
      makeEdge('202', '101'),
    ], false);
    expect(twoCycle.has_cycle).toBe(true);
    expect(twoCycle.root_blockers).toHaveLength(0);

    const threeCycleTruncated = summarizeDamengLockWaitChains([
      makeEdge('301', '302'),
      makeEdge('302', '303'),
      makeEdge('303', '301'),
    ], true);
    expect(threeCycleTruncated.has_cycle).toBe(true);
    expect(threeCycleTruncated.truncated).toBe(true);
    expect(threeCycleTruncated.graph_complete).toBe(false);
    expect(threeCycleTruncated.uncertainty_note).toBe('WAIT_GRAPH_TRUNCATED_COUNTS_AND_CYCLES_MAY_BE_INCOMPLETE');
    expect(threeCycleTruncated.root_blockers).toHaveLength(0);
  });
});

describe('read_dameng_activity tool handler', () => {
  const secretPw = `dm-pw-${randomBytes(8).toString('hex')}`;
  const leakedAppSecret = `tok-${randomBytes(6).toString('hex')}`;

  function mockDriver(
    executeImpl: DamengConnectionLike['execute'],
    driverOverrides: Partial<DamengDriverLike> = {},
  ) {
    const conn: DamengConnectionLike = {
      execute: vi.fn(executeImpl),
      close: vi.fn(async () => undefined),
    };
    const driver: DamengDriverLike = {
      OUT_FORMAT_OBJECT: 4002,
      getConnection: vi.fn(async () => conn),
      ...driverOverrides,
    };
    return { driver, conn };
  }

  beforeEach(() => {
    vi.spyOn(hertzBeatRuntime, 'isCachedDbEnabled').mockReturnValue(true);
    vi.spyOn(databaseService, 'isOnDemandMode').mockReturnValue(true);
    vi.spyOn(actorContextService, 'revalidateActor').mockImplementation(async (actor) => actor);
    vi.spyOn(instanceAccessLifecycle, 'assertAvailable').mockResolvedValue(undefined);
    vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
      id: 301,
      name: 'dm8-prod',
      db_type: 'dameng',
      host: '10.30.0.12',
      port: 5236,
      database_name: 'FINANCE',
      username: 'slide_ro',
    } as any);
    vi.spyOn(instanceDatabaseService, 'getInstancePassword').mockResolvedValue(secretPw);
    vi.spyOn(targetPolicy, 'authorizeDatabaseTarget').mockResolvedValue({
      hostname: '10.30.0.12',
      address: '10.30.0.12',
      port: 5236,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('collects DM8 read-only activity with autoCommit: false, SET TRANSACTION READ ONLY, zero SQL_TEXT, integer ISOLATION, and LOCK WAIT status', async () => {
    const executedCalls: Array<{ sql: string; options?: Record<string, unknown> }> = [];
    const { driver, conn } = mockDriver(async (sql, _binds, options) => {
      executedCalls.push({ sql, options });
      if (sql === 'SET TRANSACTION READ ONLY') return {};
      if (sql.includes("WHERE s.STATE = 'ACTIVE'")) {
        return {
          rows: [{
            session_id: '14001',
            trx_id: '9002',
            schema_name: 'FINANCE',
            state: 'active',
            duration_seconds: 18,
            app_name: ['jdbc:dm://10.30.0.12:5236?pass', 'word=', leakedAppSecret].join(''),
            client_host: ['10.30.0.99 token=', leakedAppSecret].join(''),
          }],
        };
      }
      if (sql.includes('GROUP BY LOWER(COALESCE(s.STATE')) {
        return {
          rows: [
            { state: 'idle', session_count: 11, max_duration_seconds: 320 },
            { state: 'active', session_count: 2, max_duration_seconds: 18 },
          ],
        };
      }
      if (sql.includes('FROM V$TRX t')) {
        return {
          rows: [
            {
              trx_id: '9002',
              session_id: '14001',
              trx_state: 'LOCK WAIT',
              isolation_level: 1,
              read_only: 0,
              waiting: '0x7f1a2c3d',
              insert_count: 0,
              update_count: 1,
              delete_count: 0,
              session_status: 'active',
              schema_name: 'FINANCE',
              app_name: 'orders-worker',
              session_age_seconds: 18,
            },
            {
              trx_id: '9001',
              session_id: '14000',
              trx_state: 'ACTIVE',
              isolation_level: 3,
              read_only: 0,
              waiting: null,
              insert_count: 10,
              update_count: 4,
              delete_count: 0,
              session_status: 'idle',
              schema_name: 'FINANCE',
              app_name: 'settlement-batch',
              session_age_seconds: 260,
            },
          ],
        };
      }
      if (sql.includes('FROM V$TRXWAIT w')) {
        return {
          rows: [{
            waiting_trx_id: '9002',
            waiting_session_id: '14001',
            waiting_state: 'active',
            waiting_schema: 'FINANCE',
            waiting_app_name: ['orders token=', leakedAppSecret].join(''),
            wait_time_ms: 18_200,
            blocking_trx_id: '9001',
            blocking_session_id: '14000',
            blocking_state: 'idle',
            blocking_schema: 'FINANCE',
            blocking_app_name: 'settlement-batch',
            blocking_trx_status: 'ACTIVE',
            blocking_session_age_seconds: 260,
            lock_type: 'TID',
            lock_mode: 'X',
          }],
        };
      }
      return { rows: [] };
    });

    const tool = createReadDamengActivityTool({ driver });
    const result = await tool.handler({ instance_id: 301 }, makeContext());
    expect(result.success).toBe(true);
    expect(conn.close).toHaveBeenCalledTimes(1);

    // Blocking #1: autoCommit: false must be forced on getConnection, SET TRANSACTION READ ONLY, and every query
    expect(driver.getConnection).toHaveBeenCalledWith(expect.objectContaining({
      autoCommit: false,
      sessionTimeout: 3,
    }));
    expect(executedCalls[0]?.sql).toBe('SET TRANSACTION READ ONLY');
    for (const call of executedCalls) {
      expect(call.options?.autoCommit).toBe(false);
    }
    for (const call of executedCalls.slice(1)) {
      expect(call.sql.toUpperCase()).not.toContain('SQL_TEXT');
      expect(call.sql.toUpperCase()).not.toContain('TOP_SQL_TEXT');
      expect(call.sql.toUpperCase()).not.toContain('CROSS JOIN');
    }
    const trxSql = executedCalls.find(c => c.sql.includes('FROM V$TRX t'))!.sql;
    expect(trxSql).toContain("'LOCK WAIT'");
    expect(trxSql).toContain("'LOCK_WAIT'");

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secretPw);
    expect(serialized).not.toContain(leakedAppSecret);
    expect(result.data).toMatchObject({
      instanceId: 301,
      engine: 'dameng',
      source: 'database_direct',
      truncated: false,
      rows: [{ session_id: '14001', trx_id: '9002', state: 'active' }],
      session_states: [
        { state: 'idle', session_count: 11 },
        { state: 'active', session_count: 2 },
      ],
      active_transactions: [
        { trx_id: '9002', trx_state: 'LOCK WAIT', isolation_level: 'READ COMMITTED', waiting: true },
        { trx_id: '9001', trx_state: 'ACTIVE', isolation_level: 'SERIALIZABLE', waiting: false, session_status: 'idle' },
      ],
      lock_wait_chains: {
        has_cycle: false,
        graph_complete: true,
        root_blockers: [{
          trx_id: '9001',
          session_id: '14000',
          state: 'idle',
          blocked_session_count: 1,
          lock_types: ['TID'],
          lock_modes: ['X'],
        }],
      },
    });
  });

  it('falls back cleanly when V$LOCK privilege is denied while preserving V$TRXWAIT chains and recording lock_metadata degradation', async () => {
    const { driver } = mockDriver(async (sql) => {
      if (sql === 'SET TRANSACTION READ ONLY') return {};
      if (sql.includes('FROM V$LOCK')) {
        throw Object.assign(new Error('没有查询权限'), { errCode: -5504 });
      }
      if (sql.includes('FROM V$TRXWAIT w')) {
        return {
          rows: [{
            waiting_trx_id: '9002',
            waiting_session_id: '14001',
            waiting_state: 'active',
            waiting_schema: 'FINANCE',
            waiting_app_name: 'orders-worker',
            wait_time_ms: 9_000,
            blocking_trx_id: '9001',
            blocking_session_id: '14000',
            blocking_state: 'idle',
            blocking_schema: 'FINANCE',
            blocking_app_name: 'settlement-batch',
            blocking_trx_status: 'ACTIVE',
            blocking_session_age_seconds: 120,
          }],
        };
      }
      return { rows: [] };
    });

    const tool = createReadDamengActivityTool({ driver });
    const result = await tool.handler({ instance_id: 301 }, makeContext());
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      lock_wait_chains: {
        graph_complete: true,
        edges: [{ waiting_trx_id: '9002', blocking_trx_id: '9001', lock_type: null, lock_mode: null }],
        root_blockers: [{ trx_id: '9001', blocked_session_count: 1, lock_types: [], lock_modes: [] }],
      },
      degraded_sections: [{ section: 'lock_metadata', reason: 'DM_5504' }],
    });
  });

  it('records degraded_sections without masking missing V$TRX/V$TRXWAIT privileges as zero', async () => {
    const { driver } = mockDriver(async (sql) => {
      if (sql === 'SET TRANSACTION READ ONLY') return {};
      if (sql.includes('FROM V$TRX t') || sql.includes('FROM V$TRXWAIT w')) {
        throw Object.assign(new Error('无效的表或视图名'), { errCode: -2106 });
      }
      return { rows: [] };
    });

    const tool = createReadDamengActivityTool({ driver });
    const result = await tool.handler({ instance_id: 301 }, makeContext());
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      lock_wait_chains: null,
      degraded_sections: [
        { section: 'active_transactions', reason: 'DM_2106' },
        { section: 'lock_wait_chains', reason: 'DM_2106' },
      ],
    });
  });

  it('destroys dmdb socket on hung-query timeout and preempts immediately on abort without FIFO rollback deadlock (review #1247)', async () => {
    const createFifoConn = () => {
      let rejectHung!: (err: Error) => void;
      const hung = new Promise<{ rows: unknown[] }>((_resolve, reject) => {
        rejectHung = reject;
      });
      const executedSql: string[] = [];
      const socketDestroy = vi.fn(() => {
        rejectHung(new Error('SOCKET_DESTROYED'));
      });
      // Mirrors dmdb Access FIFO queue: close() awaits in-flight execute() unless socket.destroy() breaks it.
      const close = vi.fn(async () => {
        await hung.catch(() => undefined);
      });
      const conn: DamengConnectionLike = {
        execute: vi.fn(async (sql: string) => {
          executedSql.push(sql);
          if (sql === 'SET TRANSACTION READ ONLY') return {};
          if (sql.includes("WHERE s.STATE = 'ACTIVE'")) return { rows: [] };
          return hung;
        }),
        close,
        socket: { destroy: socketDestroy },
      };
      return { conn, executedSql, socketDestroy, close };
    };

    // 1. Hung query timeout path
    const timeoutCase = createFifoConn();
    const timeoutDriver: DamengDriverLike = {
      OUT_FORMAT_OBJECT: 4002,
      getConnection: vi.fn(async () => timeoutCase.conn),
    };
    const timeoutTool = createReadDamengActivityTool({ driver: timeoutDriver, queryTimeoutMs: 30, cleanupGraceMs: 40 });
    const started = Date.now();
    const res = await timeoutTool.handler({ instance_id: 301 }, makeContext());
    expect(res.success).toBe(true);
    expect(Date.now() - started).toBeLessThan(500);
    // Must NOT queue V$TRX or V$TRXWAIT behind the timed-out session_states query
    expect(timeoutCase.executedSql).toHaveLength(3);
    expect(timeoutCase.socketDestroy).toHaveBeenCalledTimes(1);
    expect(timeoutCase.close).toHaveBeenCalledTimes(1);
    expect(res.data).toMatchObject({
      lock_wait_chains: null,
      degraded_sections: [
        { section: 'session_states', reason: 'QUERY_TIMEOUT' },
        { section: 'active_transactions', reason: 'QUERY_TIMEOUT' },
        { section: 'lock_wait_chains', reason: 'QUERY_TIMEOUT' },
      ],
    });

    // 2. Abort path must preempt in-flight execute immediately instead of waiting for queryTimeoutMs (3000ms)
    const abortCase = createFifoConn();
    const abortDriver: DamengDriverLike = {
      OUT_FORMAT_OBJECT: 4002,
      getConnection: vi.fn(async () => abortCase.conn),
    };
    const abortTool = createReadDamengActivityTool({ driver: abortDriver, queryTimeoutMs: 3_000, cleanupGraceMs: 40 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('INVESTIGATION_CANCELLED')), 25);
    const abortStart = Date.now();
    const abortRes = await abortTool.handler({ instance_id: 301 }, makeContext({ signal: controller.signal }));
    expect(abortRes).toMatchObject({
      success: false,
      errorCode: 'INVESTIGATION_ABORTED',
      details: { category: 'aborted', dbType: 'dameng' },
    });
    expect(Date.now() - abortStart).toBeLessThan(500);
    expect(abortCase.socketDestroy).toHaveBeenCalled();
    expect(abortCase.close).toHaveBeenCalledTimes(1);
  });

  it('fails closed on service actor, missing permission, out-of-scope ID, wrong db_type, extra args, plaintext secret, TOCTOU drift, SSRF, and post-query revocation', async () => {
    const { driver } = mockDriver(async () => ({ rows: [] }));
    const tool = createReadDamengActivityTool({ driver });

    expect(await tool.handler({ instance_id: 301 }, makeContext({ actor: makeActor({ principalKind: 'service' }) })))
      .toMatchObject({ success: false, errorCode: 'DAMENG_INVESTIGATION_FORBIDDEN' });

    expect(await tool.handler({ instance_id: 301 }, makeContext({ actor: makeActor({ permissions: ['instance:view'] }) })))
      .toMatchObject({ success: false, errorCode: 'DAMENG_INVESTIGATION_FORBIDDEN' });

    expect(await tool.handler({ instance_id: 999 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'DAMENG_INVESTIGATION_FORBIDDEN' });

    expect(await tool.handler({ instance_id: 301, sql: 'SELECT 1' }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'DAMENG_INVESTIGATION_FORBIDDEN' });

    expect(await tool.handler({ instance_id: 301, password: secretPw }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
    expect(await tool.handler({ instance_id: 301, credential_ref: 'cred-ref-1' }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });

    vi.spyOn(instanceDatabaseService, 'getInstancePassword').mockResolvedValueOnce(null);
    expect(await tool.handler({ instance_id: 301 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE' });

    vi.spyOn(targetPolicy, 'authorizeDatabaseTarget').mockRejectedValueOnce(new Error('DB_TARGET_ADDRESS_DENIED'));
    expect(await tool.handler({ instance_id: 301 }, makeContext()))
      .toMatchObject({
        success: false,
        errorCode: 'DB_TARGET_ADDRESS_DENIED',
        details: { category: 'target_policy_denied', dbType: 'dameng', reasonCode: 'DB_TARGET_ADDRESS_DENIED' },
      });

    vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata')
      .mockResolvedValueOnce({
        id: 301, name: 'dm8-prod', db_type: 'dameng', host: '10.30.0.12', port: 5236, database_name: 'FINANCE', username: 'slide_ro',
      } as any)
      .mockResolvedValueOnce({
        id: 301, name: 'dm8-prod', db_type: 'dameng', host: '10.30.0.99', port: 5236, database_name: 'FINANCE', username: 'slide_ro',
      } as any);
    expect(await tool.handler({ instance_id: 301 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'DAMENG_INVESTIGATION_FORBIDDEN' });

    vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValueOnce({
      id: 301, name: 'not-dm', db_type: 'oracle', host: '10.30.0.12', port: 1521, database_name: 'ORCL', username: 'u',
    } as any);
    expect(await tool.handler({ instance_id: 301 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'DAMENG_INVESTIGATION_FORBIDDEN' });

    const revokingActor = makeActor();
    vi.spyOn(actorContextService, 'revalidateActor')
      .mockResolvedValueOnce(revokingActor)
      .mockResolvedValueOnce(revokingActor)
      .mockResolvedValueOnce({ ...revokingActor, permissions: ['instance:view'] });
    expect(await tool.handler({ instance_id: 301 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'DAMENG_INVESTIGATION_FORBIDDEN' });
  });

  it('aligns non-prod loopback policy, stays fail-closed in prod/metadata, and classifies Dameng failure categories without leaking secrets', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const secretSql = `SELECT balance FROM dm_secret_${randomBytes(4).toString('hex')}`;
    const secretDsn = ['dm', '://slide_ro:', secretPw, '@priv-dm.corp:5236/FINANCE'].join('');
    vi.mocked(targetPolicy.authorizeDatabaseTarget).mockRestore();

    try {
      // Non-prod allows localhost and 127.0.0.1
      process.env.NODE_ENV = 'test';
      for (const host of ['localhost', '127.0.0.1']) {
        vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
          id: 301, name: 'dm8-dev', db_type: 'dameng', host, port: 5236, database_name: 'FINANCE', username: 'slide_ro',
        } as any);
        const { driver } = mockDriver(async () => ({ rows: [] }));
        const tool = createReadDamengActivityTool({ driver });
        const res = await tool.handler({ instance_id: 301 }, makeContext());
        expect(res.success, `non-prod ${host}`).toBe(true);
      }

      // Production denies localhost & 127.0.0.1; metadata 169.254.169.254 denied in both envs
      for (const [env, host, expectedCode] of [
        ['production', 'localhost', 'DB_TARGET_INVALID_HOST'],
        ['production', '127.0.0.1', 'DB_TARGET_ADDRESS_DENIED'],
        ['test', '169.254.169.254', 'DB_TARGET_ADDRESS_DENIED'],
        ['production', '169.254.169.254', 'DB_TARGET_ADDRESS_DENIED'],
      ] as const) {
        process.env.NODE_ENV = env;
        vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
          id: 301, name: 'dm8-target', db_type: 'dameng', host, port: 5236, database_name: 'FINANCE', username: 'slide_ro',
        } as any);
        const { driver } = mockDriver(async () => ({ rows: [] }));
        const tool = createReadDamengActivityTool({ driver });
        const res = await tool.handler({ instance_id: 301 }, makeContext());
        expect(res, `${env}:${host}`).toMatchObject({
          success: false,
          errorCode: expectedCode,
          details: { category: 'target_policy_denied', dbType: 'dameng', reasonCode: expectedCode },
        });
        expect(driver.getConnection).not.toHaveBeenCalled();
      }

      // Distinct failure categories with zero secret leakage
      process.env.NODE_ENV = 'test';
      vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
        id: 301, name: 'dm8-prod', db_type: 'dameng', host: '10.30.0.12', port: 5236, database_name: 'FINANCE', username: 'slide_ro',
      } as any);

      const cases: Array<{
        phase: 'connect' | 'query';
        err: Error;
        code: string;
        category: string;
        reason?: string;
      }> = [
        {
          phase: 'query',
          err: Object.assign(new Error(`没有查询权限: ${secretSql}`), { errCode: -5504 }),
          code: 'INVESTIGATION_VIEW_OR_PRIVILEGE_UNAVAILABLE',
          category: 'view_or_privilege_unavailable',
          reason: 'DM_5504',
        },
        {
          phase: 'query',
          err: Object.assign(new Error(`无效的表或视图名 (${secretSql})`), { errCode: -2106 }),
          code: 'INVESTIGATION_VIEW_OR_PRIVILEGE_UNAVAILABLE',
          category: 'view_or_privilege_unavailable',
          reason: 'DM_2106',
        },
        {
          phase: 'connect',
          err: Object.assign(new Error(`[20009] connect timeout (${secretDsn})`), { errCode: 20009 }),
          code: 'INVESTIGATION_TIMEOUT',
          category: 'timeout',
          reason: 'DM_20009',
        },
        {
          phase: 'connect',
          err: Object.assign(new Error(`[6001] Communication Error (${secretDsn})`), { errCode: 6001 }),
          code: 'INVESTIGATION_NETWORK_UNREACHABLE',
          category: 'network_unreachable',
          reason: 'DM_6001',
        },
        {
          phase: 'connect',
          err: Object.assign(new Error(`[-2501] 用户名或密码错误 (${secretDsn})`), { errCode: -2501 }),
          code: 'INVESTIGATION_DB_AUTH_FAILED',
          category: 'db_auth_failed',
          reason: 'DM_2501',
        },
        {
          phase: 'query',
          err: new Error(`unexpected dm8 fault ${secretDsn} ${secretSql}`),
          code: 'DAMENG_INVESTIGATION_UNAVAILABLE',
          category: 'unknown',
        },
      ];

      for (const tc of cases) {
        warnSpy.mockClear();
        const { driver } = mockDriver(
          async (sql) => {
            if (sql === 'SET TRANSACTION READ ONLY') return {};
            if (tc.phase === 'query') throw tc.err;
            return { rows: [] };
          },
          tc.phase === 'connect' ? { getConnection: vi.fn(async () => { throw tc.err; }) } : {},
        );
        const tool = createReadDamengActivityTool({ driver });
        const res = await tool.handler({ instance_id: 301 }, makeContext());
        expect(res).toMatchObject({
          success: false,
          errorCode: tc.code,
          details: {
            category: tc.category,
            dbType: 'dameng',
            ...(tc.reason ? { reasonCode: tc.reason } : {}),
          },
        });
        expect(warnSpy).toHaveBeenCalledTimes(1);
        const combined = JSON.stringify({ res, logs: warnSpy.mock.calls });
        expect(combined).not.toContain(secretPw);
        expect(combined).not.toContain(secretDsn);
        expect(combined).not.toContain(secretSql);
      }
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });
});

describe('selectHertzBeatInvestigationProfileVersion (Dameng DM8)', () => {
  it('selects ops v6 for single or mixed Dameng alerts', () => {
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['dm']) })).toBe(6);
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['mysql', 'dm']), primaryApp: 'mysql' })).toBe(6);
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['postgresql', 'dm']), primaryApp: 'postgresql', hasManagedPgRule: true })).toBe(6);
  });
});
