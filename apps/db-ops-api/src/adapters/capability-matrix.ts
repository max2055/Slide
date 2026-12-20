export type DatabaseType = 'mysql' | 'postgresql' | 'oracle' | 'dameng' | 'mongodb' | 'redis' | 'elasticsearch';
export type CapabilityState = 'declared' | 'configured' | 'verified' | 'degraded' | 'unsupported';
export type AdapterCapability = 'connect' | 'query' | 'explain' | 'metrics' | 'health' | 'alerts' | 'reports' | 'writeApproval';
export interface AdapterCapabilityRow { dbType: DatabaseType; driver: string | null; state: CapabilityState; creatable: boolean; capabilities: Partial<Record<AdapterCapability, CapabilityState>>; reason?: string; }

// Verification record (sanitized, Refs #1187):
// See docs/slide/verification/2026-12-19-issue-1187-capability-matrix.md.
// - Batch 1 (PR #1203, c32057d26): direct-driver cells (connect, query, explain, writeApproval)
//   verified live across mysql (8.4.13), postgresql (16.16), dameng (DM8 Pack1 / 8.1.3.62), and
//   oracle (11.2.0.4.0 via oracledb Thick 19.16 from checksummed Stage 3 #1151 / PR #1153; read-only
//   connect/query/explain also re-verified live on eeb4ddc82 via oracledb Thick 19.19 and dmdb).
// - Batch 2 (2026-12-20, eeb4ddc82): live HertzBeat v3 in-process client verification against a real
//   HertzBeat instance and ephemeral Slide platform MySQL 8.4 DB:
//   - mysql & postgresql: metrics, health, alerts, and all 4 report types (health/performance/capacity/slow_query)
//     verified live -> 8/8 capabilities 'verified', top-level row state promoted to 'verified'.
//   - dameng: metrics, health, and alerts (real resolved dm.availability alert + assertAlertRule) verified live;
//     reports remains 'declared' (3/4 health/performance/capacity available; slow_query returns
//     SOURCE_NOT_COLLECTED because deploy/hertzbeat/ lacks dm operational-snapshots.json / workload_rank).
//   - oracle: metrics (16/16 visible groups, core latest/history, capacity) and health verified live against
//     Oracle 11.2.0.4.0 via a disposable monitor deleted in finally; alerts remains 'declared' (alert-rule-bindings
//     and assertAlertRule on oracle.availability passed, but 0 live Oracle alert occurrences existed to verify
//     end-to-end occurrence correlation); reports remains 'declared' (3/4 health/performance/capacity available;
//     slow_query returns SOURCE_NOT_COLLECTED because deploy/hertzbeat/ lacks oracle operational-snapshots.json).
const allVerifiedCapabilities: Record<AdapterCapability, CapabilityState> = {
  connect: 'verified',
  query: 'verified',
  explain: 'verified',
  metrics: 'verified',
  health: 'verified',
  alerts: 'verified',
  reports: 'verified',
  writeApproval: 'verified',
};

const implemented: AdapterCapabilityRow[] = [
  {
    dbType: 'mysql',
    driver: 'mysql2',
    state: 'verified',
    creatable: true,
    capabilities: { ...allVerifiedCapabilities },
    reason: 'All 8 capabilities verified live on MySQL 8.4 (direct driver on 8.4.13; HertzBeat v3 metrics, health, alerts, and all 4 report types including slow_query on eeb4ddc82).',
  },
  {
    dbType: 'postgresql',
    driver: 'pg',
    state: 'verified',
    creatable: true,
    capabilities: { ...allVerifiedCapabilities },
    reason: 'All 8 capabilities verified live on PostgreSQL 16 (direct driver on 16.16; HertzBeat v3 metrics, health, firing/resolved alerts, and all 4 report types including slow_query on eeb4ddc82).',
  },
  {
    dbType: 'oracle',
    driver: 'oracledb',
    state: 'declared',
    creatable: true,
    capabilities: {
      ...allVerifiedCapabilities,
      alerts: 'declared',
      reports: 'declared',
    },
    reason: 'Direct driver (connect/query/explain/writeApproval on Oracle 11.2.0.4.0 Thick; 11g Thin unsupported, 19c+ declared) and HertzBeat v3 metrics/health verified live; alerts (0 live occurrences) and reports (slow_query SOURCE_NOT_COLLECTED without operational-snapshots template) remain declared.',
  },
  {
    dbType: 'dameng',
    driver: 'dmdb',
    state: 'declared',
    creatable: true,
    capabilities: {
      ...allVerifiedCapabilities,
      reports: 'declared',
    },
    reason: 'Direct driver (connect/query/explain/writeApproval on DM8 8.1.3.62) and HertzBeat v3 metrics/health/alerts verified live; reports remains declared (health/performance/capacity verified, slow_query SOURCE_NOT_COLLECTED without operational-snapshots template).',
  },
];
const unsupported: AdapterCapabilityRow[] = ['mongodb', 'redis', 'elasticsearch'].map((dbType) => ({ dbType: dbType as DatabaseType, driver: null, state: 'unsupported', creatable: false, capabilities: { connect: 'unsupported', query: 'unsupported', explain: 'unsupported', metrics: 'unsupported', health: 'unsupported', alerts: 'unsupported', reports: 'unsupported', writeApproval: 'unsupported' }, reason: 'No complete adapter, collector, approval path, and integration evidence are available.' }));
const rows = [...implemented, ...unsupported];

export function getAdapterCapability(dbType: string): AdapterCapabilityRow | null { return rows.find((row) => row.dbType === dbType) ?? null; }
export function listAdapterCapabilities(): readonly AdapterCapabilityRow[] { return rows; }
export function assertCreatableDatabaseType(dbType: string): asserts dbType is DatabaseType {
  const row = getAdapterCapability(dbType);
  if (!row || !row.creatable) throw new Error(`DATABASE_TYPE_UNSUPPORTED:${dbType}`);
}
