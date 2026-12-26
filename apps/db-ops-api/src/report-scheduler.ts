import { assertWorkflowActive } from './workflows/execution-context.js';
import { CronTime } from 'cron';
import { createHash } from 'node:crypto';
export { MysqlReportOccurrenceStore } from './workflows/report-occurrence-store.js';
export type { ReportOccurrenceStore } from './workflows/report-occurrence-store.js';
import type { ReportOccurrenceStore } from './workflows/report-occurrence-store.js';
import type { ReportConfig } from './report-config-database-service.js';
import type { WorkflowJobInput } from './workflows/worker-runtime.js';

export interface ReportOccurrence { configId: number; occurrenceAt: Date; }
export interface ReportScheduleFailure { configId: number; stage: 'lastOccurrence' | 'nextOccurrence' | 'schedule'; error: unknown; }

export class ReportSchedulePartialFailure extends AggregateError {
  constructor(readonly due: ReportOccurrence[], readonly failures: ReportScheduleFailure[]) {
    super(failures.map(f => f.error), `REPORT_SCHEDULE_PARTIAL_FAILURE:${failures.map(f => `${f.configId}/${f.stage}`).join(',')}`);
    this.name = 'ReportSchedulePartialFailure';
  }
}

export function createReportScheduleJob(availableAt = new Date()): WorkflowJobInput {
  const slot = Math.floor(availableAt.getTime() / 60_000);
  return { id: `report-schedule-${slot}`, type: 'report.schedule', schemaVersion: 1, payload: {}, idempotencyKey: `report-schedule:${slot}`, maxAttempts: 5, availableAt };
}

export function createReportNotificationJob(reportId: number, channelId: number): WorkflowJobInput {
  if (!Number.isSafeInteger(reportId) || reportId <= 0 || !Number.isSafeInteger(channelId) || channelId <= 0) throw new Error('REPORT_NOTIFICATION_JOB_INVALID');
  return { id: `report-notify-${reportId}-${channelId}`, type: 'report.notify', schemaVersion: 1, payload: { reportId, channelId }, idempotencyKey: `report-notify:${reportId}:${channelId}`, maxAttempts: 5 };
}

export function nextReportOccurrence(config: Pick<ReportConfig, 'id' | 'cron' | 'created_at'>, last: Date | null, now: Date): ReportOccurrence | null {
  const next = new CronTime(config.cron).getNextDateFrom(last ?? new Date(config.created_at)).toJSDate();
  return next <= now ? { configId: config.id, occurrenceAt: next } : null;
}

export class ReportScheduler {
  constructor(private readonly configs: { getEnabledConfigs(): Promise<ReportConfig[]> }, private readonly occurrences: Pick<ReportOccurrenceStore, 'lastOccurrence' | 'schedule'>) {}
  async scheduleDue(now = new Date()): Promise<ReportOccurrence[]> {
    const due: ReportOccurrence[] = [], failures: ReportScheduleFailure[] = [];
    assertWorkflowActive();
    for (const config of await this.configs.getEnabledConfigs()) {
      assertWorkflowActive();
      let stage: ReportScheduleFailure['stage'] = 'lastOccurrence';
      try {
        const last = await this.occurrences.lastOccurrence(config.id); assertWorkflowActive();
        stage = 'nextOccurrence'; const occurrence = nextReportOccurrence(config, last, now);
        stage = 'schedule'; if (occurrence && await this.occurrences.schedule(occurrence, config)) due.push(occurrence);
        assertWorkflowActive();
      } catch (error) {
        assertWorkflowActive();
        if (error instanceof Error && (error.name === 'AbortError' || error.message === 'WORKFLOW_LEASE_LOST' || error.message === 'REPORT_OCCURRENCE_LEASE_LOST')) throw error;
        failures.push({ configId: config.id, stage, error });
      }
    }
    assertWorkflowActive();
    if (failures.length) throw new ReportSchedulePartialFailure(due, failures);
    return due;
  }
}

export function createReportOccurrenceJob(occurrence: ReportOccurrence): WorkflowJobInput {
  const key = `report-occurrence:${occurrence.configId}:${occurrence.occurrenceAt.toISOString()}`;
  const h = createHash('sha256').update(key).digest('hex');
  return {
    id: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`,
    type: 'report.occurrence', schemaVersion: 1,
    payload: { configId: occurrence.configId, occurrenceAt: occurrence.occurrenceAt.toISOString() },
    idempotencyKey: key, maxAttempts: 5,
  };
}
