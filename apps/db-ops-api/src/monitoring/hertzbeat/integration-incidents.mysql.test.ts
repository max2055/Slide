import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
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
import {
  createHertzBeatIntegrationIncidentTracker,
  recordActiveIntegrationIncident,
  resolveIntegrationIncident,
} from './integration-incidents.js';

const port = Number(process.env.T11_TEST_MYSQL_PORT);
const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '../../../sql/migrations');

describe.skipIf(!port)('HertzBeat integration incidents on real MySQL 8.4', () => {
  let db: Awaited<ReturnType<typeof startFeedbackFixture>>;
  let poolSpy: ReturnType<typeof vi.spyOn>;
  let currentSourceId: string | null = 'hb-mysql-a';

  beforeAll(async () => {
    db = await startFeedbackFixture(port, { reuseSchema: true });
    await new MigrationRunner(db.pool).run();
    await new MigrationRunner(db.pool).run();
    await assertSchemaInvariants(db.pool);
    const [m193] = (await loadMigrations()).filter((m) => m.id === '193_hertzbeat_integration_incidents.sql');
    expect(m193).toBeDefined();
    expect(await db.rows('SELECT status, checksum FROM app_schema_migrations WHERE migration_id = ?', [m193.id]))
      .toMatchObject([{ status: 'completed', checksum: m193.checksum }]);

    poolSpy = vi.spyOn(dbConnection, 'getPool').mockReturnValue(db.pool);

    // Seed dedicated users for real-time RBAC checks:
    // 201: config:view only; 202: metric:view only (forbidden); 203: alert:view (will be revoked live)
    await db.rows(
      "INSERT INTO users (id, username, password_hash, status, session_version) VALUES (201, 'inc-config', 'no-login', 'active', 1), (202, 'inc-metric', 'no-login', 'active', 1), (203, 'inc-revoked', 'no-login', 'active', 1)",
    );
    await db.rows("INSERT INTO roles (id, name) VALUES (201, 'inc-config-role'), (202, 'inc-metric-role'), (203, 'inc-alert-role')");
    await db.rows("INSERT INTO role_permissions (role_id, permission_id) SELECT 201, id FROM permissions WHERE code = 'config:view'");
    await db.rows("INSERT INTO role_permissions (role_id, permission_id) SELECT 202, id FROM permissions WHERE code = 'metric:view'");
    await db.rows("INSERT INTO role_permissions (role_id, permission_id) SELECT 203, id FROM permissions WHERE code = 'alert:view'");
    await db.rows('INSERT INTO user_roles (user_id, role_id) VALUES (201, 201), (202, 202), (203, 203)');

    registerHertzBeatEventRoutes(
      db.app,
      createVerifyToken(db.secret, db.contexts),
      async () => (currentSourceId
        ? {
          sourceId: currentSourceId,
          reader: { read: vi.fn() },
          bindings: [],
          rules: [],
          pool: () => db.pool,
        }
        : undefined),
      undefined,
      undefined,
      false,
      () => db.pool,
    );
  }, 120_000);

  afterAll(async () => {
    poolSpy?.mockRestore();
    await db?.close();
  });

  it('upgrades a pre-193 schema cleanly, passes repeated runs and schema invariants', async () => {
    const mysqlPwd = process.env.T11_TEST_MYSQL_PASSWORD ?? '';
    const config = {
      host: '127.0.0.1',
      port,
      user: 'root',
      ...(mysqlPwd ? { password: mysqlPwd } : {}),
      timezone: 'Z',
    };
    const admin = mysql.createPool(config);
    const schema = `t11_hb_upgrade_${process.pid}_${randomUUID().replaceAll('-', '')}`;
    const pre193Dir = await mkdtemp(join(tmpdir(), 'slide-pre193-'));
    let upgradePool: mysql.Pool | undefined;
    try {
      const allMigrations = await loadMigrations(migrationsDir);
      for (const m of allMigrations) {
        if (m.id < '193_') {
          await symlink(join(migrationsDir, m.id), join(pre193Dir, m.id));
        }
      }
      await admin.query(`CREATE DATABASE ${schema}`);
      upgradePool = mysql.createPool({ ...config, database: schema, connectionLimit: 6 });

      // Apply 000..192 first (simulating existing production DB before #1238)
      await new MigrationRunner(upgradePool, pre193Dir).run();
      const [beforeTables] = await upgradePool.query<mysql.RowDataPacket[]>(
        "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hertzbeat_integration_incidents'",
      );
      expect(beforeTables).toHaveLength(0);

      // Upgrade to include 193, re-run for idempotency, and verify full schema invariants
      await new MigrationRunner(upgradePool, migrationsDir).run();
      await new MigrationRunner(upgradePool, migrationsDir).run();
      await assertSchemaInvariants(upgradePool);

      const [afterTables] = await upgradePool.query<mysql.RowDataPacket[]>(
        "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hertzbeat_integration_incidents'",
      );
      expect(afterTables).toHaveLength(1);
    } finally {
      await upgradePool?.end().catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS ${schema}`).catch(() => undefined);
      await admin.end().catch(() => undefined);
      await rm(pre193Dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 180_000);

  it('enforces single active row per (source_id, incident_kind) under concurrent writes and allows new episodes after recovery', async () => {
    await db.rows('DELETE FROM hertzbeat_integration_incidents');
    const baseMs = 1_700_100_000_000;

    // 10 concurrent writers racing to open the same active incident
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        recordActiveIntegrationIncident(db.pool, {
          sourceId: 'hb-concurrent',
          kind: 'upstream_unavailable',
          reasonCode: 'HERTZBEAT_UPSTREAM_HTTP_5XX',
          observedAt: baseMs + idx * 100,
          consecutiveFailures: 3,
        })),
    );

    const activeRows = await db.rows(
      "SELECT * FROM hertzbeat_integration_incidents WHERE source_id = 'hb-concurrent' AND incident_kind = 'upstream_unavailable'",
    );
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0].status).toBe('active');
    expect(Number(activeRows[0].active_flag)).toBe(1);
    expect(Number(activeRows[0].occurrence_count)).toBe(10);

    // Resolve the episode -> active_flag becomes NULL
    const affected = await resolveIntegrationIncident(db.pool, 'hb-concurrent', 'upstream_unavailable', baseMs + 60_000, 'RECOVERED');
    expect(affected).toBe(1);

    // Open a brand new episode for the same (source_id, incident_kind) -> coexists with historical resolved episode
    await recordActiveIntegrationIncident(db.pool, {
      sourceId: 'hb-concurrent',
      kind: 'upstream_unavailable',
      reasonCode: 'HERTZBEAT_ORIGIN_DNS_FAILED',
      observedAt: baseMs + 120_000,
      consecutiveFailures: 3,
    });

    const allRows = await db.rows(
      "SELECT id, status, active_flag, reason_code, resolved_ms, resolution_code, occurrence_count FROM hertzbeat_integration_incidents WHERE source_id = 'hb-concurrent' ORDER BY id ASC",
    );
    expect(allRows).toHaveLength(2);
    expect(allRows[0]).toMatchObject({
      status: 'resolved',
      active_flag: null,
      reason_code: 'HERTZBEAT_UPSTREAM_HTTP_5XX',
      resolution_code: 'RECOVERED',
    });
    expect(allRows[1]).toMatchObject({
      status: 'active',
      active_flag: 1,
      reason_code: 'HERTZBEAT_ORIGIN_DNS_FAILED',
      resolved_ms: null,
      resolution_code: null,
    });
  });

  it('runs end-to-end sync detection, recovery, source switch/disable convergence, and live JWT/RBAC API queries', async () => {
    await db.rows('DELETE FROM hertzbeat_integration_incidents');
    await db.rows('DELETE FROM hertzbeat_alert_sync');
    let clock = 1_700_200_000_000;
    let mode: 'auth_fail' | 'ok_wh_down' | 'ok_wh_up' | 'switch_b' | 'disabled' = 'auth_fail';
    currentSourceId = 'hb-mysql-a';

    const tracker = createHertzBeatIntegrationIncidentTracker({
      upstreamFailureThreshold: 2,
      warehouseProbeIntervalMs: 0,
    });

    const dynamicSync = createDynamicHertzBeatEventSync(
      async () => {
        if (mode === 'disabled') return undefined;
        const sourceId = mode === 'switch_b' ? 'hb-mysql-b' : 'hb-mysql-a';
        return {
          sourceId,
          sourceKey: `${sourceId}|http://127.0.0.1:1157`,
          reader: {
            read: vi.fn(async (_op: string, args: any) => {
              if (mode === 'auth_fail') {
                throw new HertzBeatReadError('auth_failed', 'HERTZBEAT_AUTH_FAILED');
              }
              return { content: [], size: args.pageSize, number: args.page, totalElements: 0, last: true };
            }),
          },
          bindings: [],
          rules: [],
          pool: () => db.pool,
          now: () => clock,
          probeWarehouse: async () => ({
            kind: 'found' as const,
            data: { available: mode !== 'ok_wh_down' },
          }),
        };
      },
      undefined,
      {
        incidentTracker: tracker,
        pool: () => db.pool,
        inspectConfigState: async () => (mode === 'disabled' ? 'disabled' : 'enabled'),
        now: () => clock,
      },
    );

    // 1. Auth failure opens active incident without polluting alert occurrence tables
    await dynamicSync.run();
    expect(await db.rows('SELECT COUNT(*) AS cnt FROM hertzbeat_alert_occurrences')).toMatchObject([{ cnt: 0 }]);

    const configActor = await db.contexts.loadActiveActor(201);
    const metricActor = await db.contexts.loadActiveActor(202);
    const alertActor = await db.contexts.loadActiveActor(203);
    const configToken = signAccessToken(configActor, db.secret);
    const metricToken = signAccessToken(metricActor, db.secret);
    const alertToken = signAccessToken(alertActor, db.secret);

    // Authorized config:view reads active auth_failed incident
    const activeRes = await db.app.inject({
      method: 'GET',
      url: `${hertzBeatIntegrationIncidentsPath}?status=active`,
      headers: { authorization: `Bearer ${configToken}` },
    });
    expect(activeRes.statusCode).toBe(200);
    expect(activeRes.headers['cache-control']).toBe('private, no-store');
    expect(activeRes.json()).toMatchObject({
      enabled: true,
      sourceId: 'hb-mysql-a',
      activeCount: 1,
      resolvedCount: 0,
      items: [expect.objectContaining({
        sourceId: 'hb-mysql-a',
        incidentKind: 'auth_failed',
        status: 'active',
        reasonCode: 'HERTZBEAT_AUTH_FAILED',
      })],
    });

    // metric:view-only user is rejected (403)
    const deniedMetric = await db.app.inject({
      method: 'GET',
      url: hertzBeatIntegrationIncidentsPath,
      headers: { authorization: `Bearer ${metricToken}` },
    });
    expect(deniedMetric.statusCode).toBe(403);

    // Live DB role revocation immediately denies previously valid alert:view JWT
    const beforeRevoke = await db.app.inject({
      method: 'GET',
      url: hertzBeatIntegrationIncidentsPath,
      headers: { authorization: `Bearer ${alertToken}` },
    });
    expect(beforeRevoke.statusCode).toBe(200);

    await db.rows('DELETE FROM role_permissions WHERE role_id = 203');
    const afterRevoke = await db.app.inject({
      method: 'GET',
      url: hertzBeatIntegrationIncidentsPath,
      headers: { authorization: `Bearer ${alertToken}` },
    });
    expect(afterRevoke.statusCode).toBe(403);

    // Session version bump immediately rejects with 401
    await db.rows('UPDATE users SET session_version = session_version + 1 WHERE id = 203');
    const afterSessionBump = await db.app.inject({
      method: 'GET',
      url: hertzBeatIntegrationIncidentsPath,
      headers: { authorization: `Bearer ${alertToken}` },
    });
    expect(afterSessionBump.statusCode).toBe(401);

    // 2. Auth recovers while warehouse is unavailable -> auth_failed resolves, warehouse_unavailable opens
    mode = 'ok_wh_down';
    clock += 30_000;
    await dynamicSync.run();

    const midRes = await db.app.inject({
      method: 'GET',
      url: `${hertzBeatIntegrationIncidentsPath}?status=all`,
      headers: { authorization: `Bearer ${configToken}` },
    });
    expect(midRes.statusCode).toBe(200);
    expect(midRes.json()).toMatchObject({
      activeCount: 1,
      resolvedCount: 1,
      total: 2,
    });

    // 3. Switch sourceId to hb-mysql-b -> hb-mysql-a warehouse_unavailable converges with SOURCE_CHANGED
    mode = 'switch_b';
    currentSourceId = 'hb-mysql-b';
    clock += 30_000;
    await dynamicSync.run();

    // 4. Disable integration -> returns enabled: false while preserving resolved history
    mode = 'disabled';
    currentSourceId = null;
    clock += 30_000;
    await dynamicSync.run();

    const finalRes = await db.app.inject({
      method: 'GET',
      url: `${hertzBeatIntegrationIncidentsPath}?status=resolved`,
      headers: { authorization: `Bearer ${configToken}` },
    });
    expect(finalRes.statusCode).toBe(200);
    expect(finalRes.json()).toMatchObject({
      enabled: false,
      sourceId: null,
      activeCount: 0,
      resolvedCount: 2,
      total: 2,
    });
    const resolutionCodes = finalRes.json().items.map((item: any) => item.resolutionCode).sort();
    expect(resolutionCodes).toEqual(['RECOVERED', 'SOURCE_CHANGED']);
  });
});
