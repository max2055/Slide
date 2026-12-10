export const SLIDE_MONITORING_CUTOVER = 'SLIDE_MONITORING_CUTOVER';

export function hertzBeatMonitoringCutoverEnabled(value: string | undefined = process.env.SLIDE_HERTZBEAT_MONITORING_CUTOVER): boolean {
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error('SLIDE_HERTZBEAT_MONITORING_CUTOVER_INVALID');
}

export function isSlideMonitoringCronHandler(handler?: string | null): boolean {
  return handler === 'capacity.collect' || handler === 'alert.evaluate' || handler === 'notification.dispatch' || handler === 'fault.diagnose-unhealthy';
}
