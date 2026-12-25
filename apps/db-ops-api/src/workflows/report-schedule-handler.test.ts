import { afterEach, expect, it, vi } from 'vitest';
import { ReportScheduler } from '../report-scheduler.js';
import type { ReportConfig } from '../report-config-database-service.js';
import type { Report } from '../report-database-service.js';
import { JobRegistry } from './job-registry.js';
import { registerReportScheduleHandler } from './report-schedule-handler.js';
import { scheduledReportPersistence } from './scheduled-report-context.js';

function setup() {
  const events: string[] = [], controller = new AbortController();
  const context = { signal: controller.signal, workerId: 'test', fencingToken: 7 };
  const config = { id: 1, type: 'server_health', server_id: 9, instance_id: null, format: 'html', notification_channel_ids: [8, 3] } as ReportConfig;
  const occurrence = { configId: 1, occurrenceAt: new Date('2026-10-03'), config, context, job: { id: 'job', type: 'report.occurrence', payload: {}, attempts: 1, maxAttempts: 5, fencingToken: 7 } };
  const store = {
    lastOccurrence: vi.fn(async () => null), schedule: vi.fn(async () => true), claim: vi.fn(async () => occurrence as typeof occurrence | null),
    savedReport: vi.fn(async () => null as Report | null), createReport: vi.fn(), updateReport: vi.fn(),
    complete: vi.fn(async () => { events.push('complete'); }), fail: vi.fn(async () => { events.push('fail'); }),
  };
  const deps = {
    reportConfigService: { getEnabledConfigs: vi.fn(async () => [] as ReportConfig[]) },
    serverReportService: { generateAndPersist: vi.fn(async () => { expect(scheduledReportPersistence.getStore()).toBeDefined(); events.push('generate'); return { success: true, reportId: 42 as number | undefined }; }) },
    reportService: { generateReport: vi.fn(async () => { events.push('generate'); return { id: 43 } as Report; }) },
    enqueueReportSchedule: vi.fn(async (_date: Date) => { events.push('enqueue'); }),
    createOccurrenceStore: vi.fn(() => store),
  };
  const scheduler = vi.spyOn(ReportScheduler.prototype, 'scheduleDue').mockResolvedValue([]);
  const registry = new JobRegistry();
  registerReportScheduleHandler(registry, deps);
  const run = (type = 'report.occurrence', payload = { configId: 1, occurrenceAt: '2026-10-03T00:00:00Z' }) => registry.execute({ ...occurrence.job, type, payload }, context);
  return { events, controller, config, occurrence, store, deps, scheduler, run };
}
afterEach(() => vi.restoreAllMocks());

it('schedules successors, generates fenced server/db reports, reuses saved reports, and skips finalized ones', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1000);
  const s = setup(); await s.run('report.schedule');
  expect(s.deps.enqueueReportSchedule).toHaveBeenCalledWith(new Date(61000));
  expect(s.scheduler).toHaveBeenCalledOnce(); expect(s.store.claim).not.toHaveBeenCalled();
  expect(s.deps.serverReportService.generateAndPersist).not.toHaveBeenCalled();

  const g = setup(); await g.run();
  expect(g.events).toEqual(['generate', 'complete']);
  expect(g.store.complete).toHaveBeenCalledWith(g.occurrence, 42);
  expect(g.deps.serverReportService.generateAndPersist).toHaveBeenCalledWith([9]);
  expect(g.deps.enqueueReportSchedule).not.toHaveBeenCalled();

  const reuse = setup(); reuse.store.savedReport.mockResolvedValue({ id: 99, status: 'completed' } as Report);
  await reuse.run();
  expect(reuse.store.complete).toHaveBeenCalledWith(reuse.occurrence, 99);
  expect(reuse.deps.serverReportService.generateAndPersist).not.toHaveBeenCalled();

  const done = setup(); done.store.claim.mockResolvedValue(null); await done.run();
  expect(done.store.complete).not.toHaveBeenCalled(); expect(done.store.savedReport).not.toHaveBeenCalled();

  const db = setup(); db.config.server_id = undefined; db.config.instance_id = 4; db.config.type = 'performance';
  await db.run();
  expect(db.deps.reportService.generateReport).toHaveBeenCalledWith('performance', 4, { format: 'html' });
  expect(db.store.complete).toHaveBeenCalledWith(db.occurrence, 43);
});

it.each([
  { type: 'server_health', instance_id: 4, server_id: undefined },
  { type: 'server_health', instance_id: null, server_id: undefined },
  { type: 'server_health', instance_id: 4, server_id: 9 },
  { type: 'server_health', instance_id: null, server_id: 0 },
  { type: 'performance', instance_id: null, server_id: 9 },
])('MAX-621 rejects historical target mismatch before any reads: %j', async target => {
  const h = setup(); Object.assign(h.config, target);
  await expect(h.run()).rejects.toThrow('REPORT_CONFIG_');
  expect(h.store.savedReport).not.toHaveBeenCalled();
  expect(h.deps.serverReportService.generateAndPersist).not.toHaveBeenCalled();
  expect(h.deps.reportService.generateReport).not.toHaveBeenCalled();
  expect(h.store.fail).toHaveBeenCalledOnce();
});

it.each(['server-error', 'missing-id', 'generate', 'complete', 'non-error'])('fails only its own occurrence: %s', async kind => {
  const h = setup(); let error: unknown = new Error(kind);
  if (kind === 'server-error') { h.deps.serverReportService.generateAndPersist.mockResolvedValue({ success: false, error: 'collector unavailable' } as any); error = new Error('collector unavailable'); }
  else if (kind === 'missing-id') { h.deps.serverReportService.generateAndPersist.mockResolvedValue({ success: false, reportId: undefined }); error = new Error('REPORT_GENERATION_FAILED'); }
  else if (kind === 'complete') h.store.complete.mockRejectedValue(error);
  else { if (kind === 'non-error') error = 'raw failure'; h.deps.serverReportService.generateAndPersist.mockRejectedValue(error); }
  const rejection = await h.run().catch(v => v);
  if (kind === 'missing-id' || kind === 'server-error') expect(rejection.message).toBe((error as Error).message);
  else expect(rejection).toBe(error);
  expect(h.store.fail).toHaveBeenCalledWith(h.occurrence, expect.objectContaining({ message: error instanceof Error ? error.message : error }));
});

it.each(['before', 'claim', 'saved', 'generate'])('honours cancellation after %s', async boundary => {
  const h = setup(), reason = new Error('cancelled'), abort = () => h.controller.abort(reason);
  if (boundary === 'before') abort();
  if (boundary === 'claim') h.store.claim.mockImplementation(async () => { abort(); return h.occurrence; });
  if (boundary === 'saved') h.store.savedReport.mockImplementation(async () => { abort(); return null; });
  if (boundary === 'generate') h.deps.serverReportService.generateAndPersist.mockImplementation(async () => { abort(); return { success: true, reportId: 42 }; });
  await expect(h.run()).rejects.toBe(reason);
  expect(h.store.fail).not.toHaveBeenCalled(); expect(h.store.complete).not.toHaveBeenCalled();
});
