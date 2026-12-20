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
// - Batch 2 (PR #1212, 2026-12-20, eeb4ddc82): live HertzBeat v3 in-process client verification against
//   a real HertzBeat instance and ephemeral Slide platform MySQL 8.4 DB:
//   - mysql & postgresql: metrics, health, alerts, and all 4 report types (health/performance/capacity/slow_query)
//     verified live -> 8/8 capabilities 'verified', top-level row state promoted to 'verified'.
//   - dameng: metrics, health, and alerts (real resolved dm.availability alert + assertAlertRule) verified live.
//   - oracle: metrics (16/16 visible groups, core latest/history, capacity) and health verified live against
//     Oracle 11.2.0.4.0.
// - Batch 3 (2026-12-20, base 0a899f59b): added read-only operational-snapshots.json (session_snapshot and
//   workload_rank) for oracle (v$session / v$sqlstats sql_id fingerprints) and dm (V$SESSIONS / V$TRXWAIT /
//   V$SQL_HISTORY MD5 fingerprints), embedded into deploy/hertzbeat/define/app-oracle.yml & app-dm.yml, wired
//   into native-display-catalog.ts & database-snapshots.ts, imported into live HertzBeat, and verified live:
//   - oracle.reports & dameng.reports: GET /sessions & /topsql (200, 10 statement fingerprints each, hidden from
//     detail-page metrics profile) plus all 4/4 report types (health, performance, capacity, slow_query with
//     read_issue: null and HTML/JSON downloads) passed live -> both promoted to 'verified'.
//   - oracle.alerts: controlled non-Feishu oracle.sessions.total alert on live Oracle monitor passed full
//     firing -> correlated alert/group/scoped query/monitoring-summary firing -> resolved -> monitoring-summary
//     clear lifecycle (0 Feishu dispatches; temporary rule and test alerts cleaned up) -> promoted to 'verified'.
//   - Overall matrix: 32/32 verified across mysql, postgresql, oracle, and dameng (all 4 rows state: 'verified').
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
    state: 'verified',
    creatable: true,
    capabilities: { ...allVerifiedCapabilities },
    reason: 'All 8 capabilities verified live on Oracle 11.2.0.4.0 (direct driver via oracledb Thick 19.16/19.19, 11g Thin unsupported and 19c+ declared; HertzBeat v3 metrics, health, controlled non-Feishu firing/resolved alerts, /sessions, /topsql, and all 4 report types including slow_query verified live).',
  },
  {
    dbType: 'dameng',
    driver: 'dmdb',
    state: 'verified',
    creatable: true,
    capabilities: { ...allVerifiedCapabilities },
    reason: 'All 8 capabilities verified live on Dameng DM8 8.1.3.62 (direct driver via dmdb; HertzBeat v3 metrics, health, alerts, /sessions, /topsql, and all 4 report types including slow_query verified live).',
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
