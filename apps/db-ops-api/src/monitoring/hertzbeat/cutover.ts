export const SLIDE_MONITORING_CUTOVER = 'SLIDE_MONITORING_CUTOVER';
export const DATABASE_INVESTIGATION_ONLY = 'DATABASE_INVESTIGATION_ONLY';

export function isSlideMonitoringCronHandler(handler?: string | null): boolean {
  return handler === 'capacity.collect' || handler === 'alert.evaluate' || handler === 'notification.dispatch'
    || handler === 'fault.diagnose-unhealthy' || handler === 'database.logs.collect';
}

export function isRetiredTargetSqlCronJob(
  job?: { task_type?: string | null; target_instance_id?: number | null } | null,
): boolean {
  return job?.task_type === 'script' && job.target_instance_id !== null && job.target_instance_id !== undefined;
}

export function cronJobRetirementReason(
  job?: { handler_key?: string | null; task_type?: string | null; target_instance_id?: number | null } | null,
): typeof SLIDE_MONITORING_CUTOVER | typeof DATABASE_INVESTIGATION_ONLY | null {
  if (isSlideMonitoringCronHandler(job?.handler_key)) return SLIDE_MONITORING_CUTOVER;
  if (isRetiredTargetSqlCronJob(job)) return DATABASE_INVESTIGATION_ONLY;
  return null;
}
