import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import { ActorAuthenticationError, actorContextService } from '../auth/actor-context.js';
import { CredentialRotationRequiredError } from '../credential-rotation.js';
import { databaseService } from '../database-service.js';
import { instanceDatabaseService } from '../instance-database-service.js';
import { PlatformUnavailableError } from '../lifecycle/platform-unavailable.js';
import * as databaseSnapshots from '../monitoring/hertzbeat/database-snapshots.js';
import { hertzBeatRuntime } from '../monitoring/hertzbeat/runtime.js';
import { instanceAccessLifecycle } from '../resources/instance-access-lifecycle.js';
import { securityEventService } from '../security/security-event-service.js';
import type { ToolExecutionContext } from '../tools/types.js';
import { createReadMysqlActivityTool } from './mysql-activity-tool.js';

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: 12,
    username: 'mysql-ops',
    roles: ['dba'],
    requestId: 'req-mysql-1255',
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
    sessionId: 'sess-mysql-1255',
    investigationId: 'inv-mysql-1255',
    actor: makeActor(),
    policyDecision: { allow: true, reasonCode: 'ALLOW' } as ToolExecutionContext['policyDecision'],
    ...overrides,
  };
}

function makeMockClient(
  queryImpl: (options: { sql: string; timeout?: number }) => Promise<[unknown[], unknown]>,
) {
  return {
    query: vi.fn(queryImpl),
    destroy: vi.fn(),
  };
}

describe('createReadMysqlActivityTool (loopback target policy alignment and sanitized failure classification)', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  let secretPw: string;
  let secretSql: string;
  let secretHost: string;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    secretPw = `mysql_pw_${randomBytes(8).toString('hex')}`;
    secretSql = `SELECT secret_col FROM payroll_${randomBytes(4).toString('hex')} WHERE token='${randomBytes(6).toString('hex')}'`;
    secretHost = `priv-db-${randomBytes(4).toString('hex')}.corp.internal`;
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(securityEventService, 'record').mockResolvedValue(undefined);
    vi.spyOn(hertzBeatRuntime, 'isCachedDbEnabled').mockReturnValue(false);
    vi.spyOn(hertzBeatRuntime, 'resolve').mockResolvedValue(null as never);
    vi.spyOn(databaseService, 'isOnDemandMode').mockReturnValue(true);
    vi.spyOn(databaseSnapshots, 'databaseMonitoringApp').mockResolvedValue('mysql');
    vi.spyOn(actorContextService, 'revalidateActor').mockImplementation(async (actor) => actor);
    vi.spyOn(instanceAccessLifecycle, 'track').mockImplementation(async (_id, fn) => fn());
    vi.spyOn(instanceAccessLifecycle, 'assertAvailable').mockResolvedValue(undefined);
    vi.spyOn(instanceDatabaseService, 'getInstancePassword').mockResolvedValue(secretPw);
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    vi.restoreAllMocks();
  });

  it('allows non-production managed loopback instances (localhost, 127.0.0.1, ::1) aligned with databaseService', async () => {
    for (const host of ['localhost', '127.0.0.1', '::1']) {
      vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
        id: 101,
        db_type: 'mysql',
        host,
        port: 3306,
        database_name: 'orders',
        username: 'slide_ro',
      } as never);
      const client = makeMockClient(async () => [[], []]);
      const connect = vi.fn(async () => client as never);
      const tool = createReadMysqlActivityTool({ profileVersion: 5, connect });

      const res = await tool.handler({ instance_id: 101 }, makeContext());
      expect(res.success, `host=${host}`).toBe(true);
      expect(connect).toHaveBeenCalledTimes(1);
      const connectArg = (connect.mock.calls[0] as unknown as [{ host: string; port: number }])[0];
      expect(['127.0.0.1', '::1']).toContain(connectArg.host);
      expect(connectArg.port).toBe(3306);
      expect(client.destroy).toHaveBeenCalledTimes(1);
    }
  });

  it('strictly denies loopback in production (NODE_ENV=production) and always denies metadata 169.254.169.254 in all envs', async () => {
    const cases: Array<{ env: string; host: string; expectedCode: string }> = [
      { env: 'production', host: 'localhost', expectedCode: 'DB_TARGET_INVALID_HOST' },
      { env: 'production', host: '127.0.0.1', expectedCode: 'DB_TARGET_ADDRESS_DENIED' },
      { env: 'production', host: '::1', expectedCode: 'DB_TARGET_ADDRESS_DENIED' },
      { env: 'test', host: '169.254.169.254', expectedCode: 'DB_TARGET_ADDRESS_DENIED' },
      { env: 'production', host: '169.254.169.254', expectedCode: 'DB_TARGET_ADDRESS_DENIED' },
    ];

    for (const tc of cases) {
      process.env.NODE_ENV = tc.env;
      warnSpy.mockClear();
      vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
        id: 101,
        db_type: 'mysql',
        host: tc.host,
        port: 3306,
        database_name: 'orders',
        username: 'slide_ro',
      } as never);
      const connect = vi.fn();
      const tool = createReadMysqlActivityTool({ profileVersion: 5, connect: connect as never });

      const res = await tool.handler({ instance_id: 101 }, makeContext());
      expect(res, `${tc.env}:${tc.host}`).toMatchObject({
        success: false,
        errorCode: tc.expectedCode,
        details: {
          category: 'target_policy_denied',
          dbType: 'mysql',
          reasonCode: tc.expectedCode,
        },
      });
      expect(connect).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        '[InvestigationActivityTool] Direct activity read failed',
        expect.objectContaining({
          toolName: 'read_mysql_activity',
          dbType: 'mysql',
          instanceId: 101,
          category: 'target_policy_denied',
          errorCode: tc.expectedCode,
          safeDriverCode: tc.expectedCode,
        }),
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(tc.host);
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secretPw);
    }
  });

  it('classifies non-auth vs auth failures distinctly with zero credential, DSN, host, or SQL leakage', async () => {
    vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
      id: 101,
      db_type: 'mysql',
      host: '10.10.0.5',
      port: 3306,
      database_name: 'orders',
      username: 'slide_ro',
    } as never);

    const secretDsn = ['mysql', '://slide_ro:', secretPw, '@', secretHost, ':3306/orders'].join('');
    const scenarios: Array<{
      name: string;
      failOn: 'connect' | 'query';
      error: unknown;
      expectedCode: string;
      expectedCategory: string;
      expectedReason?: string;
    }> = [
      {
        name: 'performance_schema privilege denied (ER_TABLEACCESS_DENIED_ERROR)',
        failOn: 'query',
        error: Object.assign(
          new Error(`SELECT command denied to user 'slide_ro'@'${secretHost}' for table 'threads' (${secretSql})`),
          { code: 'ER_TABLEACCESS_DENIED_ERROR', errno: 1142 },
        ),
        expectedCode: 'INVESTIGATION_VIEW_OR_PRIVILEGE_UNAVAILABLE',
        expectedCategory: 'view_or_privilege_unavailable',
        expectedReason: 'ER_TABLEACCESS_DENIED_ERROR',
      },
      {
        name: 'performance_schema database access denied (ER_DBACCESS_DENIED_ERROR must NOT be misclassified as auth)',
        failOn: 'query',
        error: Object.assign(
          new Error(`Access denied for user 'slide_ro'@'${secretHost}' to database 'performance_schema'`),
          { code: 'ER_DBACCESS_DENIED_ERROR', errno: 1044 },
        ),
        expectedCode: 'INVESTIGATION_VIEW_OR_PRIVILEGE_UNAVAILABLE',
        expectedCategory: 'view_or_privilege_unavailable',
        expectedReason: 'ER_DBACCESS_DENIED_ERROR',
      },
      {
        name: 'performance_schema table missing (ER_NO_SUCH_TABLE)',
        failOn: 'query',
        error: Object.assign(
          new Error(`Table 'performance_schema.threads' doesn't exist (${secretDsn})`),
          { code: 'ER_NO_SUCH_TABLE', errno: 1146 },
        ),
        expectedCode: 'INVESTIGATION_VIEW_OR_PRIVILEGE_UNAVAILABLE',
        expectedCategory: 'view_or_privilege_unavailable',
        expectedReason: 'ER_NO_SUCH_TABLE',
      },
      {
        name: 'performance_schema disabled (ER_FEATURE_DISABLED)',
        failOn: 'query',
        error: Object.assign(
          new Error(`The 'performance_schema' feature is disabled (${secretDsn})`),
          { code: 'ER_FEATURE_DISABLED', errno: 1289 },
        ),
        expectedCode: 'INVESTIGATION_VIEW_OR_PRIVILEGE_UNAVAILABLE',
        expectedCategory: 'view_or_privilege_unavailable',
        expectedReason: 'ER_FEATURE_DISABLED',
      },
      {
        name: 'query timeout (PROTOCOL_SEQUENCE_TIMEOUT)',
        failOn: 'query',
        error: Object.assign(
          new Error(`Query inactivity timeout on ${secretDsn} running ${secretSql}`),
          { code: 'PROTOCOL_SEQUENCE_TIMEOUT' },
        ),
        expectedCode: 'INVESTIGATION_TIMEOUT',
        expectedCategory: 'timeout',
        expectedReason: 'PROTOCOL_SEQUENCE_TIMEOUT',
      },
      {
        name: 'network unreachable (AggregateError ECONNREFUSED)',
        failOn: 'connect',
        error: new AggregateError(
          [Object.assign(new Error(`connect ECONNREFUSED ${secretHost}:3306 (${secretDsn})`), { code: 'ECONNREFUSED' })],
          `connect ECONNREFUSED ${secretDsn}`,
        ),
        expectedCode: 'INVESTIGATION_NETWORK_UNREACHABLE',
        expectedCategory: 'network_unreachable',
        expectedReason: 'ECONNREFUSED',
      },
      {
        name: 'database auth failure (ER_ACCESS_DENIED_ERROR)',
        failOn: 'connect',
        error: Object.assign(
          new Error(`Access denied for user 'slide_ro'@'${secretHost}' (using password: YES) ${secretDsn}`),
          { code: 'ER_ACCESS_DENIED_ERROR', errno: 1045 },
        ),
        expectedCode: 'INVESTIGATION_DB_AUTH_FAILED',
        expectedCategory: 'db_auth_failed',
        expectedReason: 'ER_ACCESS_DENIED_ERROR',
      },
      {
        name: 'unknown failure with injected password/DSN/SQL and adversarial error name/code',
        failOn: 'query',
        error: Object.assign(
          new Error(`Unexpected failure for ${secretDsn} executing ${secretSql}`),
          { name: `SecretName_${secretPw}`, code: `BAD_${secretPw}` },
        ),
        expectedCode: 'MYSQL_INVESTIGATION_UNAVAILABLE',
        expectedCategory: 'unknown',
      },
    ];

    for (const sc of scenarios) {
      warnSpy.mockClear();
      const client = makeMockClient(async (opts) => {
        if (opts.sql === 'START TRANSACTION READ ONLY') return [[], []];
        throw sc.error;
      });
      const connect = vi.fn(async () => {
        if (sc.failOn === 'connect') throw sc.error;
        return client as never;
      });
      const tool = createReadMysqlActivityTool({ profileVersion: 5, connect });

      const res = await tool.handler({ instance_id: 101 }, makeContext());
      expect(res, sc.name).toMatchObject({
        success: false,
        errorCode: sc.expectedCode,
        details: {
          category: sc.expectedCategory,
          dbType: 'mysql',
          ...(sc.expectedReason ? { reasonCode: sc.expectedReason } : {}),
        },
      });
      expect(warnSpy, sc.name).toHaveBeenCalledTimes(1);
      const loggedPayload = warnSpy.mock.calls[0]![1] as Record<string, unknown>;
      expect(loggedPayload).toMatchObject({
        toolName: 'read_mysql_activity',
        dbType: 'mysql',
        instanceId: 101,
        investigationId: 'inv-mysql-1255',
        category: sc.expectedCategory,
        errorCode: sc.expectedCode,
      });

      const combinedOutput = JSON.stringify({ res, log: warnSpy.mock.calls });
      expect(combinedOutput, `${sc.name} password leak`).not.toContain(secretPw);
      expect(combinedOutput, `${sc.name} DSN leak`).not.toContain(secretDsn);
      expect(combinedOutput, `${sc.name} SQL leak`).not.toContain(secretSql);
      expect(combinedOutput, `${sc.name} host leak`).not.toContain(secretHost);
    }
  });

  it('classifies credential rotation, actor revalidation, instance removal, platform unavailable, and mid-query abort cleanly', async () => {
    vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
      id: 101,
      db_type: 'mysql',
      host: '10.10.0.5',
      port: 3306,
      database_name: 'orders',
      username: 'slide_ro',
    } as never);
    const tool = createReadMysqlActivityTool({ profileVersion: 5, connect: vi.fn() as never });

    vi.spyOn(instanceDatabaseService, 'getInstancePassword').mockRejectedValueOnce(new CredentialRotationRequiredError());
    expect(await tool.handler({ instance_id: 101 }, makeContext())).toMatchObject({
      success: false,
      errorCode: 'CREDENTIAL_ROTATION_REQUIRED',
      details: { category: 'credential_rotation_required', dbType: 'mysql' },
    });

    vi.spyOn(actorContextService, 'revalidateActor').mockRejectedValueOnce(new ActorAuthenticationError());
    expect(await tool.handler({ instance_id: 101 }, makeContext())).toMatchObject({
      success: false,
      errorCode: 'INVESTIGATION_ACTOR_REVALIDATION_FAILED',
      details: { category: 'actor_auth_failed', dbType: 'mysql' },
    });

    vi.spyOn(actorContextService, 'revalidateActor').mockRejectedValueOnce(new PlatformUnavailableError());
    expect(await tool.handler({ instance_id: 101 }, makeContext())).toMatchObject({
      success: false,
      errorCode: 'INVESTIGATION_PLATFORM_UNAVAILABLE',
      details: { category: 'platform_unavailable', dbType: 'mysql' },
    });

    vi.spyOn(instanceAccessLifecycle, 'assertAvailable').mockRejectedValueOnce(new Error('INSTANCE_REMOVED'));
    expect(await tool.handler({ instance_id: 101 }, makeContext())).toMatchObject({
      success: false,
      errorCode: 'INVESTIGATION_INSTANCE_REMOVED',
      details: { category: 'instance_removed', dbType: 'mysql' },
    });

    // Mid-query abort during optional section must not silently degrade to partial success
    const controller = new AbortController();
    let callIdx = 0;
    const abortClient = makeMockClient(async () => {
      callIdx++;
      if (callIdx <= 2) return [[], []];
      controller.abort(new Error('INVESTIGATION_CANCELLED'));
      throw Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' });
    });
    const abortTool = createReadMysqlActivityTool({
      profileVersion: 5,
      connect: vi.fn(async () => abortClient as never),
    });
    expect(await abortTool.handler({ instance_id: 101 }, makeContext({ signal: controller.signal }))).toMatchObject({
      success: false,
      errorCode: 'INVESTIGATION_ABORTED',
      details: { category: 'aborted', dbType: 'mysql' },
    });
  });

  it('sanitizes degraded_sections reasons in v5 optional queries so raw error codes never leak secrets', async () => {
    vi.spyOn(instanceDatabaseService, 'getPublicConnectionMetadata').mockResolvedValue({
      id: 101,
      db_type: 'mysql',
      host: '10.10.0.5',
      port: 3306,
      database_name: 'orders',
      username: 'slide_ro',
    } as never);
    let callIdx = 0;
    const client = makeMockClient(async () => {
      callIdx++;
      if (callIdx <= 2) return [[], []];
      if (callIdx === 3) {
        throw Object.assign(new Error(`denied ${secretPw}`), { code: 'ER_TABLEACCESS_DENIED_ERROR' });
      }
      if (callIdx === 4) {
        throw Object.assign(new Error(`secret ${secretPw}`), { code: `LEAK_${secretPw}` });
      }
      throw new Error('Query timed out');
    });
    const tool = createReadMysqlActivityTool({
      profileVersion: 5,
      connect: vi.fn(async () => client as never),
    });

    const res = await tool.handler({ instance_id: 101 }, makeContext());
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      degraded_sections: [
        { section: 'session_states', reason: 'ER_TABLEACCESS_DENIED_ERROR' },
        { section: 'active_transactions', reason: 'QUERY_UNAVAILABLE' },
        { section: 'lock_wait_chains', reason: 'QUERY_TIMEOUT' },
      ],
    });
    expect(JSON.stringify(res)).not.toContain(secretPw);
  });
});
