import Fastify from 'fastify';
import { readFileSync } from 'node:fs';
import mysql, { type Pool } from 'mysql2/promise';
import { transpileModule } from 'typescript';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '@slide/agent-core';
import { requireInstanceAccess, type AccessLevel } from '../auth/require-instance-access.js';
import { requirePermission } from '../auth/require-permission.js';
import { ErrorResponseSchema, InstanceRemovalResponseSchema } from '../contracts/public-api.js';

const control = vi.hoisted(() => ({ pool: null as Pool | null }));
vi.mock('../db-connection', () => ({
  dbConnection: { getPool: () => control.pool, isConnected: () => !!control.pool },
  encryptData: (value: string) => value, decryptData: (value: string) => value, needsEncryptionMigration: () => false,
}));
vi.mock('../security/database-target-policy', () => ({
  authorizeDatabaseTarget: async (target: { host: string; port: number }) => ({ address: target.host, port: target.port }),
}));

import { DatabaseAuditLogStore } from '../audit/audit-log.js';
import { cronAuthorityService } from '../cron/cron-authority.js';
import { CronExecutor } from '../cron/cron-executor.js';
import { cronJobService } from '../cron/cron-job-service.js';
import { CronManager } from '../cron/cron-manager.js';
import { cronRunStore } from '../cron/cron-run-store.js';
import { databaseService } from '../database-service.js';
import { instanceDatabaseService } from '../instance-database-service.js';
import { instanceAccessLifecycle, InstanceAccessLifecycle } from './instance-access-lifecycle.js';
import { instanceHistoryContext } from './instance-history-context.js';
import { MysqlInstanceHostStore } from './instance-host-service.js';
import { InstanceRemovalService, instanceRemovalService, instanceRemovalStore, MysqlInstanceRemovalStore } from './instance-removal-service.js';
import { MysqlResourceRelationStore } from './resource-service.js';
import { createMysqlTestSchema, type MysqlTestSchema } from '../../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.INSTANCE_REMOVAL_TEST_MYSQL_PORT);
const serverSource = () => readFileSync(new URL('../../server.ts', import.meta.url), 'utf8');

describe.skipIf(!port)('instance removal / isolated MySQL', () => {
  let schema: MysqlTestSchema, pool: Pool, instanceId: number, serverId: number, manager: CronManager;
  let sequence = 0;

  beforeAll(async () => {
    schema = await createMysqlTestSchema({ port, passwordEnv: 'INSTANCE_REMOVAL_TEST_MYSQL_PASSWORD', prefix: 'max119_removal', connectionLimit: 12 });
    pool = schema.pool;
    control.pool = pool;
    instanceAccessLifecycle.configure(id => instanceRemovalStore.available(id));
  }, 120_000);

  afterAll(async () => {
    control.pool = null;
    await schema?.close();
  });

  afterEach(async () => {
    await manager?.stop();
    await databaseService.removeConnection(instanceId);
    await pool.query('DROP TRIGGER IF EXISTS reject_tombstone');
    await pool.query('DROP TRIGGER IF EXISTS reject_detach');
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    const [instance] = await pool.execute<any>(
      `INSERT INTO database_instances (name, environment, db_type, host, port, username, password_encrypted, database_name)
       VALUES (?, 'testing', 'mysql', '127.0.0.1', ?, 'root', 'fake', ?)`,
      [`fixture-${++sequence}`, port, schema.database],
    );
    instanceId = instance.insertId;
    const [server] = await pool.execute<any>(
      `INSERT INTO servers (host, port, label, os_type, credential_type, credential_encrypted) VALUES (?, 22, 'fixture', 'linux', 'password', 'fake')`,
      [`fake-${sequence}`],
    );
    serverId = server.insertId;
    vi.spyOn(cronJobService, 'ensureSeedData').mockResolvedValue(undefined);
    manager = new CronManager(cronJobService, { execute: vi.fn() } as unknown as CronExecutor);
    instanceRemovalService.configure({
      stopTasks: id => manager.stopInstance(id),
      stopCollection: async () => undefined,
      closeConnections: id => databaseService.removeConnection(id),
    });
  });

  async function seedJob(scopeIds = [instanceId], target: number | null = instanceId) {
    const [result] = await pool.execute<any>(
      `INSERT INTO cron_jobs (name, task_description, cron_expr, enabled, task_type, target_instance_id, principal_type, identity_status, resource_scope)
       VALUES (?, 'fixture', '0 0 1 1 *', 1, 'agent', ?, 'user', 'bound', ?)`,
      [`cron-${sequence}-${scopeIds.join('-')}`, target, JSON.stringify({ version: 1, targetInstanceId: target, instanceIds: scopeIds, serverIds: [], networkDeviceIds: [] })],
    );
    return (await cronJobService.getJobById(result.insertId))!;
  }

  async function connect() {
    const cfg = { ...schema.options, host: '127.0.0.1', port, user: 'root', database: schema.database, db_type: 'mysql' };
    expect(await databaseService.addConnection(instanceId, 'fixture', cfg as Parameters<typeof databaseService.addConnection>[2])).toBe(true);
    return databaseService.getConnection(instanceId)!;
  }

  const snapshot = async () => (await schema.rows<any>('SELECT * FROM database_instances WHERE id = ?', [instanceId]))[0];

  function extractServerApp(startMarker: string, endMarker: string, argNames: string[], args: unknown[]) {
    const app = Fastify();
    const src = serverSource();
    const snippet = src.slice(src.indexOf(startMarker), src.indexOf(endMarker));
    new Function('fastify', ...argNames, transpileModule(snippet, {}).outputText)(app, ...args);
    return app;
  }

  const routeApp = (service: Pick<typeof instanceDatabaseService, 'deleteInstance'> = instanceDatabaseService, level: AccessLevel = 'admin') =>
    extractServerApp(
      "  fastify.delete('/api/database/instances/:id'", "  fastify.post('/api/database/instances/:id/reload'",
      ['verifyToken', 'requirePermission', 'requireInstanceAccess', 'instanceDatabaseService', 'InstanceRemovalResponseSchema', 'ErrorResponseSchema', 'managedInventoryService'],
      [
        async (request: { user?: unknown }) => { request.user = { permissions: ['instance:delete'], instanceScopes: { [instanceId]: level } }; },
        requirePermission, requireInstanceAccess, service, InstanceRemovalResponseSchema, ErrorResponseSchema,
        { deleteInstance: (id: number, _opts: unknown, del: (x: number) => unknown) => del(id) },
      ],
    );

  it('connected target with Cron, metrics, relations and audit becomes a readable tombstone; repeated HTTP deletion converges', async () => {
    const conn = await connect();
    const retainedPool = conn.pool!;
    expect((await retainedPool.query<any[]>('SELECT 7 AS value'))[0][0].value).toBe(7);
    const job = await seedJob();
    const queued = await cronRunStore.enqueue(job.id, null, 'queued-fixture', {}, null);
    await pool.execute(`INSERT INTO workflow_jobs (id, job_type, schema_version, payload, idempotency_key) VALUES (UUID(), 'metrics.collect', 1, ?, ?)`,
      [JSON.stringify({ resource: { type: 'instance', id: instanceId }, revision: 1 }), `metric-fixture-${instanceId}`]);
    await manager.start();
    const scheduledBefore = manager.getStatus().scheduledJobs;
    expect(scheduledBefore).toBeGreaterThan(0);
    await pool.execute(`INSERT INTO resource_relations (source_type, source_id, target_type, target_id, relation_type, provenance, valid_from) VALUES ('instance', ?, 'server', ?, 'runs_on', 'manual', DATE_SUB(NOW(6), INTERVAL 1 DAY))`, [instanceId, serverId]);
    await pool.execute('INSERT INTO metrics_history (instance_id, cpu_usage) VALUES (?, 42)', [instanceId]);
    await pool.execute("INSERT INTO health_check_history (instance_id, health_score, status, checks) VALUES (?, 80, 'healthy', JSON_ARRAY())", [instanceId]);
    await pool.execute(`INSERT INTO sql_execution_history (instance_id, instance_name, db_type, sql_text, status) VALUES (?, 'fixture', 'mysql', 'SELECT 7', 'success')`, [instanceId]);

    const app = routeApp();
    try {
      for (let retry = 0; retry < 2; retry++) {
        const res = await app.inject({ method: 'DELETE', url: `/api/database/instances/${instanceId}` });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ message: '删除成功', lifecycle_state: 'deleted' });
      }
    } finally { await app.close(); }

    const tombstone = await snapshot();
    expect(tombstone).toMatchObject({ lifecycle_state: 'deleted', status: 'inactive', password_encrypted: '', removal_reasons: null });
    expect(tombstone.removed_at).toBeTruthy();
    expect(await cronJobService.getJobById(job.id)).toMatchObject({ enabled: false, target_instance_id: instanceId });
    expect(await cronRunStore.get(queued.runId)).toMatchObject({ status: 'cancelled', errorCode: 'INSTANCE_REMOVED' });
    expect((await schema.rows('SELECT state FROM workflow_jobs WHERE id = ? OR idempotency_key = ?', [queued.runId, `metric-fixture-${instanceId}`])).map(r => r.state)).toEqual(['cancelled', 'cancelled']);
    expect(manager.getStatus().scheduledJobs).toBe(scheduledBefore - 1);
    expect(databaseService.getConnection(instanceId)).toBeNull();
    await expect(retainedPool.query('SELECT 8')).rejects.toThrow('INSTANCE_REMOVED');
    await expect(instanceAccessLifecycle.assertAvailable(instanceId)).rejects.toThrow('INSTANCE_REMOVED');
    expect(await databaseService.reconnect(instanceId, conn.name, conn.config)).toBe(false);
    expect(await instanceDatabaseService.listActiveInstanceIds()).not.toContain(instanceId);
    expect((await schema.rows('SELECT valid_until FROM resource_relations WHERE source_id = ?', [instanceId]))[0].valid_until).toBeTruthy();
    expect(Number((await schema.rows('SELECT cpu_usage FROM metrics_history WHERE instance_id = ?', [instanceId]))[0].cpu_usage)).toBe(42);
    const audit = await new DatabaseAuditLogStore(pool).query({ eventType: 'sql_execution', resourceId: String(instanceId) });
    expect(audit.entries).toHaveLength(1);
    expect(audit.entries[0].details).toMatchObject({ instanceLifecycleState: 'deleted', sql: 'SELECT 7' });

    const historyApp = extractServerApp(
      "  fastify.get('/api/database/instances/:id/health-history'", '  // 获取最新一次健康检查',
      ['verifyToken', 'requirePermission', 'requireInstanceAccess', 'instanceDatabaseService', 'instanceHistoryContext'],
      [async () => {}, () => async () => {}, () => async () => {}, instanceDatabaseService, instanceHistoryContext],
    );
    try {
      const res = await historyApp.inject({ method: 'GET', url: `/api/database/instances/${instanceId}/health-history` });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-instance-lifecycle-state']).toBe('deleted');
      expect(res.json()).toHaveLength(1);
    } finally { await historyApp.close(); }
  });

  it('returns a persisted tombstone over HTTP without a cleanup runtime (#1016)', async () => {
    const apiOnly = new InstanceRemovalService(instanceRemovalStore, new InstanceAccessLifecycle());
    const deleteInstance = vi.fn((id: number) => apiOnly.remove(id));
    const app = routeApp({ deleteInstance });
    const deniedApp = routeApp({ deleteInstance }, 'read-write');
    const request = { method: 'DELETE', url: `/api/database/instances/${instanceId}` } as const;
    try {
      const available = await snapshot();
      expect(available.lifecycle_state).toBe('available');
      const first = await app.inject(request);
      expect(first.statusCode).toBe(503);
      expect(first.json()).toEqual({ error: 'INSTANCE_CLEANUP_UNAVAILABLE' });
      expect(await snapshot()).toEqual(available);

      await instanceRemovalStore.begin(instanceId);
      const deleting = await snapshot();
      expect(deleting.lifecycle_state).toBe('deleting');
      const pending = await app.inject(request);
      expect(pending.statusCode).toBe(503);
      expect(pending.json()).toEqual(first.json());
      expect(await snapshot()).toEqual(deleting);

      expect(await instanceDatabaseService.deleteInstance(instanceId)).toEqual({ success: true, state: 'deleted' });
      const tombstone = await snapshot();
      expect((await deniedApp.inject(request)).statusCode).toBe(403);
      expect(deleteInstance).toHaveBeenCalledTimes(2);
      const repeat = await app.inject(request);
      expect(repeat.statusCode).toBe(200);
      expect(repeat.json()).toEqual({ message: '删除成功', lifecycle_state: 'deleted' });
      expect(await snapshot()).toEqual(tombstone);
    } finally { await Promise.all([app.close(), deniedApp.close()]); }
  });

  it('rolls back an inherited uncommitted tombstone before observing the committed row', async () => {
    const single = mysql.createPool({ ...schema.options, connectionLimit: 1 });
    try {
      const before = await snapshot();
      const dirty = await single.getConnection();
      try {
        await dirty.beginTransaction();
        await dirty.execute("UPDATE database_instances SET lifecycle_state = 'deleted' WHERE id = ?", [instanceId]);
      } finally { dirty.release(); }
      const store = new MysqlInstanceRemovalStore(() => single);
      await expect(store.observe(instanceId)).resolves.toBe('available');
      expect(await snapshot()).toEqual(before);
      await expect(store.observe(instanceId)).resolves.toBe('available');
      await expect(instanceRemovalService.remove(instanceId)).resolves.toEqual({ success: true, state: 'deleted' });
    } finally { await single.end(); }
  });

  it('multi-instance scopes are disabled without nulling targets; late scheduled and manual executions never reach the executor', async () => {
    const job = await seedJob([instanceId, 99999], null);
    await instanceRemovalService.remove(instanceId);
    expect(await cronJobService.getJobById(job.id)).toMatchObject({ enabled: false, target_instance_id: null });
    const execute = vi.fn();
    manager = new CronManager(cronJobService, { execute } as unknown as CronExecutor);
    await manager.executeJob(job);
    await expect(manager.triggerJob(job)).rejects.toThrow('INSTANCE_REMOVED');
    expect(execute).not.toHaveBeenCalled();
    expect((await cronJobService.getJobById(job.id))!.resource_scope!.instanceIds).toEqual([instanceId, 99999]);
  });

  it('cancels a cooperative in-flight Cron runner before acknowledging deletion', async () => {
    const job = await seedJob();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let cancelled = false;
    const runner = {
      run: async ({ signal }: { signal: AbortSignal }) => {
        started();
        await new Promise<void>(resolve => signal.addEventListener('abort', () => { cancelled = true; resolve(); }, { once: true }));
        return { stopReason: 'cancelled', finalContent: null, messages: [], toolEvents: [], toolsUsed: [], usage: {}, hadInjections: false };
      },
    };
    vi.spyOn(cronAuthorityService, 'authorize').mockResolvedValue({ audit: {}, actor: {} as any, refreshActor: async () => ({} as any) });
    manager = new CronManager(cronJobService, new CronExecutor(runner as any, new ToolRegistry(), { getDefaultModel: () => 'fake' } as any));
    const execution = manager.executeJob(job);
    await ready;
    expect(await instanceRemovalService.remove(instanceId)).toMatchObject({ success: true });
    await execution;
    expect(cancelled).toBe(true);
  });

  it('driver failure keeps deleting and tries relation cleanup; retry closes the retained handle', async () => {
    const conn = await connect();
    const original = conn.pool!.end.bind(conn.pool);
    vi.spyOn(conn.pool!, 'end').mockRejectedValueOnce(new Error('fake secret')).mockImplementationOnce(original);
    expect(await instanceRemovalService.remove(instanceId)).toMatchObject({ success: false, reasons: ['CONNECTION_CLEANUP_PENDING'] });
    expect(await snapshot()).toMatchObject({ lifecycle_state: 'deleting', removal_reasons: ['CONNECTION_CLEANUP_PENDING'] });
    expect(await instanceRemovalService.remove(instanceId)).toMatchObject({ success: true });
  });

  it('tombstone SQL failure is reported as pending and cannot resurrect the resource', async () => {
    await connect();
    await pool.query("CREATE TRIGGER reject_tombstone BEFORE UPDATE ON database_instances FOR EACH ROW BEGIN IF NEW.lifecycle_state = 'deleted' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture'; END IF; END");
    const app = routeApp();
    try {
      const res = await app.inject({ method: 'DELETE', url: `/api/database/instances/${instanceId}` });
      expect(res.statusCode).toBe(409);
      expect(res.json().reasons).toEqual(['TOMBSTONE_COMMIT_FAILED']);
    } finally { await app.close(); }
    expect((await snapshot()).lifecycle_state).toBe('deleting');
    await expect(instanceDatabaseService.markInstanceActive(instanceId)).rejects.toThrow('INSTANCE_REMOVED');
    await pool.query('DROP TRIGGER reject_tombstone');
    expect(await instanceRemovalService.remove(instanceId)).toMatchObject({ success: true });
  });

  it('relation insert and host replacement cannot create associations after deletion intent', async () => {
    await instanceRemovalStore.begin(instanceId);
    await expect(new MysqlInstanceHostStore(() => pool as any).replaceInstanceHosts(instanceId, [{ serverId, role: 'primary' }])).rejects.toThrow('INSTANCE_NOT_FOUND');
    await expect(new MysqlResourceRelationStore(() => pool as any).insertRelation({
      source: { type: 'instance', id: instanceId }, target: { type: 'server', id: serverId }, relationType: 'runs_on', provenance: 'manual', validFrom: new Date(),
    })).rejects.toThrow('RESOURCE_NOT_FOUND');
    expect(await instanceRemovalStore.pendingIds()).toContain(instanceId);
    const restartedAccess = new InstanceAccessLifecycle(id => instanceRemovalStore.available(id));
    await expect(restartedAccess.assertAvailable(instanceId)).rejects.toThrow('INSTANCE_REMOVED');
    const restarted = new InstanceRemovalService(instanceRemovalStore, restartedAccess, {
      stopTasks: id => manager.stopInstance(id), stopCollection: async () => undefined, closeConnections: id => databaseService.removeConnection(id),
    });
    expect(await restarted.remove(instanceId)).toMatchObject({ success: true });
  });

  it('cleanup transaction interruption rolls back related writes and repeated cleanup converges', async () => {
    const job = await seedJob();
    await pool.query("CREATE TRIGGER reject_detach BEFORE UPDATE ON cron_jobs FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture'");
    expect(await instanceRemovalService.remove(instanceId)).toMatchObject({ success: false, reasons: ['RELATION_CLEANUP_PENDING'] });
    expect((await snapshot()).lifecycle_state).toBe('deleting');
    expect(await cronJobService.getJobById(job.id)).toMatchObject({ target_instance_id: instanceId, enabled: true });
    await expect(manager.triggerJob(job)).rejects.toThrow('INSTANCE_REMOVED');
    await pool.query('DROP TRIGGER reject_detach');
    expect(await instanceRemovalService.remove(instanceId)).toMatchObject({ success: true });
    expect(await cronJobService.getJobById(job.id)).toMatchObject({ enabled: false, target_instance_id: instanceId });
  });

  it('a late script retains its removed target and cannot become a control-database script', async () => {
    const job = await seedJob();
    await pool.execute("UPDATE cron_jobs SET task_type = 'script' WHERE id = ?", [job.id]);
    await instanceRemovalService.remove(instanceId);
    const log = vi.spyOn(cronJobService, 'startLog');
    await manager.executeJob(job);
    expect(log).not.toHaveBeenCalled();
    expect(await cronJobService.getJobById(job.id)).toMatchObject({ task_type: 'script', target_instance_id: instanceId });
  });

  it('keeps legacy platform-DB SQL scripts and their queued runs intact while still detaching global Agent jobs', async () => {
    const scope = JSON.stringify({ version: 1, targetInstanceId: null, instanceIds: [instanceId], serverIds: [], networkDeviceIds: [] });
    const [legacyScriptRes] = await pool.execute<any>(
      `INSERT INTO cron_jobs (name, task_description, cron_expr, enabled, task_type, target_instance_id, owner_user_id, principal_type, resource_scope, identity_status)
       VALUES ('legacy-platform-script', 'SELECT 1', '0 0 1 1 *', 1, 'script', NULL, 1, 'user', ?, 'bound')`, [scope]);
    const [globalAgentRes] = await pool.execute<any>(
      `INSERT INTO cron_jobs (name, task_description, cron_expr, enabled, task_type, target_instance_id, owner_user_id, principal_type, resource_scope, identity_status)
       VALUES ('global-agent-job', 'inspect', '0 0 1 1 *', 1, 'agent', NULL, 1, 'user', ?, 'bound')`, [scope]);
    const legacyScriptId = Number(legacyScriptRes.insertId), globalAgentId = Number(globalAgentRes.insertId);
    const platformQueued = await cronRunStore.enqueue(legacyScriptId, null, 'legacy-platform-queued', {}, null);
    const agentQueued = await cronRunStore.enqueue(globalAgentId, null, 'global-agent-queued', {}, null);

    expect(await instanceRemovalService.remove(instanceId)).toEqual({ success: true, state: 'deleted' });
    expect(await cronJobService.getJobById(legacyScriptId)).toMatchObject({ enabled: true, task_type: 'script', target_instance_id: null });
    expect(await cronRunStore.get(platformQueued.runId)).toMatchObject({ status: 'queued' });
    expect(await cronJobService.getJobById(globalAgentId)).toMatchObject({ enabled: false, task_type: 'agent', target_instance_id: null });
    expect(await cronRunStore.get(agentQueued.runId)).toMatchObject({ status: 'cancelled', errorCode: 'INSTANCE_REMOVED' });
  });
});
