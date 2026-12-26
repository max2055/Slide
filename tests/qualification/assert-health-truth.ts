import { dbConnection } from '../../apps/db-ops-api/src/db-connection.js';
import { ConsistencyChecker } from '../../apps/db-ops-api/src/consistency-checker.js';

if (!await dbConnection.initialize()) throw new Error('qualification database connection failed');
const pool = dbConnection.getPool();
if (!pool) throw new Error('qualification database pool unavailable');
const suffix = `${Date.now()}-${process.pid}`;
const instHost = `qualification-health-instance-${suffix}.invalid`, srvHost = `qualification-health-server-${suffix}.invalid`;

try {
  const [instResult] = await pool.execute(
    "INSERT INTO database_instances (name, environment, db_type, host, port, username, password_encrypted, status, health_status) VALUES (?, 'testing', 'mysql', ?, 3306, 'qualification', 'qualification-only', 'active', 'healthy')",
    [`qualification-health-instance-${suffix}`, instHost],
  ) as any;
  const [srvResult] = await pool.execute(
    "INSERT INTO servers (host, port, label, os_type, credential_type, credential_encrypted, status, collection_enabled) VALUES (?, 22, ?, 'linux', 'password', 'qualification-only', 'offline', 1)",
    [srvHost, `Qualification health server ${suffix}`],
  ) as any;
  const [job] = await pool.execute(
    "INSERT INTO cron_jobs (name, task_description, cron_expr, task_type, handler_key) VALUES (?, 'qualification health workflow', '* * * * *', 'agent', 'qualification.health')",
    [`qualification-health-job-${suffix}`],
  ) as any;
  await pool.execute("INSERT INTO cron_job_logs (job_id, status, started_at) VALUES (?, 'error', NOW())", [job.insertId]);

  const unconfigured = await new ConsistencyChecker({ readConnection: () => undefined }).resourceHealthTruth();
  if (unconfigured.controlPlane.status !== 'healthy' || unconfigured.managedAvailability.status !== 'unknown'
    || unconfigured.dataFreshness.status !== 'unknown' || unconfigured.workflow.status !== 'degraded' || unconfigured.overall !== 'unknown') {
    throw new Error(`unexpected unconfigured health aggregation: ${JSON.stringify(unconfigured)}`);
  }

  const sourceId = 'qualification-hertzbeat';
  const binding = (resourceKind: 'instance' | 'server', resourceId: number, host: string, port: number, app: string, monitorId: number) => ({
    sourceId, resourceKind, resourceId, resourceHost: host, resourcePort: port, app, monitorId,
    monitorRevision: '2026-12-15T00:00:00Z', verifiedFromMs: 1_700_000_000_000, monitorHost: host, monitorPort: port, monitorInstance: `${host}:${port}`,
  });
  const truth = await new ConsistencyChecker({
    readConnection: () => ({ sourceId, origin: 'http://127.0.0.1:18080', token: () => 'qualification-only' }),
    readBindings: async () => [binding('instance', Number(instResult.insertId), instHost, 3306, 'mysql', 1001), binding('server', Number(srvResult.insertId), srvHost, 22, 'linux', 1002)],
    endpointMatches: async () => true,
    readMonitoringSummary: async (_conn, b) => b.resourceKind === 'instance'
      ? { task: 'up', sample: 'stale', sampleAt: Date.now() - 20 * 60_000 } : { task: 'down', sample: 'empty', sampleAt: null },
  }).resourceHealthTruth();

  if (truth.controlPlane.status !== 'healthy' || truth.managedAvailability.status !== 'degraded'
    || truth.dataFreshness.status !== 'critical' || truth.workflow.status !== 'degraded' || truth.overall !== 'critical') {
    throw new Error(`unexpected health aggregation: ${JSON.stringify(truth)}`);
  }
  console.log(`health truth invariant valid: overall=${truth.overall} control=${truth.controlPlane.status} availability=${truth.managedAvailability.status} freshness=${truth.dataFreshness.status} workflow=${truth.workflow.status}`);
} finally { await dbConnection.close(); }
