import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_AUTHORITY_WATCH_INITIAL_MS,
  DEFAULT_AUTHORITY_WATCH_MAX_MS,
  notifyInvestigationRequestWake,
  onInvestigationRequestWake,
  watchExecutionAuthority,
} from './execution-wake.js';
import { boundedInvestigationArguments } from './executor.js';
import { MysqlInvestigationStore } from './store.js';
import { createInvestigationWorkflowHandler } from './workflow-handler.js';
const now = Date.parse('2026-10-12T12:00:00Z'),
  budget = { maxBytes: 128_000, maxRows: 200, maxWindowMs: 3_600_000 };
describe('restricted investigation arguments', () => {
  it('rejects the originally emitted 24h server call and keeps the legal 1h call', () => {
    expect(() => boundedInvestigationArguments('get_server_metrics', { serverId: 3, range: '24h' }, budget, now)).toThrow('INVESTIGATION_TOOL_WINDOW_LIMIT');
    expect(boundedInvestigationArguments('get_server_metrics', { serverId: 3, range: '1h' }, budget, now).targets).toEqual([{ type: 'server', id: 3 }]);
  });
  it('resolves exact trusted resource IDs', () => {
    expect(boundedInvestigationArguments('get_instance_summary', { instance_id: 101 }, budget, now).targets).toEqual([
      { type: 'instance', id: 101 },
    ]);
    expect(
      boundedInvestigationArguments(
        'get_resource_observations',
        { resourceType: 'server', resourceId: 201 },
        budget,
        now,
      ).targets,
    ).toEqual([{ type: 'server', id: 201 }]);
  });
  it.each([
    { instance_id: 101, instanceId: 103 },
    { instance_name: 'one' },
    { host: '127.0.0.1' },
    { sql: 'SELECT 1' },
    { resourceType: 'server', resourceId: 201, instance_id: 101 },
  ])('rejects ambiguous or arbitrary targets %j', (args) => {
    expect(() => boundedInvestigationArguments('query_metrics', args, budget, now)).toThrow();
  });
  it.each([
    { limit: 201 },
    { limit: 0 },
    { period: '7d' },
    { range: '24h' },
    { to: '2026-10-12T12:00:00Z' },
    { from: '2026-10-12T11:00:00Z', since: '2026-10-12T10:00:00Z' },
    { from: '2026-10-10T00:00:00Z', to: '2026-10-12T12:00:00Z' },
    { from: 'invalid' },
    { from: '2026-10-12T13:00:00Z' },
  ])('rejects out-of-budget windows/rows %j', (args) => {
    expect(() => boundedInvestigationArguments('query_metrics', args, budget, now)).toThrow();
  });
  it('bounds implicit history and alert defaults', () => {
    expect(
      boundedInvestigationArguments('query_metrics', { instance_id: 101, mode: 'history' }, budget, now).args,
    ).toMatchObject({ from: '2026-10-12T11:00:00.000Z', to: '2026-10-12T12:00:00.000Z' });
    expect(boundedInvestigationArguments('list_active_alerts', {}, budget, now).args).toMatchObject({
      limit: 100,
      since: '2026-10-12T11:00:00.000Z',
    });
  });
  it('rejects input size before target resolution', () => {
    expect(() =>
      boundedInvestigationArguments('get_instance_summary', { text: 'x'.repeat(budget.maxBytes) }, budget, now),
    ).toThrow('INVESTIGATION_TOOL_INPUT_LIMIT');
  });
  it('workflow payload cannot inject caller/provider parameters', async () => {
    const handler = createInvestigationWorkflowHandler(async () => {
      throw new Error('ENGINE_SHOULD_NOT_LOAD');
    });
    await expect(
      handler({ investigationId: 'id', requestId: 'request', actor: { id: 1 } }, {} as never, {} as never),
    ).rejects.toThrow('INVESTIGATION_JOB_INVALID');
  });
});

describe('trusted investigation context configuration', () => {
  it.each([
    [undefined, undefined, 16000, undefined],
    [1048576, undefined, 16000, undefined],
    [1048576, 100000, 105120, 100000],
    [64000, 100000, 64000, 100000],
    [undefined, 100000, 16000, 100000],
  ])('bounds provider %s and scoped input %s', async (window, input, expectedWindow, expectedInput) => {
    const { investigationContextLimits } = await import('./executor.js');
    expect(investigationContextLimits(window, input)).toEqual({ contextWindowTokens: expectedWindow,
      ...(expectedInput === undefined ? {} : { contextBlockLimit: expectedInput }) });
  });
  it.each([0, -1, 100001, 1.5, Infinity])('rejects invalid scoped input %s', async input => {
    const { investigationContextLimits } = await import('./executor.js');
    expect(() => investigationContextLimits(1048576, input)).toThrow('INVESTIGATION_CONTEXT_INPUT_LIMIT');
  });
});

describe('manual investigation default profile resolution', () => {
  it('selects ops v6 for Oracle and ops v5 for MySQL/PostgreSQL instances when synced or on-demand and keeps v1 for unsynced/other resources', async () => {
    const { databaseService } = await import('../database-service.js');
    const { InvestigationSessionBridge } = await import('./session-bridge.js');
    const mockPool = (rows: Array<{ id: number; db_type: string; hertzbeat_sync_status: string | null; hertzbeat_monitor_id: number | null }>) => ({
      execute: async () => [rows, []],
    }) as any;

    const spy = vi.spyOn(databaseService, 'isOnDemandMode').mockReturnValue(true);
    try {
      const mysqlBridge = new InvestigationSessionBridge(() => mockPool([{ id: 1, db_type: 'mysql', hertzbeat_sync_status: null, hertzbeat_monitor_id: null }]));
      expect(await mysqlBridge.defaultOpsProfileVersion([{ type: 'instance', id: 1 }])).toBe(5);
      expect(await mysqlBridge.defaultOpsProfileVersion([{ type: 'server', id: 9 }])).toBe(6);
      expect(await mysqlBridge.defaultOpsProfileVersion([{ type: 'network_device', id: 11 }])).toBe(6);
      expect(await mysqlBridge.defaultOpsProfileVersion([])).toBe(1);
      const pgOnDemandBridge = new InvestigationSessionBridge(() => mockPool([{ id: 3, db_type: 'postgresql', hertzbeat_sync_status: null, hertzbeat_monitor_id: null }]));
      expect(await pgOnDemandBridge.defaultOpsProfileVersion([{ type: 'instance', id: 3 }])).toBe(5);
      const oracleBridge = new InvestigationSessionBridge(() => mockPool([{ id: 2, db_type: 'oracle', hertzbeat_sync_status: null, hertzbeat_monitor_id: null }]));
      expect(await oracleBridge.defaultOpsProfileVersion([{ type: 'instance', id: 2 }])).toBe(6);
      const damengBridge = new InvestigationSessionBridge(() => mockPool([{ id: 8, db_type: 'dameng', hertzbeat_sync_status: null, hertzbeat_monitor_id: null }]));
      expect(await damengBridge.defaultOpsProfileVersion([{ type: 'instance', id: 8 }])).toBe(6);
      const mixedOracleMysqlBridge = new InvestigationSessionBridge(() => mockPool([
        { id: 1, db_type: 'mysql', hertzbeat_sync_status: null, hertzbeat_monitor_id: null },
        { id: 2, db_type: 'oracle', hertzbeat_sync_status: null, hertzbeat_monitor_id: null },
      ]));
      expect(await mixedOracleMysqlBridge.defaultOpsProfileVersion([{ type: 'instance', id: 1 }, { type: 'instance', id: 2 }])).toBe(6);
    } finally {
      spy.mockRestore();
    }

    const offSpy = vi.spyOn(databaseService, 'isOnDemandMode').mockReturnValue(false);
    try {
      const syncedPgBridge = new InvestigationSessionBridge(() => mockPool([{ id: 4, db_type: 'postgresql', hertzbeat_sync_status: 'synced', hertzbeat_monitor_id: 9001 }]));
      expect(await syncedPgBridge.defaultOpsProfileVersion([{ type: 'instance', id: 4 }])).toBe(5);
      const unsyncedPgBridge = new InvestigationSessionBridge(() => mockPool([{ id: 5, db_type: 'postgresql', hertzbeat_sync_status: 'none', hertzbeat_monitor_id: null }]));
      expect(await unsyncedPgBridge.defaultOpsProfileVersion([{ type: 'instance', id: 5 }])).toBe(1);
      const syncedOracleBridge = new InvestigationSessionBridge(() => mockPool([{ id: 6, db_type: 'oracle', hertzbeat_sync_status: 'synced', hertzbeat_monitor_id: 9002 }]));
      expect(await syncedOracleBridge.defaultOpsProfileVersion([{ type: 'instance', id: 6 }])).toBe(6);
      const unsyncedOracleBridge = new InvestigationSessionBridge(() => mockPool([{ id: 7, db_type: 'oracle', hertzbeat_sync_status: 'none', hertzbeat_monitor_id: null }]));
      expect(await unsyncedOracleBridge.defaultOpsProfileVersion([{ type: 'instance', id: 7 }])).toBe(1);
      const syncedDamengBridge = new InvestigationSessionBridge(() => mockPool([{ id: 9, db_type: 'dameng', hertzbeat_sync_status: 'synced', hertzbeat_monitor_id: 9003 }]));
      expect(await syncedDamengBridge.defaultOpsProfileVersion([{ type: 'instance', id: 9 }])).toBe(6);
      const unsyncedDamengBridge = new InvestigationSessionBridge(() => mockPool([{ id: 10, db_type: 'dameng', hertzbeat_sync_status: 'none', hertzbeat_monitor_id: null }]));
      expect(await unsyncedDamengBridge.defaultOpsProfileVersion([{ type: 'instance', id: 10 }])).toBe(1);
    } finally {
      offSpy.mockRestore();
    }
  });

  it('accepts explicit profileVersion 6 in InvestigationCreateRequestSchema and enforces case-reference egress on ops v2/v5/v6 (review #1246)', async () => {
    const { Value } = await import('@sinclair/typebox/value');
    const { InvestigationCreateRequestSchema } = await import('./http-contracts.js');
    const { profileSupportsCaseReferences } = await import('./executor.js');
    const baseReq = {
      title: 'Oracle 现场调查',
      goal: '核对锁等待链',
      profileId: 'ops',
      subject: { kind: 'resource', resource: { type: 'instance', id: 201 } },
      resourceRefs: [{ type: 'instance', id: 201, role: 'primary' }],
    };
    expect(Value.Check(InvestigationCreateRequestSchema, { ...baseReq, profileVersion: 6 })).toBe(true);
    expect(Value.Check(InvestigationCreateRequestSchema, { ...baseReq, profileVersion: 7 })).toBe(false);

    expect(profileSupportsCaseReferences({ id: 'ops', version: 1 })).toBe(false);
    expect(profileSupportsCaseReferences({ id: 'ops', version: 2 })).toBe(true);
    expect(profileSupportsCaseReferences({ id: 'ops', version: 3 })).toBe(false);
    expect(profileSupportsCaseReferences({ id: 'ops', version: 4 })).toBe(false);
    expect(profileSupportsCaseReferences({ id: 'ops', version: 5 })).toBe(true);
    expect(profileSupportsCaseReferences({ id: 'ops', version: 6 })).toBe(true);
    expect(profileSupportsCaseReferences({ id: 'system', version: 1 })).toBe(false);
  });
});

describe('investigation execution authority watcher', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const flushMicrotasks = async (turns = 6) => {
    for (let i = 0; i < turns; i++) await Promise.resolve();
  };

  it('wakes immediately on in-process request notification without waking unrelated requests', async () => {
    vi.useFakeTimers();
    const requestId = randomUUID();
    const otherId = randomUUID();
    const control = new AbortController();
    const check = vi.fn(async () => 'ok');
    const onFailure = vi.fn();
    const throwUnsub = onInvestigationRequestWake(requestId, () => {
      throw new Error('listener boom');
    });
    const watcher = watchExecutionAuthority({ requestId, signal: control.signal, check, onFailure });
    try {
      notifyInvestigationRequestWake(otherId);
      await flushMicrotasks();
      expect(check).toHaveBeenCalledTimes(0);

      notifyInvestigationRequestWake(requestId);
      await flushMicrotasks();
      expect(check).toHaveBeenCalledTimes(1);
      expect(onFailure).not.toHaveBeenCalled();

      // Wake resets the fallback timer rather than firing an extra duplicate immediately.
      await vi.advanceTimersByTimeAsync(DEFAULT_AUTHORITY_WATCH_INITIAL_MS - 1);
      expect(check).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      throwUnsub();
      await watcher.stop();
    }
  });

  it('coalesces multiple wakes arriving during an in-flight check into one immediate follow-up check', async () => {
    vi.useFakeTimers();
    const requestId = randomUUID();
    const control = new AbortController();
    let releaseFirst!: () => void;
    let calls = 0;
    const check = vi.fn(() => {
      calls++;
      if (calls === 1) {
        return new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.reject(new Error('INVESTIGATION_CANCELLED'));
    });
    const onFailure = vi.fn((error: unknown) => control.abort(error));
    const watcher = watchExecutionAuthority({ requestId, signal: control.signal, check, onFailure });
    try {
      await vi.advanceTimersByTimeAsync(DEFAULT_AUTHORITY_WATCH_INITIAL_MS);
      expect(check).toHaveBeenCalledTimes(1);

      notifyInvestigationRequestWake(requestId);
      notifyInvestigationRequestWake(requestId);
      notifyInvestigationRequestWake(requestId);
      await flushMicrotasks();
      expect(check).toHaveBeenCalledTimes(1);

      releaseFirst();
      await flushMicrotasks();
      expect(check).toHaveBeenCalledTimes(2);
      expect(control.signal.aborted).toBe(true);
      expect((control.signal.reason as Error).message).toBe('INVESTIGATION_CANCELLED');
      expect(onFailure).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      await watcher.stop();
    }
  });

  it('backs off fallback polling exponentially up to the bounded cap for cross-process updates', async () => {
    vi.useFakeTimers();
    expect(DEFAULT_AUTHORITY_WATCH_INITIAL_MS).toBe(250);
    expect(DEFAULT_AUTHORITY_WATCH_MAX_MS).toBe(2_000);
    const requestId = randomUUID();
    const control = new AbortController();
    const observedAt: number[] = [];
    const check = vi.fn(async () => {
      observedAt.push(Date.now());
    });
    const start = Date.now();
    const watcher = watchExecutionAuthority({ requestId, signal: control.signal, check, onFailure: vi.fn() });
    try {
      for (const step of [250, 500, 1_000, 2_000, 2_000]) {
        const before = observedAt.length;
        await vi.advanceTimersByTimeAsync(step - 1);
        expect(observedAt).toHaveLength(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(observedAt).toHaveLength(before + 1);
      }
      expect(observedAt.map((t) => t - start)).toEqual([250, 750, 1_750, 3_750, 5_750]);
    } finally {
      await watcher.stop();
    }
  });

  it('stops scheduling and ignores wakes on pre-aborted or externally aborted signals', async () => {
    vi.useFakeTimers();
    const preAborted = new AbortController();
    preAborted.abort(new Error('WORKFLOW_SHUTDOWN'));
    const preCheck = vi.fn(async () => {});
    const preId = randomUUID();
    const preWatcher = watchExecutionAuthority({ requestId: preId, signal: preAborted.signal, check: preCheck, onFailure: vi.fn() });
    notifyInvestigationRequestWake(preId);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(preCheck).not.toHaveBeenCalled();
    await preWatcher.stop();

    const control = new AbortController();
    const check = vi.fn(async () => {});
    const id = randomUUID();
    const watcher = watchExecutionAuthority({ requestId: id, signal: control.signal, check, onFailure: vi.fn() });
    control.abort(new Error('WORKFLOW_LEASE_LOST'));
    notifyInvestigationRequestWake(id);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(check).not.toHaveBeenCalled();
    await watcher.stop();
  });

  it('waits for an in-flight check on stop() and suppresses late failure notifications', async () => {
    vi.useFakeTimers();
    const requestId = randomUUID();
    const control = new AbortController();
    let rejectCheck!: (error: Error) => void;
    const check = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectCheck = reject; }));
    const onFailure = vi.fn();
    const watcher = watchExecutionAuthority({ requestId, signal: control.signal, check, onFailure });

    notifyInvestigationRequestWake(requestId);
    await flushMicrotasks();
    expect(check).toHaveBeenCalledTimes(1);

    let stopResolved = false;
    const stopping = watcher.stop().then(() => { stopResolved = true; });
    await flushMicrotasks();
    expect(stopResolved).toBe(false);

    rejectCheck(new Error('INVESTIGATION_RUN_INVALID'));
    await stopping;
    expect(stopResolved).toBe(true);
    expect(onFailure).not.toHaveBeenCalled();

    notifyInvestigationRequestWake(requestId);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('emits request wake from MysqlInvestigationStore.cancel() only after commit', async () => {
    const id = randomUUID();
    const requestId = randomUUID();
    const jobId = randomUUID();
    const events: string[] = [];
    const unsubscribe = onInvestigationRequestWake(requestId, () => events.push('wake'));
    const store = Object.create(MysqlInvestigationStore.prototype) as MysqlInvestigationStore;
    const internals = store as unknown as {
      authorize: (...args: unknown[]) => Promise<void>;
      load: (...args: unknown[]) => Promise<Record<string, unknown>>;
      transaction: <T>(work: (connection: unknown) => Promise<T>) => Promise<T>;
    };
    let shouldFailCommit = false;
    internals.authorize = async () => {};
    internals.load = async () => ({ id, activeRequestId: requestId });
    internals.transaction = async (work) => {
      const conn = {
        execute: async (sql: string) => {
          if (sql.includes('SELECT session_id FROM investigations')) return [[{ session_id: 'sess-1' }]];
          if (sql.includes('FROM investigation_requests')) {
            return [[{ id: requestId, investigation_id: id, job_id: jobId, actor_kind: 'user', actor_id: 1, message_id: 'm1', request_snapshot: {} }]];
          }
          if (sql.includes('FROM workflow_jobs')) {
            return [[{ id: jobId, state: 'running', attempts: 1, fencing_token: 1, lease_active: 1 }]];
          }
          return [{ affectedRows: 1 }];
        },
      };
      const value = await work(conn);
      events.push('commit');
      if (shouldFailCommit) throw new Error('COMMIT_FAILED');
      return value;
    };
    try {
      await store.cancel({ kind: 'user', id: 1 }, id, requestId);
      expect(events).toEqual(['commit', 'wake']);

      events.length = 0;
      shouldFailCommit = true;
      await expect(store.cancel({ kind: 'user', id: 1 }, id, requestId)).rejects.toThrow('COMMIT_FAILED');
      expect(events).toEqual(['commit']);
    } finally {
      unsubscribe();
    }
  });
});
