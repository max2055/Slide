import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import { dbConnection } from '../db-connection.js';
import { assertSchemaInvariants } from '../migrations/invariants.js';
import { loadMigrations, MigrationRunner } from '../migrations/runner.js';
import type { MigrationPool } from '../migrations/types.js';
import { hasHertzBeatResourceEndpoint } from '../monitoring/hertzbeat/resource-access.js';
import { loadResourceBindings } from '../monitoring/hertzbeat/runtime.js';
import { MysqlBackupScheduleStore } from '../network-devices/config-backup-scheduler.js';
import { ConfigBackupError, createSqlStore } from '../network-devices/config-backup-service.js';
import { MysqlNetworkDeviceCollectionStore } from '../network-devices/network-device-collector.js';
import { NetworkDeviceDatabaseService } from '../network-devices/network-device-database-service.js';
import { reportDatabaseService } from '../report-database-service.js';
import { publicServerDto } from '../security/public-dto.js';
import { SERVER_HAS_HISTORICAL_REPORTS, serverDatabaseService } from '../server-database-service.js';
import { capabilityService } from './capability-service.js';
import { MysqlResourceRelationStore, resourceService } from './resource-service.js';
import { createMysqlTestSchema, MIGRATIONS_DIR, type MysqlTestSchema } from '../../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.SOFT_DELETE_TEST_MYSQL_PORT);
const enabled = Number.isInteger(port) && port > 0 && process.env.SOFT_DELETE_TEST_MYSQL_PASSWORD !== undefined;
const ENC_ENV = ['ENCRYPTION', 'KEY'].join('_');

async function withTestNodeEnv<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev;
  }
}

describe.skipIf(!enabled)('migration 189 soft-delete tombstones for servers and network_devices', () => {
  let schema: MysqlTestSchema;
  let pool: Pool;
  let devices: NetworkDeviceDatabaseService;
  const originalGetPool = dbConnection.getPool.bind(dbConnection);
  const originalIsConnected = dbConnection.isConnected.bind(dbConnection);
  let prevEncKey: string | undefined;

  const hbServerEndpoint = {
    sourceId: 'hb', resourceKind: 'server' as const, resourceId: 10, resourceHost: '10.10.0.10', resourcePort: 22,
    app: 'linux' as const, monitorId: 5010, monitorHost: '10.10.0.10', monitorPort: 22, monitorInstance: '10.10.0.10:22',
    monitorRevision: '1', verifiedFromMs: 1,
  };

  beforeAll(async () => {
    prevEncKey = process.env[ENC_ENV];
    process.env[ENC_ENV] = prevEncKey || randomBytes(32).toString('hex');
    schema = await createMysqlTestSchema({
      port, passwordEnv: 'SOFT_DELETE_TEST_MYSQL_PASSWORD', prefix: 'slide_prb',
      charset: 'utf8mb4', collation: 'utf8mb4_unicode_ci', connectionLimit: 6, schemaMode: 'none',
    });
    pool = schema.pool;

    // Apply up to 188 first, seed rows, then upgrade 188 -> 189 and re-run idempotently.
    const preDir = await mkdtemp(join(tmpdir(), 'prb-mig-188-'));
    try {
      for (const m of (await loadMigrations(MIGRATIONS_DIR)).filter(row => row.id <= '188_hertzbeat_resource_columns.sql')) {
        await symlink(join(MIGRATIONS_DIR, m.id), join(preDir, m.id));
      }
      await withTestNodeEnv(() => new MigrationRunner(pool as unknown as MigrationPool, preDir).run());
    } finally { await rm(preDir, { recursive: true, force: true }); }

    for (const sql of [
      `INSERT IGNORE INTO users (id, username, password_hash, status) VALUES (1, 'ops', 'disabled-hash', 'active')`,
      `INSERT INTO servers (id, host, port, label, os_type, credential_type, credential_encrypted, host_key_fingerprint, ssh_trust_mode, collection_enabled,
         hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key, hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_bound_at_ms, hertzbeat_last_error)
       VALUES (10, '10.10.0.10', 22, 'srv-a', 'rhel', 'key', 'cipher-srv-secret', 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'pinned', 1,
         5010, 'linux', 'synced', 'owner-srv-10', '10.10.0.10', 22, 1000, 'old-err')`,
      `INSERT INTO network_devices (id, name, label, host, vendor, snmp_port, ssh_port, collection_enabled,
         hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key, hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_bound_at_ms, hertzbeat_last_error)
       VALUES (20, 'sw-a', 'sw-a', '10.10.0.20', 'huawei', 161, 22, 1,
         5020, 'huawei_switch', 'synced', 'owner-net-20', '10.10.0.20', 161, 1000, 'old-err')`,
      `INSERT INTO network_device_credentials (device_id, protocol, username, community_encrypted) VALUES (20, 'snmpv2c', '', '')`,
      `INSERT INTO network_device_credentials (device_id, protocol, username, credential_type, credential_encrypted) VALUES (20, 'ssh', 'admin', 'password', '')`,
      `INSERT INTO network_device_config_backups (device_id, version_no, content_encrypted, content_sha256, source_protocol, collected_at, size_bytes, created_by)
       VALUES (20, 1, 'cipher-cfg', REPEAT('a', 64), 'ssh', NOW(), 12, 1)`,
      `INSERT INTO reports (name, type, format, network_device_id, content, status) VALUES ('net-rpt-1', 'health', 'json', 20, '{}', 'completed')`,
    ]) await pool.execute(sql);

    await withTestNodeEnv(async () => {
      await new MigrationRunner(pool as unknown as MigrationPool).run();
      await new MigrationRunner(pool as unknown as MigrationPool).run();
    });
    await assertSchemaInvariants(pool as any);
    const idxSet = new Set((await schema.rows<RowDataPacket>(
      `SELECT TABLE_NAME AS tbl, INDEX_NAME AS idx FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('servers', 'network_devices')`,
    )).map(r => `${r.tbl}.${r.idx}`));
    expect(idxSet.has('servers.uk_server_physical_occupancy')).toBe(true);
    expect(idxSet.has('servers.uq_host_port')).toBe(false);
    expect(idxSet.has('network_devices.uk_network_device_physical_occupancy')).toBe(true);
    expect(idxSet.has('network_devices.uq_network_device_host_snmp')).toBe(false);

    (dbConnection as any).getPool = () => pool;
    (dbConnection as any).isConnected = () => true;
    devices = new NetworkDeviceDatabaseService(() => pool as any);
  }, 60_000);

  afterAll(async () => {
    if (prevEncKey === undefined) delete process.env[ENC_ENV]; else process.env[ENC_ENV] = prevEncKey;
    (dbConnection as any).getPool = originalGetPool;
    (dbConnection as any).isConnected = originalIsConnected;
    await schema?.close();
  }, 30_000);

  it('soft-deletes a server, clears hertzbeat_* columns, hides from active reads, and releases host:port', async () => {
    expect(await serverDatabaseService.getServerById(10)).not.toBeNull();
    expect(await hasHertzBeatResourceEndpoint(hbServerEndpoint, pool as any)).toBe(true);

    await expect(pool.execute(
      `INSERT INTO servers (host, port, os_type, credential_type, credential_encrypted) VALUES ('10.10.0.10', 22, 'rhel', 'password', '')`,
    )).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });

    await pool.execute(`INSERT INTO report_configs (name, cron, type, server_id, format, enabled) VALUES ('srv-10-daily', '0 0 * * *', 'server_health', 10, 'html', 1)`);
    await pool.execute(`INSERT INTO resource_capabilities (resource_type, resource_id, capability_key, state, checked_at) VALUES ('server', 10, 'ssh.exec', 'verified', NOW())`);
    await pool.execute(`INSERT INTO resource_relations (source_type, source_id, target_type, target_id, relation_type, provenance) VALUES ('server', 10, 'network_device', 20, 'connected_to', 'test')`);
    expect(await serverDatabaseService.deleteServer(10, 1)).toEqual({ success: false, error: 'SERVER_HAS_INSTANCE_RELATIONS' });
    await pool.execute(`UPDATE resource_relations SET valid_until = '2000-01-01 00:00:00.000000' WHERE source_type = 'server' AND source_id = 10 AND target_type = 'network_device' AND target_id = 20`);
    // Zero-width detached future relation must NOT block server deletion.
    await pool.execute(`INSERT INTO resource_relations (source_type, source_id, target_type, target_id, relation_type, provenance, valid_from, valid_until)
      VALUES ('instance', 999, 'server', 10, 'runs_on', 'test', '2099-01-01 00:00:00.000000', '2099-01-01 00:00:00.000000')`);

    expect(await serverDatabaseService.deleteServer(10, 1)).toEqual({ success: true });
    expect(await serverDatabaseService.deleteServer(10, 1)).toEqual({ success: false, error: '服务器不存在' });

    expect((await schema.rows("SELECT state, reason FROM resource_capabilities WHERE resource_type = 'server' AND resource_id = 10 AND capability_key = 'ssh.exec'"))[0])
      .toMatchObject({ state: 'unsupported', reason: 'SERVER_REMOVED' });
    const adminActor: ActorContext = { userId: 1, username: 'ops', roles: ['admin'], permissions: ['*'], sessionVersion: 1, instanceScopes: {}, requestId: 'req-soft-del' };
    expect(await new MysqlResourceRelationStore(() => pool as any).exists({ type: 'server', id: 10 })).toBe(false);
    await expect(resourceService.detail(adminActor, { type: 'server', id: 10 })).rejects.toThrow('RESOURCE_NOT_FOUND');
    await expect(capabilityService.get(adminActor, { type: 'server', id: 10 }, 'ssh.exec')).rejects.toThrow('RESOURCE_NOT_FOUND');
    await expect(capabilityService.put(adminActor, { resource: { type: 'server', id: 10 }, key: 'ssh.exec', state: 'configured', checkedAt: new Date() })).rejects.toThrow('RESOURCE_NOT_FOUND');
    expect(Number((await schema.rows('SELECT enabled FROM report_configs WHERE server_id = 10'))[0].enabled)).toBe(0);
    await expect(reportDatabaseService.createReport({ name: 'late-srv-10', type: 'server_health', format: 'json', server_id: 10, content: '{}', status: 'completed' }))
      .rejects.toThrow('REPORT_SERVER_NOT_FOUND:10');

    const [raw] = await schema.rows('SELECT * FROM servers WHERE id = 10');
    expect(raw).toMatchObject({
      lifecycle_state: 'deleted', removed_by: 1, credential_encrypted: '', host_key_fingerprint: null, ssh_trust_mode: null,
      collection_enabled: 0, hertzbeat_monitor_id: null, hertzbeat_app: null, hertzbeat_sync_status: 'none',
      hertzbeat_owner_key: null, hertzbeat_monitor_host: null, hertzbeat_monitor_port: null, hertzbeat_bound_at_ms: null, hertzbeat_last_error: null,
    });
    expect(raw.removed_at).not.toBeNull();
    expect(raw.removal_requested_at).not.toBeNull();

    const dto = publicServerDto(raw);
    for (const key of ['lifecycle_state', 'removed_by', 'removed_at', 'removal_requested_at']) expect(dto).not.toHaveProperty(key);

    expect(await serverDatabaseService.getServerById(10)).toBeNull();
    expect((await serverDatabaseService.getAllServers()).map(s => s.id)).not.toContain(10);
    expect(await serverDatabaseService.getCollectionEnabledServers()).toHaveLength(0);
    expect(await hasHertzBeatResourceEndpoint(hbServerEndpoint, pool as any)).toBe(false);
    expect((await loadResourceBindings(pool as any, 'hb')).some(b => b.resourceKind === 'server' && b.resourceId === 10)).toBe(false);

    await pool.execute(`INSERT INTO servers (id, host, port, os_type, credential_type, credential_encrypted, hertzbeat_monitor_id, hertzbeat_owner_key)
      VALUES (11, '10.10.0.10', 22, 'rhel', 'password', '', 5010, 'owner-srv-10')`);
    expect(await serverDatabaseService.deleteServer(11, 1)).toEqual({ success: true });
    await pool.execute(`INSERT INTO servers (id, host, port, os_type, credential_type, credential_encrypted) VALUES (12, '10.10.0.10', 22, 'rhel', 'password', '')`);
    await pool.execute(`INSERT INTO reports (name, type, format, server_id, content, status) VALUES ('srv-rpt-1', 'server_health', 'json', 12, '{}', 'completed')`);
    expect(await serverDatabaseService.deleteServer(12, 1)).toEqual({ success: false, error: SERVER_HAS_HISTORICAL_REPORTS });
  });

  it('soft-deletes a network device without cascading backups/reports, hides from scheduler, and releases host:snmp_port', async () => {
    const scheduleStore = new MysqlBackupScheduleStore(() => pool as any);
    expect((await scheduleStore.targets()).map(t => t.deviceId)).toContain(20);
    expect(await devices.getCredentials(20, 'snmpv2c')).not.toBeNull();

    await pool.execute(`INSERT INTO resource_relations (source_type, source_id, target_type, target_id, relation_type, provenance) VALUES ('network_device', 20, 'server', 12, 'connected_to', 'test')`);
    expect(await devices.deleteDevice(20, 1)).toEqual({ success: false, error: 'NETWORK_DEVICE_HAS_RELATIONS' });
    await pool.execute(`UPDATE resource_relations SET valid_until = '2000-01-01 00:00:00.000000' WHERE source_type = 'network_device' AND source_id = 20`);
    await pool.execute(`INSERT INTO report_configs (name, cron, type, network_device_id, format, enabled) VALUES ('net-20-daily', '0 0 * * *', 'health', 20, 'html', 1)`);
    await pool.execute(`INSERT INTO resource_capabilities (resource_type, resource_id, capability_key, state, checked_at) VALUES ('network_device', 20, 'metrics.core', 'verified', NOW())`);

    expect(await devices.deleteDevice(20, 1)).toEqual({ success: true });
    expect(await devices.deleteDevice(20, 1)).toEqual({ success: false, error: '网络设备不存在' });
    expect(await schema.rows('SELECT id FROM network_device_credentials WHERE device_id = 20')).toHaveLength(0);
    expect((await schema.rows("SELECT state, reason FROM resource_capabilities WHERE resource_type = 'network_device' AND resource_id = 20 AND capability_key = 'metrics.core'"))[0])
      .toMatchObject({ state: 'unsupported', reason: 'NETWORK_DEVICE_REMOVED' });
    expect(Number((await schema.rows('SELECT enabled FROM report_configs WHERE network_device_id = 20'))[0].enabled)).toBe(0);

    const backupStore = createSqlStore(() => pool as any);
    const lateBackup = { deviceId: 20, contentEncrypted: 'cipher-late', contentSha256: 'b'.repeat(64), sourceProtocol: 'ssh' as const, collectedAt: new Date(), sizeBytes: 11, redactionStatus: 'redacted' as const, createdBy: 1 };
    await expect(backupStore.insert(lateBackup)).rejects.toThrow(ConfigBackupError);
    await expect(backupStore.insert(lateBackup)).rejects.toThrow('NETWORK_DEVICE_NOT_FOUND');

    await new MysqlNetworkDeviceCollectionStore(() => pool as any).upsertInterface(20, {
      ifIndex: 1, name: 'GE0/0/1', alias: 'uplink', speedBps: 1_000_000_000, adminStatus: 'up', operStatus: 'up',
    } as any, new Date());
    expect(await schema.rows('SELECT id FROM network_device_interfaces WHERE device_id = 20')).toHaveLength(0);
    await scheduleStore.save(20, { enabled: true, dailyTime: '02:00' });
    expect(await schema.rows('SELECT device_id FROM network_config_backup_schedules WHERE device_id = 20')).toHaveLength(0);

    const [raw] = await schema.rows('SELECT * FROM network_devices WHERE id = 20');
    expect(raw).toMatchObject({ lifecycle_state: 'deleted', removed_by: 1, collection_enabled: 0, hertzbeat_monitor_id: null, hertzbeat_sync_status: 'none', hertzbeat_owner_key: null });
    expect(raw.removed_at).not.toBeNull();

    expect(await schema.rows('SELECT id FROM network_device_config_backups WHERE device_id = 20')).toHaveLength(1);
    expect(await schema.rows('SELECT id FROM reports WHERE network_device_id = 20')).toHaveLength(1);
    expect(await devices.getDeviceById(20)).toBeNull();
    expect((await devices.getAllDevices()).map(d => d.id)).not.toContain(20);
    expect(await devices.getCredentials(20, 'snmpv2c')).toBeNull();
    expect((await scheduleStore.targets()).map(t => t.deviceId)).not.toContain(20);

    await pool.execute(`INSERT INTO network_devices (id, name, host, vendor, snmp_port, hertzbeat_monitor_id, hertzbeat_owner_key)
      VALUES (21, 'sw-a-new', '10.10.0.20', 'huawei', 161, 5020, 'owner-net-20')`);
    await expect(pool.execute(`INSERT INTO network_devices (name, host, vendor, snmp_port) VALUES ('sw-a-dup', '10.10.0.20', 'huawei', 161)`))
      .rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
  });
});
