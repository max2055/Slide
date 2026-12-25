import { afterEach, expect, it, vi } from 'vitest';
import { deliveryStore } from './delivery-store.js';
import { workflowExecution } from './execution-context.js';
import { JobRegistry } from './job-registry.js';
import { registerWorkflowHandlers } from './register-workflow-handlers.js';

const retiredKeys = ['database.logs.collect', 'fault.diagnose-unhealthy', 'diagnostic.slow-queries', 'capacity.collect', 'alert.evaluate', 'capacity.consistency', 'notification.dispatch'] as const;
const keys = ['baseline.cleanup', ...retiredKeys, 'metrics.collect', 'metrics.retention', 'metrics.collect_now', 'report.schedule', 'report.occurrence', 'notification.deliver', 'report.notify'];

function setup() {
  const events: string[] = [], controller = new AbortController(), context = { signal: controller.signal, workerId: 'test', fencingToken: 7 };
  const step = (name: string) => vi.fn(async () => { expect(workflowExecution.getStore()).toBe(context); events.push(name); });
  const actions = { cleanup: step('cleanup'), logCollection: vi.fn(async (_s?: AbortSignal) => ({ succeeded: 1, unavailable: 0, failed: 0 })), reportEnqueue: step('reportEnqueue') };
  const occurrences = { lastOccurrence: vi.fn(async () => null), schedule: vi.fn(async () => true), savedReport: vi.fn(), createReport: vi.fn(), updateReport: vi.fn(), claim: vi.fn(), complete: vi.fn(), fail: vi.fn() };
  const deps = {
    databaseLogService: { collectLogs: actions.logCollection }, baselineCalculator: { cleanupOldBaselines: actions.cleanup },
    reportSchedule: { reportConfigService: { getEnabledConfigs: vi.fn(async () => []) }, serverReportService: { generateAndPersist: vi.fn() }, reportService: { generateReport: vi.fn() }, enqueueReportSchedule: actions.reportEnqueue, createOccurrenceStore: vi.fn(() => occurrences) },
    notificationDatabaseService: { getAlertById: vi.fn(async () => null), getChannelById: vi.fn(async () => null) },
    notificationService: { send: vi.fn(), buildMessage: vi.fn() }, reportDatabaseService: { getReportById: vi.fn(async () => null) },
  } satisfies Parameters<typeof registerWorkflowHandlers>[1];
  const registry = new JobRegistry(), register = vi.spyOn(registry, 'register');
  registerWorkflowHandlers(registry, deps);
  return { events, controller, context, actions, deps, registry, register, run: (type: string, payload = {}) => registry.execute({ id: 'job', type, payload, attempts: 1, maxAttempts: 5, fencingToken: 7 }, context) };
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it('registers ordered keys lazily, wires optional system ingestion, handles cleanup/cancellation/reports/notifications, and retires legacy jobs', async () => {
  const h = setup();
  expect(h.register.mock.calls.map(([k]) => k)).toEqual(keys);
  for (const k of keys) expect(h.registry.has(k)).toBe(true);
  for (const fn of [...Object.values(h.actions), ...Object.values(h.deps.reportSchedule.reportConfigService), ...Object.values(h.deps.notificationDatabaseService), ...Object.values(h.deps.reportDatabaseService), ...Object.values(h.deps.notificationService), h.deps.reportSchedule.createOccurrenceStore]) expect(fn).not.toHaveBeenCalled();
  expect(h.events).toEqual([]);

  const sysExec = vi.fn(async () => ({ disposition: 'suppressed' })), sysReg = new JobRegistry();
  registerWorkflowHandlers(sysReg, { ...h.deps, systemEventBridge: { handler: () => sysExec } });
  expect(sysExec).not.toHaveBeenCalled();
  await sysReg.execute({ id: 'job', type: 'system.event.ingest', payload: {}, attempts: 1, maxAttempts: 5, fencingToken: 7 }, h.context);
  expect(sysExec).toHaveBeenCalledWith({}, expect.objectContaining({ type: 'system.event.ingest' }), h.context);

  const runWithRes = (type: string) => h.registry.executeWithResult({ id: 'pending', type, payload: {}, attempts: 1, maxAttempts: 3, fencingToken: 7 }, h.context);
  for (const type of retiredKeys) expect(await runWithRes(type)).toMatchObject({ status: 'failure', result: { handler: type, reason: 'SLIDE_MONITORING_CUTOVER' } });
  expect([h.actions.logCollection.mock.calls.length, await runWithRes('metrics.collect'), await runWithRes('metrics.retention'), h.events]).toEqual([0, undefined, undefined, []]);
  await expect(runWithRes('metrics.collect_now')).rejects.toThrow('METRIC_COLLECTION_DISABLED');

  let release!: () => void, completed = false;
  h.actions.cleanup.mockImplementationOnce(() => new Promise<void>(r => { release = r; }));
  const running = h.run('baseline.cleanup').then(() => { completed = true; });
  await Promise.resolve(); expect([completed, h.actions.cleanup.mock.calls]).toEqual([false, [[]]]);
  release(); await running;
  const err = new Error('cleanup'); h.actions.cleanup.mockRejectedValueOnce(err);
  await expect(h.run('baseline.cleanup')).rejects.toBe(err);
  await h.run('baseline.cleanup'); expect(h.events).toEqual(['cleanup']);

  const hPost = setup(), cancelErr = new Error('cancelled');
  hPost.actions.cleanup.mockImplementationOnce(async () => { hPost.controller.abort(cancelErr); });
  await expect(hPost.run('baseline.cleanup')).rejects.toBe(cancelErr);
  expect(hPost.actions.cleanup).toHaveBeenCalledWith();

  for (const key of ['database.logs.collect', 'baseline.cleanup', 'report.schedule', 'report.occurrence', 'notification.deliver', 'report.notify']) {
    const hc = setup(); hc.controller.abort(cancelErr);
    await expect(hc.run(key)).rejects.toBe(cancelErr);
    expect([hc.events, hc.deps.reportSchedule.createOccurrenceStore.mock.calls.length, hc.deps.notificationDatabaseService.getChannelById.mock.calls.length]).toEqual([[], 0, 0]);
  }

  vi.useFakeTimers(); vi.setSystemTime(1_000);
  const hRep = setup(); await hRep.run('report.schedule');
  expect(hRep.actions.reportEnqueue).toHaveBeenCalledWith(new Date(61_000));
  expect(hRep.deps.reportSchedule.createOccurrenceStore).toHaveBeenCalledTimes(1);
  expect(hRep.deps.reportSchedule.reportConfigService.getEnabledConfigs).toHaveBeenCalledWith();
  expect(hRep.actions.reportEnqueue).toHaveBeenCalledBefore(hRep.deps.reportSchedule.createOccurrenceStore);
  vi.useRealTimers();

  const snapshot = vi.spyOn(deliveryStore, 'snapshot').mockResolvedValue(null), acquire = vi.spyOn(deliveryStore, 'acquire').mockResolvedValue(null);
  const hNotif = setup();
  await hNotif.run('report.notify', { reportId: 13, channelId: 8 });
  expect([snapshot.mock.calls, hNotif.deps.notificationDatabaseService.getChannelById.mock.calls, hNotif.deps.reportDatabaseService.getReportById.mock.calls]).toEqual([[['report:13:8']], [[8]], [[13]]]);
  expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ type: 'report.notify' }), hNotif.context, null);
  snapshot.mockClear(); acquire.mockClear();
  await hNotif.run('notification.deliver', { alertId: 12, channelId: 8 });
  expect([snapshot.mock.calls.length, acquire.mock.calls.length, hNotif.deps.notificationService.send.mock.calls.length]).toEqual([0, 0, 0]);
});
