import { createInvestigationWorkflowHandler } from '../investigations/workflow-handler.js';
import { SYSTEM_EVENT_JOB, type MysqlSystemEventBridge } from '../investigations/system-event-bridge.js';
import type { CronCompletion } from '../cron/cron-run-store.js';
import { DATABASE_LOG_COLLECTION_HANDLER } from '../cron/database-log-collection.js';
import type { databaseLogService } from '../database-log-service.js';
import type { JobRegistry } from './job-registry.js';
import { registerNotificationHandlers } from './notification-handlers.js';
import { registerReportScheduleHandler } from './report-schedule-handler.js';
import { SLIDE_MONITORING_CUTOVER } from '../monitoring/hertzbeat/cutover.js';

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
  const r = data as { success?: boolean; failed?: number; succeeded?: number };
  const status = r?.success === false ? 'failure' : r?.failed ? (r.succeeded ? 'partial' : 'failure') : 'success';
  return { status, summary: `${handler}: ${status}`, result: { handler, data } };
}

export function registerWorkflowHandlers(registry: JobRegistry, deps: WorkflowHandlerDependencies): void {
  if (deps.systemEventBridge) registry.register(SYSTEM_EVENT_JOB, deps.systemEventBridge.handler());
  if (deps.investigationEngine) registry.register('investigation.execute', createInvestigationWorkflowHandler(deps.investigationEngine));
  const { baselineCalculator, reportSchedule, notificationDatabaseService, notificationService, reportDatabaseService } = deps;
  registry.register('baseline.cleanup', async () => baselineCalculator ? completion('baseline.cleanup', await baselineCalculator.cleanupOldBaselines()) : undefined);
  for (const retired of [DATABASE_LOG_COLLECTION_HANDLER, 'fault.diagnose-unhealthy', 'diagnostic.slow-queries', 'capacity.collect', 'alert.evaluate', 'capacity.consistency', 'notification.dispatch'] as const) {
    registry.register(retired, async (_p, job) => ({ status: 'failure', summary: `${job.type}: ${SLIDE_MONITORING_CUTOVER}`, result: { handler: job.type, reason: SLIDE_MONITORING_CUTOVER } }));
  }
  registry.register('metrics.collect', async () => undefined);
  registry.register('metrics.retention', async () => undefined);
  registry.register('metrics.collect_now', async () => { throw new Error('METRIC_COLLECTION_DISABLED'); });
  registerReportScheduleHandler(registry, reportSchedule);
  registerNotificationHandlers(registry, notificationDatabaseService, notificationService, reportDatabaseService);
}

export function registerCronRunHandler(registry: JobRegistry, execute: (runId: string, context: import('./worker-runtime.js').JobExecutionContext) => Promise<void>): void {
  registry.register('cron.execute', async (payload, _job, context) => {
    if (typeof payload.runId !== 'string') throw new Error('CRON_RUN_ID_REQUIRED');
    await execute(payload.runId, context);
  });
}
