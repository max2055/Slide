/**
 * Shared inventory write-mutation orchestration for databases, servers, and
 * network devices.
 *
 * Used by both HTTP routes (`server.ts`, `network-device-routes.ts`) and
 * Agent CRUD tools so validation, target policy, `credential_ref` transactional
 * consumption, connection cache invalidation, and HertzBeat create/update sync
 * semantics stay in a single source of truth.
 */

import type mysql from 'mysql2/promise';
import { databaseService } from '../../database-service.js';
import { dbConnection } from '../../db-connection.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import { networkDeviceDatabaseService } from '../../network-devices/network-device-database-service.js';
import { credentialReferenceService } from '../../security/credential-reference-service.js';
import { authorizeDatabaseTarget } from '../../security/database-target-policy.js';
import { recordSshTrustRequest } from '../../security/ssh-trust-audit.js';
import {
  revokeServerSshSessions,
  serverDatabaseService,
  type ServerSshSessionTarget,
} from '../../server-database-service.js';
import { DATABASE_PASSWORD_TOO_LONG, isDatabasePasswordWithinLimit } from './app-profiles.js';
import { isDatabaseIdentityChanged } from './database-identity.js';
import { databaseMonitoringOnly, isManagedMysqlEndpoint } from './database-snapshots.js';
import {
  extractMonitorOverrides,
  InventoryActionError,
  managedInventoryService,
  type MonitorOverrideInput,
  type SyncOutcome,
} from './inventory-service.js';

export interface CredentialRefBinding {
  ref: string;
  ownerId: number;
  toolName: string;
}

export type CredentialTransactionOutcome = 'committed' | 'invalid' | 'rolled_back' | 'unknown';

export interface CreateDatabaseMutationInput {
  body: Record<string, unknown>;
  credentialRef?: CredentialRefBinding;
  /** When set, grants `instance_permissions(..., 'admin')` atomically in the same transaction. */
  autoGrantAdminUserId?: number;
  createdBy?: number;
}

export interface CreateDatabaseMutationResult {
  success: boolean;
  instanceId?: number;
  existingInstanceId?: number;
  hertzbeat?: SyncOutcome;
  statusCode?: number;
  error?: string;
  credentialOutcome?: CredentialTransactionOutcome;
}

export interface UpdateDatabaseMutationInput {
  id: number;
  body: Record<string, unknown>;
  credentialRef?: CredentialRefBinding;
}

export interface UpdateDatabaseMutationResult {
  success: boolean;
  hertzbeat?: SyncOutcome;
  statusCode?: number;
  error?: string;
  credentialOutcome?: CredentialTransactionOutcome;
  /** Whether the underlying write call had already been submitted before an exception occurred. */
  writeSubmitted?: boolean;
}

export interface CreateServerMutationInput {
  body: Record<string, unknown>;
  allowPendingCredentials?: boolean;
  credentialRef?: CredentialRefBinding;
  actorUserId?: number;
}

export interface CreateServerMutationResult {
  success: boolean;
  serverId?: number;
  existingServerId?: number;
  errorCode?: 'SERVER_EXISTS';
  hertzbeat?: SyncOutcome;
  statusCode?: number;
  error?: string;
  credentialOutcome?: CredentialTransactionOutcome;
}

export interface UpdateServerMutationInput {
  id: number;
  body: Record<string, unknown>;
  credentialRef?: CredentialRefBinding;
  actorUserId?: number;
}

export interface UpdateServerMutationResult {
  success: boolean;
  hertzbeat?: SyncOutcome;
  statusCode?: number;
  error?: string;
  credentialOutcome?: CredentialTransactionOutcome;
  writeSubmitted?: boolean;
}

export interface CreateNetworkDeviceMutationInput {
  body: Record<string, unknown>;
  actorUserId?: number;
}

export interface CreateNetworkDeviceMutationResult {
  success: boolean;
  deviceId?: number;
  errorCode?: 'NETWORK_DEVICE_EXISTS';
  hertzbeat?: SyncOutcome;
  statusCode?: number;
  error?: string;
}

export interface UpdateNetworkDeviceMutationInput {
  id: number;
  body: Record<string, unknown>;
  actorUserId?: number;
}

export interface UpdateNetworkDeviceMutationResult {
  success: boolean;
  hertzbeat?: SyncOutcome;
  statusCode?: number;
  error?: string;
}

export interface InventoryMutationDeps {
  extractMonitorOverrides?: typeof extractMonitorOverrides;
  managedInventoryService?: Pick<
    typeof managedInventoryService,
    'assertMonitorHostAllowed'
  > & Partial<Pick<
    typeof managedInventoryService,
    | 'syncInstanceCreate'
    | 'syncInstanceUpdate'
    | 'syncServerCreate'
    | 'syncServerUpdate'
    | 'syncNetworkDeviceCreate'
    | 'syncNetworkDeviceUpdate'
  >>;
  instanceDatabaseService?: Pick<
    typeof instanceDatabaseService,
    'createInstance' | 'updateInstance'
  > & Partial<Pick<
    typeof instanceDatabaseService,
    'getInstanceById' | 'getPublicConnectionMetadata' | 'getInstancePassword'
  >>;
  serverDatabaseService?: Pick<
    typeof serverDatabaseService,
    'createServer' | 'updateServer'
  > & Partial<Pick<
    typeof serverDatabaseService,
    'getServerById' | 'getDecryptedCredentials'
  >>;
  networkDeviceDatabaseService?: Pick<
    typeof networkDeviceDatabaseService,
    'createDevice' | 'updateDevice'
  > & Partial<Pick<
    typeof networkDeviceDatabaseService,
    'getDeviceById' | 'getCredentials'
  >>;
  databaseService?: Pick<typeof databaseService, 'removeConnection'>;
  credentialReferenceService?: Pick<typeof credentialReferenceService, 'consumeInTransaction'>;
  databaseMonitoringOnly?: typeof databaseMonitoringOnly;
  isManagedMysqlEndpoint?: typeof isManagedMysqlEndpoint;
  authorizeDatabaseTarget?: typeof authorizeDatabaseTarget;
  recordSshTrustRequest?: typeof recordSshTrustRequest;
  revokeServerSshSessions?: typeof revokeServerSshSessions;
  getPool?: () => mysql.Pool | null;
}

const MONITOR_OVERRIDE_ERROR_CODES = new Set([
  'MONITOR_HOST_INVALID',
  'MONITOR_PORT_INVALID',
  'MONITOR_INTERVAL_INVALID',
]);

const HERTZBEAT_SYNC_UNAVAILABLE: SyncOutcome = {
  synced: false,
  syncStatus: 'sync_failed',
  warning: 'HERTZBEAT_SYNC_UNAVAILABLE',
};

const HERTZBEAT_SYNC_NONE: SyncOutcome = {
  synced: false,
  syncStatus: 'none',
};

function isMonitorOverrideError(error: unknown): error is Error {
  return error instanceof Error && MONITOR_OVERRIDE_ERROR_CODES.has(error.message);
}

function isInventoryActionError(error: unknown): error is { status: number; code: string } {
  if (error instanceof InventoryActionError) return true;
  if (!error || typeof error !== 'object') return false;
  const rec = error as Record<string, unknown>;
  return rec.name === 'InventoryActionError' && typeof rec.status === 'number' && typeof rec.code === 'string';
}

function dbTargetConflictStatus(error?: string): number {
  if (error === 'MANAGED_MONITOR_IDENTITY_LOCKED' || error === 'MANAGED_MONITOR_TARGET_CONFLICT') return 409;
  return 400;
}

function resolveMutationError(error: unknown): { statusCode: number; error: string } | null {
  if (isInventoryActionError(error)) {
    return { statusCode: error.status, error: error.code };
  }
  if (isMonitorOverrideError(error)) {
    return { statusCode: 400, error: error.message };
  }
  return null;
}

export function shouldIncludeHertzBeatInHttpReply(
  sync: SyncOutcome | undefined,
  includeRotation = false,
): boolean {
  if (!sync) return false;
  return sync.syncStatus !== 'none'
    || Boolean(sync.warning)
    || (includeRotation && Boolean(sync.bindingKeyRotated));
}

export function createInventoryMutations(customDeps: InventoryMutationDeps = {}) {
  const getExtractOverrides = () => customDeps.extractMonitorOverrides ?? extractMonitorOverrides;
  const getInventory = () => customDeps.managedInventoryService ?? managedInventoryService;
  const getInstances = () => customDeps.instanceDatabaseService ?? instanceDatabaseService;
  const getServers = () => customDeps.serverDatabaseService ?? serverDatabaseService;
  const getNetworkDevices = () => customDeps.networkDeviceDatabaseService ?? networkDeviceDatabaseService;
  const getDbService = () => customDeps.databaseService ?? databaseService;
  const getCredentials = () => customDeps.credentialReferenceService ?? credentialReferenceService;
  const getMonitoringOnly = () => customDeps.databaseMonitoringOnly ?? databaseMonitoringOnly;
  const getManagedMysqlCheck = () => customDeps.isManagedMysqlEndpoint ?? isManagedMysqlEndpoint;
  const getAuthorizeDbTarget = () => customDeps.authorizeDatabaseTarget ?? authorizeDatabaseTarget;
  const getRecordSshTrust = () => customDeps.recordSshTrustRequest ?? recordSshTrustRequest;
  const getRevokeSsh = () => customDeps.revokeServerSshSessions ?? revokeServerSshSessions;
  const getPool = () => (customDeps.getPool ? customDeps.getPool() : dbConnection.getPool());

  async function safeSync(promise: Promise<SyncOutcome> | undefined): Promise<SyncOutcome> {
    if (!promise) return HERTZBEAT_SYNC_NONE;
    try {
      return await promise;
    } catch {
      return HERTZBEAT_SYNC_UNAVAILABLE;
    }
  }

  async function createDatabaseInstance(
    input: CreateDatabaseMutationInput,
  ): Promise<CreateDatabaseMutationResult> {
    let stripped: Record<string, unknown>;
    let overrides: MonitorOverrideInput;
    try {
      ({ stripped, overrides } = getExtractOverrides()(input.body));
    } catch (error) {
      const mapped = resolveMutationError(error);
      if (mapped) return { success: false, ...mapped };
      throw error;
    }

    const dbType = typeof stripped.db_type === 'string' ? stripped.db_type : undefined;
    if (overrides.monitorHost) {
      const port = overrides.monitorPort ?? Number(stripped.port ?? 3306);
      try {
        await getInventory().assertMonitorHostAllowed(
          'instance',
          overrides.monitorHost,
          Number.isInteger(port) && port > 0 ? port : 3306,
          dbType,
        );
      } catch (error) {
        const mapped = resolveMutationError(error);
        if (mapped) return { success: false, ...mapped };
        throw error;
      }
    }

    const instances = getInstances();
    const createPayload: Record<string, unknown> = {
      ...stripped,
      ...(input.createdBy !== undefined && stripped.created_by === undefined
        ? { created_by: input.createdBy }
        : {}),
    };

    const precheckManagedMysql = async (): Promise<CreateDatabaseMutationResult | null> => {
      if (dbType !== 'mysql') return null;
      const host = typeof createPayload.host === 'string' ? createPayload.host : '';
      const port = Number(createPayload.port);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
      const target = await getAuthorizeDbTarget()({ host, port, dbType: 'mysql' });
      if (await getManagedMysqlCheck()(target.address, target.port)) {
        return {
          success: false,
          statusCode: 409,
          error: 'MANAGED_MONITOR_TARGET_CONFLICT',
        };
      }
      return null;
    };

    let instanceId: number;

    if (input.credentialRef) {
      // Explicit managed-MySQL precheck outside transaction: createInstance skips
      // isManagedMysqlEndpoint when given an external transaction executor.
      try {
        const conflict = await precheckManagedMysql();
        if (conflict) return conflict;
      } catch (error) {
        return {
          success: false,
          statusCode: 400,
          error: error instanceof Error ? error.message : 'DATABASE_TARGET_INVALID',
        };
      }

      let rollbackError: string | undefined;
      let rollbackExistingId: number | undefined;
      const outcome = await getCredentials().consumeInTransaction(
        input.credentialRef.ref,
        input.credentialRef.ownerId,
        input.credentialRef.toolName,
        async (executor, password) => {
          if (!password.trim()) {
            rollbackError = 'EMPTY_PASSWORD';
            throw new Error('EMPTY_PASSWORD');
          }
          if (!isDatabasePasswordWithinLimit(password)) {
            rollbackError = DATABASE_PASSWORD_TOO_LONG;
            throw new Error(DATABASE_PASSWORD_TOO_LONG);
          }
          const created = await instances.createInstance(
            { ...createPayload, password } as Parameters<typeof instanceDatabaseService.createInstance>[0],
            executor as Pick<mysql.Pool, 'execute'>,
          );
          if (!created.success || !created.instanceId) {
            rollbackError = created.error || 'CREATE_INSTANCE_FAILED';
            rollbackExistingId = created.instanceId;
            throw new Error(rollbackError);
          }
          if (input.autoGrantAdminUserId) {
            await executor.execute(
              "INSERT IGNORE INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, ?, 'admin')",
              [input.autoGrantAdminUserId, created.instanceId],
            );
          }
          return created.instanceId;
        },
      );

      if (outcome.status !== 'committed') {
        if (outcome.status === 'invalid') {
          return {
            success: false,
            statusCode: 400,
            error: 'INVALID_CREDENTIAL_REF',
            credentialOutcome: 'invalid',
          };
        }
        if (outcome.status === 'unknown') {
          return {
            success: false,
            statusCode: 500,
            error: 'CREATE_OUTCOME_UNKNOWN',
            credentialOutcome: 'unknown',
          };
        }
        return {
          success: false,
          statusCode: dbTargetConflictStatus(rollbackError),
          error: rollbackError ?? 'CREATE_INSTANCE_FAILED',
          existingInstanceId: rollbackExistingId,
          credentialOutcome: 'rolled_back',
        };
      }
      instanceId = outcome.value;
    } else if (input.autoGrantAdminUserId) {
      // Scoped operator without credential_ref: keep instance insert and admin
      // scope grant atomic in one transaction so failures never leave an orphan.
      try {
        const conflict = await precheckManagedMysql();
        if (conflict) return conflict;
      } catch (error) {
        return {
          success: false,
          statusCode: 400,
          error: error instanceof Error ? error.message : 'DATABASE_TARGET_INVALID',
        };
      }
      const pool = getPool();
      if (!pool || typeof pool.getConnection !== 'function') {
        return { success: false, statusCode: 503, error: '数据库未连接' };
      }
      const connection = await pool.getConnection();
      let reusable = false;
      try {
        await connection.beginTransaction();
        const created = await instances.createInstance(
          createPayload as Parameters<typeof instanceDatabaseService.createInstance>[0],
          connection as unknown as Pick<mysql.Pool, 'execute'>,
        );
        if (!created.success || !created.instanceId) {
          await connection.rollback();
          reusable = true;
          return {
            success: false,
            statusCode: dbTargetConflictStatus(created.error),
            error: created.error || 'CREATE_INSTANCE_FAILED',
            existingInstanceId: created.instanceId,
          };
        }
        await connection.execute(
          "INSERT IGNORE INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, ?, 'admin')",
          [input.autoGrantAdminUserId, created.instanceId],
        );
        await connection.commit();
        reusable = true;
        instanceId = created.instanceId;
      } catch (error) {
        if (!reusable) {
          try {
            await connection.rollback();
            reusable = true;
          } catch {
            connection.destroy();
          }
        }
        throw error;
      } finally {
        if (reusable) connection.release();
      }
    } else {
      const created = await instances.createInstance(
        createPayload as Parameters<typeof instanceDatabaseService.createInstance>[0],
      );
      if (!created.success || !created.instanceId) {
        return {
          success: false,
          statusCode: dbTargetConflictStatus(created.error),
          error: created.error,
          existingInstanceId: created.instanceId,
        };
      }
      instanceId = created.instanceId;
    }

    const sync = await safeSync(getInventory().syncInstanceCreate?.(instanceId, overrides));
    return {
      success: true,
      instanceId,
      hertzbeat: sync,
    };
  }

  async function updateDatabaseInstance(
    input: UpdateDatabaseMutationInput,
  ): Promise<UpdateDatabaseMutationResult> {
    let stripped: Record<string, unknown>;
    let overrides: MonitorOverrideInput;
    try {
      ({ stripped, overrides } = getExtractOverrides()(input.body));
    } catch (error) {
      const mapped = resolveMutationError(error);
      if (mapped) return { success: false, ...mapped };
      throw error;
    }

    const instances = getInstances();
    const before = typeof instances.getInstanceById === 'function'
      ? await instances.getInstanceById(input.id)
      : null;
    const priorSyncNone = (!before?.hertzbeat_sync_status || before.hertzbeat_sync_status === 'none')
      && before?.hertzbeat_monitor_id == null;

    const identityFields = ['host', 'port', 'database_name', 'db_type'] as const;
    const identityRequested = identityFields.some((key) => stripped[key] !== undefined);
    if (identityRequested) {
      const monitoringOnly = await getMonitoringOnly()(input.id);
      if (monitoringOnly) {
        const current = typeof instances.getPublicConnectionMetadata === 'function'
          ? await instances.getPublicConnectionMetadata(input.id)
          : before;
        if (!current || isDatabaseIdentityChanged(current, stripped)) {
          return { success: false, statusCode: 409, error: 'MANAGED_MONITOR_IDENTITY_LOCKED' };
        }
      } else if (before && !priorSyncNone && isDatabaseIdentityChanged(before, stripped)) {
        return { success: false, statusCode: 409, error: 'MANAGED_MONITOR_IDENTITY_LOCKED' };
      }
    }

    if (overrides.monitorHost) {
      const fallbackPort = overrides.monitorPort === null
        ? Number(stripped.port ?? before?.port ?? 3306)
        : Number(stripped.port ?? before?.hertzbeat_monitor_port ?? before?.port ?? 3306);
      const port = overrides.monitorPort ?? fallbackPort;
      try {
        await getInventory().assertMonitorHostAllowed(
          'instance',
          overrides.monitorHost,
          Number.isInteger(port) && port > 0 ? port : 3306,
          typeof stripped.db_type === 'string' ? stripped.db_type : before?.db_type,
        );
      } catch (error) {
        const mapped = resolveMutationError(error);
        if (mapped) return { success: false, ...mapped };
        throw error;
      }
    }

    const hasDataFields = Object.keys(stripped).length > 0;
    const identityActuallyChanged = before ? isDatabaseIdentityChanged(before, stripped) : identityRequested;
    const usernameActuallyChanged = stripped.username !== undefined
      && (!before || String(stripped.username) !== String(before.username ?? ''));
    const credentialsChanged = Boolean(input.credentialRef)
      || (typeof stripped.password === 'string' && stripped.password.trim().length > 0);
    const connectionFieldChanged = credentialsChanged || identityActuallyChanged || usernameActuallyChanged;

    if (input.credentialRef) {
      // If identity fields changed on a MySQL instance, verify managed-MySQL
      // lock outside the transaction (updateInstance skips isManagedMysqlEndpoint
      // when invoked with an external transaction executor).
      if (identityRequested && before?.db_type === 'mysql') {
        if (identityActuallyChanged && await getManagedMysqlCheck()(before.host, Number(before.port))) {
          return { success: false, statusCode: 409, error: 'MANAGED_MONITOR_IDENTITY_LOCKED' };
        }
      }

      let rollbackError: string | undefined;
      const outcome = await getCredentials().consumeInTransaction(
        input.credentialRef.ref,
        input.credentialRef.ownerId,
        input.credentialRef.toolName,
        async (executor, password) => {
          if (!password.trim()) {
            rollbackError = 'EMPTY_PASSWORD';
            throw new Error('EMPTY_PASSWORD');
          }
          if (!isDatabasePasswordWithinLimit(password)) {
            rollbackError = DATABASE_PASSWORD_TOO_LONG;
            throw new Error(DATABASE_PASSWORD_TOO_LONG);
          }
          const updated = await instances.updateInstance(
            input.id,
            { ...stripped, password } as Parameters<typeof instanceDatabaseService.updateInstance>[1],
            executor as Pick<mysql.Pool, 'execute'>,
          );
          if (!updated.success) {
            rollbackError = updated.error || 'UPDATE_FAILED';
            throw new Error(rollbackError);
          }
          return true;
        },
      );

      if (outcome.status !== 'committed') {
        if (outcome.status === 'invalid') {
          return {
            success: false,
            statusCode: 400,
            error: 'INVALID_CREDENTIAL_REF',
            credentialOutcome: 'invalid',
          };
        }
        if (outcome.status === 'unknown') {
          return {
            success: false,
            statusCode: 500,
            error: 'UPDATE_OUTCOME_UNKNOWN',
            credentialOutcome: 'unknown',
          };
        }
        return {
          success: false,
          statusCode: dbTargetConflictStatus(rollbackError),
          error: rollbackError ?? 'UPDATE_FAILED',
          credentialOutcome: 'rolled_back',
        };
      }
    } else if (hasDataFields) {
      let updated: { success: boolean; error?: string };
      try {
        updated = await instances.updateInstance(
          input.id,
          stripped as Parameters<typeof instanceDatabaseService.updateInstance>[1],
        );
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
          writeSubmitted: true,
        });
      }
      if (!updated.success) {
        return {
          success: false,
          statusCode: dbTargetConflictStatus(updated.error),
          error: updated.error,
          writeSubmitted: true,
        };
      }
    } else {
      if (typeof instances.getInstanceById === 'function'
        && (!before || (before.lifecycle_state && before.lifecycle_state !== 'available'))) {
        return { success: false, statusCode: 400, error: '实例不存在' };
      }
    }

    if (connectionFieldChanged) {
      await getDbService().removeConnection(input.id).catch(() => undefined);
    }

    const monitorRelevantChanged = credentialsChanged
      || overrides.hostOrPortChanged
      || identityActuallyChanged
      || usernameActuallyChanged;

    const priorSyncNonePrerequisiteChanged = monitorRelevantChanged || overrides.hasOverrideChange;

    const inventory = getInventory();
    let shouldCreateMonitor = false;
    if (priorSyncNone && typeof inventory.syncInstanceCreate === 'function') {
      if (credentialsChanged) {
        shouldCreateMonitor = true;
      } else if (before && priorSyncNonePrerequisiteChanged) {
        const effectiveUsername = typeof stripped.username === 'string'
          ? stripped.username.trim()
          : String(before.username ?? '').trim();
        if (effectiveUsername && typeof instances.getInstancePassword === 'function') {
          const savedPassword = await instances.getInstancePassword(input.id).catch(() => null);
          shouldCreateMonitor = typeof savedPassword === 'string' && savedPassword.trim().length > 0;
        }
      }
    }

    const sync = shouldCreateMonitor && typeof inventory.syncInstanceCreate === 'function'
      ? await safeSync(inventory.syncInstanceCreate(input.id, overrides))
      : await safeSync(inventory.syncInstanceUpdate?.(input.id, {
        overrides,
        credentialsChanged,
        monitorRelevantChanged,
      }));

    return {
      success: true,
      hertzbeat: sync,
    };
  }

  async function createServer(
    input: CreateServerMutationInput,
  ): Promise<CreateServerMutationResult> {
    let stripped: Record<string, unknown>;
    let overrides: MonitorOverrideInput;
    try {
      ({ stripped, overrides } = getExtractOverrides()(input.body));
    } catch (error) {
      const mapped = resolveMutationError(error);
      if (mapped) return { success: false, ...mapped };
      throw error;
    }

    if (overrides.monitorHost) {
      const port = overrides.monitorPort ?? Number(stripped.port ?? 22);
      try {
        await getInventory().assertMonitorHostAllowed(
          'server',
          overrides.monitorHost,
          Number.isInteger(port) && port > 0 ? port : 22,
        );
      } catch (error) {
        const mapped = resolveMutationError(error);
        if (mapped) return { success: false, ...mapped };
        throw error;
      }
    }

    if (stripped.credential_type === 'key') {
      await getRecordSshTrust()(
        Number(input.actorUserId),
        'server',
        String(stripped.host),
        stripped.ssh_trust_mode as string | undefined,
      );
    }

    const servers = getServers();
    let serverId: number;

    if (input.credentialRef) {
      let rollbackError: string | undefined;
      let rollbackCode: 'SERVER_EXISTS' | undefined;
      let rollbackExistingId: number | undefined;
      const outcome = await getCredentials().consumeInTransaction(
        input.credentialRef.ref,
        input.credentialRef.ownerId,
        input.credentialRef.toolName,
        async (executor, secret) => {
          if (!secret.trim()) {
            rollbackError = 'EMPTY_CREDENTIAL';
            throw new Error('EMPTY_CREDENTIAL');
          }
          const created = await servers.createServer(
            { ...stripped, credential_value: secret } as Parameters<typeof serverDatabaseService.createServer>[0],
            { allowPendingCredentials: false, executor },
          );
          if (!created.success || !created.serverId) {
            rollbackError = created.error || 'CREATE_SERVER_FAILED';
            rollbackCode = created.errorCode;
            rollbackExistingId = created.existingServerId;
            throw new Error(rollbackError);
          }
          return created.serverId;
        },
      );

      if (outcome.status !== 'committed') {
        if (outcome.status === 'invalid') {
          return {
            success: false,
            statusCode: 400,
            error: 'INVALID_CREDENTIAL_REF',
            credentialOutcome: 'invalid',
          };
        }
        if (outcome.status === 'unknown') {
          return {
            success: false,
            statusCode: 500,
            error: 'CREATE_OUTCOME_UNKNOWN',
            credentialOutcome: 'unknown',
          };
        }
        return {
          success: false,
          statusCode: rollbackCode === 'SERVER_EXISTS' ? 409 : 400,
          error: rollbackError ?? 'CREATE_SERVER_FAILED',
          errorCode: rollbackCode,
          existingServerId: rollbackExistingId,
          credentialOutcome: 'rolled_back',
        };
      }
      serverId = outcome.value;
    } else {
      const created = input.allowPendingCredentials
        ? await servers.createServer(
          stripped as Parameters<typeof serverDatabaseService.createServer>[0],
          { allowPendingCredentials: true },
        )
        : await servers.createServer(
          stripped as Parameters<typeof serverDatabaseService.createServer>[0],
        );
      if (!created.success || !created.serverId) {
        return {
          success: false,
          statusCode: created.errorCode === 'SERVER_EXISTS' ? 409 : 400,
          error: created.error,
          errorCode: created.errorCode,
          existingServerId: created.existingServerId,
        };
      }
      serverId = created.serverId;
    }

    const sync = await safeSync(getInventory().syncServerCreate?.(serverId, overrides));
    return {
      success: true,
      serverId,
      hertzbeat: sync,
    };
  }

  async function updateServer(
    input: UpdateServerMutationInput,
  ): Promise<UpdateServerMutationResult> {
    let stripped: Record<string, unknown>;
    let overrides: MonitorOverrideInput;
    try {
      ({ stripped, overrides } = getExtractOverrides()(input.body));
    } catch (error) {
      const mapped = resolveMutationError(error);
      if (mapped) return { success: false, ...mapped };
      throw error;
    }

    const servers = getServers();
    const credentialsChanged = Boolean(input.credentialRef)
      || (typeof stripped.credential_value === 'string' && stripped.credential_value.length > 0);
    const serverMonitorFieldRequested = ['host', 'port', 'os_type', 'credential_type', 'credential_username'].some(
      (key) => Object.prototype.hasOwnProperty.call(stripped, key) && stripped[key] !== undefined,
    );
    const needsBeforeRead = Boolean(
      overrides.hasOverrideChange
      || stripped.ssh_trust_mode === 'insecure'
      || credentialsChanged
      || serverMonitorFieldRequested
      || Object.keys(stripped).length === 0,
    );
    const before = needsBeforeRead && typeof servers.getServerById === 'function'
      ? await servers.getServerById(input.id)
      : null;
    const priorSyncNone = (!before?.hertzbeat_sync_status || before.hertzbeat_sync_status === 'none')
      && before?.hertzbeat_monitor_id == null;

    if (overrides.monitorHost) {
      const fallbackPort = overrides.monitorPort === null
        ? Number(stripped.port ?? before?.port ?? 22)
        : Number(stripped.port ?? before?.hertzbeat_monitor_port ?? before?.port ?? 22);
      const port = overrides.monitorPort ?? fallbackPort;
      try {
        await getInventory().assertMonitorHostAllowed(
          'server',
          overrides.monitorHost,
          Number.isInteger(port) && port > 0 ? port : 22,
        );
      } catch (error) {
        const mapped = resolveMutationError(error);
        if (mapped) return { success: false, ...mapped };
        throw error;
      }
    }

    if (stripped.ssh_trust_mode === 'insecure'
      && (stripped.credential_type ?? before?.credential_type) === 'key') {
      await getRecordSshTrust()(
        Number(input.actorUserId),
        'server',
        String(input.id),
        'insecure',
      );
    }

    const hasDataFields = Object.keys(stripped).length > 0;

    if (input.credentialRef) {
      let rollbackError: string | undefined;
      const outcome = await getCredentials().consumeInTransaction(
        input.credentialRef.ref,
        input.credentialRef.ownerId,
        input.credentialRef.toolName,
        async (executor, secret) => {
          if (!secret.trim()) {
            rollbackError = 'EMPTY_CREDENTIAL';
            throw new Error('EMPTY_CREDENTIAL');
          }
          const updated = await servers.updateServer(
            input.id,
            { ...stripped, credential_value: secret } as Parameters<typeof serverDatabaseService.updateServer>[1],
            { executor },
          );
          if (!updated.success) {
            rollbackError = updated.error || 'UPDATE_SERVER_FAILED';
            throw new Error(rollbackError);
          }
          return { sshTargetToRevoke: updated.sshTargetToRevoke };
        },
      );

      if (outcome.status !== 'committed') {
        if (outcome.status === 'invalid') {
          return {
            success: false,
            statusCode: 400,
            error: 'INVALID_CREDENTIAL_REF',
            credentialOutcome: 'invalid',
          };
        }
        if (outcome.status === 'unknown') {
          return {
            success: false,
            statusCode: 500,
            error: 'UPDATE_OUTCOME_UNKNOWN',
            credentialOutcome: 'unknown',
          };
        }
        return {
          success: false,
          statusCode: rollbackError === 'MANAGED_MONITOR_IDENTITY_LOCKED' ? 409 : 400,
          error: rollbackError ?? 'UPDATE_SERVER_FAILED',
          credentialOutcome: 'rolled_back',
        };
      }
      if (outcome.value.sshTargetToRevoke) {
        try {
          getRevokeSsh()(outcome.value.sshTargetToRevoke as ServerSshSessionTarget);
        } catch {
          // Best-effort post-commit SSH pool revocation must not mask a committed write.
        }
      }
    } else if (hasDataFields) {
      let updated: { success: boolean; error?: string };
      try {
        updated = await servers.updateServer(
          input.id,
          stripped as Parameters<typeof serverDatabaseService.updateServer>[1],
        );
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
          writeSubmitted: true,
        });
      }
      if (!updated.success) {
        return {
          success: false,
          statusCode: updated.error === 'MANAGED_MONITOR_IDENTITY_LOCKED' ? 409 : 400,
          error: updated.error,
          writeSubmitted: true,
        };
      }
    } else {
      if (typeof servers.getServerById === 'function' && !before) {
        return { success: false, statusCode: 400, error: '服务器不存在' };
      }
    }

    const serverHostChanged = stripped.host !== undefined
      && (!before || String(stripped.host).trim() !== String(before.host ?? '').trim());
    const serverPortChanged = stripped.port !== undefined
      && (!before || Number(stripped.port) !== Number(before.port));
    const serverOsChanged = stripped.os_type !== undefined
      && (!before || String(stripped.os_type).trim().toLowerCase() !== String(before.os_type ?? '').trim().toLowerCase());
    const serverCredentialTypeChanged = stripped.credential_type !== undefined
      && (!before || stripped.credential_type !== before.credential_type);
    const serverUsernameChanged = stripped.credential_username !== undefined;
    const serverMonitorFieldChanged = serverHostChanged
      || serverPortChanged
      || serverOsChanged
      || serverCredentialTypeChanged
      || serverUsernameChanged;

    const monitorRelevantChanged = credentialsChanged
      || overrides.hostOrPortChanged
      || serverMonitorFieldChanged;

    const priorSyncNonePrerequisiteChanged = monitorRelevantChanged || overrides.hasOverrideChange;

    const inventory = getInventory();
    let shouldCreateMonitor = false;
    if (priorSyncNone && typeof inventory.syncServerCreate === 'function') {
      if (credentialsChanged) {
        shouldCreateMonitor = true;
      } else if (before && priorSyncNonePrerequisiteChanged) {
        const effectiveCredentialType = typeof stripped.credential_type === 'string'
          ? stripped.credential_type
          : before.credential_type;
        if (effectiveCredentialType === 'password' && typeof servers.getDecryptedCredentials === 'function') {
          const savedCreds = await servers.getDecryptedCredentials(input.id).catch(() => null);
          shouldCreateMonitor = Boolean(savedCreds?.username?.trim() && savedCreds?.password?.trim());
        }
      }
    }

    const sync = shouldCreateMonitor && typeof inventory.syncServerCreate === 'function'
      ? await safeSync(inventory.syncServerCreate(input.id, overrides))
      : await safeSync(inventory.syncServerUpdate?.(input.id, {
        overrides,
        credentialsChanged,
        monitorRelevantChanged,
      }));

    return {
      success: true,
      hertzbeat: sync,
    };
  }

  async function createNetworkDevice(
    input: CreateNetworkDeviceMutationInput,
  ): Promise<CreateNetworkDeviceMutationResult> {
    let stripped: Record<string, unknown>;
    let overrides: MonitorOverrideInput;
    try {
      ({ stripped, overrides } = getExtractOverrides()(input.body));
    } catch (error) {
      const mapped = resolveMutationError(error);
      if (mapped) return { success: false, ...mapped };
      throw error;
    }

    if (overrides.monitorHost) {
      const port = overrides.monitorPort ?? Number(stripped.snmpPort ?? stripped.snmp_port ?? 161);
      try {
        await getInventory().assertMonitorHostAllowed(
          'network-device',
          overrides.monitorHost,
          Number.isInteger(port) && port > 0 ? port : 161,
        );
      } catch (error) {
        const mapped = resolveMutationError(error);
        if (mapped) return { success: false, ...mapped };
        throw error;
      }
    }

    const ssh = stripped.ssh as { credentialType?: unknown; sshTrustMode?: string } | undefined;
    if (ssh?.credentialType === 'key') {
      await getRecordSshTrust()(
        Number(input.actorUserId),
        'network_device',
        String(stripped.host),
        ssh.sshTrustMode,
      );
    }

    const created = await getNetworkDevices().createDevice(stripped);
    if (!created.success || !created.deviceId) {
      return {
        success: false,
        statusCode: created.errorCode === 'NETWORK_DEVICE_EXISTS' || created.error?.includes('已被纳管') ? 409 : 400,
        error: created.error,
        errorCode: created.errorCode,
      };
    }

    const sync = await safeSync(getInventory().syncNetworkDeviceCreate?.(created.deviceId, overrides));
    return {
      success: true,
      deviceId: created.deviceId,
      hertzbeat: sync,
    };
  }

  async function updateNetworkDevice(
    input: UpdateNetworkDeviceMutationInput,
  ): Promise<UpdateNetworkDeviceMutationResult> {
    let stripped: Record<string, unknown>;
    let overrides: MonitorOverrideInput;
    try {
      ({ stripped, overrides } = getExtractOverrides()(input.body));
    } catch (error) {
      const mapped = resolveMutationError(error);
      if (mapped) return { success: false, ...mapped };
      throw error;
    }

    const devices = getNetworkDevices();
    const credentialsChanged = ['version', 'snmpv3', 'snmpv2c', 'snmpv2', 'snmp'].some(
      (key) => Object.prototype.hasOwnProperty.call(stripped, key) && stripped[key] !== undefined,
    );
    const deviceMonitorFieldRequested = ['host', 'snmpPort', 'snmp_port', 'vendor'].some(
      (key) => Object.prototype.hasOwnProperty.call(stripped, key) && stripped[key] !== undefined,
    );
    const needsBeforeRead = Boolean(
      overrides.hasOverrideChange
      || credentialsChanged
      || deviceMonitorFieldRequested
      || Object.keys(stripped).length === 0,
    );
    const before = needsBeforeRead && typeof devices.getDeviceById === 'function'
      ? await devices.getDeviceById(input.id)
      : null;
    const priorSyncNone = (!before?.hertzbeat?.syncStatus || before.hertzbeat.syncStatus === 'none')
      && before?.hertzbeat?.monitorId == null;

    if (overrides.monitorHost) {
      const effectiveFallbackPort = overrides.monitorPort === null
        ? Number(stripped.snmpPort ?? stripped.snmp_port ?? before?.snmp_port ?? 161)
        : Number(stripped.snmpPort ?? stripped.snmp_port ?? before?.hertzbeat?.monitorPort ?? before?.snmp_port ?? 161);
      const port = overrides.monitorPort ?? effectiveFallbackPort;
      try {
        await getInventory().assertMonitorHostAllowed(
          'network-device',
          overrides.monitorHost,
          Number.isInteger(port) && port > 0 ? port : 161,
        );
      } catch (error) {
        const mapped = resolveMutationError(error);
        if (mapped) return { success: false, ...mapped };
        throw error;
      }
    }

    const sshTrust = stripped.sshTrust as { mode?: string } | undefined;
    const ssh = stripped.ssh as { credentialType?: unknown; sshTrustMode?: string } | undefined;
    const trustMode = sshTrust?.mode ?? (ssh?.credentialType === 'key' ? ssh.sshTrustMode : undefined);
    if (trustMode !== undefined) {
      await getRecordSshTrust()(
        Number(input.actorUserId),
        'network_device',
        String(input.id),
        trustMode,
      );
    }

    if (Object.keys(stripped).length > 0) {
      const updated = await devices.updateDevice(input.id, stripped);
      if (!updated.success) {
        const statusCode = updated.error === '网络设备不存在'
          ? 404
          : updated.error === 'MANAGED_MONITOR_IDENTITY_LOCKED' ? 409 : 400;
        return { success: false, statusCode, error: updated.error };
      }
    } else {
      if (typeof devices.getDeviceById === 'function' && !before) {
        return { success: false, statusCode: 404, error: '网络设备不存在' };
      }
    }

    const deviceHostChanged = stripped.host !== undefined
      && (!before || String(stripped.host).trim() !== String(before.host ?? '').trim());
    const rawSnmpPort = stripped.snmpPort ?? stripped.snmp_port;
    const deviceSnmpPortChanged = rawSnmpPort !== undefined
      && (!before || Number(rawSnmpPort) !== Number(before.snmp_port));
    const deviceVendorChanged = stripped.vendor !== undefined
      && (!before || String(stripped.vendor).trim().toLowerCase() !== String(before.vendor ?? '').trim().toLowerCase());
    const deviceMonitorFieldChanged = deviceHostChanged || deviceSnmpPortChanged || deviceVendorChanged;

    const monitorRelevantChanged = credentialsChanged
      || overrides.hostOrPortChanged
      || deviceMonitorFieldChanged;

    const priorSyncNonePrerequisiteChanged = monitorRelevantChanged || overrides.hasOverrideChange;

    const inventory = getInventory();
    let shouldCreateMonitor = false;
    if (priorSyncNone && typeof inventory.syncNetworkDeviceCreate === 'function') {
      if (credentialsChanged) {
        shouldCreateMonitor = true;
      } else if (before && priorSyncNonePrerequisiteChanged && typeof devices.getCredentials === 'function') {
        const v3 = await devices.getCredentials(input.id, 'snmpv3').catch(() => null);
        if (v3) {
          shouldCreateMonitor = true;
        } else {
          const v2 = await devices.getCredentials(input.id, 'snmpv2c').catch(() => null);
          shouldCreateMonitor = Boolean(v2 && v2.protocol === 'snmpv2c' && v2.community?.trim());
        }
      }
    }

    const sync = shouldCreateMonitor && typeof inventory.syncNetworkDeviceCreate === 'function'
      ? await safeSync(inventory.syncNetworkDeviceCreate(input.id, overrides))
      : await safeSync(inventory.syncNetworkDeviceUpdate?.(input.id, {
        overrides,
        credentialsChanged,
        monitorRelevantChanged,
      }));

    return {
      success: true,
      hertzbeat: sync,
    };
  }

  return {
    createDatabaseInstance,
    updateDatabaseInstance,
    createServer,
    updateServer,
    createNetworkDevice,
    updateNetworkDevice,
  };
}

export const inventoryMutations = createInventoryMutations();
