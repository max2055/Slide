import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import { actorContextService } from '../auth/actor-context.js';
import { databaseService } from '../database-service.js';
import { instanceDatabaseService } from '../instance-database-service.js';
import { hertzBeatRuntime } from '../monitoring/hertzbeat/runtime.js';
import { instanceAccessLifecycle } from '../resources/instance-access-lifecycle.js';
import * as targetPolicy from '../security/database-target-policy.js';
import { selectHertzBeatInvestigationProfileVersion } from '../monitoring/hertzbeat/events-investigations.js';
import type { ToolExecutionContext } from '../tools/types.js';
import {
  buildOracleInvestigationConnectString,
  createReadOracleActivityTool,
  mapOracleLockMode,
  sanitizeOracleMetadata,
  summarizeOracleLockWaitChains,
  type OracleConnectionLike,
  type OracleDriverLike,
  type OracleLockWaitEdge,
} from './oracle-activity-tool.js';

function makeEdge(
  waitingSid: number,
  blockingSid: number,
  overrides: Partial<OracleLockWaitEdge> = {},
): OracleLockWaitEdge {
  return {
    waiting_session_id: waitingSid,
    waiting_serial_num: 100 + waitingSid,
    waiting_state: 'active',
    waiting_wait_class: 'Application',
    waiting_event: 'enq: TX - row lock contention',
    waiting_seconds: 18,
    waiting_sql_id: 'abc123dfg4567',
    waiting_module: 'orders-app',
    blocking_session_id: blockingSid,
    blocking_serial_num: 200 + blockingSid,
    blocking_state: 'inactive',
    blocking_wait_class: null,
    blocking_event: 'SQL*Net message from client',
    blocking_duration_seconds: 145,
    blocking_trx_started: '2026-12-22T01:00:00.000Z',
    blocking_trx_age_seconds: 145,
    blocking_sql_id: null,
    blocking_module: 'billing-batch',
    lock_type: 'TX',
    lock_mode: 'Exclusive (X)',
    ...overrides,
  };
}

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: 42,
    username: 'ops-engineer',
    roles: ['dba'],
    requestId: 'req-ora-1246',
    principalKind: 'user',
    sessionVersion: 1,
    permissions: ['instance:query', 'instance:view'],
    instanceScopes: { 201: 'read-only' },
    resourceBoundary: {
      instanceIds: [201],
      serverIds: [],
      networkDeviceIds: [],
    },
    ...overrides,
  };
}

function makeContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    sessionId: 'sess-1246',
    investigationId: 'inv-1246',
    actor: makeActor(),
    policyDecision: { allow: true, reasonCode: 'ALLOW' } as ToolExecutionContext['policyDecision'],
    ...overrides,
  };
}

describe('buildOracleInvestigationConnectString', () => {
  it('builds a safe TNS descriptor with native timeouts and defaults empty service name to ORCL', () => {
    expect(buildOracleInvestigationConnectString('10.10.0.5', 1521, 'PRODDB'))
      .toBe('(DESCRIPTION=(CONNECT_TIMEOUT=3)(TRANSPORT_CONNECT_TIMEOUT=3)(ADDRESS=(PROTOCOL=TCP)(HOST=10.10.0.5)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=PRODDB)))');
    expect(buildOracleInvestigationConnectString('10.10.0.5', 1521, ''))
      .toBe('(DESCRIPTION=(CONNECT_TIMEOUT=3)(TRANSPORT_CONNECT_TIMEOUT=3)(ADDRESS=(PROTOCOL=TCP)(HOST=10.10.0.5)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=ORCL)))');
  });

  it.each([
    'ORCL)(CONNECT_DATA=(SID=SYS))',
    'ORCL\n(SECURITY=(SSL=FALSE))',
    'ORCL;DROP',
    '../etc/passwd',
    'a'.repeat(129),
  ])('rejects TNS injection or malformed service name: %s', (badService) => {
    expect(() => buildOracleInvestigationConnectString('10.10.0.5', 1521, badService))
      .toThrow('ORACLE_SERVICE_NAME_INVALID');
  });

  it('rejects malformed host or port (deny-by-default allowlist)', () => {
    for (const badHost of ['10.0.0.1)(HOST=evil', '10.0.0.1=evil', '10.0.0.1;evil', "10.0.0.1'evil", '']) {
      expect(() => buildOracleInvestigationConnectString(badHost, 1521, 'ORCL'), badHost)
        .toThrow('ORACLE_TARGET_INVALID');
    }
    expect(() => buildOracleInvestigationConnectString('10.0.0.1', 0, 'ORCL'))
      .toThrow('ORACLE_TARGET_INVALID');
  });
});

describe('sanitizeOracleMetadata & mapOracleLockMode', () => {
  it('redacts adversarial credential formats in Oracle MODULE/PROGRAM/ACTION metadata (review #1246)', () => {
    const secret = `ora_${randomBytes(6).toString('hex')}`;
    const samples = [
      ['jdbc:oracle:thin:sys/', secret, '@10.0.0.8:1521/ORCL'].join(''),
      ['jdbc:oracle:thin:app/p@', secret, '@10.0.0.8:1521:ORCL'].join(''),
      ['sqlplus system/', secret, '@10.0.0.8:1521/ORCL'].join(''),
      ['sqlplus sys/p@@', secret, '@10.0.0.8:1521/ORCL'].join(''),
      ['app/', secret, '@(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=10.0.0.8)(PORT=1521)))'].join(''),
      ['oracle:', secret, '@10.0.0.8:1521'].join(''),
      ['dm:', secret, '@10.0.0.8:5236'].join(''),
      ['https://', 'ops', ':', secret, '@db.internal/status?token=', secret].join(''),
      ['Bearer ', secret].join(''),
      ['Basic ', Buffer.from(['ops', ':', secret].join('')).toString('base64')].join(''),
      ['Basic dXNlcj%2F', secret].join(''),
      ['eyJhbGciOiJIUzI1NiJ9.', secret, '.sig1234'].join(''),
      JSON.stringify({ clientSecret: secret, app: 'erp' }),
      ['{\\"client', 'Secret\\":\\"', secret, '\\",\\"app\\":\\"erp\\"}'].join(''),
      ['{\\"app\\":\\"erp\\",\\"client', 'Secret\\":\\"', secret, '\\"}'].join(''),
      ['DSN=orcl;Pass', 'word=', secret, ';User=app'].join(''),
      ['ora-worker p', 'wd=my ', secret, ' tail;User=app'].join(''),
      ['app=erp p', 'wd=my ', secret, ' tail;User=app'].join(''),
      ['ora-worker client', 'Secret=part1 ', secret, ';User=app'].join(''),
      ['worker pass', 'word%3D', secret].join(''),
      ['worker a=1%26pass', 'word%3D', secret].join(''),
      ['worker a=1%26client', 'Secret%3D', secret].join(''),
      ['worker a=1#client', 'Secret=', secret].join(''),
      ['svc/client', 'Secret=', secret].join(''),
      ['svc|client', 'Secret=', secret].join(''),
      ['worker x%2Da', 'pi%2Dkey%3D', secret].join(''),
    ];
    for (const sample of samples) {
      const cleaned = sanitizeOracleMetadata(sample, 160);
      expect(cleaned, sample).not.toContain(secret);
    }
    // Linear-time ReDoS regression guard for repeated `@` in Oracle slash userinfo pattern
    const redosStart = Date.now();
    const redosOut = sanitizeOracleMetadata(`a/${'@a'.repeat(30)}!`, 128);
    expect(Date.now() - redosStart).toBeLessThan(50);
    expect(redosOut).toBeTruthy();
    expect(sanitizeOracleMetadata('JDBC Thin Client', 64)).toBe('JDBC Thin Client');
    expect(sanitizeOracleMetadata('/usr/local/bin/app', 64)).toBe('/usr/local/bin/app');
    expect(sanitizeOracleMetadata('x'.repeat(100), Number.NaN)).toHaveLength(64);
    expect(sanitizeOracleMetadata('   \x00\x1f  ', 64)).toBeNull();
  });

  it('maps Oracle numeric and string lock modes deterministically', () => {
    expect(mapOracleLockMode(6)).toBe('Exclusive (X)');
    expect(mapOracleLockMode('3')).toBe('Row-X (SX)');
    expect(mapOracleLockMode(4)).toBe('Share (S)');
    expect(mapOracleLockMode(99)).toBeNull();
  });
});

describe('summarizeOracleLockWaitChains', () => {
  it('traces multi-level chains onto an INACTIVE root blocker independent of edge order', () => {
    const edges: OracleLockWaitEdge[] = [
      makeEdge(302, 301, {
        blocking_state: 'active',
        blocking_wait_class: 'Application',
        blocking_event: 'enq: TX - row lock contention',
        lock_type: 'TX',
        lock_mode: 'Exclusive (X)',
      }),
      makeEdge(301, 101, {
        blocking_state: 'inactive',
        blocking_trx_age_seconds: 320,
        lock_type: 'TM',
        lock_mode: 'Row-X (SX)',
      }),
      // Duplicate edge with sparser metadata
      makeEdge(301, 101, {
        blocking_state: null,
        lock_type: null,
        lock_mode: null,
      }),
    ];

    const forward = summarizeOracleLockWaitChains(edges, false);
    const reversed = summarizeOracleLockWaitChains([...edges].reverse(), false);
    expect(forward).toEqual(reversed);
    expect(forward.has_cycle).toBe(false);
    expect(forward.graph_complete).toBe(true);
    expect(forward.truncated).toBe(false);
    expect(forward.edges).toHaveLength(2);
    expect(forward.root_blockers).toHaveLength(1);
    expect(forward.root_blockers[0]).toMatchObject({
      session_id: 101,
      state: 'inactive',
      trx_age_seconds: 320,
      blocked_session_count: 2,
      lock_types: ['TM'],
      lock_modes: ['Row-X (SX)'],
    });
  });

  it('detects cycles and surfaces truncation uncertainty without fabricating a root blocker', () => {
    const cyclic = summarizeOracleLockWaitChains([
      makeEdge(10, 20),
      makeEdge(20, 10),
    ], true);
    expect(cyclic.has_cycle).toBe(true);
    expect(cyclic.truncated).toBe(true);
    expect(cyclic.graph_complete).toBe(false);
    expect(cyclic.uncertainty_note).toBe('WAIT_GRAPH_TRUNCATED_COUNTS_AND_CYCLES_MAY_BE_INCOMPLETE');
    expect(cyclic.root_blockers).toHaveLength(0);
  });
});

describe('read_oracle_activity tool handler', () => {
  const secretPw = `ora-pw-${randomBytes(8).toString('hex')}`;
  const leakedModSecret = `tok-${randomBytes(6).toString('hex')}`;

  function mockDriver(
    executeImpl: OracleConnectionLike['execute'],
    driverOverrides: Partial<OracleDriverLike> = {},
  ) {
    const conn: OracleConnectionLike = {
      execute: vi.fn(executeImpl),
      break: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const driver: OracleDriverLike = {
      thin: false,
      oracleClientVersion: 1923000000,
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
      id: 201,
      name: 'oracle-prod',
      db_type: 'oracle',
      host: '10.20.0.11',
      port: 1521,
      database_name: 'ORCL',
      username: 'slide_ro',
    } as any);
    vi.spyOn(instanceDatabaseService, 'getInstancePassword').mockResolvedValue(secretPw);
    vi.spyOn(targetPolicy, 'authorizeDatabaseTarget').mockResolvedValue({
      hostname: '10.20.0.11',
      address: '10.20.0.11',
      port: 1521,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('collects Oracle 11g compatible ROWNUM activity with SET TRANSACTION READ ONLY, zero SQL_TEXT, and redacted metadata', async () => {
    const executedSql: string[] = [];
    const { driver, conn } = mockDriver(async (sql) => {
      executedSql.push(sql);
      if (sql === 'SET TRANSACTION READ ONLY') return {};
      if (sql.includes('FROM V$SESSION s') && sql.includes("s.STATUS = 'ACTIVE'")) {
        return {
          rows: [{
            session_id: 301,
            serial_num: 17,
            schema_name: 'ERP',
            state: 'active',
            wait_class: 'Application',
            wait_event: 'enq: TX - row lock contention',
            wait_state: 'WAITING',
            seconds_in_wait: 24,
            duration_seconds: 25,
            sql_id: '0123456789abc',
            blocking_session_id: 101,
            blocking_session_status: 'VALID',
            program: ['jdbc:oracle:thin:app/', leakedModSecret, '@10.0.0.2:1521/ORCL'].join(''),
            module: ['billing token=', leakedModSecret].join(''),
            action: 'post-invoice',
          }],
        };
      }
      if (sql.includes('GROUP BY LOWER(COALESCE(s.STATUS')) {
        return {
          rows: [
            { state: 'inactive', wait_class: null, session_count: 14, max_duration_seconds: 400 },
            { state: 'active', wait_class: 'Application', session_count: 2, max_duration_seconds: 25 },
          ],
        };
      }
      if (sql.includes('FROM V$TRANSACTION t')) {
        return {
          rows: [{
            trx_id: '5.12.9001',
            session_id: 101,
            serial_num: 4,
            trx_state: 'ACTIVE',
            trx_started: new Date('2026-12-22T00:55:00.000Z'),
            trx_age_seconds: 300,
            used_undo_blocks: 12,
            used_undo_records: 85,
            session_status: 'inactive',
            wait_class: null,
            wait_event: 'SQL*Net message from client',
            sql_id: null,
            module: 'erp-close',
          }],
        };
      }
      if (sql.includes('FROM V$SESSION w')) {
        return {
          rows: [{
            waiting_session_id: 301,
            waiting_serial_num: 17,
            waiting_state: 'active',
            waiting_wait_class: 'Application',
            waiting_event: 'enq: TX - row lock contention',
            waiting_seconds: 24,
            waiting_sql_id: '0123456789abc',
            waiting_module: `billing token=${leakedModSecret}`,
            blocking_session_id: 101,
            blocking_serial_num: 4,
            blocking_state: 'inactive',
            blocking_wait_class: null,
            blocking_event: 'SQL*Net message from client',
            blocking_duration_seconds: 300,
            blocking_trx_started: new Date('2026-12-22T00:55:00.000Z'),
            blocking_trx_age_seconds: 300,
            blocking_sql_id: null,
            blocking_module: 'erp-close',
            lock_type: 'TX',
            request_mode: 6,
          }],
        };
      }
      return { rows: [] };
    });

    const tool = createReadOracleActivityTool({ driver, ensureClientReady: () => undefined });
    const result = await tool.handler({ instance_id: 201 }, makeContext());
    expect(result.success).toBe(true);
    expect(conn.callTimeout).toBe(3000);
    expect(conn.close).toHaveBeenCalledTimes(1);

    // Verify 11g SQL compatibility and zero SQL_TEXT selection
    expect(executedSql[0]).toBe('SET TRANSACTION READ ONLY');
    for (const sql of executedSql.slice(1)) {
      expect(sql).toContain('ROWNUM <=');
      expect(sql.toUpperCase()).not.toContain('FETCH FIRST');
      expect(sql.toUpperCase()).not.toContain('SQL_TEXT');
      expect(sql.toUpperCase()).not.toContain('SQL_FULLTEXT');
    }

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secretPw);
    expect(serialized).not.toContain(leakedModSecret);
    expect(result.data).toMatchObject({
      instanceId: 201,
      engine: 'oracle',
      source: 'database_direct',
      truncated: false,
      rows: [{ session_id: 301, sql_id: '0123456789abc', blocking_session_id: 101 }],
      session_states: [
        { state: 'inactive', session_count: 14 },
        { state: 'active', session_count: 2 },
      ],
      active_transactions: [{ trx_id: '5.12.9001', session_id: 101, session_status: 'inactive' }],
      lock_wait_chains: {
        has_cycle: false,
        graph_complete: true,
        root_blockers: [{
          session_id: 101,
          state: 'inactive',
          blocked_session_count: 1,
          lock_types: ['TX'],
          lock_modes: ['Exclusive (X)'],
        }],
      },
    });
  });

  it('skips callTimeout on older Oracle Thick clients (< 18.1) to avoid DPI-1050', async () => {
    const { driver, conn } = mockDriver(async () => ({ rows: [] }), {
      thin: false,
      oracleClientVersion: 1202000100,
    });
    const tool = createReadOracleActivityTool({ driver, ensureClientReady: () => undefined });
    const result = await tool.handler({ instance_id: 201 }, makeContext());
    expect(result.success).toBe(true);
    expect(conn.callTimeout).toBeUndefined();
  });

  it('degrades gracefully with degraded_sections when sub-views lack privileges (ORA-00942)', async () => {
    const { driver } = mockDriver(async (sql) => {
      if (sql === 'SET TRANSACTION READ ONLY') return {};
      if (sql.includes('FROM V$TRANSACTION t') || sql.includes('FROM V$SESSION w')) {
        throw Object.assign(new Error('ORA-00942: table or view does not exist'), { errorNum: 942 });
      }
      return { rows: [] };
    });
    const tool = createReadOracleActivityTool({ driver, ensureClientReady: () => undefined });
    const result = await tool.handler({ instance_id: 201 }, makeContext());
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      lock_wait_chains: null,
      degraded_sections: [
        { section: 'active_transactions', reason: 'ORA-00942' },
        { section: 'lock_wait_chains', reason: 'ORA-00942' },
      ],
    });
  });

  it('surfaces explicit error codes when Thick mode is missing or Oracle 11g returns NJS-138', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { driver } = mockDriver(async () => ({ rows: [] }), {
      getConnection: vi.fn(async () => {
        throw Object.assign(new Error('NJS-138: connections to this database server version are not supported by node-oracledb in Thin mode'), { code: 'NJS-138' });
      }),
    });
    const tool = createReadOracleActivityTool({ driver, ensureClientReady: () => undefined });
    const njsRes = await tool.handler({ instance_id: 201 }, makeContext());
    expect(njsRes).toMatchObject({
      success: false,
      errorCode: 'ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE',
      details: { category: 'driver_unavailable', dbType: 'oracle', reasonCode: 'NJS-138' },
    });

    const thickTool = createReadOracleActivityTool({
      driver,
      ensureClientReady: () => {
        throw new Error(`ORACLE_THICK_MODE_UNAVAILABLE: DPI-1047: Cannot locate library (${secretPw})`);
      },
    });
    const thickRes = await thickTool.handler({ instance_id: 201 }, makeContext());
    expect(thickRes).toMatchObject({
      success: false,
      errorCode: 'ORACLE_THICK_MODE_UNAVAILABLE',
      details: { category: 'driver_unavailable', dbType: 'oracle', reasonCode: 'DPI-1047' },
    });
    expect(warnSpy).toHaveBeenLastCalledWith(
      '[InvestigationActivityTool] Direct activity read failed',
      expect.objectContaining({
        toolName: 'read_oracle_activity',
        dbType: 'oracle',
        instanceId: 201,
        category: 'driver_unavailable',
        errorCode: 'ORACLE_THICK_MODE_UNAVAILABLE',
        safeDriverCode: 'DPI-1047',
      }),
    );
    expect(JSON.stringify({ thickRes, logs: warnSpy.mock.calls })).not.toContain(secretPw);
  });

  it('fails closed on service actor, missing permission, out-of-scope ID, wrong db_type, extra args, plaintext secret, and post-query revocation', async () => {
    const { driver } = mockDriver(async () => ({ rows: [] }));
    const tool = createReadOracleActivityTool({ driver, ensureClientReady: () => undefined });

    // Service actor denied
    expect(await tool.handler({ instance_id: 201 }, makeContext({ actor: makeActor({ principalKind: 'service' }) })))
      .toMatchObject({ success: false, errorCode: 'ORACLE_INVESTIGATION_FORBIDDEN' });

    // Missing instance:query permission denied
    expect(await tool.handler({ instance_id: 201 }, makeContext({ actor: makeActor({ permissions: ['instance:view'] }) })))
      .toMatchObject({ success: false, errorCode: 'ORACLE_INVESTIGATION_FORBIDDEN' });

    // Out-of-boundary instance ID denied
    expect(await tool.handler({ instance_id: 999 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'ORACLE_INVESTIGATION_FORBIDDEN' });

    // Unknown argument denied
    expect(await tool.handler({ instance_id: 201, sql: 'SELECT 1' }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'ORACLE_INVESTIGATION_FORBIDDEN' });

    // Plaintext credential argument & credential_ref rejected
    expect(await tool.handler({ instance_id: 201, password: secretPw }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
    expect(await tool.handler({ instance_id: 201, credential_ref: 'cred-ref-1' }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });

    // Missing password returns INVESTIGATION_CREDENTIAL_UNAVAILABLE
    vi.spyOn(instanceDatabaseService, 'getInstancePassword').mockResolvedValueOnce(null);
    expect(await tool.handler({ instance_id: 201 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE' });

    // SSRF / target policy rejection fails closed with distinct policy code (non-auth)
    vi.spyOn(targetPolicy, 'authorizeDatabaseTarget').mockRejectedValueOnce(new Error('DB_TARGET_ADDRESS_DENIED'));
    expect(await tool.handler({ instance_id: 201 }, makeContext()))
      .toMatchObject({
        success: false,
        errorCode: 'DB_TARGET_ADDRESS_DENIED',
        details: { category: 'target_policy_denied', dbType: 'oracle', reasonCode: 'DB_TARGET_ADDRESS_DENIED' },
      });

    // TOCTOU metadata drift between first and second lookup fails closed
    vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata')
      .mockResolvedValueOnce({
        id: 201, name: 'oracle-prod', db_type: 'oracle', host: '10.20.0.11', port: 1521, database_name: 'ORCL', username: 'slide_ro',
      } as any)
      .mockResolvedValueOnce({
        id: 201, name: 'oracle-prod', db_type: 'oracle', host: '10.20.0.99', port: 1521, database_name: 'ORCL', username: 'slide_ro',
      } as any);
    expect(await tool.handler({ instance_id: 201 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'ORACLE_INVESTIGATION_FORBIDDEN' });

    // Wrong db_type denied
    vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValueOnce({
      id: 201, name: 'not-oracle', db_type: 'mysql', host: '10.20.0.11', port: 3306, database_name: 'app', username: 'u',
    } as any);
    expect(await tool.handler({ instance_id: 201 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'ORACLE_INVESTIGATION_FORBIDDEN' });

    // Post-query actor revocation denied
    const revokingActor = makeActor();
    vi.spyOn(actorContextService, 'revalidateActor')
      .mockResolvedValueOnce(revokingActor)
      .mockResolvedValueOnce(revokingActor)
      .mockResolvedValueOnce({ ...revokingActor, permissions: ['instance:view'] });
    expect(await tool.handler({ instance_id: 201 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'ORACLE_INVESTIGATION_FORBIDDEN' });
  });

  it('invokes breakExecution on query timeout, skips queueing subsequent sections, and avoids close() deadlock (review #1246)', async () => {
    let releaseHungExecute!: () => void;
    const hungExecute = new Promise<{ rows: unknown[] }>((resolve) => {
      releaseHungExecute = () => resolve({ rows: [] });
    });
    const executedSql: string[] = [];
    const breakExecution = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    const conn: OracleConnectionLike = {
      execute: vi.fn(async (sql: string) => {
        executedSql.push(sql);
        if (sql === 'SET TRANSACTION READ ONLY') return {};
        if (sql.includes("s.STATUS = 'ACTIVE'")) return { rows: [] };
        // Query 2 (session_states) hangs until released
        return hungExecute;
      }),
      breakExecution,
      close,
    };
    const driver: OracleDriverLike = {
      thin: false,
      oracleClientVersion: 1202000100, // Pre-18.1 Thick client: no callTimeout
      OUT_FORMAT_OBJECT: 4002,
      getConnection: vi.fn(async () => conn),
    };

    const tool = createReadOracleActivityTool({
      driver,
      ensureClientReady: () => undefined,
      queryTimeoutMs: 30,
      cleanupGraceMs: 40,
    });
    const started = Date.now();
    const res = await tool.handler({ instance_id: 201 }, makeContext());
    const elapsed = Date.now() - started;

    expect(res.success).toBe(true);
    expect(elapsed).toBeLessThan(500);
    expect(breakExecution).toHaveBeenCalled();
    // Subsequent sections (V$TRANSACTION & lock wait chains) must NOT queue behind hung OCI call
    expect(executedSql).toHaveLength(3);
    expect(res.data).toMatchObject({
      lock_wait_chains: null,
      degraded_sections: [
        { section: 'session_states', reason: 'QUERY_TIMEOUT' },
        { section: 'active_transactions', reason: 'QUERY_TIMEOUT' },
        { section: 'lock_wait_chains', reason: 'QUERY_TIMEOUT' },
      ],
    });
    // Release the hung execute so background ordered cleanup finishes close() cleanly
    releaseHungExecute();
    await new Promise((r) => setTimeout(r, 20));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('aligns non-prod loopback policy, stays fail-closed in prod/metadata, and classifies Oracle failure categories without leaking secrets', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const secretSql = `SELECT salary FROM hr_secret_${randomBytes(4).toString('hex')}`;
    const secretTns = ['oracle', '://slide_ro:', secretPw, '@priv-ora.corp:1521/ORCL'].join('');
    vi.mocked(targetPolicy.authorizeDatabaseTarget).mockRestore();

    try {
      // Non-prod allows localhost and 127.0.0.1
      process.env.NODE_ENV = 'test';
      for (const host of ['localhost', '127.0.0.1']) {
        vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
          id: 201, name: 'oracle-dev', db_type: 'oracle', host, port: 1521, database_name: 'ORCL', username: 'slide_ro',
        } as any);
        const { driver } = mockDriver(async () => ({ rows: [] }));
        const tool = createReadOracleActivityTool({ driver, ensureClientReady: () => undefined });
        const res = await tool.handler({ instance_id: 201 }, makeContext());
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
          id: 201, name: 'oracle-target', db_type: 'oracle', host, port: 1521, database_name: 'ORCL', username: 'slide_ro',
        } as any);
        const { driver } = mockDriver(async () => ({ rows: [] }));
        const tool = createReadOracleActivityTool({ driver, ensureClientReady: () => undefined });
        const res = await tool.handler({ instance_id: 201 }, makeContext());
        expect(res, `${env}:${host}`).toMatchObject({
          success: false,
          errorCode: expectedCode,
          details: { category: 'target_policy_denied', dbType: 'oracle', reasonCode: expectedCode },
        });
        expect(driver.getConnection).not.toHaveBeenCalled();
      }

      // Distinct failure categories with zero secret leakage
      process.env.NODE_ENV = 'test';
      vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
        id: 201, name: 'oracle-prod', db_type: 'oracle', host: '10.20.0.11', port: 1521, database_name: 'ORCL', username: 'slide_ro',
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
          err: Object.assign(new Error(`ORA-00942: table or view does not exist (${secretSql})`), { errorNum: 942 }),
          code: 'INVESTIGATION_VIEW_OR_PRIVILEGE_UNAVAILABLE',
          category: 'view_or_privilege_unavailable',
          reason: 'ORA-00942',
        },
        {
          phase: 'connect',
          err: Object.assign(new Error(`ORA-01045: user lacks CREATE SESSION privilege (${secretTns})`), { errorNum: 1045 }),
          code: 'INVESTIGATION_VIEW_OR_PRIVILEGE_UNAVAILABLE',
          category: 'view_or_privilege_unavailable',
          reason: 'ORA-01045',
        },
        {
          phase: 'query',
          err: Object.assign(new Error(`DPI-1067: call timeout exceeded on ${secretTns}`), { code: 'DPI-1067', errorNum: 0 }),
          code: 'INVESTIGATION_TIMEOUT',
          category: 'timeout',
          reason: 'DPI-1067',
        },
        {
          phase: 'connect',
          err: Object.assign(new Error(`ORA-12541: TNS:no listener (${secretTns})`), { errorNum: 12541 }),
          code: 'INVESTIGATION_NETWORK_UNREACHABLE',
          category: 'network_unreachable',
          reason: 'ORA-12541',
        },
        {
          phase: 'connect',
          err: Object.assign(new Error(`ORA-01017: invalid username/password (${secretTns})`), { errorNum: 1017 }),
          code: 'INVESTIGATION_DB_AUTH_FAILED',
          category: 'db_auth_failed',
          reason: 'ORA-01017',
        },
        {
          phase: 'query',
          err: new Error(`unexpected oracle fault ${secretTns} ${secretSql}`),
          code: 'ORACLE_INVESTIGATION_UNAVAILABLE',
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
        const tool = createReadOracleActivityTool({ driver, ensureClientReady: () => undefined });
        const res = await tool.handler({ instance_id: 201 }, makeContext());
        expect(res).toMatchObject({
          success: false,
          errorCode: tc.code,
          details: {
            category: tc.category,
            dbType: 'oracle',
            ...(tc.reason ? { reasonCode: tc.reason } : {}),
          },
        });
        expect(warnSpy).toHaveBeenCalledTimes(1);
        const combined = JSON.stringify({ res, logs: warnSpy.mock.calls });
        expect(combined).not.toContain(secretPw);
        expect(combined).not.toContain(secretTns);
        expect(combined).not.toContain(secretSql);
      }
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });
});

describe('selectHertzBeatInvestigationProfileVersion (Oracle & PG alignment)', () => {
  it('selects ops v6 for single or mixed Oracle alerts and v5 for MySQL/PG alerts', () => {
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['oracle']) })).toBe(6);
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['mysql', 'oracle']), primaryApp: 'mysql' })).toBe(6);
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['postgresql', 'oracle']), primaryApp: 'postgresql', hasManagedPgRule: true })).toBe(6);
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['postgresql']), primaryApp: 'postgresql', hasManagedPgRule: true })).toBe(5);
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['mysql']), primaryApp: 'mysql' })).toBe(5);
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['other']) })).toBe(1);
  });
});
