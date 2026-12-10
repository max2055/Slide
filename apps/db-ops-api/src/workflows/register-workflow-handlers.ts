import { createInvestigationWorkflowHandler } from '../investigations/workflow-handler.js';
import { SYSTEM_EVENT_JOB, type MysqlSystemEventBridge } from '../investigations/system-event-bridge.js';
import type { CronCompletion } from '../cron/cron-run-store.js';
import { DATABASE_LOG_COLLECTION_HANDLER, databaseLogCollectionCompletion } from '../cron/database-log-collection.js';
import type { databaseLogService } from '../database-log-service.js';
import { createSlowQueryCollectionJob, type SlowQueryCollectionResult } from '../monitor-collector.js';
import { createCapacityConsistencyJob } from '../capacity-consistency-monitor.js';
import type { JobRegistry } from './job-registry.js';
import type { WorkflowEnqueuer } from './notification-dispatch.js';
import { registerNotificationHandlers } from './notification-handlers.js';
import { registerReportScheduleHandler } from './report-schedule-handler.js';
import { SLIDE_MONITORING_CUTOVER } from '../monitoring/hertzbeat/cutover.js';

interface WorkflowHandlerDependencies {
  monitoringCutover?: boolean;
  systemEventBridge?: Pick<MysqlSystemEventBridge, 'handler'>;
  investigationEngine?: () => Promise<import('../adapter/types.js').IAgentEngine>;
  faultDiagnosisService: { diagnoseUnhealthyInstances(): Promise<unknown> };
  databaseLogService: Pick<typeof databaseLogService, 'collectLogs'>;
  monitorCollector: { collectCapacityNow(): Promise<unknown>; collectSlowQueriesNow?(): Promise<SlowQueryCollectionResult> };
  baselineCalculator: { cleanupOldBaselines(): Promise<unknown> };
  alertEngine: { triggerEvaluation(): Promise<unknown> };
  workflowStore: WorkflowEnqueuer;
  capacityConsistencyMonitor: { runOnce(signal: AbortSignal): Promise<unknown> };
  notificationScheduler: { enqueuePending(signal: AbortSignal): Promise<unknown> };
  enqueueNotificationDispatch: (availableAt: Date) => Promise<void>;
  reportSchedule: Parameters<typeof registerReportScheduleHandler>[1];
  notificationDatabaseService: Parameters<typeof registerNotificationHandlers>[1];
  notificationService: Parameters<typeof registerNotificationHandlers>[2];
  reportDatabaseService: Parameters<typeof registerNotificationHandlers>[3];
}

function completion(handler: string, data: unknown): CronCompletion | undefined {
  if (data === undefined) return undefined;
  const result = data as { success?: boolean; failed?: number; succeeded?: number };
  const status = result?.success === false ? 'failure' : result?.failed ? (result.succeeded ? 'partial' : 'failure') : 'success';
  return { status, summary: `${handler}: ${status}`, result: { handler, data } };
}

function monitoringCutoverCompletion(handler: string): CronCompletion {
  return { status: 'failure', summary: `${handler}: ${SLIDE_MONITORING_CUTOVER}`,
    result: { handler, reason: SLIDE_MONITORING_CUTOVER } };
}

/** Register handlers only; server retains service construction and worker lifecycle. */
export function registerWorkflowHandlers(registry: JobRegistry, deps: WorkflowHandlerDependencies): void {
  if (deps.systemEventBridge) registry.register(SYSTEM_EVENT_JOB, deps.systemEventBridge.handler());
  if (deps.investigationEngine) registry.register('investigation.execute', createInvestigationWorkflowHandler(deps.investigationEngine));
  const {
    monitoringCutover, faultDiagnosisService, monitorCollector, baselineCalculator, alertEngine,
    workflowStore, capacityConsistencyMonitor, notificationScheduler, enqueueNotificationDispatch,
    reportSchedule, notificationDatabaseService, notificationService, reportDatabaseService,
  } = deps;
  registry.register('fault.diagnose-unhealthy', async (_payload, job) => monitoringCutover
    ? monitoringCutoverCompletion(job.type)
    : completion(job.type, await faultDiagnosisService.diagnoseUnhealthyInstances()));
  registry.register(DATABASE_LOG_COLLECTION_HANDLER, async (_payload, _job, { signal }) =>
    databaseLogCollectionCompletion(await deps.databaseLogService.collectLogs(signal)));
  const collectSlowQueriesNow = monitorCollector.collectSlowQueriesNow?.bind(monitorCollector);
  if (monitoringCutover) {
    registry.register('diagnostic.slow-queries', async (_payload, job) => monitoringCutoverCompletion(job.type));
  } else if (collectSlowQueriesNow) registry.register('diagnostic.slow-queries', async (_payload, job, { signal }) => {
    signal.throwIfAborted();
    await workflowStore.enqueue(createSlowQueryCollectionJob(new Date(Date.now() + 300_000)));
    signal.throwIfAborted();
    // The previous worker may have written increments before losing its lease.
    if (job.attempts > 1) {
      console.warn('[SlowQueryCollection]', { jobId: job.id, status: 'unknown', reason: 'PREVIOUS_ATTEMPT_OUTCOME_UNKNOWN' });
      return;
    }
    const result = await collectSlowQueriesNow();
    signal.throwIfAborted();
    const incomplete = result.enumerationFailed || result.unavailableSources > 0 || result.failed > 0 || result.unknownWrites > 0;
    const status = incomplete ? (result.succeeded > 0 ? 'partial' : 'failure') : 'success';
    const evidence = { jobId: job.id, status, ...result };
    if (incomplete) console.warn('[SlowQueryCollection]', evidence);
    else console.info('[SlowQueryCollection]', evidence);
    return { status, summary: `diagnostic.slow-queries: ${status}`, result: { handler: 'diagnostic.slow-queries', data: result } } satisfies CronCompletion;
  });
  registry.register('capacity.collect', async (_payload, job) => monitoringCutover
    ? monitoringCutoverCompletion(job.type)
    : completion(job.type, await monitorCollector.collectCapacityNow()));
  registry.register('baseline.cleanup', async () => completion('baseline.cleanup', await baselineCalculator.cleanupOldBaselines()));
  registry.register('alert.evaluate', async (_payload, job) => monitoringCutover
    ? monitoringCutoverCompletion(job.type)
    : completion(job.type, await alertEngine.triggerEvaluation()));
  registry.register('capacity.consistency', async (_payload, job, { signal }) => {
    if (monitoringCutover) return monitoringCutoverCompletion(job.type);
    signal.throwIfAborted();
    await workflowStore.enqueue(createCapacityConsistencyJob(new Date(Date.now() + 300_000)));
    signal.throwIfAborted();
    await capacityConsistencyMonitor.runOnce(signal);
  });
  registerReportScheduleHandler(registry, reportSchedule);
  registry.register('notification.dispatch', async (_payload, job, { signal }) => {
    if (monitoringCutover) return monitoringCutoverCompletion(job.type);
    signal.throwIfAborted();
    // Business scan failure must not consume the only remaining durable tick.
    await enqueueNotificationDispatch(new Date(Date.now() + 10_000));
    signal.throwIfAborted();
    const enqueued = await notificationScheduler.enqueuePending(signal);
    return completion('notification.dispatch', enqueued === undefined ? undefined : { enqueued });
  });
  registerNotificationHandlers(registry, notificationDatabaseService, notificationService, reportDatabaseService);
}

/** Cron uses a durable run ID; registration completes before the worker can claim. */
export function registerCronRunHandler(registry: JobRegistry, execute: (runId: string, context: import('./worker-runtime.js').JobExecutionContext) => Promise<void>): void {
  registry.register('cron.execute', async (payload, _job, context) => {
    if (typeof payload.runId !== 'string') throw new Error('CRON_RUN_ID_REQUIRED');
    await execute(payload.runId, context);
  });
}
