/**
 * Opt-in isolated MySQL integration test for PR 2 Tier 1 CRUD tools:
 * verifies real InnoDB transaction atomicity for `credential_ref` consumption,
 * rollback non-consumption, concurrent same-ref single-commit semantics,
 * scoped operator `admin` instance_permissions grant, and server/network delete guards.
 *
 * Set `INVENTORY_CRUD_TEST_MYSQL_URL` to a disposable isolated MySQL 8.4
 * connection URL to execute against a fresh schema created & dropped per run.
 */

import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../../auth/actor-context.js';
import { dbConnection, decryptData } from '../../../db-connection.js';
import { MigrationRunner } from '../../../migrations/runner.js';
import type { MigrationPool } from '../../../migrations/types.js';
import { instanceRemovalService } from '../../../resources/instance-removal-service.js';
import { credentialReferenceService } from '../../../security/credential-reference-service.js';
import { addDatabaseTool, deleteDatabaseTool } from './database_crud_tools.js';
import { updateDbConfigTool } from './update_db_config.js';
import { addServerTool, deleteServerTool, updateServerTool } from './server_crud_tools.js';
import { addNetworkDeviceTool } from './add_network_device.js';
import { deleteNetworkDeviceTool, updateNetworkDeviceTool } from './network_device_crud_tools.js';

describe.skipIf(!process.env.INVENTORY_CRUD_TEST_MYSQL_URL)('PR 2 Tier 1 CRUD isolated MySQL transaction verification', () => {
  it('enforces credential_ref transaction atomicity, rollback non-consumption, scoped admin grant, and delete guards', async () => {
    const url = new URL(process.env.INVENTORY_CRUD_TEST_MYSQL_URL!);
    const admin = mysql.createPool(url.toString());
    const suffix = randomBytes(6).toString('hex');
    const schema = `inv_crud_${suffix}`;
    url.pathname = `/${schema}`;
    const pool = mysql.createPool(url.toString());

    const adminActor: ActorContext = {
      userId: 7,
      username: 'ops-admin',
      roles: ['admin'],
      permissions: ['*'],
      instanceScopes: {},
      sessionVersion: 1,
      requestId: 'inv-crud-admin',
    };
    const scopedActor: ActorContext = {
      userId: 8,
      username: 'ops-dba',
      roles: ['dba'],
      permissions: ['instance:create', 'instance:update', 'instance:delete', 'instance:view'],
      instanceScopes: {},
      sessionVersion: 1,
      requestId: 'inv-crud-scoped',
    };

    try {
      await admin.query(`CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('hex'));
      await new MigrationRunner(pool as unknown as MigrationPool).run();
      await pool.query(
        "INSERT IGNORE INTO users (id, username, password_hash) VALUES (7, 'ops-admin', 'unused'), (8, 'ops-dba', 'unused')",
      );
      vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
      instanceRemovalService.configure({
        stopTasks: async () => {},
        stopCollection: async () => {},
        closeConnections: async () => {},
      });

      const refState = async (ref: string) => {
        const [rows] = await pool.query<any[]>(
          'SELECT status, consumed_at FROM agent_credential_references WHERE ref_id = ?',
          [ref],
        );
        return rows[0];
      };

      // 1. >90B password on slide_add_database rolls back WITHOUT consuming credential_ref.
      const tooLongRef = (await credentialReferenceService.create(7, addDatabaseTool.name, 'x'.repeat(91))).ref;
      const tooLongRes = await addDatabaseTool.handler(
        {
          name: 'db-too-long',
          db_type: 'mysql',
          host: '192.0.2.10',
          port: 3306,
          username: 'ops',
          credential_ref: tooLongRef,
        },
        { actor: adminActor },
      );
      expect(tooLongRes).toMatchObject({
        success: false,
        errorCode: 'DATABASE_PASSWORD_TOO_LONG',
        details: { credentialConsumed: false },
      });
      expect(await refState(tooLongRef)).toMatchObject({ status: 'active', consumed_at: null });

      // 2. Scoped operator creates DB with credential_ref -> atomically grants admin scope + consumes ref.
      const dbSecret = 'db-secret-01';
      const dbRef = (await credentialReferenceService.create(8, addDatabaseTool.name, dbSecret)).ref;
      const createdDb = await addDatabaseTool.handler(
        {
          name: 'scoped-pg',
          db_type: 'postgresql',
          host: '192.0.2.11',
          port: 5432,
          environment: 'staging',
          username: 'pgops',
          credential_ref: dbRef,
          database_name: 'appdb',
        },
        { actor: scopedActor },
      );
      expect(createdDb).toMatchObject({
        success: true,
        data: { credentialStatus: 'configured' },
      });
      const dbId = Number((createdDb.data as any).instanceId);
      expect(await refState(dbRef)).toMatchObject({ status: 'consumed' });
      const [permRows] = await pool.query<any[]>(
        'SELECT access_level FROM instance_permissions WHERE user_id = 8 AND instance_id = ?',
        [dbId],
      );
      expect(permRows).toEqual([{ access_level: 'admin' }]);

      // 3. Replaying consumed ref fails with INVALID_CREDENTIAL_REF.
      const replayDb = await addDatabaseTool.handler(
        {
          name: 'scoped-pg-2',
          db_type: 'postgresql',
          host: '192.0.2.12',
          port: 5432,
          username: 'pgops',
          credential_ref: dbRef,
        },
        { actor: scopedActor },
      );
      expect(replayDb).toMatchObject({ success: false, errorCode: 'INVALID_CREDENTIAL_REF' });

      // 4. Duplicate target on slide_add_database rolls back and leaves new ref active.
      const dupRef = (await credentialReferenceService.create(7, addDatabaseTool.name, 'other-secret')).ref;
      const dupRes = await addDatabaseTool.handler(
        {
          name: 'dup-pg',
          db_type: 'postgresql',
          host: '192.0.2.11',
          port: 5432,
          database_name: 'appdb',
          username: 'pgops',
          credential_ref: dupRef,
        },
        { actor: adminActor },
      );
      expect(dupRes).toMatchObject({
        success: false,
        errorCode: 'DATABASE_INSTANCE_EXISTS',
        details: { credentialConsumed: false },
      });
      expect(await refState(dupRef)).toMatchObject({ status: 'active', consumed_at: null });

      // 5. Concurrent same-ref slide_update_db_config commits exactly once.
      const updSecret = 'rotated-db-secret';
      const concurrentRef = (await credentialReferenceService.create(7, updateDbConfigTool.name, updSecret)).ref;
      const concurrent = await Promise.all([
        updateDbConfigTool.handler({ instance_id: dbId, description: 'win-a', credential_ref: concurrentRef }, { actor: adminActor }),
        updateDbConfigTool.handler({ instance_id: dbId, description: 'win-b', credential_ref: concurrentRef }, { actor: adminActor }),
      ]);
      expect(concurrent.filter((r) => r.success)).toHaveLength(1);
      expect(concurrent.filter((r) => r.errorCode === 'INVALID_CREDENTIAL_REF')).toHaveLength(1);
      const [dbRow] = await pool.query<any[]>('SELECT password_encrypted FROM database_instances WHERE id = ?', [dbId]);
      expect(decryptData(dbRow[0].password_encrypted)).toBe(updSecret);

      // 6. Server pending-credentials create -> credential_ref update -> rollback on bad OS -> delete.
      const pendingSrv = await addServerTool.handler(
        { host: '192.0.2.20', os_type: 'rhel', label: 'web-01' },
        { actor: adminActor },
      );
      expect(pendingSrv).toMatchObject({ success: true, data: { credentialStatus: 'pending_credentials' } });
      const serverId = Number((pendingSrv.data as any).serverId);

      const badSrvRef = (await credentialReferenceService.create(7, updateServerTool.name, 'ssh-pass-01')).ref;
      const rolledBackSrv = await updateServerTool.handler(
        { server_id: serverId, os_type: 'unsupported-os', username: 'ops', credential_ref: badSrvRef },
        { actor: adminActor },
      );
      expect(rolledBackSrv).toMatchObject({
        success: false,
        errorCode: 'HOST_OS_UNSUPPORTED',
        details: { credentialConsumed: false },
      });
      expect(await refState(badSrvRef)).toMatchObject({ status: 'active', consumed_at: null });

      // Same ref retries cleanly after fixing os_type.
      const committedSrv = await updateServerTool.handler(
        { server_id: serverId, os_type: 'centos', username: 'ops', credential_ref: badSrvRef },
        { actor: adminActor },
      );
      expect(committedSrv).toMatchObject({ success: true });
      expect(await refState(badSrvRef)).toMatchObject({ status: 'consumed' });

      // Delete server & DB cleanly.
      expect(await deleteServerTool.handler({ server_id: serverId }, { actor: adminActor })).toMatchObject({
        success: true,
        data: { serverId, deleted: true },
      });
      expect(await deleteDatabaseTool.handler({ instance_id: dbId }, { actor: adminActor, instanceId: dbId })).toMatchObject({
        success: true,
        data: { instanceId: dbId, deleted: true },
      });

      // 7. Network device add -> update -> delete lifecycle.
      const addedNet = await addNetworkDeviceTool.handler(
        { name: 'sw-core-1', host: '192.0.2.30', vendor: 'huawei' },
        { actor: adminActor },
      );
      expect(addedNet).toMatchObject({ success: true, data: { credentialStatus: 'pending_credentials' } });
      const netId = Number((addedNet.data as any).networkDeviceId);
      expect(await updateNetworkDeviceTool.handler({ network_device_id: netId, site: 'dc-1' }, { actor: adminActor })).toMatchObject({
        success: true,
      });
      expect(await deleteNetworkDeviceTool.handler({ network_device_id: netId }, { actor: adminActor })).toMatchObject({
        success: true,
        data: { networkDeviceId: netId, deleted: true },
      });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
      await admin.end();
    }
  }, 60_000);
});
