import { createInvestigationWorkflowHandler } from '../investigations/workflow-handler.js';
import { SYSTEM_EVENT_JOB, type MysqlSystemEventBridge } from '../investigations/system-event-bridge.js';
import type { CronCompletion } from '../cron/cron-run-store.js';
import { DATABASE_LOG_COLLECTION_HANDLER } from '../cron/database-log-collection.js';
import type { databaseLogService } from '../database-log-service.js';
import type { JobRegistry } from './job-registry.js';
import { registerNotificationHandlers } from './notification-handlers.js';
import { registerReportScheduleHandler } from './report-schedule-handler.js';
import { SLIDE_MONITORING_CUTOVER } from '../monitoring/hertzbeat/cutover.js';

const RETIRED_METRICS_COLLECT_JOB_TYPE = 'metrics.collect';
const RETIRED_COLLECT_NOW_JOB_TYPE = 'metrics.collect_now';

interface WorkflowHandlerDependencies {
  systemEventBridge?: Pick<MysqlSystemEventBridge, 'handler'>;
  investigationEngine?: () => Promise<import('../adapter/types.js').IAgentEngine>;
  databaseLogService: Pick<typeof databaseLogService, 'collectLogs'>;
  baselineCalculator?: { cleanupOldBaselines(): Promise<unknown> };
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
    baselineCalculator, reportSchedule, notificationDatabaseService, notificationService, reportDatabaseService,
  } = deps;
  registry.register('baseline.cleanup', async () =>
    baselineCalculator ? completion('baseline.cleanup', await baselineCalculator.cleanupOldBaselines()) : undefined);
  // Retired Slide self-built monitoring jobs settle deterministically if any leftover durable rows exist.
  for (const retired of [
    DATABASE_LOG_COLLECTION_HANDLER,
    'fault.diagnose-unhealthy', 'diagnostic.slow-queries', 'capacity.collect',
    'alert.evaluate', 'capacity.consistency', 'notification.dispatch',
  ] as const) {
    registry.register(retired, async (_payload, job) => monitoringCutoverCompletion(job.type));
  }
  registry.register(RETIRED_METRICS_COLLECT_JOB_TYPE, async () => undefined);
  registry.register('metrics.retention', async () => undefined);
  registry.register(RETIRED_COLLECT_NOW_JOB_TYPE, async () => { throw new Error('METRIC_COLLECTION_DISABLED'); });
  registerReportScheduleHandler(registry, reportSchedule);
  registerNotificationHandlers(registry, notificationDatabaseService, notificationService, reportDatabaseService);
}

/** Cron uses a durable run ID; registration completes before the worker can claim. */
export function registerCronRunHandler(registry: JobRegistry, execute: (runId: string, context: import('./worker-runtime.js').JobExecutionContext) => Promise<void>): void {
  registry.register('cron.execute', async (payload, _job, context) => {
    if (typeof payload.runId !== 'string') throw new Error('CRON_RUN_ID_REQUIRED');
    await execute(payload.runId, context);
  });
}
