import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { resolve, join } from 'node:path';
import mysql, { type Pool } from 'mysql2/promise';
import Fastify from 'fastify';
import jwt from 'jsonwebtoken';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MigrationRunner } from './migrations/runner.js';
import type { MigrationPool } from './migrations/types.js';
import { dbConnection } from './db-connection.js';
import { metricDatabaseService } from './metric-database-service.js';
import { MetricRegistry } from './metric-registry.js';
import { ActorContextService } from './auth/actor-context.js';
import { createVerifyToken } from './auth-middleware.js';
import { requirePermission } from './auth/require-permission.js';

// Explicitly injected connection only. This suite never opens the default application DB.
describe.skipIf(process.env.METRIC_STORE_MYSQL !== 'true')('#333/#334 metric store real MySQL and HTTP', () => {
  const database = `max4_metric_store_${process.pid}`;
  let admin: Pool, pool: Pool, base: string;
  const app = Fastify();
  const registry = new MetricRegistry();
  const secret = randomBytes(32).toString('hex');
  let token: string;
  const put = (id: string, body: unknown, auth: string | null = token) => fetch(`${base}/api/metrics/registry/${id}`, {
    method: 'PUT', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body),
  });

  beforeAll(async () => {
    const config = JSON.parse(process.env.METRIC_STORE_MYSQL_CONFIG!);
    if (!config.host || !config.port || !config.user) throw new Error('Explicit MySQL test configuration required');
    admin = mysql.createPool({ ...config, database: undefined });
    await admin.query(`CREATE DATABASE ${database}`);
    pool = mysql.createPool({ ...config, database, connectionLimit: 4 });
    const oldMigrations = await mkdtemp(join(tmpdir(), 'max4-migrations-'));
    try {
      const directory = resolve(import.meta.dirname, '../sql/migrations');
      for (const name of await readdir(directory)) {
        if (name.endsWith('.sql') && name < '159_') await copyFile(join(directory, name), join(oldMigrations, name));
      }
      await new MigrationRunner(pool as unknown as MigrationPool, oldMigrations).run();
    } finally { await rm(oldMigrations, { recursive: true, force: true }); }
    const beforeUpgrade = (await pool.query<any[]>('SELECT id,target_type,threshold_template FROM metric_definitions ORDER BY target_type,id'))[0];
    await new MigrationRunner(pool as unknown as MigrationPool).run();
    expect((await pool.query<any[]>('SELECT id,target_type,threshold_template FROM metric_definitions ORDER BY target_type,id'))[0]).toEqual(beforeUpgrade);
    await new MigrationRunner(pool as unknown as MigrationPool).run();
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    const [version] = await pool.query<any[]>('SELECT VERSION() AS version');
    console.info('METRIC_STORE_MYSQL', JSON.stringify({ database, port: config.port, version: version[0].version }));
    const [user] = await pool.execute<any>("INSERT INTO users(username,password_hash,status) VALUES('max4_writer','unused-fixture-hash','active')");
    await pool.execute("INSERT INTO user_roles(user_id,role_id) SELECT ?,id FROM roles WHERE name='dba'", [user.insertId]);
    token = jwt.sign({ userId: user.insertId, sessionVersion: 1 }, secret);
    const verifyToken = createVerifyToken(secret, new ActorContextService(() => ({ execute: (sql, values) => pool.execute(sql, values as any) })));
    // Register the production metric registry routes without starting unrelated workers.
    const source = readFileSync(resolve(import.meta.dirname, '../server.ts'), 'utf8');
    const start = source.indexOf('  const metricTargetType =');
    const end = source.indexOf("  fastify.post('/api/metrics/generate-sql'", start);
    const routes = source.slice(start, end);
    const compiled = ts.transpileModule(routes, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
    new Function('fastify', 'verifyToken', 'requirePermission', 'metricDatabaseService', 'metricRegistry', 'SLIDE_MONITORING_CUTOVER', compiled)(
      app, verifyToken, requirePermission, metricDatabaseService, registry, 'SLIDE_MONITORING_CUTOVER',
    );
    base = await app.listen({ host: '127.0.0.1', port: 0 });
  }, 60000);

  afterAll(async () => {
    await app.close();
    vi.restoreAllMocks();
    await pool?.end();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${database}`);
      await admin.end();
    }
  });

  it('rejects HTTP registry writes with 409 SLIDE_MONITORING_CUTOVER without mutating rows', async () => {
    const before = await metricDatabaseService.getMetricById('cpu_usage');
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const createRes = await fetch(`${base}/api/metrics/registry`, {
      method: 'POST', headers,
      body: JSON.stringify({ id: 'custom_write_read', target_type: 'server', name: 'Blocked', unit: 'count', db_types: [], aggregation: 'last', default_interval: 60 }),
    });
    expect(createRes.status).toBe(409);
    expect(await createRes.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });
    const putRes = await put('cpu_usage', { default_interval: 42 });
    expect(putRes.status).toBe(409);
    expect(await putRes.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });
    const delRes = await fetch(`${base}/api/metrics/registry/cpu_usage`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
    expect(delRes.status).toBe(409);
    expect(await delRes.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });
    expect((await pool.query<any[]>("SELECT * FROM metric_definitions WHERE id='custom_write_read'"))[0]).toEqual([]);
    expect(await metricDatabaseService.getMetricById('cpu_usage')).toEqual(before);
  });

  it('round-trips all predefined metadata after empty-store seeding and reload', async () => {
    await pool.query('DELETE FROM metric_definitions');
    const defaults = new MetricRegistry().getAll();
    await registry.initialize();
    const loaded = new MetricRegistry();
    await loaded.initialize();
    for (const metric of defaults) {
      expect(loaded.getById(metric.id, metric.target_type)).toMatchObject({
        ...metric, value_type: metric.value_type ?? 'gauge', target_type: metric.target_type ?? 'instance',
      });
    }
    expect((await pool.query<any[]>('SELECT COUNT(*) AS total FROM metric_definitions'))[0][0].total).toBe(defaults.length);
  });

  it('repairs a legacy seed while retaining operator cadence, SQL, expression and thresholds', async () => {
    await pool.query(`UPDATE metric_definitions SET value_type='gauge',category=NULL,higher_is_worse=NULL,metadata_overrides=NULL,
      default_interval=77,is_collected=0,collection_sqls=?,compute_expr='value * 2',threshold_template=? WHERE target_type='server' AND id='network_rx_errors'`,
      [JSON.stringify({ mysql: 'SELECT 42' }), JSON.stringify({ warning: 1, error: 2, critical: 3 })]);
    await registry.refreshFromDB();
    expect(registry.getById('network_rx_errors', 'server')).toMatchObject({
      value_type: 'counter', category: 'server', higher_is_worse: true, default_interval: 77, is_collected: false,
      collection_sqls: { mysql: 'SELECT 42' }, compute_expr: 'value * 2', threshold_template: { warning: 1, error: 2, critical: 3 },
    });
  });

  it('still allows read-only HTTP inspection of metric definitions', async () => {
    const res = await fetch(`${base}/api/metrics/registry/network_rx_errors?target_type=server`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: 'network_rx_errors', target_type: 'server' });
  });

  it('enforces real JWT authentication and live database permission revocation', async () => {
    const unauthenticated = await put('cpu_usage', {}, null);
    expect(unauthenticated.status).toBe(401); await unauthenticated.arrayBuffer();
    await pool.query("DELETE ur FROM user_roles ur JOIN users u ON u.id=ur.user_id WHERE u.username='max4_writer'");
    const revoked = await put('cpu_usage', { default_interval: 33 });
    expect(revoked.status).toBe(403); await revoked.arrayBuffer();
    expect((await metricDatabaseService.getMetricById('cpu_usage'))?.default_interval).not.toBe(33);
  });
});
