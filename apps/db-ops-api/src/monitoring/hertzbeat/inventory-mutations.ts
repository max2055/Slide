/**
 * Shared inventory write-mutation orchestration for databases, servers, and
 * network devices (reused by HTTP routes and Agent CRUD tools).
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
import type { HertzBeatResourceKind } from './bindings.js';

export interface CredentialRefBinding {
  ref: string;
  ownerId: number;
  toolName: string;
}

export type CredentialTransactionOutcome = 'committed' | 'invalid' | 'rolled_back' | 'unknown';

export interface CreateDatabaseMutationInput {
  body: Record<string, unknown>;
  credentialRef?: CredentialRefBinding;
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
  managedInventoryService?: Pick<typeof managedInventoryService, 'assertMonitorHostAllowed'> & Partial<Pick<
    typeof managedInventoryService,
    'syncInstanceCreate' | 'syncInstanceUpdate' | 'syncServerCreate' | 'syncServerUpdate' | 'syncNetworkDeviceCreate' | 'syncNetworkDeviceUpdate'
  >>;
  instanceDatabaseService?: Pick<typeof instanceDatabaseService, 'createInstance' | 'updateInstance'> & Partial<Pick<
    typeof instanceDatabaseService, 'getInstanceById' | 'getPublicConnectionMetadata' | 'getInstancePassword'
  >>;
  serverDatabaseService?: Pick<typeof serverDatabaseService, 'createServer' | 'updateServer'> & Partial<Pick<
    typeof serverDatabaseService, 'getServerById' | 'getDecryptedCredentials'
  >>;
  networkDeviceDatabaseService?: Pick<typeof networkDeviceDatabaseService, 'createDevice' | 'updateDevice'> & Partial<Pick<
    typeof networkDeviceDatabaseService, 'getDeviceById' | 'getCredentials'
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

const MONITOR_OVERRIDE_ERROR_CODES = new Set(['MONITOR_HOST_INVALID', 'MONITOR_PORT_INVALID', 'MONITOR_INTERVAL_INVALID']);
const HERTZBEAT_SYNC_UNAVAILABLE: SyncOutcome = { synced: false, syncStatus: 'sync_failed', warning: 'HERTZBEAT_SYNC_UNAVAILABLE' };
const HERTZBEAT_SYNC_NONE: SyncOutcome = { synced: false, syncStatus: 'none' };

function resolveMutationError(error: unknown): { statusCode: number; error: string } | null {
  if (error instanceof InventoryActionError) return { statusCode: error.status, error: error.code };
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    if (rec.name === 'InventoryActionError' && typeof rec.status === 'number' && typeof rec.code === 'string') {
      return { statusCode: rec.status, error: rec.code };
    }
  }
  if (error instanceof Error && MONITOR_OVERRIDE_ERROR_CODES.has(error.message)) {
    return { statusCode: 400, error: error.message };
  }
  return null;
}

function dbTargetConflictStatus(error?: string): number {
  return error === 'MANAGED_MONITOR_IDENTITY_LOCKED' || error === 'MANAGED_MONITOR_TARGET_CONFLICT' ? 409 : 400;
}

export function shouldIncludeHertzBeatInHttpReply(sync: SyncOutcome | undefined, includeRotation = false): boolean {
  return Boolean(sync && (sync.syncStatus !== 'none' || sync.warning || (includeRotation && sync.bindingKeyRotated)));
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
    try { return await promise; } catch { return HERTZBEAT_SYNC_UNAVAILABLE; }
  }

  function extractOverridesSafe(
    body: Record<string, unknown>,
  ): { stripped?: Record<string, unknown>; overrides?: MonitorOverrideInput; failure?: { success: false; statusCode: number; error: string } } {
    try {
      const { stripped, overrides } = getExtractOverrides()(body);
      return { stripped, overrides };
    } catch (error) {
      const mapped = resolveMutationError(error);
      if (mapped) return { failure: { success: false, ...mapped } };
      throw error;
    }
  }

  async function checkMonitorHost(
    kind: HertzBeatResourceKind,
    overrides: MonitorOverrideInput,
    fallbackPort: number,
    defaultPort: number,
    dbType?: string,
  ): Promise<{ success: false; statusCode: number; error: string } | null> {
    if (!overrides.monitorHost) return null;
    const port = overrides.monitorPort ?? fallbackPort;
    try {
      await getInventory().assertMonitorHostAllowed(kind, overrides.monitorHost, Number.isInteger(port) && port > 0 ? port : defaultPort, dbType);
      return null;
    } catch (error) {
      const mapped = resolveMutationError(error);
      if (mapped) return { success: false, ...mapped };
      throw error;
    }
  }

  function mapCredentialRefFailure<Extra extends Record<string, unknown> = Record<string, never>>(
    status: Exclude<CredentialTransactionOutcome, 'committed'>,
    opts: {
      unknownError: string;
      rollbackStatusCode: number;
      rollbackError: string;
      rollbackExtra?: Extra;
    },
  ): { success: false; statusCode: number; error: string; credentialOutcome: CredentialTransactionOutcome } & Partial<Extra> {
    if (status === 'invalid') return { success: false, statusCode: 400, error: 'INVALID_CREDENTIAL_REF', credentialOutcome: 'invalid' } as any;
    if (status === 'unknown') return { success: false, statusCode: 500, error: opts.unknownError, credentialOutcome: 'unknown' } as any;
    return {
      success: false,
      statusCode: opts.rollbackStatusCode,
      error: opts.rollbackError,
      credentialOutcome: 'rolled_back',
      ...(opts.rollbackExtra ?? {}),
    } as any;
  }

  async function createDatabaseInstance(input: CreateDatabaseMutationInput): Promise<CreateDatabaseMutationResult> {
    const parsed = extractOverridesSafe(input.body);
    if (parsed.failure) return parsed.failure;
    const { stripped, overrides } = parsed;

    const dbType = typeof stripped.db_type === 'string' ? stripped.db_type : undefined;
    const hostErr = await checkMonitorHost('instance', overrides, Number(stripped.port ?? 3306), 3306, dbType);
    if (hostErr) return hostErr;

    const instances = getInstances();
    const createPayload: Record<string, unknown> = {
      ...stripped,
      ...(input.createdBy !== undefined && stripped.created_by === undefined ? { created_by: input.createdBy } : {}),
    };

    const precheckManagedMysql = async (): Promise<CreateDatabaseMutationResult | null> => {
      if (dbType !== 'mysql') return null;
      const host = typeof createPayload.host === 'string' ? createPayload.host : '';
      const port = Number(createPayload.port);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
      try {
        const target = await getAuthorizeDbTarget()({ host, port, dbType: 'mysql' });
        if (await getManagedMysqlCheck()(target.address, target.port)) {
          return { success: false, statusCode: 409, error: 'MANAGED_MONITOR_TARGET_CONFLICT' };
        }
        return null;
      } catch (error) {
        return { success: false, statusCode: 400, error: error instanceof Error ? error.message : 'DATABASE_TARGET_INVALID' };
      }
    };

    let instanceId: number;
    if (input.credentialRef) {
      const conflict = await precheckManagedMysql();
      if (conflict) return conflict;
      let rollbackError: string | undefined;
      let rollbackExistingId: number | undefined;
      const outcome = await getCredentials().consumeInTransaction(
        input.credentialRef.ref, input.credentialRef.ownerId, input.credentialRef.toolName,
        async (executor, password) => {
          if (!password.trim()) { rollbackError = 'EMPTY_PASSWORD'; throw new Error('EMPTY_PASSWORD'); }
          if (!isDatabasePasswordWithinLimit(password)) { rollbackError = DATABASE_PASSWORD_TOO_LONG; throw new Error(DATABASE_PASSWORD_TOO_LONG); }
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
        return mapCredentialRefFailure(outcome.status, {
          unknownError: 'CREATE_OUTCOME_UNKNOWN',
          rollbackStatusCode: dbTargetConflictStatus(rollbackError),
          rollbackError: rollbackError ?? 'CREATE_INSTANCE_FAILED',
          rollbackExtra: { existingInstanceId: rollbackExistingId },
        });
      }
      instanceId = outcome.value;
    } else if (input.autoGrantAdminUserId) {
      const conflict = await precheckManagedMysql();
      if (conflict) return conflict;
      const pool = getPool();
      if (!pool || typeof pool.getConnection !== 'function') return { success: false, statusCode: 503, error: '数据库未连接' };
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
          return { success: false, statusCode: dbTargetConflictStatus(created.error), error: created.error || 'CREATE_INSTANCE_FAILED', existingInstanceId: created.instanceId };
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
          try { await connection.rollback(); reusable = true; } catch { connection.destroy(); }
        }
        throw error;
      } finally {
        if (reusable) connection.release();
      }
    } else {
      const created = await instances.createInstance(createPayload as Parameters<typeof instanceDatabaseService.createInstance>[0]);
      if (!created.success || !created.instanceId) {
        return { success: false, statusCode: dbTargetConflictStatus(created.error), error: created.error, existingInstanceId: created.instanceId };
      }
      instanceId = created.instanceId;
    }

    const sync = await safeSync(getInventory().syncInstanceCreate?.(instanceId, overrides));
    return { success: true, instanceId, hertzbeat: sync };
  }

  async function updateDatabaseInstance(input: UpdateDatabaseMutationInput): Promise<UpdateDatabaseMutationResult> {
    const parsed = extractOverridesSafe(input.body);
    if (parsed.failure) return parsed.failure;
    const { stripped, overrides } = parsed;

    const instances = getInstances();
    const before = typeof instances.getInstanceById === 'function' ? await instances.getInstanceById(input.id) : null;
    const priorSyncNone = (!before?.hertzbeat_sync_status || before.hertzbeat_sync_status === 'none') && before?.hertzbeat_monitor_id == null;

    const identityRequested = (['host', 'port', 'database_name', 'db_type'] as const).some((k) => stripped[k] !== undefined);
    if (identityRequested) {
      if (await getMonitoringOnly()(input.id)) {
        const current = typeof instances.getPublicConnectionMetadata === 'function' ? await instances.getPublicConnectionMetadata(input.id) : before;
        if (!current || isDatabaseIdentityChanged(current, stripped)) return { success: false, statusCode: 409, error: 'MANAGED_MONITOR_IDENTITY_LOCKED' };
      } else if (before && !priorSyncNone && isDatabaseIdentityChanged(before, stripped)) {
        return { success: false, statusCode: 409, error: 'MANAGED_MONITOR_IDENTITY_LOCKED' };
      }
    }

    const fallbackPort = overrides.monitorPort === null
      ? Number(stripped.port ?? before?.port ?? 3306)
      : Number(stripped.port ?? before?.hertzbeat_monitor_port ?? before?.port ?? 3306);
    const hostErr = await checkMonitorHost('instance', overrides, fallbackPort, 3306, typeof stripped.db_type === 'string' ? stripped.db_type : before?.db_type);
    if (hostErr) return hostErr;

    const identityActuallyChanged = before ? isDatabaseIdentityChanged(before, stripped) : identityRequested;
    const usernameActuallyChanged = stripped.username !== undefined && (!before || String(stripped.username) !== String(before.username ?? ''));
    const credentialsChanged = Boolean(input.credentialRef) || (typeof stripped.password === 'string' && stripped.password.trim().length > 0);
    const connectionFieldChanged = credentialsChanged || identityActuallyChanged || usernameActuallyChanged;

    if (input.credentialRef) {
      if (identityRequested && before?.db_type === 'mysql' && identityActuallyChanged && await getManagedMysqlCheck()(before.host, Number(before.port))) {
        return { success: false, statusCode: 409, error: 'MANAGED_MONITOR_IDENTITY_LOCKED' };
      }
      let rollbackError: string | undefined;
      const outcome = await getCredentials().consumeInTransaction(
        input.credentialRef.ref, input.credentialRef.ownerId, input.credentialRef.toolName,
        async (executor, password) => {
          if (!password.trim()) { rollbackError = 'EMPTY_PASSWORD'; throw new Error('EMPTY_PASSWORD'); }
          if (!isDatabasePasswordWithinLimit(password)) { rollbackError = DATABASE_PASSWORD_TOO_LONG; throw new Error(DATABASE_PASSWORD_TOO_LONG); }
          const updated = await instances.updateInstance(
            input.id,
            { ...stripped, password } as Parameters<typeof instanceDatabaseService.updateInstance>[1],
            executor as Pick<mysql.Pool, 'execute'>,
          );
          if (!updated.success) { rollbackError = updated.error || 'UPDATE_FAILED'; throw new Error(rollbackError); }
          return true;
        },
      );
      if (outcome.status !== 'committed') {
        return mapCredentialRefFailure(outcome.status, {
          unknownError: 'UPDATE_OUTCOME_UNKNOWN',
          rollbackStatusCode: dbTargetConflictStatus(rollbackError),
          rollbackError: rollbackError ?? 'UPDATE_FAILED',
        });
      }
    } else if (Object.keys(stripped).length > 0) {
      let updated: { success: boolean; error?: string };
      try {
        updated = await instances.updateInstance(input.id, stripped as Parameters<typeof instanceDatabaseService.updateInstance>[1]);
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { writeSubmitted: true });
      }
      if (!updated.success) return { success: false, statusCode: dbTargetConflictStatus(updated.error), error: updated.error, writeSubmitted: true };
    } else if (typeof instances.getInstanceById === 'function' && (!before || (before.lifecycle_state && before.lifecycle_state !== 'available'))) {
      return { success: false, statusCode: 400, error: '实例不存在' };
    }

    if (connectionFieldChanged) await getDbService().removeConnection(input.id).catch(() => undefined);

    const monitorRelevantChanged = credentialsChanged || overrides.hostOrPortChanged || identityActuallyChanged || usernameActuallyChanged;
    const inventory = getInventory();
    let shouldCreateMonitor = false;
    if (priorSyncNone && typeof inventory.syncInstanceCreate === 'function') {
      if (credentialsChanged) {
        shouldCreateMonitor = true;
      } else if (before && (monitorRelevantChanged || overrides.hasOverrideChange)) {
        const effectiveUsername = typeof stripped.username === 'string' ? stripped.username.trim() : String(before.username ?? '').trim();
        if (effectiveUsername && typeof instances.getInstancePassword === 'function') {
          const savedPassword = await instances.getInstancePassword(input.id).catch(() => null);
          shouldCreateMonitor = typeof savedPassword === 'string' && savedPassword.trim().length > 0;
        }
      }
    }

    const sync = shouldCreateMonitor && typeof inventory.syncInstanceCreate === 'function'
      ? await safeSync(inventory.syncInstanceCreate(input.id, overrides))
      : await safeSync(inventory.syncInstanceUpdate?.(input.id, { overrides, credentialsChanged, monitorRelevantChanged }));
    return { success: true, hertzbeat: sync };
  }

  async function createServer(input: CreateServerMutationInput): Promise<CreateServerMutationResult> {
    const parsed = extractOverridesSafe(input.body);
    if (parsed.failure) return parsed.failure;
    const { stripped, overrides } = parsed;

    const hostErr = await checkMonitorHost('server', overrides, Number(stripped.port ?? 22), 22);
    if (hostErr) return hostErr;

    if (stripped.credential_type === 'key') {
      await getRecordSshTrust()(Number(input.actorUserId), 'server', String(stripped.host), stripped.ssh_trust_mode as string | undefined);
    }

    const servers = getServers();
    let serverId: number;
    if (input.credentialRef) {
      let rollbackError: string | undefined;
      let rollbackCode: 'SERVER_EXISTS' | undefined;
      let rollbackExistingId: number | undefined;
      const outcome = await getCredentials().consumeInTransaction(
        input.credentialRef.ref, input.credentialRef.ownerId, input.credentialRef.toolName,
        async (executor, secret) => {
          if (!secret.trim()) { rollbackError = 'EMPTY_CREDENTIAL'; throw new Error('EMPTY_CREDENTIAL'); }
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
        return mapCredentialRefFailure(outcome.status, {
          unknownError: 'CREATE_OUTCOME_UNKNOWN',
          rollbackStatusCode: rollbackCode === 'SERVER_EXISTS' ? 409 : 400,
          rollbackError: rollbackError ?? 'CREATE_SERVER_FAILED',
          rollbackExtra: { errorCode: rollbackCode, existingServerId: rollbackExistingId },
        });
      }
      serverId = outcome.value;
    } else {
      const created = input.allowPendingCredentials
        ? await servers.createServer(stripped as Parameters<typeof serverDatabaseService.createServer>[0], { allowPendingCredentials: true })
        : await servers.createServer(stripped as Parameters<typeof serverDatabaseService.createServer>[0]);
      if (!created.success || !created.serverId) {
        return { success: false, statusCode: created.errorCode === 'SERVER_EXISTS' ? 409 : 400, error: created.error, errorCode: created.errorCode, existingServerId: created.existingServerId };
      }
      serverId = created.serverId;
    }

    const sync = await safeSync(getInventory().syncServerCreate?.(serverId, overrides));
    return { success: true, serverId, hertzbeat: sync };
  }

  async function updateServer(input: UpdateServerMutationInput): Promise<UpdateServerMutationResult> {
    const parsed = extractOverridesSafe(input.body);
    if (parsed.failure) return parsed.failure;
    const { stripped, overrides } = parsed;

    const servers = getServers();
    const credentialsChanged = Boolean(input.credentialRef) || (typeof stripped.credential_value === 'string' && stripped.credential_value.length > 0);
    const serverMonitorFieldRequested = ['host', 'port', 'os_type', 'credential_type', 'credential_username'].some(
      (key) => Object.prototype.hasOwnProperty.call(stripped, key) && stripped[key] !== undefined,
    );
    const needsBeforeRead = Boolean(overrides.hasOverrideChange || stripped.ssh_trust_mode === 'insecure' || credentialsChanged || serverMonitorFieldRequested || Object.keys(stripped).length === 0);
    const before = needsBeforeRead && typeof servers.getServerById === 'function' ? await servers.getServerById(input.id) : null;
    const priorSyncNone = (!before?.hertzbeat_sync_status || before.hertzbeat_sync_status === 'none') && before?.hertzbeat_monitor_id == null;

    const fallbackPort = overrides.monitorPort === null
      ? Number(stripped.port ?? before?.port ?? 22)
      : Number(stripped.port ?? before?.hertzbeat_monitor_port ?? before?.port ?? 22);
    const hostErr = await checkMonitorHost('server', overrides, fallbackPort, 22);
    if (hostErr) return hostErr;

    if (stripped.ssh_trust_mode === 'insecure' && (stripped.credential_type ?? before?.credential_type) === 'key') {
      await getRecordSshTrust()(Number(input.actorUserId), 'server', String(input.id), 'insecure');
    }

    if (input.credentialRef) {
      let rollbackError: string | undefined;
      const outcome = await getCredentials().consumeInTransaction(
        input.credentialRef.ref, input.credentialRef.ownerId, input.credentialRef.toolName,
        async (executor, secret) => {
          if (!secret.trim()) { rollbackError = 'EMPTY_CREDENTIAL'; throw new Error('EMPTY_CREDENTIAL'); }
          const updated = await servers.updateServer(
            input.id,
            { ...stripped, credential_value: secret } as Parameters<typeof serverDatabaseService.updateServer>[1],
            { executor },
          );
          if (!updated.success) { rollbackError = updated.error || 'UPDATE_SERVER_FAILED'; throw new Error(rollbackError); }
          return { sshTargetToRevoke: updated.sshTargetToRevoke };
        },
      );
      if (outcome.status !== 'committed') {
        return mapCredentialRefFailure(outcome.status, {
          unknownError: 'UPDATE_OUTCOME_UNKNOWN',
          rollbackStatusCode: rollbackError === 'MANAGED_MONITOR_IDENTITY_LOCKED' ? 409 : 400,
          rollbackError: rollbackError ?? 'UPDATE_SERVER_FAILED',
        });
      }
      if (outcome.value.sshTargetToRevoke) {
        try { getRevokeSsh()(outcome.value.sshTargetToRevoke as ServerSshSessionTarget); } catch { /* best-effort */ }
      }
    } else if (Object.keys(stripped).length > 0) {
      let updated: { success: boolean; error?: string };
      try {
        updated = await servers.updateServer(input.id, stripped as Parameters<typeof serverDatabaseService.updateServer>[1]);
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { writeSubmitted: true });
      }
      if (!updated.success) {
        return { success: false, statusCode: updated.error === 'MANAGED_MONITOR_IDENTITY_LOCKED' ? 409 : 400, error: updated.error, writeSubmitted: true };
      }
    } else if (typeof servers.getServerById === 'function' && !before) {
      return { success: false, statusCode: 400, error: '服务器不存在' };
    }

    const serverMonitorFieldChanged =
      (stripped.host !== undefined && (!before || String(stripped.host).trim() !== String(before.host ?? '').trim()))
      || (stripped.port !== undefined && (!before || Number(stripped.port) !== Number(before.port)))
      || (stripped.os_type !== undefined && (!before || String(stripped.os_type).trim().toLowerCase() !== String(before.os_type ?? '').trim().toLowerCase()))
      || (stripped.credential_type !== undefined && (!before || stripped.credential_type !== before.credential_type))
      || stripped.credential_username !== undefined;
    const monitorRelevantChanged = credentialsChanged || overrides.hostOrPortChanged || serverMonitorFieldChanged;

    const inventory = getInventory();
    let shouldCreateMonitor = false;
    if (priorSyncNone && typeof inventory.syncServerCreate === 'function') {
      if (credentialsChanged) {
        shouldCreateMonitor = true;
      } else if (before && (monitorRelevantChanged || overrides.hasOverrideChange)) {
        const effectiveType = typeof stripped.credential_type === 'string' ? stripped.credential_type : before.credential_type;
        if (effectiveType === 'password' && typeof servers.getDecryptedCredentials === 'function') {
          const savedCreds = await servers.getDecryptedCredentials(input.id).catch(() => null);
          shouldCreateMonitor = Boolean(savedCreds?.username?.trim() && savedCreds?.password?.trim());
        }
      }
    }

    const sync = shouldCreateMonitor && typeof inventory.syncServerCreate === 'function'
      ? await safeSync(inventory.syncServerCreate(input.id, overrides))
      : await safeSync(inventory.syncServerUpdate?.(input.id, { overrides, credentialsChanged, monitorRelevantChanged }));
    return { success: true, hertzbeat: sync };
  }

  async function createNetworkDevice(input: CreateNetworkDeviceMutationInput): Promise<CreateNetworkDeviceMutationResult> {
    const parsed = extractOverridesSafe(input.body);
    if (parsed.failure) return parsed.failure;
    const { stripped, overrides } = parsed;

    const hostErr = await checkMonitorHost('network-device', overrides, Number(stripped.snmpPort ?? stripped.snmp_port ?? 161), 161);
    if (hostErr) return hostErr;

    const ssh = stripped.ssh as { credentialType?: unknown; sshTrustMode?: string } | undefined;
    if (ssh?.credentialType === 'key') {
      await getRecordSshTrust()(Number(input.actorUserId), 'network_device', String(stripped.host), ssh.sshTrustMode);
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
    return { success: true, deviceId: created.deviceId, hertzbeat: sync };
  }

  async function updateNetworkDevice(input: UpdateNetworkDeviceMutationInput): Promise<UpdateNetworkDeviceMutationResult> {
    const parsed = extractOverridesSafe(input.body);
    if (parsed.failure) return parsed.failure;
    const { stripped, overrides } = parsed;

    const devices = getNetworkDevices();
    const credentialsChanged = ['version', 'snmpv3', 'snmpv2c', 'snmpv2', 'snmp'].some(
      (key) => Object.prototype.hasOwnProperty.call(stripped, key) && stripped[key] !== undefined,
    );
    const deviceMonitorFieldRequested = ['host', 'snmpPort', 'snmp_port', 'vendor'].some(
      (key) => Object.prototype.hasOwnProperty.call(stripped, key) && stripped[key] !== undefined,
    );
    const needsBeforeRead = Boolean(overrides.hasOverrideChange || credentialsChanged || deviceMonitorFieldRequested || Object.keys(stripped).length === 0);
    const before = needsBeforeRead && typeof devices.getDeviceById === 'function' ? await devices.getDeviceById(input.id) : null;
    const priorSyncNone = (!before?.hertzbeat?.syncStatus || before.hertzbeat.syncStatus === 'none') && before?.hertzbeat?.monitorId == null;

    const fallbackPort = overrides.monitorPort === null
      ? Number(stripped.snmpPort ?? stripped.snmp_port ?? before?.snmp_port ?? 161)
      : Number(stripped.snmpPort ?? stripped.snmp_port ?? before?.hertzbeat?.monitorPort ?? before?.snmp_port ?? 161);
    const hostErr = await checkMonitorHost('network-device', overrides, fallbackPort, 161);
    if (hostErr) return hostErr;

    const sshTrust = stripped.sshTrust as { mode?: string } | undefined;
    const ssh = stripped.ssh as { credentialType?: unknown; sshTrustMode?: string } | undefined;
    const trustMode = sshTrust?.mode ?? (ssh?.credentialType === 'key' ? ssh.sshTrustMode : undefined);
    if (trustMode !== undefined) {
      await getRecordSshTrust()(Number(input.actorUserId), 'network_device', String(input.id), trustMode);
    }

    if (Object.keys(stripped).length > 0) {
      const updated = await devices.updateDevice(input.id, stripped);
      if (!updated.success) {
        const statusCode = updated.error === '网络设备不存在' ? 404 : updated.error === 'MANAGED_MONITOR_IDENTITY_LOCKED' ? 409 : 400;
        return { success: false, statusCode, error: updated.error };
      }
    } else if (typeof devices.getDeviceById === 'function' && !before) {
      return { success: false, statusCode: 404, error: '网络设备不存在' };
    }

    const rawSnmpPort = stripped.snmpPort ?? stripped.snmp_port;
    const deviceMonitorFieldChanged =
      (stripped.host !== undefined && (!before || String(stripped.host).trim() !== String(before.host ?? '').trim()))
      || (rawSnmpPort !== undefined && (!before || Number(rawSnmpPort) !== Number(before.snmp_port)))
      || (stripped.vendor !== undefined && (!before || String(stripped.vendor).trim().toLowerCase() !== String(before.vendor ?? '').trim().toLowerCase()));
    const monitorRelevantChanged = credentialsChanged || overrides.hostOrPortChanged || deviceMonitorFieldChanged;

    const inventory = getInventory();
    let shouldCreateMonitor = false;
    if (priorSyncNone && typeof inventory.syncNetworkDeviceCreate === 'function') {
      if (credentialsChanged) {
        shouldCreateMonitor = true;
      } else if (before && (monitorRelevantChanged || overrides.hasOverrideChange) && typeof devices.getCredentials === 'function') {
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
      : await safeSync(inventory.syncNetworkDeviceUpdate?.(input.id, { overrides, credentialsChanged, monitorRelevantChanged }));
    return { success: true, hertzbeat: sync };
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
