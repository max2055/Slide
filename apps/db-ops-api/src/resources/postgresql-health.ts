import type { Pool, RowDataPacket } from 'mysql2/promise';
import { decodeBindingPayload } from '../metrics/bindings/persistence-codec.js';
import { configurationAttempts } from '../metrics/config/status.js';
import { readRecentConfigurationAttempts } from '../metrics/config/status-store.js';
import { refKey } from '../metrics/policy/model.js';
import { MysqlFormalMetricStore } from '../metrics/rollout/formal-store.js';
import { metricTiming } from '../metrics/timing.js';
import type { Observation, ResourceRef } from './types.js';

const UPTIME = 'db.uptime_seconds';
// Diagnostic client connections and the legacy all-backends count are independent series.
const CORE_METRICS = new Set([UPTIME, 'postgresql.connections.client_total', 'postgresql.activity.count']);

export interface PostgresqlHealthEvidence {
  value: Observation[];
  gaps: string[];
}

export async function readPostgresqlHealth(pool: Pool, ref: ResourceRef, now: Date): Promise<PostgresqlHealthEvidence> {
  const [rows] = await pool.execute<RowDataPacket[]>('SELECT payload FROM metric_policy_bindings WHERE resource_key = ?', [refKey(ref)]);
  if (!rows[0]) return { value: [], gaps: ['UNBOUND'] };
  const binding = decodeBindingPayload(rows[0].payload);
  if (binding.effective?.source !== 'template') {
    const gap = binding.application.status === 'failed' ? 'APPLICATION_FAILED'
      : binding.application.applied_revision === null ? 'APPLICATION_PENDING' : 'CORE_METRICS_NOT_COVERED';
    return { value: [], gaps: [gap] };
  }
  const { plan, revision } = binding.effective;
  if (!plan.settings.enabled) return { value: [], gaps: ['POLICY_COLLECTION_DISABLED'] };

  const items = plan.releases.flatMap(release => release.steps.flatMap(step => step.items
    .filter(item => CORE_METRICS.has(item.canonical_metric.id) && Object.keys(item.dimensions).length === 0)
    .map(item => ({ item, release: release.release }))));
  const store = new MysqlFormalMetricStore(pool);
  const [value, attempts] = await Promise.all([
    Promise.all(items.map(async ({ item, release }): Promise<Observation> => {
      const metric = item.canonical_metric;
      const point = await store.latestAppliedObservation(ref, {
        resource_type: ref.type, resource_id: String(ref.id), metric, dimensions: {},
      }, now.toISOString(), revision);
      const evidence: Observation = { resource: ref, metricId: metric.id, source: 'metrics',
        value: null, observedAt: null, validUntil: null, quality: 'unknown', reason: 'missing_observation' };
      if (!point || point.versions.package_id !== release.id || point.versions.package_version !== release.version) return evidence;

      const observedAt = new Date(point.observed_at);
      const { stale_after_ms } = metricTiming(plan.settings, item.interval_ms);
      const validUntil = new Date(observedAt.getTime() + stale_after_ms);
      const result = { ...evidence, observedAt, validUntil };
      const scalar = point.value && 'value' in point.value ? Number(point.value.value) : NaN;
      if (validUntil <= now) return { ...result, reason: 'stale_observation' };
      if (point.quality.status !== 'good' || point.value === null) {
        const quality = point.quality.status === 'partial' ? 'degraded' : point.quality.status === 'invalid' ? 'invalid' : 'unknown';
        return { ...result, quality, reason: point.quality.reason === 'none' ? 'missing_observation' : point.quality.reason };
      }
      if (!Number.isFinite(scalar) || scalar < 0) return { ...result, quality: 'invalid', reason: 'invalid_observation' };
      if (point.value.encoding !== 'float64' && !Number.isSafeInteger(scalar)) return { ...result, reason: 'precision_loss' };
      return { ...result, value: scalar, quality: 'good', reason: undefined };
    })),
    readRecentConfigurationAttempts(pool, ref),
  ]);
  const gaps: string[] = [];
  if (!items.some(({ item }) => item.canonical_metric.id === UPTIME)) gaps.push('CORE_METRICS_NOT_COVERED');
  if (configurationAttempts(attempts, revision).failed) gaps.push('COLLECTION_FAILED');
  return { value, gaps };
}
