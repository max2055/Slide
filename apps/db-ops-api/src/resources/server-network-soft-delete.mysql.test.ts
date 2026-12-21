import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dbConnection } from '../db-connection.js';
import { assertSchemaInvariants } from '../migrations/invariants.js';
import { MigrationRunner } from '../migrations/runner.js';
import type { MigrationPool } from '../migrations/types.js';
import { hasHertzBeatResourceEndpoint } from '../monitoring/hertzbeat/resource-access.js';
import { loadResourceBindings } from '../monitoring/hertzbeat/runtime.js';
import { MysqlBackupScheduleStore } from '../network-devices/config-backup-scheduler.js';
import { ConfigBackupError, createSqlStore } from '../network-devices/config-backup-service.js';
import { MysqlNetworkDeviceCollectionStore } from '../network-devices/network-device-collector.js';
import { NetworkDeviceDatabaseService } from '../network-devices/network-device-database-service.js';
import { reportDatabaseService } from '../report-database-service.js';
import { SERVER_HAS_HISTORICAL_REPORTS, serverDatabaseService } from '../server-database-service.js';
import { publicServerDto } from '../security/public-dto.js';
import { capabilityService } from './capability-service.js';
import { MysqlResourceRelationStore, resourceService } from './resource-service.js';
import type { ActorContext } from '../auth/actor-context.js';

const port = Number(process.env.SOFT_DELETE_TEST_MYSQL_PORT);
const password = process.env.SOFT_DELETE_TEST_MYSQL_PASSWORD;
const enabled = Number.isInteger(port) && port > 0 && password !== undefined;

describe.skipIf(!enabled)('migration 189 soft-delete tombstones for servers and network_devices', () => {
  const schema = `slide_prb_${process.pid}_${randomBytes(4).toString('hex')}`;
  let admin: mysql.Connection;
  let pool: Pool;
  let devices: NetworkDeviceDatabaseService;
  const originalGetPool = dbConnection.getPool.bind(dbConnection);
  const originalIsConnected = dbConnection.isConnected.bind(dbConnection);
  let previousEncryptionKey: string | undefined;

  beforeAll(async () => {
    previousEncryptionKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = previousEncryptionKey || randomBytes(32).toString('hex');
    admin = await mysql.createConnection({
      host: '127.0.0.1',
      port,
      user: 'root',
      password: password!,
      charset: 'utf8mb4',
      timezone: 'Z',
    });
    await admin.query(`CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    pool = mysql.createPool({
      host: '127.0.0.1',
      port,
      user: 'root',
      password: password!,
      database: schema,
      charset: 'utf8mb4',
      timezone: 'Z',
      connectionLimit: 6,
    });

    // Apply up to 188 first, seed rows, then upgrade 188 -> 189 and re-run idempotently.
    const migSource = fileURLToPath(new URL('../../sql/migrations/', import.meta.url));
    const preDir = mkdtempSync(join(tmpdir(), 'prb-mig-188-'));
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try {
      for (const file of readdirSync(migSource)) {
        if (/^\d+_.+\.sql$/.test(file) && file <= '188_hertzbeat_resource_columns.sql') {
          symlinkSync(join(migSource, file), join(preDir, file));
        }
      }
      await new MigrationRunner(pool as unknown as MigrationPool, preDir).run();
    } finally {
      rmSync(preDir, { recursive: true, force: true });
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }

    await pool.execute(
      `INSERT IGNORE INTO users (id, username, password_hash, status) VALUES (1, 'ops', 'disabled-hash', 'active')`,
    );
    await pool.execute(
      `INSERT INTO servers (id, host, port, label, os_type, credential_type, credential_encrypted, host_key_fingerprint, ssh_trust_mode, collection_enabled,
         hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key,
         hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_bound_at_ms, hertzbeat_last_error)
       VALUES (10, '10.10.0.10', 22, 'srv-a', 'rhel', 'key', 'cipher-srv-secret', 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'pinned', 1,
         5010, 'linux', 'synced', 'owner-srv-10', '10.10.0.10', 22, 1000, 'old-err')`,
    );
    await pool.execute(
      `INSERT INTO network_devices (id, name, label, host, vendor, snmp_port, ssh_port, collection_enabled,
         hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key,
         hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_bound_at_ms, hertzbeat_last_error)
       VALUES (20, 'sw-a', 'sw-a', '10.10.0.20', 'huawei', 161, 22, 1,
         5020, 'huawei_switch', 'synced', 'owner-net-20', '10.10.0.20', 161, 1000, 'old-err')`,
    );
    await pool.execute(
      `INSERT INTO network_device_credentials (device_id, protocol, username, community_encrypted)
       VALUES (20, 'snmpv2c', '', '')`,
    );
    await pool.execute(
      `INSERT INTO network_device_credentials (device_id, protocol, username, credential_type, credential_encrypted)
       VALUES (20, 'ssh', 'admin', 'password', '')`,
    );
    await pool.execute(
      `INSERT INTO network_device_config_backups
         (device_id, version_no, content_encrypted, content_sha256, source_protocol, collected_at, size_bytes, created_by)
       VALUES (20, 1, 'cipher-cfg', REPEAT('a', 64), 'ssh', NOW(), 12, 1)`,
    );
    await pool.execute(
      `INSERT INTO reports (name, type, format, network_device_id, content, status)
       VALUES ('net-rpt-1', 'health', 'json', 20, '{}', 'completed')`,
    );

    process.env.NODE_ENV = 'test';
    try {
      await new MigrationRunner(pool as unknown as MigrationPool).run();
      await new MigrationRunner(pool as unknown as MigrationPool).run();
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
    await assertSchemaInvariants(pool as any);
    const [idxRows] = await pool.query<RowDataPacket[]>(
      `SELECT TABLE_NAME AS tbl, INDEX_NAME AS idx
         FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('servers', 'network_devices')`,
    );
    const idxSet = new Set(idxRows.map((r) => `${r.tbl}.${r.idx}`));
    expect(idxSet.has('servers.uk_server_physical_occupancy')).toBe(true);
    expect(idxSet.has('servers.uq_host_port')).toBe(false);
    expect(idxSet.has('network_devices.uk_network_device_physical_occupancy')).toBe(true);
    expect(idxSet.has('network_devices.uq_network_device_host_snmp')).toBe(false);

    (dbConnection as any).getPool = () => pool;
    (dbConnection as any).isConnected = () => true;
    devices = new NetworkDeviceDatabaseService(() => pool as any);
  }, 60_000);

  afterAll(async () => {
    if (previousEncryptionKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = previousEncryptionKey;
    (dbConnection as any).getPool = originalGetPool;
    (dbConnection as any).isConnected = originalIsConnected;
    await pool?.end();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
      await admin.end();
    }
  }, 30_000);

  it('soft-deletes a server, clears hertzbeat_* columns, hides from active reads, and releases host:port', async () => {
    expect(await serverDatabaseService.getServerById(10)).not.toBeNull();
    expect(await hasHertzBeatResourceEndpoint({
      sourceId: 'hb', resourceKind: 'server', resourceId: 10, resourceHost: '10.10.0.10', resourcePort: 22,
      app: 'linux', monitorId: 5010, monitorHost: '10.10.0.10', monitorPort: 22, monitorInstance: '10.10.0.10:22',
      monitorRevision: '1', verifiedFromMs: 1,
    }, pool as any)).toBe(true);

    // Duplicate active address is still rejected.
    await expect(pool.execute(
      `INSERT INTO servers (host, port, os_type, credential_type, credential_encrypted)
       VALUES ('10.10.0.10', 22, 'rhel', 'password', '')`,
    )).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });

    // Seed an enabled scheduled report_config for server 10; soft delete must disable it.
    await pool.execute(
      `INSERT INTO report_configs (name, cron, type, server_id, format, enabled)
       VALUES ('srv-10-daily', '0 0 * * *', 'server_health', 10, 'html', 1)`,
    );

    // Seed capability row for server 10; soft delete must mark it unsupported.
    await pool.execute(
      `INSERT INTO resource_capabilities (resource_type, resource_id, capability_key, state, checked_at)
       VALUES ('server', 10, 'ssh.exec', 'verified', NOW())`,
    );

    // #1188 P2: non-runs_on active relation (connected_to) also blocks server deletion.
    await pool.execute(
      `INSERT INTO resource_relations (source_type, source_id, target_type, target_id, relation_type, provenance)
       VALUES ('server', 10, 'network_device', 20, 'connected_to', 'test')`,
    );
    expect(await serverDatabaseService.deleteServer(10, 1)).toEqual({
      success: false,
      error: 'SERVER_HAS_INSTANCE_RELATIONS',
    });
    await pool.execute(
      `UPDATE resource_relations SET valid_until = '2000-01-01 00:00:00.000000'
        WHERE source_type = 'server' AND source_id = 10 AND target_type = 'network_device' AND target_id = 20`,
    );
    // #1188 review hardening: a zero-width detached future relation (valid_until = valid_from > NOW(6))
    // left by a soft-deleted instance must NOT block server deletion.
    await pool.execute(
      `INSERT INTO resource_relations (source_type, source_id, target_type, target_id, relation_type, provenance, valid_from, valid_until)
       VALUES ('instance', 999, 'server', 10, 'runs_on', 'test', '2099-01-01 00:00:00.000000', '2099-01-01 00:00:00.000000')`,
    );

    const deleted = await serverDatabaseService.deleteServer(10, 1);
    expect(deleted).toEqual({ success: true });
    // Second delete reports not found.
    expect(await serverDatabaseService.deleteServer(10, 1)).toEqual({ success: false, error: '服务器不存在' });

    // #1188 P1 + F3: server credentials & host key fingerprint are cleared and capabilities marked unsupported.
    const [[srvCap]] = await pool.query<RowDataPacket[]>(
      "SELECT state, reason FROM resource_capabilities WHERE resource_type = 'server' AND resource_id = 10 AND capability_key = 'ssh.exec'",
    );
    expect(srvCap).toMatchObject({ state: 'unsupported', reason: 'SERVER_REMOVED' });
    const adminActor: ActorContext = {
      userId: 1, username: 'ops', roles: ['admin'], permissions: ['*'], sessionVersion: 1, instanceScopes: {}, requestId: 'req-soft-del',
    };
    const relStore = new MysqlResourceRelationStore(() => pool as any);
    expect(await relStore.exists({ type: 'server', id: 10 })).toBe(false);
    await expect(resourceService.detail(adminActor, { type: 'server', id: 10 })).rejects.toThrow('RESOURCE_NOT_FOUND');
    await expect(capabilityService.get(adminActor, { type: 'server', id: 10 }, 'ssh.exec')).rejects.toThrow('RESOURCE_NOT_FOUND');
    await expect(capabilityService.put(adminActor, {
      resource: { type: 'server', id: 10 }, key: 'ssh.exec', state: 'configured', checkedAt: new Date(),
    })).rejects.toThrow('RESOURCE_NOT_FOUND');

    // P1-3: report_configs for server 10 are disabled on soft delete.
    const [[srvCfg]] = await pool.query<RowDataPacket[]>('SELECT enabled FROM report_configs WHERE server_id = 10');
    expect(Number(srvCfg.enabled)).toBe(0);

    // P1-4: creating a new report targeting a soft-deleted server is rejected.
    await expect(reportDatabaseService.createReport({
      name: 'late-srv-10',
      type: 'server_health',
      format: 'json',
      server_id: 10,
      content: '{}',
      status: 'completed',
    })).rejects.toThrow('REPORT_SERVER_NOT_FOUND:10');

    const [[raw]] = await pool.query<RowDataPacket[]>('SELECT * FROM servers WHERE id = 10');
    expect(raw.lifecycle_state).toBe('deleted');
    expect(raw.removed_by).toBe(1);
    expect(raw.removed_at).not.toBeNull();
    expect(raw.removal_requested_at).not.toBeNull();
    expect(raw.credential_encrypted).toBe('');
    expect(raw.host_key_fingerprint).toBeNull();
    expect(raw.ssh_trust_mode).toBeNull();
    expect(raw.collection_enabled).toBe(0);
    expect(raw.hertzbeat_monitor_id).toBeNull();
    expect(raw.hertzbeat_app).toBeNull();
    expect(raw.hertzbeat_sync_status).toBe('none');
    expect(raw.hertzbeat_owner_key).toBeNull();
    expect(raw.hertzbeat_monitor_host).toBeNull();
    expect(raw.hertzbeat_monitor_port).toBeNull();
    expect(raw.hertzbeat_bound_at_ms).toBeNull();
    expect(raw.hertzbeat_last_error).toBeNull();

    // publicServerDto strips internal tombstone columns.
    const dto = publicServerDto(raw);
    expect(dto).not.toHaveProperty('lifecycle_state');
    expect(dto).not.toHaveProperty('removed_by');
    expect(dto).not.toHaveProperty('removed_at');
    expect(dto).not.toHaveProperty('removal_requested_at');

    // Hidden from active queries and bindings.
    expect(await serverDatabaseService.getServerById(10)).toBeNull();
    expect((await serverDatabaseService.getAllServers()).map((s) => s.id)).not.toContain(10);
    expect(await serverDatabaseService.getCollectionEnabledServers()).toHaveLength(0);
    expect(await hasHertzBeatResourceEndpoint({
      sourceId: 'hb', resourceKind: 'server', resourceId: 10, resourceHost: '10.10.0.10', resourcePort: 22,
      app: 'linux', monitorId: 5010, monitorHost: '10.10.0.10', monitorPort: 22, monitorInstance: '10.10.0.10:22',
      monitorRevision: '1', verifiedFromMs: 1,
    }, pool as any)).toBe(false);
    const bindings = await loadResourceBindings(pool as any, 'hb');
    expect(bindings.some((b) => b.resourceKind === 'server' && b.resourceId === 10)).toBe(false);

    // Same host:port and same monitor_id can now be re-onboarded, even across multiple tombstones.
    await pool.execute(
      `INSERT INTO servers (id, host, port, os_type, credential_type, credential_encrypted, hertzbeat_monitor_id, hertzbeat_owner_key)
       VALUES (11, '10.10.0.10', 22, 'rhel', 'password', '', 5010, 'owner-srv-10')`,
    );
    expect(await serverDatabaseService.deleteServer(11, 1)).toEqual({ success: true });
    await pool.execute(
      `INSERT INTO servers (id, host, port, os_type, credential_type, credential_encrypted)
       VALUES (12, '10.10.0.10', 22, 'rhel', 'password', '')`,
    );

    // Historical reports still block server deletion with SERVER_HAS_HISTORICAL_REPORTS.
    await pool.execute(
      `INSERT INTO reports (name, type, format, server_id, content, status)
       VALUES ('srv-rpt-1', 'server_health', 'json', 12, '{}', 'completed')`,
    );
    expect(await serverDatabaseService.deleteServer(12, 1)).toEqual({
      success: false,
      error: SERVER_HAS_HISTORICAL_REPORTS,
    });
  });

  it('soft-deletes a network device without cascading backups/reports, hides from scheduler, and releases host:snmp_port', async () => {
    const scheduleStore = new MysqlBackupScheduleStore(() => pool as any);
    expect((await scheduleStore.targets()).map((t) => t.deviceId)).toContain(20);
    expect(await devices.getCredentials(20, 'snmpv2c')).not.toBeNull();

    // Active relation still blocks deletion.
    await pool.execute(
      `INSERT INTO resource_relations (source_type, source_id, target_type, target_id, relation_type, provenance)
       VALUES ('network_device', 20, 'server', 12, 'connected_to', 'test')`,
    );
    expect(await devices.deleteDevice(20, 1)).toEqual({ success: false, error: 'NETWORK_DEVICE_HAS_RELATIONS' });
    await pool.execute(
      `UPDATE resource_relations SET valid_until = '2000-01-01 00:00:00.000000' WHERE source_type = 'network_device' AND source_id = 20`,
    );

    // Seed an enabled scheduled report_config for device 20; soft delete must disable it.
    await pool.execute(
      `INSERT INTO report_configs (name, cron, type, network_device_id, format, enabled)
       VALUES ('net-20-daily', '0 0 * * *', 'health', 20, 'html', 1)`,
    );

    // Seed capability row for device 20; soft delete must clear credentials & mark capabilities unsupported (#1188 P1/F3).
    await pool.execute(
      `INSERT INTO resource_capabilities (resource_type, resource_id, capability_key, state, checked_at)
       VALUES ('network_device', 20, 'metrics.core', 'verified', NOW())`,
    );

    expect(await devices.deleteDevice(20, 1)).toEqual({ success: true });
    expect(await devices.deleteDevice(20, 1)).toEqual({ success: false, error: '网络设备不存在' });

    const [credRows] = await pool.query<RowDataPacket[]>('SELECT id FROM network_device_credentials WHERE device_id = 20');
    expect(credRows).toHaveLength(0);
    const [[netCap]] = await pool.query<RowDataPacket[]>(
      "SELECT state, reason FROM resource_capabilities WHERE resource_type = 'network_device' AND resource_id = 20 AND capability_key = 'metrics.core'",
    );
    expect(netCap).toMatchObject({ state: 'unsupported', reason: 'NETWORK_DEVICE_REMOVED' });

    // P1-3: report_configs for device 20 are disabled on soft delete.
    const [[netCfg]] = await pool.query<RowDataPacket[]>('SELECT enabled FROM report_configs WHERE network_device_id = 20');
    expect(Number(netCfg.enabled)).toBe(0);

    // P1-2: concurrent config backup insert onto a soft-deleted device throws ConfigBackupError (404, not 502).
    const backupStore = createSqlStore(() => pool as any);
    await expect(backupStore.insert({
      deviceId: 20,
      contentEncrypted: 'cipher-late',
      contentSha256: 'b'.repeat(64),
      sourceProtocol: 'ssh',
      collectedAt: new Date(),
      sizeBytes: 11,
      redactionStatus: 'redacted',
      createdBy: 1,
    })).rejects.toThrow(ConfigBackupError);
    await expect(backupStore.insert({
      deviceId: 20,
      contentEncrypted: 'cipher-late',
      contentSha256: 'b'.repeat(64),
      sourceProtocol: 'ssh',
      collectedAt: new Date(),
      sizeBytes: 11,
      redactionStatus: 'redacted',
      createdBy: 1,
    })).rejects.toThrow('NETWORK_DEVICE_NOT_FOUND');

    // P1-5: upsertInterface does not mutate network_device_interfaces for a soft-deleted device.
    const collectorStore = new MysqlNetworkDeviceCollectionStore(() => pool as any);
    await collectorStore.upsertInterface(20, {
      ifIndex: 1, name: 'GE0/0/1', alias: 'uplink', speedBps: 1_000_000_000, adminStatus: 'up', operStatus: 'up',
    } as any, new Date());
    const [ifRows] = await pool.query<RowDataPacket[]>('SELECT id FROM network_device_interfaces WHERE device_id = 20');
    expect(ifRows).toHaveLength(0);

    // P2-3: scheduleStore.save does not create a schedule row for a soft-deleted device.
    await scheduleStore.save(20, { enabled: true, dailyTime: '02:00' });
    const [schedRows] = await pool.query<RowDataPacket[]>('SELECT device_id FROM network_config_backup_schedules WHERE device_id = 20');
    expect(schedRows).toHaveLength(0);

    const [[raw]] = await pool.query<RowDataPacket[]>('SELECT * FROM network_devices WHERE id = 20');
    expect(raw.lifecycle_state).toBe('deleted');
    expect(raw.removed_by).toBe(1);
    expect(raw.removed_at).not.toBeNull();
    expect(raw.collection_enabled).toBe(0);
    expect(raw.hertzbeat_monitor_id).toBeNull();
    expect(raw.hertzbeat_sync_status).toBe('none');
    expect(raw.hertzbeat_owner_key).toBeNull();

    // Historical child rows survive (no ON DELETE CASCADE fired).
    const [backups] = await pool.query<RowDataPacket[]>('SELECT id FROM network_device_config_backups WHERE device_id = 20');
    const [reports] = await pool.query<RowDataPacket[]>('SELECT id FROM reports WHERE network_device_id = 20');
    expect(backups).toHaveLength(1);
    expect(reports).toHaveLength(1);

    // Hidden from active queries, credentials, and backup scheduler.
    expect(await devices.getDeviceById(20)).toBeNull();
    expect((await devices.getAllDevices()).map((d) => d.id)).not.toContain(20);
    expect(await devices.getCredentials(20, 'snmpv2c')).toBeNull();
    expect((await scheduleStore.targets()).map((t) => t.deviceId)).not.toContain(20);

    // Same host:snmp_port and monitor_id can be re-created.
    await pool.execute(
      `INSERT INTO network_devices (id, name, host, vendor, snmp_port, hertzbeat_monitor_id, hertzbeat_owner_key)
       VALUES (21, 'sw-a-new', '10.10.0.20', 'huawei', 161, 5020, 'owner-net-20')`,
    );
    await expect(pool.execute(
      `INSERT INTO network_devices (name, host, vendor, snmp_port)
       VALUES ('sw-a-dup', '10.10.0.20', 'huawei', 161)`,
    )).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
  });
});
