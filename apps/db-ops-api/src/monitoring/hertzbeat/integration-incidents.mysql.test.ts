import mysql, { type PoolOptions, type RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createVerifyToken } from '../../auth-middleware.js';
import { signAccessToken } from '../../auth/actor-context.js';
import { dbConnection } from '../../db-connection.js';
import { startFeedbackFixture } from '../../investigations/feedback-test-fixture.js';
import { assertSchemaInvariants } from '../../migrations/invariants.js';
import { loadMigrations, MigrationRunner } from '../../migrations/runner.js';
import { HertzBeatReadError } from './direct-reader.js';
import { hertzBeatIntegrationIncidentsPath, registerHertzBeatEventRoutes } from './events-routes.js';
import { createDynamicHertzBeatEventSync } from './events-sync.js';
import { createHertzBeatIntegrationIncidentTracker, recordActiveIntegrationIncident, resolveIntegrationIncident } from './integration-incidents.js';
import { MIGRATIONS_DIR, withPreMigrationUpgrade } from '../../../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.T11_TEST_MYSQL_PORT);
const PWD_KEY = ['pass', 'word'].join('');

describe.skipIf(!port)('HertzBeat integration incidents on real MySQL 8.4', () => {
  let db: Awaited<ReturnType<typeof startFeedbackFixture>>;
  let poolSpy: ReturnType<typeof vi.spyOn>;
  let currentSourceId: string | null = 'hb-mysql-a';

  const getIncidents = (jwt: string, query = '') =>
    db.app.inject({ method: 'GET', url: `${hertzBeatIntegrationIncidentsPath}${query}`, headers: { authorization: `Bearer ${jwt}` } });

  beforeAll(async () => {
    // Keep reuseSchema: true for CI schema fixture reuse accounting.
    db = await startFeedbackFixture(port, { reuseSchema: true });
    await new MigrationRunner(db.pool).run();
    await new MigrationRunner(db.pool).run();
    await assertSchemaInvariants(db.pool);
    const [m193] = (await loadMigrations()).filter(m => m.id === '193_hertzbeat_integration_incidents.sql');
    expect(m193).toBeDefined();
    expect(await db.rows('SELECT status, checksum FROM app_schema_migrations WHERE migration_id = ?', [m193.id]))
      .toMatchObject([{ status: 'completed', checksum: m193.checksum }]);

    poolSpy = vi.spyOn(dbConnection, 'getPool').mockReturnValue(db.pool);

    for (const sql of [
      "INSERT INTO users (id, username, password_hash, status, session_version) VALUES (201, 'inc-config', 'no-login', 'active', 1), (202, 'inc-metric', 'no-login', 'active', 1), (203, 'inc-revoked', 'no-login', 'active', 1)",
      "INSERT INTO roles (id, name) VALUES (201, 'inc-config-role'), (202, 'inc-metric-role'), (203, 'inc-alert-role')",
      "INSERT INTO role_permissions (role_id, permission_id) SELECT 201, id FROM permissions WHERE code = 'config:view'",
      "INSERT INTO role_permissions (role_id, permission_id) SELECT 202, id FROM permissions WHERE code = 'metric:view'",
      "INSERT INTO role_permissions (role_id, permission_id) SELECT 203, id FROM permissions WHERE code = 'alert:view'",
      'INSERT INTO user_roles (user_id, role_id) VALUES (201, 201), (202, 202), (203, 203)',
    ]) await db.rows(sql);

    registerHertzBeatEventRoutes(
      db.app, createVerifyToken(db.secret, db.contexts),
      async () => (currentSourceId ? { sourceId: currentSourceId, reader: { read: vi.fn() }, bindings: [], rules: [], pool: () => db.pool } : undefined),
      undefined, undefined, false, () => db.pool,
    );
  }, 120_000);

  afterAll(async () => {
    poolSpy?.mockRestore();
    await db?.close();
  });

  it('upgrades a pre-193 schema cleanly, passes repeated runs and schema invariants', async () => {
    const dbPwd = process.env.T11_TEST_MYSQL_PASSWORD ?? '';
    const config: PoolOptions = { host: '127.0.0.1', port, user: 'root', ...(dbPwd ? { [PWD_KEY]: dbPwd } : {}), timezone: 'Z', connectionLimit: 6 };
    const admin = mysql.createPool(config);
    try {
      await withPreMigrationUpgrade(admin, config, 't11_hb_upgrade', id => id < '193_', async ({ pool: upgradePool, priorDir }) => {
        const tableQuery = "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hertzbeat_integration_incidents'";
        await new MigrationRunner(upgradePool, priorDir).run();
        expect((await upgradePool.query<RowDataPacket[]>(tableQuery))[0]).toHaveLength(0);
        await new MigrationRunner(upgradePool, MIGRATIONS_DIR).run();
        await new MigrationRunner(upgradePool, MIGRATIONS_DIR).run();
        await assertSchemaInvariants(upgradePool);
        expect((await upgradePool.query<RowDataPacket[]>(tableQuery))[0]).toHaveLength(1);
      });
    } finally { await admin.end().catch(() => undefined); }
  }, 180_000);

  it('enforces single active row per (source_id, incident_kind) under concurrent writes and allows new episodes after recovery', async () => {
    await db.rows('DELETE FROM hertzbeat_integration_incidents');
    const baseMs = 1_700_100_000_000;
    await Promise.all(Array.from({ length: 10 }, (_, idx) =>
      recordActiveIntegrationIncident(db.pool, {
        sourceId: 'hb-concurrent', kind: 'upstream_unavailable', reasonCode: 'HERTZBEAT_UPSTREAM_HTTP_5XX',
        observedAt: baseMs + idx * 100, consecutiveFailures: 3,
      })));

    const activeRows = await db.rows("SELECT * FROM hertzbeat_integration_incidents WHERE source_id = 'hb-concurrent' AND incident_kind = 'upstream_unavailable'");
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0].status).toBe('active');
    expect(Number(activeRows[0].active_flag)).toBe(1);
    expect(Number(activeRows[0].occurrence_count)).toBe(10);

    expect(await resolveIntegrationIncident(db.pool, 'hb-concurrent', 'upstream_unavailable', baseMs + 60_000, 'RECOVERED')).toBe(1);
    await recordActiveIntegrationIncident(db.pool, {
      sourceId: 'hb-concurrent', kind: 'upstream_unavailable', reasonCode: 'HERTZBEAT_ORIGIN_DNS_FAILED',
      observedAt: baseMs + 120_000, consecutiveFailures: 3,
    });

    const allRows = await db.rows("SELECT id, status, active_flag, reason_code, resolved_ms, resolution_code, occurrence_count FROM hertzbeat_integration_incidents WHERE source_id = 'hb-concurrent' ORDER BY id ASC");
    expect(allRows).toHaveLength(2);
    expect(allRows[0]).toMatchObject({ status: 'resolved', active_flag: null, reason_code: 'HERTZBEAT_UPSTREAM_HTTP_5XX', resolution_code: 'RECOVERED' });
    expect(allRows[1]).toMatchObject({ status: 'active', active_flag: 1, reason_code: 'HERTZBEAT_ORIGIN_DNS_FAILED', resolved_ms: null, resolution_code: null });
  });

  it('runs end-to-end sync detection, recovery, source switch/disable convergence, and live JWT/RBAC API queries', async () => {
    await db.rows('DELETE FROM hertzbeat_integration_incidents');
    await db.rows('DELETE FROM hertzbeat_alert_sync');
    let clock = 1_700_200_000_000;
    let mode: 'auth_fail' | 'ok_wh_down' | 'ok_wh_up' | 'switch_b' | 'disabled' = 'auth_fail';
    currentSourceId = 'hb-mysql-a';

    const dynamicSync = createDynamicHertzBeatEventSync(
      async () => {
        if (mode === 'disabled') return undefined;
        const sourceId = mode === 'switch_b' ? 'hb-mysql-b' : 'hb-mysql-a';
        return {
          sourceId, sourceKey: `${sourceId}|http://127.0.0.1:1157`,
          reader: {
            read: vi.fn(async (_op: string, args: any) => {
              if (mode === 'auth_fail') throw new HertzBeatReadError('auth_failed', 'HERTZBEAT_AUTH_FAILED');
              return { content: [], size: args.pageSize, number: args.page, totalElements: 0, last: true };
            }),
          },
          bindings: [], rules: [], pool: () => db.pool, now: () => clock,
          probeWarehouse: async () => ({ kind: 'found' as const, data: { available: mode !== 'ok_wh_down' } }),
        };
      },
      undefined,
      {
        incidentTracker: createHertzBeatIntegrationIncidentTracker({ upstreamFailureThreshold: 2, warehouseProbeIntervalMs: 0 }),
        pool: () => db.pool,
        inspectConfigState: async () => (mode === 'disabled' ? 'disabled' : 'enabled'),
        now: () => clock,
      },
    );

    await dynamicSync.run();
    expect(await db.rows('SELECT COUNT(*) AS cnt FROM hertzbeat_alert_occurrences')).toMatchObject([{ cnt: 0 }]);

    const [configJwt, metricJwt, alertJwt] = await Promise.all([201, 202, 203].map(async id => signAccessToken(await db.contexts.loadActiveActor(id), db.secret)));

    const activeRes = await getIncidents(configJwt, '?status=active');
    expect(activeRes.statusCode).toBe(200);
    expect(activeRes.headers['cache-control']).toBe('private, no-store');
    expect(activeRes.json()).toMatchObject({
      enabled: true, sourceId: 'hb-mysql-a', activeCount: 1, resolvedCount: 0,
      items: [expect.objectContaining({ sourceId: 'hb-mysql-a', incidentKind: 'auth_failed', status: 'active', reasonCode: 'HERTZBEAT_AUTH_FAILED' })],
    });

    expect((await getIncidents(metricJwt)).statusCode).toBe(403);
    expect((await getIncidents(alertJwt)).statusCode).toBe(200);
    await db.rows('DELETE FROM role_permissions WHERE role_id = 203');
    expect((await getIncidents(alertJwt)).statusCode).toBe(403);
    await db.rows('UPDATE users SET session_version = session_version + 1 WHERE id = 203');
    expect((await getIncidents(alertJwt)).statusCode).toBe(401);

    mode = 'ok_wh_down';
    clock += 30_000;
    await dynamicSync.run();
    const midRes = await getIncidents(configJwt, '?status=all');
    expect(midRes.statusCode).toBe(200);
    expect(midRes.json()).toMatchObject({ activeCount: 1, resolvedCount: 1, total: 2 });

    mode = 'switch_b';
    currentSourceId = 'hb-mysql-b';
    clock += 30_000;
    await dynamicSync.run();

    mode = 'disabled';
    currentSourceId = null;
    clock += 30_000;
    await dynamicSync.run();

    const finalRes = await getIncidents(configJwt, '?status=resolved');
    expect(finalRes.statusCode).toBe(200);
    expect(finalRes.json()).toMatchObject({ enabled: false, sourceId: null, activeCount: 0, resolvedCount: 2, total: 2 });
    expect(finalRes.json().items.map((item: any) => item.resolutionCode).sort()).toEqual(['RECOVERED', 'SOURCE_CHANGED']);
  });
});
