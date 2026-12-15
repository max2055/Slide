import { dbConnection } from '../../apps/db-ops-api/src/db-connection.js';
import { ConsistencyChecker } from '../../apps/db-ops-api/src/consistency-checker.js';

if (!await dbConnection.initialize()) throw new Error('qualification database connection failed');
const pool = dbConnection.getPool();
if (!pool) throw new Error('qualification database pool unavailable');
const suffix = `${Date.now()}-${process.pid}`;

try {
  const [instResult] = await pool.execute(
    `INSERT INTO database_instances (name, environment, db_type, host, port, username, password_encrypted, status, health_status)
     VALUES (?, 'testing', 'mysql', ?, 3306, 'qualification', 'qualification-only', 'active', 'healthy')`,
    [`qualification-health-instance-${suffix}`, `qualification-health-instance-${suffix}.invalid`],
  ) as any;
  const [srvResult] = await pool.execute(
    `INSERT INTO servers (host, port, label, os_type, credential_type, credential_encrypted, status, collection_enabled)
     VALUES (?, 22, ?, 'linux', 'password', 'qualification-only', 'offline', 1)`,
    [`qualification-health-server-${suffix}.invalid`, `Qualification health server ${suffix}`],
  ) as any;
  const [job] = await pool.execute(
    `INSERT INTO cron_jobs (name, task_description, cron_expr, task_type, handler_key)
     VALUES (?, 'qualification health workflow', '* * * * *', 'agent', 'qualification.health')`,
    [`qualification-health-job-${suffix}`],
  ) as any;
  await pool.execute('INSERT INTO cron_job_logs (job_id, status, started_at) VALUES (?, \'error\', NOW())', [job.insertId]);

  const instanceId = Number(instResult.insertId);
  const serverId = Number(srvResult.insertId);

  // Without HertzBeat configured, unmonitored inventory must stay honestly unknown (never fake healthy from legacy columns).
  const unconfiguredTruth = await new ConsistencyChecker({ readConnection: () => undefined }).resourceHealthTruth();
  if (unconfiguredTruth.controlPlane.status !== 'healthy'
    || unconfiguredTruth.managedAvailability.status !== 'unknown'
    || unconfiguredTruth.dataFreshness.status !== 'unknown'
    || unconfiguredTruth.workflow.status !== 'degraded'
    || unconfiguredTruth.overall !== 'unknown') {
    throw new Error(`unexpected unconfigured health aggregation: ${JSON.stringify(unconfiguredTruth)}`);
  }

  // With HertzBeat bindings present: 1 up + 1 down -> degraded availability, 0/2 fresh -> critical freshness -> overall critical.
  const sourceId = 'qualification-hertzbeat';
  const truth = await new ConsistencyChecker({
    readConnection: () => ({ sourceId, origin: 'http://127.0.0.1:18080', token: () => 'qualification-only' }),
    readBindings: async () => [
      {
        sourceId, resourceKind: 'instance', resourceId: instanceId,
        resourceHost: `qualification-health-instance-${suffix}.invalid`, resourcePort: 3306,
        app: 'mysql', monitorId: 1001, monitorRevision: '2026-12-15T00:00:00Z',
        verifiedFromMs: 1_700_000_000_000, monitorHost: `qualification-health-instance-${suffix}.invalid`,
        monitorPort: 3306, monitorInstance: `qualification-health-instance-${suffix}.invalid:3306`,
      },
      {
        sourceId, resourceKind: 'server', resourceId: serverId,
        resourceHost: `qualification-health-server-${suffix}.invalid`, resourcePort: 22,
        app: 'linux', monitorId: 1002, monitorRevision: '2026-12-15T00:00:00Z',
        verifiedFromMs: 1_700_000_000_000, monitorHost: `qualification-health-server-${suffix}.invalid`,
        monitorPort: 22, monitorInstance: `qualification-health-server-${suffix}.invalid:22`,
      },
    ],
    endpointMatches: async () => true,
    readMonitoringSummary: async (_conn, binding) => binding.resourceKind === 'instance'
      ? { task: 'up', sample: 'stale', sampleAt: Date.now() - 20 * 60_000 }
      : { task: 'down', sample: 'empty', sampleAt: null },
  }).resourceHealthTruth();

  if (truth.controlPlane.status !== 'healthy'
    || truth.managedAvailability.status !== 'degraded'
    || truth.dataFreshness.status !== 'critical'
    || truth.workflow.status !== 'degraded'
    || truth.overall !== 'critical') {
    throw new Error(`unexpected health aggregation: ${JSON.stringify(truth)}`);
  }
  console.log(`health truth invariant valid: overall=${truth.overall} control=${truth.controlPlane.status} availability=${truth.managedAvailability.status} freshness=${truth.dataFreshness.status} workflow=${truth.workflow.status}`);
} finally {
  await dbConnection.close();
}
