import { CapabilitySchema, CollectionAttemptSchema } from '../../contracts/metrics/index.js';
import { legacyConfigurationMigration } from './migration.js';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { metricKey, PolicyError, refKey, type Ref } from '../policy/model.js';
import { assetCollectionEnabled } from './effective-state.js';
import { configurationInventory } from './inventory.js';
import { metricCollectionEnabled } from '../scheduler/lifecycle.js';
import { decodeBindingPayload } from '../bindings/persistence-codec.js';
import type { ConfigurationReader } from './status.js';

/** Keep the history page and the two receipts used for a revision's status independent. */
export async function readRecentConfigurationAttempts(pool: Pool, ref: Ref, revision?: number) {
  const key = refKey(ref);
  const currentRevision = `FROM metric_attempts WHERE binding_id = ? AND JSON_EXTRACT(payload, '$.config_revision') = ?`;
  const newestFirst = `ORDER BY
    CAST(REPLACE(REPLACE(payload->>'$.started_at', 'T', ' '), 'Z', '') AS DATETIME(3)) DESC,
    stored_at DESC, id DESC LIMIT 1`;
  const [rows] = revision === undefined
    ? await pool.execute<RowDataPacket[]>(`SELECT payload FROM metric_attempts
        WHERE binding_id = ? ORDER BY stored_at DESC LIMIT 20`, [key])
    : await pool.execute<RowDataPacket[]>(`(SELECT payload, 0 AS priority ${currentRevision} ${newestFirst})
        UNION ALL
        (SELECT payload, 1 AS priority ${currentRevision} AND payload->>'$.status' = 'succeeded' ${newestFirst})
        ORDER BY priority`, [key, revision, key, revision]);
  return rows.map(row => CollectionAttemptSchema.parse(typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload));
}

export function configurationReader(pool: () => Pool): ConfigurationReader {
  return {
    migration: (ref, currentPackage, inventory) => legacyConfigurationMigration(pool(), ref, currentPackage, inventory),
    inventory: configurationInventory,
    async template(ref) {
      const [rows] = await pool().execute<RowDataPacket[]>('SELECT payload, capabilities FROM metric_policy_bindings WHERE resource_key = ?', [refKey(ref)]);
      if (!rows[0]) return null;
      const decoded = decodeBindingPayload(rows[0].payload);
      if (decoded.kind !== 'template_pending') throw new PolicyError('POLICY_BINDING_INVALID', 409);
      const plan = decoded.pending.plan;
      const metrics: Array<{ metric: { id: string; semantic_version: string }; enabled: boolean;
        decision: 'collect' | 'derive' | 'disabled' | 'unsupported' | 'capability_unknown';
        capability: 'supported' | 'unsupported' | 'unknown' }> = [];
      const stored = typeof rows[0].capabilities === 'string' ? JSON.parse(rows[0].capabilities) : rows[0].capabilities;
      const now = Date.now();
      const capabilities = (Array.isArray(stored) ? stored : []).flatMap(value => {
        const capability = CapabilitySchema.safeParse(value);
        return capability.success && Date.parse(capability.data.evaluated_at) <= now
          && Date.parse(capability.data.valid_until) > now ? [capability.data] : [];
      });
      const admitted = new Set<string>();
      for (const release of plan.releases) {
        for (const step of release.steps) for (const item of step.items) {
          const key = metricKey(item.canonical_metric);
          admitted.add(key);
          const status = capabilities.find(fact => fact.method === step.method && metricKey(fact.metric) === key)?.status
            ?? item.capability.status;
          metrics.push({ metric: item.canonical_metric, enabled: true,
            decision: status === 'unsupported' ? 'unsupported' : status === 'unknown' ? 'capability_unknown' : 'collect',
            capability: status });
        }
        for (const fact of capabilities) {
          const key = metricKey(fact.metric);
          if (fact.method !== 'derived' || !release.metric_keys.includes(key) || admitted.has(key)) continue;
          admitted.add(key);
          metrics.push({ metric: fact.metric, enabled: true, decision: 'derive', capability: fact.status });
        }
      }
      for (const excluded of plan.excluded) {
        if (admitted.has(metricKey(excluded.metric))) continue;
        metrics.push({ metric: excluded.metric, enabled: false, decision: excluded.decision,
          capability: excluded.decision === 'unsupported' ? 'unsupported'
            : excluded.decision === 'capability_unknown' ? 'unknown' : 'supported' });
      }
      return {
        revision: decoded.pending.target_revision,
        effective_revision: decoded.effective?.revision ?? null,
        published_at: decoded.published_at,
        application: { status: decoded.application.status, applied_revision: decoded.application.applied_revision },
        settings: plan.settings,
        enabled_overridden: Object.hasOwn(decoded.binding.overrides, 'enabled'),
        metrics,
      };
    },
    async evidence(ref, revision) {
      const connection = pool();
      const key = refKey(ref);
      const global_enabled = metricCollectionEnabled(process.env.METRICS_COLLECTION_ENABLED);
      // Run independent lightweight lookups in parallel before any rollout/publication join.
      const [asset_enabled, jobs, sources, checks] = await Promise.all([
        assetCollectionEnabled(connection, ref),
        // Job IDs are opaque, exact identifiers. Existing tables can have different
        // collations; binary comparison avoids both SQL 1267 and case/padding aliases.
        revision === null
          ? Promise.resolve<RowDataPacket[]>([])
          : connection.execute<RowDataPacket[]>(`SELECT j.state FROM metric_schedule s
              JOIN workflow_jobs j ON CAST(j.id AS BINARY) = CAST(s.job_id AS BINARY)
              WHERE s.resource_key = ? AND s.revision = ?`, [key, revision]).then(([r]) => r),
        connection.execute<RowDataPacket[]>('SELECT phase FROM metric_rollout_resources WHERE resource_key = ?', [key]).then(([r]) => r),
        revision === null
          ? Promise.resolve<RowDataPacket[]>([])
          : connection.execute<RowDataPacket[]>('SELECT payload FROM metric_source_checks WHERE resource_key=? AND revision=?', [key, revision]).then(([r]) => r),
      ]);
      const in_flight = jobs[0]?.state === 'running';
      const validation = checks[0] ? (typeof checks[0].payload === 'string' ? JSON.parse(checks[0].payload) : checks[0].payload) : null;
      const sourceFailed = validation?.checks?.some((c: { state: string }) => c.state === 'failed');

      // Fast path: template normal writes commit exact source-check sample_ids and
      // preserve immutable first_observed_at across batches.
      // Aggregate directly in MySQL over PRIMARY KEY (id) using real DATETIME(3) observed_at.
      if (revision !== null && Array.isArray(validation?.sample_ids) && validation.sample_ids.length > 0
        && validation.sample_ids.length <= 4096 && validation.sample_ids.every((id: unknown) => typeof id === 'string')) {
        const [bindings] = await connection.execute<RowDataPacket[]>('SELECT payload FROM metric_policy_bindings WHERE resource_key=?', [key]);
        const binding = bindings[0] ? decodeBindingPayload(bindings[0].payload) : null;
        if (binding?.kind === 'template_pending'
          && (binding.application.applied_revision === revision || binding.effective?.revision === revision)) {
          const uniqueIds = [...new Set<string>(validation.sample_ids)];
          const [aggRows] = await connection.execute<RowDataPacket[]>(`SELECT COUNT(*) AS matched,
            MIN(observed_at) AS first_observed_at,
            MAX(observed_at) AS last_observed_at
            FROM metric_observations
            WHERE stage = 'normalized' AND id IN (${uniqueIds.map(() => '?').join(',')})
              AND payload IS NOT NULL
              AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.resource_type')) = ?
              AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.resource_id')) = ?
              AND CAST(JSON_EXTRACT(payload, '$.versions.config_revision') AS SIGNED) = ?`,
            [...uniqueIds, ref.type, String(ref.id), revision]);
          const agg = aggRows[0];
          const batchFirstMs = agg?.first_observed_at ? Date.parse(new Date(agg.first_observed_at).toISOString()) : NaN;
          const batchLastMs = agg?.last_observed_at ? Date.parse(new Date(agg.last_observed_at).toISOString()) : NaN;
          if (agg && Number(agg.matched) === uniqueIds.length
            && Number.isFinite(batchFirstMs) && Number.isFinite(batchLastMs)) {
            const preservedFirstMs = typeof validation.first_observed_at === 'string'
              ? Date.parse(validation.first_observed_at) : NaN;
            const firstMs = Number.isFinite(preservedFirstMs) && preservedFirstMs <= batchFirstMs
              ? preservedFirstMs : batchFirstMs;
            const preservedLastMs = typeof validation.last_observed_at === 'string'
              ? Date.parse(validation.last_observed_at) : NaN;
            const lastMs = Number.isFinite(preservedLastMs) && preservedLastMs >= batchLastMs
              ? preservedLastMs : batchLastMs;
            return {
              asset_enabled,
              global_enabled,
              in_flight,
              formal: {
                state: sourceFailed ? 'failed' as const : 'available' as const,
                first_observed_at: new Date(firstMs).toISOString(),
                last_observed_at: new Date(lastMs).toISOString(),
                generation: null,
              },
            };
          }
        }
      }

      // Fallback rollout/publication path: inspect small metric_rollout slice first and only join
      // metric_publications/metric_observations when eligible semantic series exist for this revision.
      const [rolloutRows] = await connection.execute<RowDataPacket[]>(
        `SELECT series_hash, read_mode, source, generation, published_revision, applied_revision
         FROM metric_rollout
         WHERE resource_type = ? AND resource_id = ? AND source <> 'retired'`,
        [ref.type, String(ref.id)],
      );
      const total = new Set(rolloutRows.map(r => r.series_hash)).size;
      const generations = rolloutRows.map(r => r.generation).filter((g): g is number => g != null).map(Number);
      const generation = generations.length ? Math.max(...generations) : null;
      const hasEligible = revision !== null && rolloutRows.some(r =>
        r.read_mode === 'semantic' && Number(r.published_revision) === revision && Number(r.applied_revision) === revision);

      let applied = 0;
      let firstObserved: string | null = null;
      let observed: string | null = null;
      if (hasEligible && revision !== null) {
        const [rows] = await connection.execute<RowDataPacket[]>(`SELECT
          COUNT(DISTINCT CASE WHEN r.source = 'semantic' AND JSON_EXTRACT(o.payload, '$.versions.config_revision') = ? THEN r.series_hash END) AS applied,
          MIN(CASE WHEN JSON_EXTRACT(o.payload, '$.versions.config_revision') = ? THEN p.observed_at END) AS first_observed_at,
          MAX(CASE WHEN JSON_EXTRACT(o.payload, '$.versions.config_revision') = ? THEN p.observed_at END) AS observed_at
          FROM metric_rollout r
          JOIN metric_publications p ON p.series_hash = r.series_hash AND p.generation = r.generation
          JOIN metric_observations o ON o.id = p.observation_id
          WHERE r.resource_type = ? AND r.resource_id = ?
            AND r.read_mode = 'semantic' AND r.published_revision = ? AND r.applied_revision = ?
            AND r.source <> 'retired'`,
          [revision, revision, revision, ref.type, String(ref.id), revision, revision]);
        const row = rows[0];
        applied = Number(row?.applied ?? 0);
        firstObserved = row?.first_observed_at ? new Date(row.first_observed_at).toISOString() : null;
        observed = row?.observed_at ? new Date(row.observed_at).toISOString() : null;
      }

      return {
        asset_enabled,
        global_enabled,
        in_flight,
        formal: {
          state: sourceFailed ? 'failed' : observed && applied === total ? 'available' : sources[0]?.phase === 'shadow' ? 'validating' : 'pending',
          first_observed_at: firstObserved,
          last_observed_at: observed,
          generation,
        },
      };
    },
  };
}
