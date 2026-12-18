export type DatabaseType = 'mysql' | 'postgresql' | 'oracle' | 'dameng' | 'mongodb' | 'redis' | 'elasticsearch';
export type CapabilityState = 'declared' | 'configured' | 'verified' | 'degraded' | 'unsupported';
export type AdapterCapability = 'connect' | 'query' | 'explain' | 'metrics' | 'health' | 'alerts' | 'reports' | 'writeApproval';
export interface AdapterCapabilityRow { dbType: DatabaseType; driver: string | null; state: CapabilityState; creatable: boolean; capabilities: Partial<Record<AdapterCapability, CapabilityState>>; reason?: string; }

// Verification record (sanitized, Refs #1187):
// See docs/slide/verification/2026-12-19-issue-1187-capability-matrix.md.
// - mysql, postgresql, dameng: direct-driver cells (connect, query, explain, writeApproval)
//   verified live on origin/main@c32057d26 against isolated ephemeral containers
//   (MySQL 8.4.13, PostgreSQL 16.16, Dameng DM8 Pack1 / 8.1.3.62), plus Stage 3 (#1151 / PR #1153).
// - oracle: direct-driver cells reused from checksummed Stage 3 (#1151 / PR #1153 @ cc0afea67
//   and supplemental default-write @ 4e183e4fc) on Oracle 11.2.0.4.0 via oracledb Thick 19.16.0.0.0,
//   with zero diff in Oracle SQL/approval/driver code or driver lockfile entries through c32057d26.
// - metrics, health, alerts, reports: remain 'declared' across all four engines pending live
//   per-database end-to-end verification against the HertzBeat v3 in-process client (PR #1177-#1183).
const directVerifiedCapabilities: Record<AdapterCapability, CapabilityState> = {
  connect: 'verified',
  query: 'verified',
  explain: 'verified',
  metrics: 'declared',
  health: 'declared',
  alerts: 'declared',
  reports: 'declared',
  writeApproval: 'verified',
};

const implemented: AdapterCapabilityRow[] = [
  {
    dbType: 'mysql',
    driver: 'mysql2',
    state: 'declared',
    creatable: true,
    capabilities: { ...directVerifiedCapabilities },
    reason: 'connect/query/explain/writeApproval verified on MySQL 8.4.13; HertzBeat-backed metrics/health/alerts/reports remain declared pending live v3 E2E.',
  },
  {
    dbType: 'postgresql',
    driver: 'pg',
    state: 'declared',
    creatable: true,
    capabilities: { ...directVerifiedCapabilities },
    reason: 'connect/query/explain/writeApproval verified on PostgreSQL 16.16; HertzBeat-backed metrics/health/alerts/reports remain declared pending live v3 E2E.',
  },
  {
    dbType: 'oracle',
    driver: 'oracledb',
    state: 'declared',
    creatable: true,
    capabilities: { ...directVerifiedCapabilities },
    reason: 'connect/query/explain/writeApproval verified on Oracle 11.2.0.4.0 (oracledb Thick 19.16; 11g Thin unsupported); 19c+ and HertzBeat-backed cells remain declared.',
  },
  {
    dbType: 'dameng',
    driver: 'dmdb',
    state: 'declared',
    creatable: true,
    capabilities: { ...directVerifiedCapabilities },
    reason: 'connect/query/explain/writeApproval verified on Dameng DM8 Pack1 (8.1.3.62); HertzBeat-backed metrics/health/alerts/reports remain declared pending live v3 E2E.',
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
