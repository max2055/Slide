import { afterEach, expect, it, vi } from 'vitest';
import { deliveryStore } from './delivery-store.js';
import { workflowExecution } from './execution-context.js';
import { JobRegistry } from './job-registry.js';
import { registerWorkflowHandlers } from './register-workflow-handlers.js';

const keys = [
  'fault.diagnose-unhealthy', 'database.logs.collect', 'capacity.collect', 'baseline.cleanup', 'alert.evaluate',
  'capacity.consistency', 'report.schedule', 'report.occurrence', 'notification.dispatch', 'notification.deliver', 'report.notify',
];
function setup() {
  const events: string[] = [];
  const controller = new AbortController();
  const context = { signal: controller.signal, workerId: 'test', fencingToken: 7 };
  const step = (name: string) => vi.fn(async (..._args: unknown[]) => {
    expect(workflowExecution.getStore()).toBe(context);
    events.push(name);
  });
  const actions = {
    fault: step('fault'), collect: step('collect'), cleanup: step('cleanup'), evaluate: step('evaluate'),
    logCollection: vi.fn(async (_signal?: AbortSignal) => ({ succeeded: 1, unavailable: 0, failed: 0 })),
    capacityEnqueue: step('capacityEnqueue'), consistency: step('consistency'),
    pending: step('pending'), dispatchEnqueue: step('dispatchEnqueue'), reportEnqueue: step('reportEnqueue'),
  };
  const occurrences = { lastOccurrence: vi.fn(async () => null), schedule: vi.fn(async () => true), savedReport: vi.fn(), createReport: vi.fn(), updateReport: vi.fn(), claim: vi.fn(), complete: vi.fn(), fail: vi.fn() };
  const deps = {
    faultDiagnosisService: { diagnoseUnhealthyInstances: actions.fault },
    databaseLogService: { collectLogs: actions.logCollection },
    monitorCollector: { collectCapacityNow: actions.collect },
    baselineCalculator: { cleanupOldBaselines: actions.cleanup },
    alertEngine: { triggerEvaluation: actions.evaluate },
    workflowStore: { enqueue: actions.capacityEnqueue },
    capacityConsistencyMonitor: { runOnce: actions.consistency },
    notificationScheduler: { enqueuePending: actions.pending },
    enqueueNotificationDispatch: actions.dispatchEnqueue,
    reportSchedule: {
      reportConfigService: { getEnabledConfigs: vi.fn(async () => []) },
      serverReportService: { generateAndPersist: vi.fn() }, reportService: { generateReport: vi.fn() },
      enqueueReportSchedule: actions.reportEnqueue,
      createOccurrenceStore: vi.fn(() => occurrences),
    },
    notificationDatabaseService: { getAlertById: vi.fn(async () => null), getChannelById: vi.fn(async () => null) },
    notificationService: { send: vi.fn(), buildMessage: vi.fn() },
    reportDatabaseService: { getReportById: vi.fn(async () => null) },
  } satisfies Parameters<typeof registerWorkflowHandlers>[1];
  const registry = new JobRegistry();
  const register = vi.spyOn(registry, 'register');
  registerWorkflowHandlers(registry, deps);
  const run = (type: string, payload = {}) => registry.execute({ id: 'job', type, payload, attempts: 1, maxAttempts: 5, fencingToken: 7 }, context);
  return { events, controller, context, actions, deps, occurrences, registry, register, run };
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it.each([
  ['success', 1, 0, 0],
  ['partial', 1, 1, 1],
  ['failure', 0, 1, 0],
  ['failure', 0, 0, 1],
] as const)('records %s business evidence for database log collection', async (status, succeeded, unavailable, failed) => {
  const h = setup();
  const data = { succeeded, unavailable, failed };
  h.actions.logCollection.mockResolvedValueOnce(data);
  const type = 'database.logs.collect';
  expect(await h.registry.executeWithResult({ id: 'run', type, payload: {}, attempts: 1, maxAttempts: 1, fencingToken: 7 }, h.context))
    .toMatchObject({ status, result: { handler: type, data } });
  expect(h.actions.logCollection).toHaveBeenCalledExactlyOnceWith(h.context.signal);
  expect(h.actions.capacityEnqueue).not.toHaveBeenCalled();
});

it('registers exactly the ordered keys without executing handlers, querying stores or creating occurrence stores', () => {
  const h = setup();
  expect(h.register.mock.calls.map(([key]) => key)).toEqual(keys);
  for (const key of keys) expect(h.registry.has(key)).toBe(true);
  for (const action of Object.values(h.actions)) expect(action).not.toHaveBeenCalled();
  for (const service of [h.deps.reportSchedule.reportConfigService, h.deps.notificationDatabaseService, h.deps.reportDatabaseService, h.deps.notificationService]) {
    for (const method of Object.values(service)) expect(method).not.toHaveBeenCalled();
  }
  expect(h.deps.reportSchedule.createOccurrenceStore).not.toHaveBeenCalled();
  expect(h.events).toEqual([]);
});
it('registers System ingestion only with an explicitly bound handler and preserves its job context', async () => {
  const h = setup();
  const execute = vi.fn(async () => ({ disposition: 'suppressed' })), handler = vi.fn(() => execute);
  const registry = new JobRegistry();
  registerWorkflowHandlers(registry, { ...h.deps, systemEventBridge: { handler } });
  expect(execute).not.toHaveBeenCalled();
  await registry.execute({id:'job',type:'system.event.ingest',payload:{},attempts:1,maxAttempts:5,fencingToken:7},h.context);
  expect(execute).toHaveBeenCalledWith({}, expect.objectContaining({type:'system.event.ingest'}), h.context);
});

const simple = [
  ['fault.diagnose-unhealthy', 'fault'], ['capacity.collect', 'collect'],
  ['baseline.cleanup', 'cleanup'], ['alert.evaluate', 'evaluate'],
] as const;
it.each(simple)('%s awaits its service with no arguments and propagates the same rejection', async (key, action) => {
  const h = setup();
  let release!: () => void;
  h.actions[action].mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  let completed = false;
  const running = h.run(key).then(() => { completed = true; });
  await Promise.resolve();
  expect(completed).toBe(false);
  expect(h.actions[action]).toHaveBeenCalledWith();
  release(); await running;
  const error = new Error(action);
  h.actions[action].mockRejectedValueOnce(error);
  await expect(h.run(key)).rejects.toBe(error);
  await h.run(key);
  expect(h.events).toEqual([action]);
});
it.each(keys)('%s does not invoke dependencies when already cancelled', async key => {
  const h = setup(); const reason = new Error('cancelled'); h.controller.abort(reason);
  await expect(h.run(key)).rejects.toBe(reason);
  expect(h.events).toEqual([]);
  expect(h.deps.reportSchedule.createOccurrenceStore).not.toHaveBeenCalled();
  expect(h.deps.notificationDatabaseService.getChannelById).not.toHaveBeenCalled();
});
it.each(simple)('%s preserves cancellation after its awaited service', async (key, action) => {
  const h = setup(); const reason = new Error('cancelled');
  h.actions[action].mockImplementationOnce(async () => { h.controller.abort(reason); });
  await expect(h.run(key)).rejects.toBe(reason);
  expect(h.actions[action]).toHaveBeenCalledWith();
});
it('enqueues the 300-second capacity successor before running the monitor with the original signal', async () => {
  vi.useFakeTimers(); vi.setSystemTime(1_000);
  const h = setup(); await h.run('capacity.consistency');
  expect(h.events).toEqual(['capacityEnqueue', 'consistency']);
  expect(h.actions.capacityEnqueue).toHaveBeenCalledWith({
    id: 'capacity-consistency-1', type: 'capacity.consistency', schemaVersion: 1,
    payload: {}, idempotencyKey: 'capacity-consistency:1', maxAttempts: 5, availableAt: new Date(301_000),
  });
  expect(h.actions.consistency).toHaveBeenCalledWith(h.context.signal);
});
it('persists the 10-second successor before scanning pending notifications (#396)', async () => {
  vi.useFakeTimers(); vi.setSystemTime(1_000);
  const h = setup();
  h.actions.pending.mockImplementationOnce(async () => { h.events.push('pending'); vi.setSystemTime(5_000); });
  await h.run('notification.dispatch');
  expect(h.events).toEqual(['dispatchEnqueue', 'pending']);
  expect(h.actions.pending).toHaveBeenCalledWith(h.context.signal);
  expect(h.actions.dispatchEnqueue).toHaveBeenCalledWith(new Date(11_000));
});
const recurring = [
  ['capacity.consistency', 'capacityEnqueue', 'consistency'],
  ['notification.dispatch', 'dispatchEnqueue', 'pending'],
] as const;
it.each(recurring)('%s waits for the first step and honours cancellation before the second', async (key, first, second) => {
  const h = setup(); let release!: () => void;
  h.actions[first].mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  const running = h.run(key);
  expect(h.actions[second]).not.toHaveBeenCalled();
  const reason = new Error('cancelled'); h.controller.abort(reason); release();
  await expect(running).rejects.toBe(reason);
  expect(h.actions[second]).not.toHaveBeenCalled();
});
it.each(recurring)('%s propagates either awaited failure without doing later work', async (key, first, second) => {
  for (const stage of [first, second]) {
    const h = setup(); const reason = new Error(stage);
    h.actions[stage].mockRejectedValueOnce(reason);
    await expect(h.run(key)).rejects.toBe(reason);
    expect(h.actions[first]).toHaveBeenCalledTimes(1);
    expect(h.actions[second]).toHaveBeenCalledTimes(stage === first ? 0 : 1);
  }
});
it.each(recurring)('%s awaits the final step and preserves cancellation at completion', async (key, _first, second) => {
  const h = setup(); let release!: () => void;
  h.actions[second].mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  let completed = false;
  const running = h.run(key).finally(() => { completed = true; });
  await Promise.resolve(); await Promise.resolve();
  expect(h.actions[second]).toHaveBeenCalledTimes(1); expect(completed).toBe(false);
  const reason = new Error('cancelled'); h.controller.abort(reason); release();
  await expect(running).rejects.toBe(reason);
});
it('connects the existing report registrar to the supplied lazy dependencies', async () => {
  vi.useFakeTimers(); vi.setSystemTime(1_000);
  const h = setup(); await h.run('report.schedule');
  expect(h.actions.reportEnqueue).toHaveBeenCalledWith(new Date(61_000));
  expect(h.deps.reportSchedule.createOccurrenceStore).toHaveBeenCalledTimes(1);
  expect(h.deps.reportSchedule.reportConfigService.getEnabledConfigs).toHaveBeenCalledWith();
  expect(h.actions.reportEnqueue).toHaveBeenCalledBefore(h.deps.reportSchedule.createOccurrenceStore);
});
it.each(['notification.deliver', 'report.notify'])('connects %s to the existing sender registrar without real delivery', async key => {
  const snapshot = vi.spyOn(deliveryStore, 'snapshot').mockResolvedValue(null);
  const acquire = vi.spyOn(deliveryStore, 'acquire').mockResolvedValue(null);
  const h = setup(); await h.run(key, { alertId: 12, reportId: 13, channelId: 8 });
  expect(snapshot).toHaveBeenCalledWith(key === 'report.notify' ? 'report:13:8' : 'notification:12:8');
  expect(h.deps.notificationDatabaseService.getChannelById).toHaveBeenCalledWith(8);
  if (key === 'report.notify') expect(h.deps.reportDatabaseService.getReportById).toHaveBeenCalledWith(13);
  else expect(h.deps.notificationDatabaseService.getAlertById).toHaveBeenCalledWith(12);
  expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ type: key }), h.context, null);
  expect(h.deps.notificationService.send).not.toHaveBeenCalled();
});

it.each([
  [{ success: false, error: 'SQL_ERROR' }, 'failure'],
  [{ succeeded: 1, failed: 1 }, 'partial'],
  [{ succeeded: 0, failed: 2 }, 'failure'],
  [{ succeeded: 2, failed: 0 }, 'success'],
] as const)('returns native business evidence %j without using handler exit as success', async (data, status) => {
  const h = setup(); h.actions.collect.mockResolvedValueOnce(data as never);
  expect(await h.registry.executeWithResult({ id: 'run', type: 'capacity.collect', payload: {}, attempts: 1, maxAttempts: 1, fencingToken: 7 }, h.context))
    .toEqual({ status, summary: `capacity.collect: ${status}`, result: { handler: 'capacity.collect', data } });
});
it('does not invent native completion when a handler returns no evidence', async () => {
  const h = setup();
  expect(await h.registry.executeWithResult({ id: 'run', type: 'capacity.collect', payload: {}, attempts: 1, maxAttempts: 1, fencingToken: 7 }, h.context)).toBeUndefined();
});

it('logs actual slow-query results for the worker and skips writes on lease takeover', async () => {
  const h = setup();
  const next = vi.fn(async () => {});
  const collect = vi.fn(async () => ({
    succeeded: 2, failed: 1, unknownWrites: 0, emptySources: 0, unavailableSources: 0, enumerationFailed: false,
  }));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const registry = new JobRegistry();
  registerWorkflowHandlers(registry, { ...h.deps, workflowStore: { enqueue: next },
    monitorCollector: { ...h.deps.monitorCollector, collectSlowQueriesNow: collect } });
  const type = 'diagnostic.slow-queries';
  const job = { id: 'slow-query-collection-fixture', type, payload: {}, attempts: 1, maxAttempts: 3, fencingToken: 7 };
  await registry.execute(job, h.context);
  expect(collect).toHaveBeenCalledOnce();
  expect(next).toHaveBeenCalledBefore(collect);
  expect(warn).toHaveBeenCalledWith('[SlowQueryCollection]', expect.objectContaining({
    jobId: job.id, status: 'partial', succeeded: 2, failed: 1,
  }));
  await registry.execute({ ...job, attempts: 2 }, h.context);
  expect(collect).toHaveBeenCalledOnce();
  expect(next).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenLastCalledWith('[SlowQueryCollection]', {
    jobId: job.id, status: 'unknown', reason: 'PREVIOUS_ATTEMPT_OUTCOME_UNKNOWN',
  });
});

it('keeps a successor and propagates every one of five consecutive scan failures (#396)', async () => {
  const h = setup();
  h.actions.pending.mockRejectedValue(new Error('SCAN_UNAVAILABLE'));
  for (let attempt = 0; attempt < 5; attempt++) {
    await expect(h.run('notification.dispatch')).rejects.toThrow('SCAN_UNAVAILABLE');
  }
  expect(h.actions.dispatchEnqueue).toHaveBeenCalledTimes(5);
  expect(h.actions.pending).toHaveBeenCalledTimes(5);
});

it('retires existing monitoring jobs with explicit evidence and retains unrelated workflows', async () => {
  const h = setup();
  const registry = new JobRegistry();
  const collectSlowQueriesNow = vi.fn();
  registerWorkflowHandlers(registry, { ...h.deps, monitoringCutover: true,
    monitorCollector: { ...h.deps.monitorCollector, collectSlowQueriesNow } });
  const run = (type: string) => registry.executeWithResult({ id: 'pending', type, payload: {},
    attempts: 1, maxAttempts: 3, fencingToken: 7 }, h.context);
  for (const type of ['capacity.collect', 'alert.evaluate', 'capacity.consistency', 'diagnostic.slow-queries', 'fault.diagnose-unhealthy', 'notification.dispatch']) {
    expect(await run(type)).toMatchObject({ status: 'failure', result: { handler: type, reason: 'SLIDE_MONITORING_CUTOVER' } });
  }
  expect(collectSlowQueriesNow).not.toHaveBeenCalled();
  expect(h.actions.capacityEnqueue).not.toHaveBeenCalled();
  expect(h.actions.dispatchEnqueue).not.toHaveBeenCalled();
  expect(h.actions.pending).not.toHaveBeenCalled();
  expect(h.events).toEqual([]);
  expect(await run('database.logs.collect')).toMatchObject({ status: 'success' });
  await run('baseline.cleanup');
  expect(h.events).toEqual(['cleanup']);
});
