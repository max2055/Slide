import { describe, expect, it, vi } from 'vitest';
import {
  createInventoryMutations,
  shouldIncludeHertzBeatInHttpReply,
} from './inventory-mutations.js';
import { DATABASE_PASSWORD_TOO_LONG } from './app-profiles.js';
import { InventoryActionError } from './inventory-service.js';

function makeExecutor() {
  return { execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]) };
}

describe('shared inventory mutations orchestration', () => {
  it('runs explicit isManagedMysqlEndpoint precheck before consuming credential_ref on DB create', async () => {
    const consumeInTransaction = vi.fn();
    const createInstance = vi.fn();
    const mutations = createInventoryMutations({
      authorizeDatabaseTarget: vi.fn().mockResolvedValue({ address: '10.0.0.10', port: 3306 }),
      isManagedMysqlEndpoint: vi.fn().mockResolvedValue(true),
      credentialReferenceService: { consumeInTransaction },
      instanceDatabaseService: { createInstance, updateInstance: vi.fn() },
    });

    const result = await mutations.createDatabaseInstance({
      body: { name: 'orders', db_type: 'mysql', host: '10.0.0.10', port: 3306, username: 'ops', environment: 'production' },
      credentialRef: { ref: 'ref-1', ownerId: 7, toolName: 'slide_add_database' },
    });

    expect(result).toEqual({
      success: false,
      statusCode: 409,
      error: 'MANAGED_MONITOR_TARGET_CONFLICT',
    });
    expect(consumeInTransaction).not.toHaveBeenCalled();
    expect(createInstance).not.toHaveBeenCalled();
  });

  it('rolls back credential_ref without consuming when DB password exceeds 90 UTF-8 bytes', async () => {
    const executor = makeExecutor();
    const createInstance = vi.fn();
    const consumeInTransaction = vi.fn(async (_ref, _owner, _tool, fn) => {
      try {
        const value = await fn(executor, 'p'.repeat(91));
        return { status: 'committed' as const, value };
      } catch {
        return { status: 'rolled_back' as const };
      }
    });
    const mutations = createInventoryMutations({
      authorizeDatabaseTarget: vi.fn().mockResolvedValue({ address: '10.0.0.11', port: 3306 }),
      isManagedMysqlEndpoint: vi.fn().mockResolvedValue(false),
      credentialReferenceService: { consumeInTransaction },
      instanceDatabaseService: { createInstance, updateInstance: vi.fn() },
    });

    const result = await mutations.createDatabaseInstance({
      body: { name: 'orders', db_type: 'mysql', host: '10.0.0.11', port: 3306, username: 'ops', environment: 'production' },
      credentialRef: { ref: 'ref-long', ownerId: 7, toolName: 'slide_add_database' },
    });

    expect(result).toEqual({
      success: false,
      statusCode: 400,
      error: DATABASE_PASSWORD_TOO_LONG,
      existingInstanceId: undefined,
      credentialOutcome: 'rolled_back',
    });
    expect(createInstance).not.toHaveBeenCalled();
  });

  it('auto-grants admin instance_permissions in the same transaction for scoped DB create', async () => {
    const fixtureValue = ['fixture', 'db', 'value'].join('-');
    const executor = makeExecutor();
    const createInstance = vi.fn().mockResolvedValue({ success: true, instanceId: 88 });
    const syncInstanceCreate = vi.fn().mockResolvedValue({ synced: true, syncStatus: 'synced' as const, monitorId: 501 });
    const consumeInTransaction = vi.fn(async (_ref, _owner, _tool, fn) => ({
      status: 'committed' as const,
      value: await fn(executor, fixtureValue),
    }));
    const mutations = createInventoryMutations({
      authorizeDatabaseTarget: vi.fn().mockResolvedValue({ address: '10.0.0.12', port: 5432 }),
      isManagedMysqlEndpoint: vi.fn().mockResolvedValue(false),
      credentialReferenceService: { consumeInTransaction },
      instanceDatabaseService: { createInstance, updateInstance: vi.fn() },
      managedInventoryService: { assertMonitorHostAllowed: vi.fn(), syncInstanceCreate },
    });

    const result = await mutations.createDatabaseInstance({
      body: { name: 'pg-main', db_type: 'postgresql', host: '10.0.0.12', port: 5432, username: 'pg', environment: 'staging' },
      credentialRef: { ref: 'ref-pg', ownerId: 12, toolName: 'slide_add_database' },
      autoGrantAdminUserId: 12,
      createdBy: 12,
    });

    expect(result).toEqual({
      success: true,
      instanceId: 88,
      hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 501 },
    });
    expect(createInstance).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'pg-main', password: fixtureValue, created_by: 12 }),
      executor,
    );
    expect(executor.execute).toHaveBeenCalledWith(
      "INSERT IGNORE INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, ?, 'admin')",
      [12, 88],
    );
    expect(syncInstanceCreate).toHaveBeenCalledWith(88, expect.objectContaining({ hasOverrideChange: false }));
  });

  it('promotes DB update from syncInstanceUpdate to syncInstanceCreate when prior syncStatus=none and credentials are supplied', async () => {
    const fixtureValue = ['fixture', 'rotated', 'value'].join('-');
    const executor = makeExecutor();
    const updateInstance = vi.fn().mockResolvedValue({ success: true });
    const removeConnection = vi.fn().mockResolvedValue(undefined);
    const syncInstanceCreate = vi.fn().mockResolvedValue({ synced: true, syncStatus: 'synced' as const, monitorId: 601 });
    const syncInstanceUpdate = vi.fn();
    const consumeInTransaction = vi.fn(async (_ref, _owner, _tool, fn) => ({
      status: 'committed' as const,
      value: await fn(executor, fixtureValue),
    }));
    const mutations = createInventoryMutations({
      databaseMonitoringOnly: vi.fn().mockResolvedValue(false),
      isManagedMysqlEndpoint: vi.fn().mockResolvedValue(false),
      credentialReferenceService: { consumeInTransaction },
      instanceDatabaseService: {
        createInstance: vi.fn(),
        updateInstance,
        getInstanceById: vi.fn().mockResolvedValue({
          id: 42, db_type: 'mysql', host: '10.0.0.12', port: 3306, hertzbeat_sync_status: 'none',
        } as any),
      },
      databaseService: { removeConnection },
      managedInventoryService: {
        assertMonitorHostAllowed: vi.fn(),
        syncInstanceCreate,
        syncInstanceUpdate,
      },
    });

    const result = await mutations.updateDatabaseInstance({
      id: 42,
      body: { database_name: 'billing', hertzbeat_collection_interval: 120 },
      credentialRef: { ref: 'ref-2', ownerId: 7, toolName: 'slide_update_db_config' },
    });

    expect(result).toEqual({
      success: true,
      hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 601 },
    });
    expect(updateInstance).toHaveBeenCalledWith(42, { database_name: 'billing', password: fixtureValue }, executor);
    expect(removeConnection).toHaveBeenCalledWith(42);
    expect(syncInstanceCreate).toHaveBeenCalledWith(42, expect.objectContaining({ collectionInterval: 120, hasOverrideChange: true }));
    expect(syncInstanceUpdate).not.toHaveBeenCalled();
  });

  it('blocks managed MySQL identity update before consuming credential_ref', async () => {
    const consumeInTransaction = vi.fn();
    const mutations = createInventoryMutations({
      databaseMonitoringOnly: vi.fn().mockResolvedValue(false),
      isManagedMysqlEndpoint: vi.fn().mockResolvedValue(true),
      credentialReferenceService: { consumeInTransaction },
      instanceDatabaseService: {
        createInstance: vi.fn(),
        updateInstance: vi.fn(),
        getInstanceById: vi.fn().mockResolvedValue({
          id: 42, db_type: 'mysql', host: '10.0.0.12', port: 3306, database_name: 'olddb', hertzbeat_sync_status: 'none',
        } as any),
      },
    });

    const result = await mutations.updateDatabaseInstance({
      id: 42,
      body: { database_name: 'newdb' },
      credentialRef: { ref: 'ref-locked', ownerId: 7, toolName: 'slide_update_db_config' },
    });

    expect(result).toEqual({
      success: false,
      statusCode: 409,
      error: 'MANAGED_MONITOR_IDENTITY_LOCKED',
    });
    expect(consumeInTransaction).not.toHaveBeenCalled();
  });

  it('calls syncInstanceUpdate when DB already has monitor syncStatus!=none', async () => {
    const updateInstance = vi.fn().mockResolvedValue({ success: true });
    const removeConnection = vi.fn().mockResolvedValue(undefined);
    const syncInstanceCreate = vi.fn();
    const syncInstanceUpdate = vi.fn().mockResolvedValue({ synced: true, syncStatus: 'synced' as const, monitorId: 601 });
    const mutations = createInventoryMutations({
      databaseMonitoringOnly: vi.fn().mockResolvedValue(false),
      instanceDatabaseService: {
        createInstance: vi.fn(),
        updateInstance,
        getInstanceById: vi.fn().mockResolvedValue({
          id: 42, db_type: 'mysql', host: '10.0.0.12', port: 3306, hertzbeat_sync_status: 'synced',
        } as any),
      },
      databaseService: { removeConnection },
      managedInventoryService: {
        assertMonitorHostAllowed: vi.fn(),
        syncInstanceCreate,
        syncInstanceUpdate,
      },
    });

    const result = await mutations.updateDatabaseInstance({
      id: 42,
      body: { username: 'new_user' },
    });

    expect(result).toEqual({
      success: true,
      hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 601 },
    });
    expect(updateInstance).toHaveBeenCalledWith(42, { username: 'new_user' });
    expect(removeConnection).toHaveBeenCalledWith(42);
    expect(syncInstanceUpdate).toHaveBeenCalledWith(42, expect.objectContaining({
      credentialsChanged: false,
      monitorRelevantChanged: true,
    }));
    expect(syncInstanceCreate).not.toHaveBeenCalled();
  });

  it('promotes server update to syncServerCreate when prior syncStatus=none and revokes SSH sessions after commit', async () => {
    const executor = makeExecutor();
    const sshTarget = { host: '10.0.0.20', port: 22, credential_type: 'password', host_key_fingerprint: null };
    const updateServer = vi.fn().mockResolvedValue({ success: true, sshTargetToRevoke: sshTarget });
    const revokeServerSshSessions = vi.fn().mockReturnValue(1);
    const syncServerCreate = vi.fn().mockResolvedValue({ synced: true, syncStatus: 'synced' as const, monitorId: 701 });
    const syncServerUpdate = vi.fn();
    const consumeInTransaction = vi.fn(async (_ref, _owner, _tool, fn) => ({
      status: 'committed' as const,
      value: await fn(executor, 'ssh-pass'),
    }));
    const mutations = createInventoryMutations({
      credentialReferenceService: { consumeInTransaction },
      serverDatabaseService: {
        createServer: vi.fn(),
        updateServer,
        getServerById: vi.fn().mockResolvedValue({
          id: 19, host: '10.0.0.20', port: 22, credential_type: 'password', hertzbeat_sync_status: 'none',
        } as any),
      },
      managedInventoryService: {
        assertMonitorHostAllowed: vi.fn(),
        syncServerCreate,
        syncServerUpdate,
      },
      revokeServerSshSessions,
    });

    const result = await mutations.updateServer({
      id: 19,
      body: { credential_username: 'ops' },
      credentialRef: { ref: 'srv-ref', ownerId: 7, toolName: 'slide_update_server' },
      actorUserId: 7,
    });

    expect(result).toEqual({
      success: true,
      hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 701 },
    });
    expect(updateServer).toHaveBeenCalledWith(
      19,
      { credential_username: 'ops', credential_value: 'ssh-pass' },
      { executor },
    );
    expect(revokeServerSshSessions).toHaveBeenCalledWith(sshTarget);
    expect(syncServerCreate).toHaveBeenCalledTimes(1);
    expect(syncServerUpdate).not.toHaveBeenCalled();
  });

  it('records SSH trust audit on key server creation and surfaces SSH_KEY_AUTO_MONITOR_UNSUPPORTED', async () => {
    const recordSshTrustRequest = vi.fn().mockResolvedValue(undefined);
    const createServer = vi.fn().mockResolvedValue({ success: true, serverId: 55 });
    const syncServerCreate = vi.fn().mockResolvedValue({
      synced: false,
      syncStatus: 'none' as const,
      warning: 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED',
    });
    const mutations = createInventoryMutations({
      recordSshTrustRequest,
      serverDatabaseService: { createServer, updateServer: vi.fn() },
      managedInventoryService: { assertMonitorHostAllowed: vi.fn(), syncServerCreate },
    });

    const result = await mutations.createServer({
      body: { host: '10.0.0.25', os_type: 'rhel', credential_type: 'key', ssh_trust_mode: 'insecure' },
      allowPendingCredentials: true,
      actorUserId: 7,
    });

    expect(recordSshTrustRequest).toHaveBeenCalledWith(7, 'server', '10.0.0.25', 'insecure');
    expect(createServer).toHaveBeenCalledWith(
      expect.objectContaining({ host: '10.0.0.25', credential_type: 'key' }),
      { allowPendingCredentials: true },
    );
    expect(result).toEqual({
      success: true,
      serverId: 55,
      hertzbeat: { synced: false, syncStatus: 'none', warning: 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED' },
    });
  });

  it('rejects disallowed monitorHost via InventoryActionError without writing locally', async () => {
    const createDevice = vi.fn();
    const mutations = createInventoryMutations({
      managedInventoryService: {
        assertMonitorHostAllowed: vi.fn().mockRejectedValue(new InventoryActionError(400, 'MONITOR_HOST_DENIED')),
      },
      networkDeviceDatabaseService: { createDevice, updateDevice: vi.fn() },
    });

    const result = await mutations.createNetworkDevice({
      body: { name: 'sw-1', host: '10.0.0.30', hertzbeat_monitor_host: '127.0.0.1' },
      actorUserId: 7,
    });

    expect(result).toEqual({ success: false, statusCode: 400, error: 'MONITOR_HOST_DENIED' });
    expect(createDevice).not.toHaveBeenCalled();
  });

  it('formats HTTP hertzbeat inclusion rule consistently', () => {
    expect(shouldIncludeHertzBeatInHttpReply(undefined)).toBe(false);
    expect(shouldIncludeHertzBeatInHttpReply({ synced: false, syncStatus: 'none' })).toBe(false);
    expect(shouldIncludeHertzBeatInHttpReply({ synced: false, syncStatus: 'none', warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' })).toBe(true);
    expect(shouldIncludeHertzBeatInHttpReply({ synced: true, syncStatus: 'synced', monitorId: 1 })).toBe(true);
    expect(shouldIncludeHertzBeatInHttpReply({ synced: false, syncStatus: 'none', bindingKeyRotated: true }, false)).toBe(false);
    expect(shouldIncludeHertzBeatInHttpReply({ synced: false, syncStatus: 'none', bindingKeyRotated: true }, true)).toBe(true);
  });

  it('auto-grants admin scope in one transaction for non-credentialRef scoped DB create and rolls back on failure', async () => {
    const conn = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      destroy: vi.fn(),
    };
    const createInstance = vi.fn()
      .mockResolvedValueOnce({ success: true, instanceId: 77 })
      .mockResolvedValueOnce({ success: false, error: 'NAME_ENVIRONMENT_CONFLICT' });
    const mutations = createInventoryMutations({
      authorizeDatabaseTarget: vi.fn().mockResolvedValue({ address: '10.0.0.15', port: 3306 }),
      isManagedMysqlEndpoint: vi.fn().mockResolvedValue(false),
      instanceDatabaseService: { createInstance, updateInstance: vi.fn() },
      managedInventoryService: {
        assertMonitorHostAllowed: vi.fn(),
        syncInstanceCreate: vi.fn().mockResolvedValue({ synced: false, syncStatus: 'none' as const }),
      },
      getPool: () => ({ getConnection: vi.fn().mockResolvedValue(conn) }) as any,
    });

    const ok = await mutations.createDatabaseInstance({
      body: { name: 'pending-db', db_type: 'mysql', host: '10.0.0.15', port: 3306, environment: 'development' },
      autoGrantAdminUserId: 12,
      createdBy: 12,
    });
    expect(ok).toMatchObject({ success: true, instanceId: 77 });
    expect(conn.commit).toHaveBeenCalledTimes(1);
    expect(conn.execute).toHaveBeenCalledWith(
      "INSERT IGNORE INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, ?, 'admin')",
      [12, 77],
    );

    const failed = await mutations.createDatabaseInstance({
      body: { name: 'pending-db', db_type: 'mysql', host: '10.0.0.15', port: 3306, environment: 'development' },
      autoGrantAdminUserId: 12,
      createdBy: 12,
    });
    expect(failed).toMatchObject({ success: false, error: 'NAME_ENVIRONMENT_CONFLICT' });
    expect(conn.rollback).toHaveBeenCalledTimes(1);
  });

  it('does not revoke SSH sessions when updateServer with credential_ref rolls back', async () => {
    const executor = makeExecutor();
    const revokeServerSshSessions = vi.fn();
    const consumeInTransaction = vi.fn(async (_ref, _owner, _tool, fn) => {
      try {
        const value = await fn(executor, 'fixture-val');
        return { status: 'committed' as const, value };
      } catch {
        return { status: 'rolled_back' as const };
      }
    });
    const mutations = createInventoryMutations({
      credentialReferenceService: { consumeInTransaction },
      serverDatabaseService: {
        createServer: vi.fn(),
        updateServer: vi.fn().mockResolvedValue({ success: false, error: 'HOST_OS_UNSUPPORTED' }),
        getServerById: vi.fn().mockResolvedValue({ id: 19, hertzbeat_sync_status: 'none' } as any),
      },
      revokeServerSshSessions,
    });

    const res = await mutations.updateServer({
      id: 19,
      body: { os_type: 'invalid' },
      credentialRef: { ref: 'srv-ref', ownerId: 7, toolName: 'slide_update_server' },
      actorUserId: 7,
    });

    expect(res).toMatchObject({ success: false, error: 'HOST_OS_UNSUPPORTED', credentialOutcome: 'rolled_back' });
    expect(revokeServerSshSessions).not.toHaveBeenCalled();
  });

  it('verifies resource existence on empty {} PUT updates for DB, server, and network devices', async () => {
    const mutations = createInventoryMutations({
      instanceDatabaseService: {
        createInstance: vi.fn(),
        updateInstance: vi.fn(),
        getInstanceById: vi.fn().mockResolvedValue(null),
      },
      serverDatabaseService: {
        createServer: vi.fn(),
        updateServer: vi.fn(),
        getServerById: vi.fn().mockResolvedValue(null),
      },
      networkDeviceDatabaseService: {
        createDevice: vi.fn(),
        updateDevice: vi.fn(),
        getDeviceById: vi.fn().mockResolvedValue(null),
      },
    });

    expect(await mutations.updateDatabaseInstance({ id: 99999, body: {} }))
      .toEqual({ success: false, statusCode: 400, error: '实例不存在' });
    expect(await mutations.updateServer({ id: 99999, body: {} }))
      .toEqual({ success: false, statusCode: 400, error: '服务器不存在' });
    expect(await mutations.updateNetworkDevice({ id: 99999, body: {} }))
      .toEqual({ success: false, statusCode: 404, error: '网络设备不存在' });
  });

  describe('bound database identity lock normalization & HertzBeat sync parity (#1254)', () => {
    it('reproduces full Scenario 1 chain (empty database_name -> bind -> interval edit -> name-only edit) through updateDatabaseInstance', async () => {
      const state: Record<string, any> = {
        id: 1254,
        name: 'test-db-sync',
        environment: 'development',
        db_type: 'mysql',
        host: '192.0.2.200',
        port: 3306,
        username: 'ops',
        database_name: null as string | null,
        lifecycle_state: 'available',
        hertzbeat_sync_status: 'none' as 'none' | 'synced',
        hertzbeat_monitor_id: null as number | null,
        hertzbeat_collection_interval: 3600,
      };
      const removeConnection = vi.fn().mockResolvedValue(undefined);
      const syncInstanceCreate = vi.fn(async () => {
        state.hertzbeat_sync_status = 'synced';
        state.hertzbeat_monitor_id = 888;
        return { synced: true, syncStatus: 'synced' as const, monitorId: 888 };
      });
      const syncInstanceUpdate = vi.fn(async (_id: number, opts: { overrides?: { collectionInterval?: number }; monitorRelevantChanged?: boolean }) => {
        if (opts.overrides?.collectionInterval !== undefined) {
          state.hertzbeat_collection_interval = opts.overrides.collectionInterval;
        }
        return {
          synced: Boolean(opts.monitorRelevantChanged),
          syncStatus: 'synced' as const,
          monitorId: 888,
        };
      });
      const updateInstance = vi.fn(async (_id: number, patch: Record<string, unknown>) => {
        if (patch.name !== undefined) state.name = patch.name;
        if (patch.database_name !== undefined) {
          state.database_name = typeof patch.database_name === 'string' && patch.database_name.trim().length > 0
            ? patch.database_name
            : null;
        }
        return { success: true };
      });
      const mutations = createInventoryMutations({
        databaseMonitoringOnly: vi.fn(async () => state.hertzbeat_sync_status !== 'none'),
        isManagedMysqlEndpoint: vi.fn().mockResolvedValue(false),
        instanceDatabaseService: {
          createInstance: vi.fn(),
          updateInstance,
          getInstanceById: vi.fn(async () => ({ ...state }) as any),
          getPublicConnectionMetadata: vi.fn(async () => ({
            id: state.id,
            name: state.name,
            db_type: state.db_type,
            host: state.host,
            port: state.port,
            username: state.username,
            database_name: state.database_name,
            health_status: 'unknown',
            environment: state.environment,
          }) as any),
        },
        databaseService: { removeConnection },
        managedInventoryService: {
          assertMonitorHostAllowed: vi.fn(),
          syncInstanceCreate,
          syncInstanceUpdate,
        },
      });

      const fixturePass = ['fixture', 'pass', 'value'].join('-');
      // Step 1: First UPDATE adds password while form submits database_name: '' -> triggers syncInstanceCreate
      const bindRes = await mutations.updateDatabaseInstance({
        id: 1254,
        body: {
          name: 'test-db-sync',
          db_type: 'mysql',
          host: '192.0.2.200',
          port: 3306,
          username: 'ops',
          password: fixturePass,
          database_name: '',
        },
      });
      expect(bindRes).toEqual({
        success: true,
        hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 888 },
      });
      expect(state.database_name).toBeNull();
      expect(syncInstanceCreate).toHaveBeenCalledTimes(1);

      // Step 2: Legacy collection_interval-only payload on bound monitor remains backward-compatible (no 400)
      // and does not mark monitorRelevantChanged since schedule is owned by HertzBeat (#1265)
      const intervalRes = await mutations.updateDatabaseInstance({
        id: 1254,
        body: {
          name: 'test-db-sync',
          username: 'ops',
          hertzbeat_collection_interval: 3000,
        },
      });
      expect(intervalRes).toEqual({
        success: true,
        hertzbeat: { synced: false, syncStatus: 'synced', monitorId: 888 },
      });
      expect(syncInstanceUpdate).toHaveBeenLastCalledWith(1254, expect.objectContaining({
        credentialsChanged: false,
        monitorRelevantChanged: false,
        overrides: expect.objectContaining({ collectionInterval: 3000, hasOverrideChange: true, hostOrPortChanged: false }),
      }));

      // Step 2b: Changing monitor host/port override IS monitor-relevant
      const overrideRes = await mutations.updateDatabaseInstance({
        id: 1254,
        body: {
          name: 'test-db-sync',
          username: 'ops',
          hertzbeat_monitor_host: 'host.docker.internal',
          hertzbeat_monitor_port: 13306,
        },
      });
      expect(overrideRes).toEqual({
        success: true,
        hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 888 },
      });
      expect(syncInstanceUpdate).toHaveBeenLastCalledWith(1254, expect.objectContaining({
        credentialsChanged: false,
        monitorRelevantChanged: true,
        overrides: expect.objectContaining({ monitorHost: 'host.docker.internal', monitorPort: 13306, hostOrPortChanged: true }),
      }));

      // Step 3: Third edit changes only name (unchanged username / no overrides) -> local update, no redundant monitor push
      removeConnection.mockClear();
      const renameRes = await mutations.updateDatabaseInstance({
        id: 1254,
        body: { name: 'test-db-sync-renamed', username: 'ops' },
      });
      expect(renameRes).toEqual({
        success: true,
        hertzbeat: { synced: false, syncStatus: 'synced', monitorId: 888 },
      });
      expect(state.name).toBe('test-db-sync-renamed');
      expect(removeConnection).not.toHaveBeenCalled();
      expect(syncInstanceUpdate).toHaveBeenLastCalledWith(1254, expect.objectContaining({
        credentialsChanged: false,
        monitorRelevantChanged: false,
      }));
    });

    it.each([
      { label: 'monitoringOnly=true with legacy "" in DB and null/empty/spaces in payload', monitoringOnly: true, storedDb: '', patch: { name: 'ok', host: ' 192.0.2.200 ', port: '3306', db_type: ' MYSQL ', database_name: '   ' } },
      { label: 'monitoringOnly=false synced Oracle with trimmed non-empty database_name', monitoringOnly: false, storedDb: 'ORCL', patch: { name: 'ok', host: '192.0.2.200', port: '1521', db_type: 'oracle', database_name: ' ORCL ' } },
    ])('allows normalized-identical identity fields in updateDatabaseInstance ($label)', async ({ monitoringOnly, storedDb, patch }) => {
      const dbType = monitoringOnly ? 'mysql' : 'oracle';
      const port = monitoringOnly ? 3306 : 1521;
      const row = {
        id: 50,
        name: 'orig',
        db_type: dbType,
        host: '192.0.2.200',
        port,
        username: 'ops',
        database_name: storedDb,
        hertzbeat_sync_status: 'synced',
        lifecycle_state: 'available',
      };
      const updateInstance = vi.fn().mockResolvedValue({ success: true });
      const mutations = createInventoryMutations({
        databaseMonitoringOnly: vi.fn().mockResolvedValue(monitoringOnly),
        instanceDatabaseService: {
          createInstance: vi.fn(),
          updateInstance,
          getInstanceById: vi.fn().mockResolvedValue(row as any),
          getPublicConnectionMetadata: vi.fn().mockResolvedValue(row as any),
        },
        databaseService: { removeConnection: vi.fn().mockResolvedValue(undefined) },
        managedInventoryService: {
          assertMonitorHostAllowed: vi.fn(),
          syncInstanceUpdate: vi.fn().mockResolvedValue({ synced: false, syncStatus: 'synced' as const }),
        },
      });

      const res = await mutations.updateDatabaseInstance({ id: 50, body: patch });
      expect(res.success).toBe(true);
      expect(updateInstance).toHaveBeenCalledTimes(1);
    });

    it.each([
      { label: 'host', storedDb: null, patch: { host: '192.0.2.250' } },
      { label: 'port', storedDb: null, patch: { port: 3307 } },
      { label: 'db_type', storedDb: null, patch: { db_type: 'postgresql' } },
      { label: 'database_name null -> appdb', storedDb: null, patch: { database_name: 'appdb' } },
      { label: 'database_name legacy "" -> appdb', storedDb: '', patch: { database_name: 'appdb' } },
      { label: 'database_name appdb -> other', storedDb: 'appdb', patch: { database_name: 'other' } },
      { label: 'database_name appdb -> ""', storedDb: 'appdb', patch: { database_name: '' } },
      { label: 'database_name appdb -> null', storedDb: 'appdb', patch: { database_name: null } },
    ])('rejects real locked identity mutation ($label) with 409 MANAGED_MONITOR_IDENTITY_LOCKED before calling updateInstance', async ({ storedDb, patch }) => {
      const row = {
        id: 51,
        name: 'bound',
        db_type: 'mysql',
        host: '192.0.2.200',
        port: 3306,
        username: 'ops',
        database_name: storedDb,
        hertzbeat_sync_status: 'synced',
        lifecycle_state: 'available',
      };
      const updateInstance = vi.fn();
      const mutations = createInventoryMutations({
        databaseMonitoringOnly: vi.fn().mockResolvedValue(true),
        instanceDatabaseService: {
          createInstance: vi.fn(),
          updateInstance,
          getInstanceById: vi.fn().mockResolvedValue(row as any),
          getPublicConnectionMetadata: vi.fn().mockResolvedValue(row as any),
        },
      });

      const res = await mutations.updateDatabaseInstance({ id: 51, body: patch });
      expect(res).toEqual({
        success: false,
        statusCode: 409,
        error: 'MANAGED_MONITOR_IDENTITY_LOCKED',
      });
      expect(updateInstance).not.toHaveBeenCalled();
    });
  });

  describe('priorSyncNone non-credential prerequisite auto-create (#1267)', () => {
    it('triggers syncInstanceCreate when an unbound Oracle instance fills database_name with usable saved credentials', async () => {
      const fixtureSaved = ['saved', 'oracle', 'val'].join('-');
      const updateInstance = vi.fn().mockResolvedValue({ success: true });
      const removeConnection = vi.fn().mockResolvedValue(undefined);
      const syncInstanceCreate = vi.fn().mockResolvedValue({ synced: true, syncStatus: 'synced' as const, monitorId: 901 });
      const syncInstanceUpdate = vi.fn();
      const mutations = createInventoryMutations({
        databaseMonitoringOnly: vi.fn().mockResolvedValue(false),
        instanceDatabaseService: {
          createInstance: vi.fn(),
          updateInstance,
          getInstanceById: vi.fn().mockResolvedValue({
            id: 61,
            name: 'ora-prod',
            db_type: 'oracle',
            host: '192.0.2.61',
            port: 1521,
            username: 'monitor',
            database_name: '',
            hertzbeat_sync_status: 'none',
            hertzbeat_monitor_id: null,
          } as any),
          getInstancePassword: vi.fn().mockResolvedValue(fixtureSaved),
        },
        databaseService: { removeConnection },
        managedInventoryService: {
          assertMonitorHostAllowed: vi.fn(),
          syncInstanceCreate,
          syncInstanceUpdate,
        },
      });

      const res = await mutations.updateDatabaseInstance({
        id: 61,
        body: { database_name: 'ORCL' },
      });

      expect(res).toEqual({
        success: true,
        hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 901 },
      });
      expect(syncInstanceCreate).toHaveBeenCalledWith(61, expect.objectContaining({ hasOverrideChange: false }));
      expect(syncInstanceUpdate).not.toHaveBeenCalled();
      expect(removeConnection).toHaveBeenCalledWith(61);
    });

    it('triggers syncInstanceCreate when an unbound DB instance updates monitor overrides with usable saved credentials', async () => {
      const fixtureSaved = ['saved', 'mysql', 'val'].join('-');
      const syncInstanceCreate = vi.fn().mockResolvedValue({ synced: true, syncStatus: 'synced' as const, monitorId: 902 });
      const syncInstanceUpdate = vi.fn();
      const mutations = createInventoryMutations({
        databaseMonitoringOnly: vi.fn().mockResolvedValue(false),
        instanceDatabaseService: {
          createInstance: vi.fn(),
          updateInstance: vi.fn().mockResolvedValue({ success: true }),
          getInstanceById: vi.fn().mockResolvedValue({
            id: 62,
            name: 'mysql-unbound',
            db_type: 'mysql',
            host: '192.0.2.62',
            port: 3306,
            username: 'monitor',
            database_name: 'app',
            hertzbeat_sync_status: 'none',
            hertzbeat_monitor_id: null,
          } as any),
          getInstancePassword: vi.fn().mockResolvedValue(fixtureSaved),
        },
        databaseService: { removeConnection: vi.fn().mockResolvedValue(undefined) },
        managedInventoryService: {
          assertMonitorHostAllowed: vi.fn().mockResolvedValue(undefined),
          syncInstanceCreate,
          syncInstanceUpdate,
        },
      });

      const res = await mutations.updateDatabaseInstance({
        id: 62,
        body: { hertzbeat_monitor_host: 'host.docker.internal', hertzbeat_collection_interval: 120 },
      });

      expect(res).toEqual({
        success: true,
        hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 902 },
      });
      expect(syncInstanceCreate).toHaveBeenCalledWith(
        62,
        expect.objectContaining({ monitorHost: 'host.docker.internal', collectionInterval: 120, hasOverrideChange: true }),
      );
      expect(syncInstanceUpdate).not.toHaveBeenCalled();
    });

    it('does NOT trigger syncInstanceCreate for pure name/description edits or missing saved credentials on unbound DB instances', async () => {
      const syncInstanceCreate = vi.fn();
      const syncInstanceUpdate = vi.fn().mockResolvedValue({ synced: false, syncStatus: 'none' as const });
      const getInstancePassword = vi.fn().mockResolvedValue('saved-val');
      const unboundRow = {
        id: 63,
        name: 'mysql-local',
        db_type: 'mysql',
        host: '192.0.2.63',
        port: 3306,
        username: 'monitor',
        database_name: 'app',
        hertzbeat_sync_status: 'none',
        hertzbeat_monitor_id: null,
      };
      const mutations = createInventoryMutations({
        databaseMonitoringOnly: vi.fn().mockResolvedValue(false),
        instanceDatabaseService: {
          createInstance: vi.fn(),
          updateInstance: vi.fn().mockResolvedValue({ success: true }),
          getInstanceById: vi.fn().mockResolvedValue(unboundRow as any),
          getInstancePassword,
        },
        databaseService: { removeConnection: vi.fn().mockResolvedValue(undefined) },
        managedInventoryService: {
          assertMonitorHostAllowed: vi.fn(),
          syncInstanceCreate,
          syncInstanceUpdate,
        },
      });

      // Pure name/description edit (even with unchanged identity fields sent by edit form)
      const metadataRes = await mutations.updateDatabaseInstance({
        id: 63,
        body: {
          name: 'mysql-renamed',
          description: 'only local notes',
          db_type: 'mysql',
          host: '192.0.2.63',
          port: 3306,
          username: 'monitor',
          database_name: 'app',
        },
      });
      expect(metadataRes).toEqual({ success: true, hertzbeat: { synced: false, syncStatus: 'none' } });
      expect(syncInstanceCreate).not.toHaveBeenCalled();
      expect(syncInstanceUpdate).toHaveBeenCalledTimes(1);

      // Missing/unusable saved password when changing database_name falls back to syncInstanceUpdate
      getInstancePassword.mockResolvedValueOnce('');
      const noCredRes = await mutations.updateDatabaseInstance({
        id: 63,
        body: { database_name: 'orders' },
      });
      expect(noCredRes).toEqual({ success: true, hertzbeat: { synced: false, syncStatus: 'none' } });
      expect(syncInstanceCreate).not.toHaveBeenCalled();
      expect(syncInstanceUpdate).toHaveBeenCalledTimes(2);
    });

    it('auto-creates monitor on unbound password server prerequisite/override edits, while skipping pure label edits, SSH-key servers, and bound servers', async () => {
      const savedPass = ['saved', 'srv', 'val'].join('-');
      let serverRow: Record<string, any> = {
        id: 71,
        host: '192.0.2.71',
        port: 22,
        os_type: 'rhel',
        credential_type: 'password',
        hertzbeat_sync_status: 'none',
        hertzbeat_monitor_id: null,
      };
      const getDecryptedCredentials = vi.fn().mockResolvedValue({ username: 'ops', password: savedPass });
      const syncServerCreate = vi.fn().mockResolvedValue({ synced: true, syncStatus: 'synced' as const, monitorId: 910 });
      const syncServerUpdate = vi.fn().mockResolvedValue({ synced: false, syncStatus: 'none' as const });
      const mutations = createInventoryMutations({
        serverDatabaseService: {
          createServer: vi.fn(),
          updateServer: vi.fn().mockResolvedValue({ success: true }),
          getServerById: vi.fn(async () => ({ ...serverRow }) as any),
          getDecryptedCredentials,
        },
        managedInventoryService: {
          assertMonitorHostAllowed: vi.fn().mockResolvedValue(undefined),
          syncServerCreate,
          syncServerUpdate,
        },
      });

      // 1. Pure label edit (with unchanged host/port/credential_type from UI) -> does NOT trigger create
      await mutations.updateServer({
        id: 71,
        body: { label: 'app-renamed', host: '192.0.2.71', port: 22, credential_type: 'password' },
      });
      expect(syncServerCreate).not.toHaveBeenCalled();
      expect(syncServerUpdate).toHaveBeenCalledTimes(1);

      // 2. Updating monitor override on unbound password server with usable saved credentials -> triggers create
      const overrideRes = await mutations.updateServer({
        id: 71,
        body: { hertzbeat_monitor_host: 'host.docker.internal', hertzbeat_collection_interval: 90 },
      });
      expect(overrideRes).toEqual({
        success: true,
        hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 910 },
      });
      expect(syncServerCreate).toHaveBeenCalledTimes(1);

      // 3. SSH-key unbound server updating host -> does NOT auto-trigger syncServerCreate
      serverRow = { ...serverRow, credential_type: 'key' };
      await mutations.updateServer({
        id: 71,
        body: { host: '192.0.2.72' },
      });
      expect(syncServerCreate).toHaveBeenCalledTimes(1);
      expect(syncServerUpdate).toHaveBeenCalledTimes(2);

      // 4. Bound server updating monitor port override -> calls syncServerUpdate, NEVER syncServerCreate
      serverRow = { ...serverRow, credential_type: 'password', hertzbeat_sync_status: 'synced', hertzbeat_monitor_id: 910 };
      syncServerUpdate.mockResolvedValueOnce({ synced: true, syncStatus: 'synced' as const, monitorId: 910 });
      const boundRes = await mutations.updateServer({
        id: 71,
        body: { hertzbeat_monitor_port: 2222 },
      });
      expect(boundRes).toEqual({
        success: true,
        hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 910 },
      });
      expect(syncServerCreate).toHaveBeenCalledTimes(1);
      expect(syncServerUpdate).toHaveBeenCalledTimes(3);
    });

    it('auto-creates monitor on unbound network device prerequisite/override edits with saved SNMP credentials, while skipping pure metadata edits and bound devices', async () => {
      let deviceRow: Record<string, any> = {
        id: 81,
        name: 'sw-01',
        host: '192.0.2.81',
        vendor: 'cisco',
        snmp_port: 161,
        hertzbeat: { syncStatus: 'none', monitorId: null },
      };
      const getCredentials = vi.fn(async (_id: number, proto?: string) => (
        proto === 'snmpv2c' ? { protocol: 'snmpv2c' as const, username: '', community: 'readonly' } : null
      ));
      const syncNetworkDeviceCreate = vi.fn().mockResolvedValue({ synced: true, syncStatus: 'synced' as const, monitorId: 920 });
      const syncNetworkDeviceUpdate = vi.fn().mockResolvedValue({ synced: false, syncStatus: 'none' as const });
      const mutations = createInventoryMutations({
        networkDeviceDatabaseService: {
          createDevice: vi.fn(),
          updateDevice: vi.fn().mockResolvedValue({ success: true }),
          getDeviceById: vi.fn(async () => ({ ...deviceRow }) as any),
          getCredentials,
        },
        managedInventoryService: {
          assertMonitorHostAllowed: vi.fn().mockResolvedValue(undefined),
          syncNetworkDeviceCreate,
          syncNetworkDeviceUpdate,
        },
      });

      // 1. Pure name/site edit (with unchanged host/vendor/snmpPort from UI) -> does NOT trigger create
      await mutations.updateNetworkDevice({
        id: 81,
        body: { name: 'sw-renamed', site: 'dc-b', host: '192.0.2.81', vendor: 'cisco', snmpPort: 161 },
      });
      expect(syncNetworkDeviceCreate).not.toHaveBeenCalled();
      expect(syncNetworkDeviceUpdate).toHaveBeenCalledTimes(1);

      // 2. Updating vendor (cisco -> huawei) with usable saved SNMPv2c -> triggers syncNetworkDeviceCreate
      const vendorRes = await mutations.updateNetworkDevice({
        id: 81,
        body: { vendor: 'huawei' },
      });
      expect(vendorRes).toEqual({
        success: true,
        hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 920 },
      });
      expect(syncNetworkDeviceCreate).toHaveBeenCalledTimes(1);

      // 3. Updating monitor override when no usable SNMP credentials exist -> stays on syncNetworkDeviceUpdate
      getCredentials.mockResolvedValue(null);
      await mutations.updateNetworkDevice({
        id: 81,
        body: { hertzbeat_collection_interval: 120 },
      });
      expect(syncNetworkDeviceCreate).toHaveBeenCalledTimes(1);
      expect(syncNetworkDeviceUpdate).toHaveBeenCalledTimes(2);

      // 4. Bound device updating monitor port -> calls syncNetworkDeviceUpdate, NEVER syncNetworkDeviceCreate
      deviceRow = { ...deviceRow, vendor: 'huawei', hertzbeat: { syncStatus: 'synced', monitorId: 920 } };
      getCredentials.mockResolvedValue({ protocol: 'snmpv2c' as const, username: '', community: 'readonly' });
      syncNetworkDeviceUpdate.mockResolvedValueOnce({ synced: true, syncStatus: 'synced' as const, monitorId: 920 });
      const boundRes = await mutations.updateNetworkDevice({
        id: 81,
        body: { hertzbeat_monitor_port: 1161 },
      });
      expect(boundRes).toEqual({
        success: true,
        hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 920 },
      });
      expect(syncNetworkDeviceCreate).toHaveBeenCalledTimes(1);
      expect(syncNetworkDeviceUpdate).toHaveBeenCalledTimes(3);
    });
  });
});
