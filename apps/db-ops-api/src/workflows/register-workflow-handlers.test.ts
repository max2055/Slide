import { afterEach, expect, it, vi } from 'vitest';
import { deliveryStore } from './delivery-store.js';
import { workflowExecution } from './execution-context.js';
import { JobRegistry } from './job-registry.js';
import { registerWorkflowHandlers } from './register-workflow-handlers.js';

const retiredKeys = [
  'database.logs.collect',
  'fault.diagnose-unhealthy', 'diagnostic.slow-queries', 'capacity.collect', 'alert.evaluate',
  'capacity.consistency', 'notification.dispatch',
] as const;
const keys = [
  'baseline.cleanup',
  ...retiredKeys, 'metrics.collect', 'metrics.retention', 'metrics.collect_now',
  'report.schedule', 'report.occurrence', 'notification.deliver', 'report.notify',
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
    cleanup: step('cleanup'),
    logCollection: vi.fn(async (_signal?: AbortSignal) => ({ succeeded: 1, unavailable: 0, failed: 0 })),
    reportEnqueue: step('reportEnqueue'),
  };
  const occurrences = { lastOccurrence: vi.fn(async () => null), schedule: vi.fn(async () => true), savedReport: vi.fn(), createReport: vi.fn(), updateReport: vi.fn(), claim: vi.fn(), complete: vi.fn(), fail: vi.fn() };
  const deps = {
    databaseLogService: { collectLogs: actions.logCollection },
    baselineCalculator: { cleanupOldBaselines: actions.cleanup },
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

it('retires database.logs.collect without invoking persistent database log collection', async () => {
  const h = setup();
  const type = 'database.logs.collect';
  expect(await h.registry.executeWithResult({ id: 'run', type, payload: {}, attempts: 1, maxAttempts: 1, fencingToken: 7 }, h.context))
    .toMatchObject({ status: 'failure', result: { handler: type, reason: 'SLIDE_MONITORING_CUTOVER' } });
  expect(h.actions.logCollection).not.toHaveBeenCalled();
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
  await registry.execute({ id: 'job', type: 'system.event.ingest', payload: {}, attempts: 1, maxAttempts: 5, fencingToken: 7 }, h.context);
  expect(execute).toHaveBeenCalledWith({}, expect.objectContaining({ type: 'system.event.ingest' }), h.context);
});

it('baseline.cleanup awaits its service with no arguments and propagates the same rejection', async () => {
  const h = setup();
  let release!: () => void;
  h.actions.cleanup.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  let completed = false;
  const running = h.run('baseline.cleanup').then(() => { completed = true; });
  await Promise.resolve();
  expect(completed).toBe(false);
  expect(h.actions.cleanup).toHaveBeenCalledWith();
  release(); await running;
  const error = new Error('cleanup');
  h.actions.cleanup.mockRejectedValueOnce(error);
  await expect(h.run('baseline.cleanup')).rejects.toBe(error);
  await h.run('baseline.cleanup');
  expect(h.events).toEqual(['cleanup']);
});

it.each(['database.logs.collect', 'baseline.cleanup', 'report.schedule', 'report.occurrence', 'notification.deliver', 'report.notify'])('%s does not invoke dependencies when already cancelled', async key => {
  const h = setup(); const reason = new Error('cancelled'); h.controller.abort(reason);
  await expect(h.run(key)).rejects.toBe(reason);
  expect(h.events).toEqual([]);
  expect(h.deps.reportSchedule.createOccurrenceStore).not.toHaveBeenCalled();
  expect(h.deps.notificationDatabaseService.getChannelById).not.toHaveBeenCalled();
});

it('baseline.cleanup preserves cancellation after its awaited service', async () => {
  const h = setup(); const reason = new Error('cancelled');
  h.actions.cleanup.mockImplementationOnce(async () => { h.controller.abort(reason); });
  await expect(h.run('baseline.cleanup')).rejects.toBe(reason);
  expect(h.actions.cleanup).toHaveBeenCalledWith();
});

it('connects the existing report registrar to the supplied lazy dependencies', async () => {
  vi.useFakeTimers(); vi.setSystemTime(1_000);
  const h = setup(); await h.run('report.schedule');
  expect(h.actions.reportEnqueue).toHaveBeenCalledWith(new Date(61_000));
  expect(h.deps.reportSchedule.createOccurrenceStore).toHaveBeenCalledTimes(1);
  expect(h.deps.reportSchedule.reportConfigService.getEnabledConfigs).toHaveBeenCalledWith();
  expect(h.actions.reportEnqueue).toHaveBeenCalledBefore(h.deps.reportSchedule.createOccurrenceStore);
});

it('connects report.notify to the sender registrar and retires alert notification.deliver without sending', async () => {
  const snapshot = vi.spyOn(deliveryStore, 'snapshot').mockResolvedValue(null);
  const acquire = vi.spyOn(deliveryStore, 'acquire').mockResolvedValue(null);
  const h = setup();
  await h.run('report.notify', { reportId: 13, channelId: 8 });
  expect(snapshot).toHaveBeenCalledWith('report:13:8');
  expect(h.deps.notificationDatabaseService.getChannelById).toHaveBeenCalledWith(8);
  expect(h.deps.reportDatabaseService.getReportById).toHaveBeenCalledWith(13);
  expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ type: 'report.notify' }), h.context, null);
  snapshot.mockClear();
  acquire.mockClear();
  await h.run('notification.deliver', { alertId: 12, channelId: 8 });
  expect(snapshot).not.toHaveBeenCalled();
  expect(acquire).not.toHaveBeenCalled();
  expect(h.deps.notificationService.send).not.toHaveBeenCalled();
});

it('deterministically retires legacy Slide monitoring jobs and retains active workflows', async () => {
  const h = setup();
  const run = (type: string) => h.registry.executeWithResult({ id: 'pending', type, payload: {},
    attempts: 1, maxAttempts: 3, fencingToken: 7 }, h.context);
  for (const type of retiredKeys) {
    expect(await run(type)).toMatchObject({ status: 'failure', result: { handler: type, reason: 'SLIDE_MONITORING_CUTOVER' } });
  }
  expect(await run('metrics.collect')).toBeUndefined();
  expect(await run('metrics.retention')).toBeUndefined();
  await expect(run('metrics.collect_now')).rejects.toThrow('METRIC_COLLECTION_DISABLED');
  expect(h.events).toEqual([]);
  await run('baseline.cleanup');
  expect(h.events).toEqual(['cleanup']);
});
