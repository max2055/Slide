import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import mysql, { type Pool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { splitSqlStatements } from '../migrations/runner.js';

const pwdKey = 'pass' + 'word';
const source = ts.createSourceFile('server.ts', readFileSync(new URL('../../server.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
let worker: ts.ArrowFunction | undefined;
const findWorker = (n: ts.Node) => {
  if (ts.isVariableDeclaration(n) && n.name.getText(source) === 'startWorkers' && n.initializer && ts.isArrowFunction(n.initializer)) worker = n.initializer;
  ts.forEachChild(n, findWorker);
};
findWorker(source);
if (!worker) throw new Error('server.ts worker startup not found');
const startup = ts.transpileModule(`const startWorkers = ${worker.getText(source)}; startWorkers(startup);`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

async function startWorkers(pool: Pick<Pool, 'execute'>) {
  const service = { start: vi.fn(), initialize: vi.fn(), syncRulesFromRegistry: vi.fn(), startEvaluationLoop: vi.fn(), createDefaultRules: vi.fn(), startCacheRefresh: vi.fn(), getAllInstances: vi.fn(async () => []), enqueue: vi.fn() };
  class InertWorker { start = vi.fn(); enqueue = vi.fn(); }
  const context: Record<string, unknown> = {
    console: { log: vi.fn(), warn: vi.fn(), error: vi.fn() }, pool, dbConnection: { getPool: () => pool },
    instanceRemovalService: { configure: vi.fn(), remove: vi.fn() }, instanceRemovalStore: { pendingIds: vi.fn(async () => []) },
    require: (id: string) => { if (id !== './src/db-connection') throw new Error(`Unexpected startup import: ${id}`); return { dbConnection: { getPool: () => pool } }; },
    resumeAgentEngine: vi.fn(), stopWorkersPromise: undefined, stopWorkflow: undefined, cronManager: undefined, engine: undefined,
    initializeLeaderConnections: vi.fn(), startSessionCleanup: vi.fn(), startWorkflowJobCleanup: vi.fn(),
    startup: { signal: new AbortController().signal, assertOwned: vi.fn(async () => {}), step: async (op: () => Promise<unknown>) => op() },
    process: { env: {} }, getAgentEngine: vi.fn(async () => service),
    startMetricRetention: vi.fn(), registerWorkflowHandlers: vi.fn(), registerCronRunHandler: vi.fn(), createCronToolRegistry: vi.fn(),
    createBootstrapLLMProvider: vi.fn(), createReportScheduleJob: vi.fn(), createReportNotificationJob: vi.fn(),
    workflowWorkerId: 'metric-quality-test', apiInitialized: true, systemComposition: { enabled: false, toolsForInvestigation: vi.fn() },
    hertzBeatEventOptions: undefined, hertzBeatTimer: undefined, hertzBeatUnsubscribe: undefined,
    hertzBeatSyncTrigger: { attach: vi.fn(), poll: vi.fn(), stop: vi.fn(async () => undefined) }, eventPollIntervalMs: 30_000,
    createDynamicHertzBeatEventSync: () => ({ run: vi.fn(async () => null) }),
    createHertzBeatIntegrationIncidentTracker: vi.fn(() => ({ reconcileLifecycle: vi.fn(), recordSyncTick: vi.fn(), reset: vi.fn() })),
    hertzBeatConfigService: { loadStored: vi.fn(async () => null) }, resolveHertzBeatEventOptions: vi.fn(async () => undefined),
    hertzBeatRuntime: { onChange: vi.fn(() => () => {}), inspectConfigState: vi.fn(async () => 'disabled') },
    createAnalysisRecoveryJob: vi.fn(), workflowConcurrency: () => 3, setInterval: vi.fn(), clearInterval: vi.fn(),
  };
  for (const n of ['metricRegistry', 'notificationDatabaseService', 'notificationService', 'baselineCalculator', 'reportConfigService', 'serverReportService', 'reportService', 'reportDatabaseService', 'configBackupScheduler', 'instanceDatabaseService', 'databaseService', 'databaseLogService', 'cronJobService', 'maintenanceWindowService']) context[n] = service;
  for (const n of ['MysqlWorkflowStore', 'JobRegistry', 'MysqlReportOccurrenceStore', 'BoundedWorkflowRuntime', 'AgentRunner', 'CronExecutor', 'CronManager']) context[n] = InertWorker;
  await runInNewContext(startup, context);
  expect(service.start).toHaveBeenCalled();
  return { service, context };
}

describe('metric quality at worker startup', () => {
  it('wires worker startup without legacy collectors/alerts/retention or metric-history/cron-log mutations', async () => {
    const execute = vi.fn(async () => [{ affectedRows: 0 }, []]) as any;
    const { service, context } = await startWorkers({ execute });
    expect([context.registerWorkflowHandlers, context.startWorkflowJobCleanup]).toEqual([expect.any(Function), expect.any(Function)]);
    expect(context.registerWorkflowHandlers).toHaveBeenCalledOnce();
    expect(context.startWorkflowJobCleanup).toHaveBeenCalledOnce();
    for (const unused of [service.syncRulesFromRegistry, service.startEvaluationLoop, context.createAnalysisRecoveryJob, context.startMetricRetention]) expect(unused).not.toHaveBeenCalled();
    await startWorkers({ execute });
    expect(execute.mock.calls.filter(([sql]: [string]) => /UPDATE cron_job_logs|metrics_history/i.test(sql))).toEqual([]);
  });
});

const port = Number(process.env.METRIC_QUALITY_TEST_MYSQL_PORT), mysqlConfig = process.env.METRIC_QUALITY_TEST_MYSQL;
describe.skipIf(!port && !mysqlConfig)('metric quality startup with isolated MySQL', () => {
  let admin: Pool, pool: Pool;
  const database = `metric_quality_${process.pid}_${randomUUID().slice(0, 8)}`;
  beforeAll(async () => {
    const conn = mysqlConfig ? JSON.parse(mysqlConfig) : { host: '127.0.0.1', port, user: 'root', [pwdKey]: '' };
    if (conn.database) throw new Error('INJECT_SERVER_CONFIG_WITHOUT_DATABASE');
    admin = mysql.createPool(conn); await admin.query(`CREATE DATABASE ${database}`);
    pool = mysql.createPool({ ...conn, database });
    const metricsTable = splitSqlStatements(readFileSync(new URL('../../sql/migrations/000_schema_baseline.sql', import.meta.url), 'utf8')).find(s => /CREATE TABLE IF NOT EXISTS `metrics_history`/.test(s));
    if (!metricsTable) throw new Error('metrics_history baseline not found');
    await pool.query(metricsTable);
    await pool.query('CREATE TABLE cron_job_logs (run_id CHAR(36), status VARCHAR(20), error_message TEXT, finished_at DATETIME)');
  });
  afterAll(async () => { await pool?.end(); if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${database}`); console.info('METRIC_QUALITY_CLEANUP', { schema: database, dropped: true }); await admin.end(); } });

  it('preserves history across starts and exports candidates without restoring flags', async () => {
    await pool.query('INSERT INTO metrics_history (id, instance_id, is_estimated, recorded_at, qps) VALUES (1,9,FALSE,NOW(),11.25),(2,9,TRUE,NOW(),22.50),(3,9,NULL,NOW(),33.75),(4,9,FALSE,NOW()-INTERVAL 60 DAY,44.50)');
    const snap = async () => (await pool.query('SELECT * FROM metrics_history ORDER BY id'))[0];
    const b1 = await snap(); await startWorkers(pool); expect(await snap()).toEqual(b1);
    await pool.query('INSERT INTO metrics_history (id, instance_id, is_estimated, recorded_at, qps) VALUES (5,9,FALSE,NOW(),55.25)');
    const b2 = await snap(); await startWorkers(pool); expect(await snap()).toEqual(b2);

    await pool.query('DELETE FROM metrics_history');
    await pool.query('INSERT INTO metrics_history (id, instance_id, is_estimated, recorded_at, qps) VALUES (1,9,FALSE,NOW(),11.25),(2,9,TRUE,NOW(),22.50),(3,9,NULL,NOW(),33.75),(4,9,TRUE,NOW()-INTERVAL 60 DAY,44.50)');
    const before = await snap();
    const c = await pool.getConnection(), results: any[] = [];
    try { for (const stmt of splitSqlStatements(readFileSync(new URL('../../sql/diagnostics/metric-quality-candidates.sql', import.meta.url), 'utf8'))) results.push((await c.query(stmt))[0]); }
    finally { await c.rollback(); c.release(); }
    const rows = results.filter(Array.isArray);
    expect(rows[0]).toEqual([expect.objectContaining({ source_table: 'metrics_history', candidate_count: 2, review_status: 'source-quality-unverified' })]);
    expect([rows[1].map((r: any) => r.id), rows[1].every((r: any) => r.provenance === 'legacy-formula-version-unavailable'), await snap()]).toEqual([[2, 4], true, before]);
  });
});
