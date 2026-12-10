import { authFetch } from '../../../api/index.js';

export type MonitoringMode = 'checking' | 'slide' | 'hertzbeat' | 'unavailable';

export async function readMonitoringMode(): Promise<MonitoringMode> {
  const response = await authFetch('/api/monitoring/hertzbeat/capabilities', {
    cache: 'no-store',
    signal: AbortSignal.timeout(8_000),
  });
  if (response.status === 404) return 'slide';
  if (!response.ok) return 'unavailable';
  const value: unknown = await response.json();
  if (typeof value !== 'object' || value === null || !('monitoringCutover' in value)
    || typeof value.monitoringCutover !== 'boolean') return 'unavailable';
  return value.monitoringCutover ? 'hertzbeat' : 'slide';
}
