import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { recordSshTrustRequest } from '../security/ssh-trust-audit.js';
import { canReadIdentity, revalidateIdentityRead } from '../resources/identity-read-access.js';
import { ActorAuthenticationError, actorContextService, type ActorContext } from '../auth/actor-context.js';
import { PolicyError } from '../resources/policy-primitives.js';
import { resourceMetricRead } from '../monitoring/hertzbeat/resource-metric-read.js';
import {
  HERTZBEAT_OVERRIDE_FIELDS,
  InventoryActionError,
  managedInventoryService,
  type SyncOutcome,
} from '../monitoring/hertzbeat/inventory-service.js';
import { inventoryMutations, shouldIncludeHertzBeatInHttpReply } from '../monitoring/hertzbeat/inventory-mutations.js';
import { hasPermission, requirePermission } from '../auth/require-permission.js';
import { strictBody } from '../utils/strict-body.js';
import { publicNetworkDeviceDto } from '../security/public-dto.js';
import { dbConnection } from '../db-connection.js';
import { networkDeviceDatabaseService } from './network-device-database-service.js';
import { NetworkDeviceCollector, networkDeviceCollector } from './network-device-collector.js';
import { ConfigBackupError, configBackupService, verifySshHostKey, type ConfigBackupAuditEvent, type ConfigBackupService } from './config-backup-service.js';
import { HuaweiAdapter } from './huawei-adapter.js';
import { SnmpClient, SnmpClientError } from './snmp-client.js';
import { validateNetworkHost, validatePort, validateSnmpV2Credential, validateSnmpV3Credential, validateSshCredential } from '../resources/network-device-types.js';
import { capabilityService } from '../resources/capability-service.js';
import { canManageResource, canReadResource, resourceService } from '../resources/resource-service.js';
import { authorizeNetworkDeviceTarget } from '../security/network-device-target-policy.js';
import type { ResourceRelationType } from '../resources/types.js';
import { backupScheduleStore, parseBackupSchedule, type BackupScheduleStore } from './config-backup-scheduler.js';

const VALID_HERTZBEAT_SYNC_STATUSES = new Set(['none', 'creating', 'synced', 'remote_missing', 'sync_failed']);
const BASE_DEVICE_FIELDS = [
  'name', 'label', 'host', 'site', 'vendor', 'model', 'osVersion', 'os_version',
  'serialNumber', 'serial_number', 'snmpPort', 'snmp_port', 'sshPort', 'ssh_port',
  'collectionEnabled', 'version', 'snmpv3', 'snmpv2c', 'snmpv2', 'snmp', 'ssh',
  ...HERTZBEAT_OVERRIDE_FIELDS,
];

function parsePositiveId(raw: unknown): number | null {
  const id = typeof raw === 'string' && /^[1-9]\d*$/.test(raw) ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

const safeJson = (value: string): unknown => { try { return JSON.parse(value); } catch { return null; } };
const toIso = (v: unknown): string | null => v instanceof Date ? v.toISOString() : v ? new Date(v as any).toISOString() : null;

function mergeNetworkDeviceHertzBeatReply(
  dto: Record<string, unknown>,
  sync: SyncOutcome | undefined,
  includeRotation: boolean,
): Record<string, unknown> {
  if (!shouldIncludeHertzBeatInHttpReply(sync, includeRotation) || !sync) return dto;
  const existing = dto.hertzbeat && typeof dto.hertzbeat === 'object' && !Array.isArray(dto.hertzbeat)
    ? dto.hertzbeat as Record<string, unknown>
    : undefined;
  const syncStatus = VALID_HERTZBEAT_SYNC_STATUSES.has(sync.syncStatus)
    ? sync.syncStatus
    : typeof existing?.syncStatus === 'string' && VALID_HERTZBEAT_SYNC_STATUSES.has(existing.syncStatus)
      ? existing.syncStatus : 'none';
  const merged: Record<string, unknown> = { ...existing, synced: Boolean(sync.synced), syncStatus };
  if (sync.monitorId === null) merged.monitorId = null;
  else if (typeof sync.monitorId === 'number' && Number.isSafeInteger(sync.monitorId) && sync.monitorId > 0) merged.monitorId = sync.monitorId;
  if (typeof sync.warning === 'string' && sync.warning.trim()) merged.warning = sync.warning.trim();
  if (includeRotation && sync.bindingKeyRotated === true) merged.bindingKeyRotated = true;
  return { ...dto, hertzbeat: merged };
}

function safeNetworkError(error: unknown): { status: number; error: string } {
  const code = error instanceof ConfigBackupError ? error.code : error instanceof SnmpClientError ? error.code : error instanceof Error ? error.message : '';
  if (code === 'NETWORK_DEVICE_NOT_FOUND' || code === 'CONFIG_BACKUP_NOT_FOUND' || code === 'RESOURCE_NOT_FOUND') return { status: 404, error: code };
  if (code === 'RESOURCE_FORBIDDEN') return { status: 403, error: code };
  if (/^(?:SNMP(?:V2C|V3)?_|SSH_|CONFIG_|NETWORK_DEVICE_|RESOURCE_)[A-Z0-9_]*$/.test(code)) return { status: 400, error: code };
  return { status: 500, error: 'NETWORK_DEVICE_OPERATION_FAILED' };
}

const serializeCapability = (row: any) => ({
  key: row.key ?? row.capabilityKey,
  state: row.state,
  evidence: typeof row.evidence === 'string' ? safeJson(row.evidence) : row.evidence ?? null,
  reason: row.reason ?? null,
  checkedAt: toIso(row.checkedAt),
  validUntil: toIso(row.validUntil),
});

function serializeBackup(value: unknown, mode: 'summary' | 'detail' | 'raw' = 'summary'): Record<string, unknown> {
  if (!value || typeof value !== 'object') return {};
  const row = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  const fields: Array<[string, string, (v: unknown) => unknown]> = [
    ['id', 'id', Number],
    ['deviceId', 'device_id', Number],
    ['versionNo', 'version_no', Number],
    ['contentSha256', 'content_sha256', String],
    ['sourceProtocol', 'source_protocol', (v) => v],
    ['collectedAt', 'collected_at', (v) => v instanceof Date ? v.toISOString() : String(v)],
    ['sizeBytes', 'size_bytes', Number],
    ['redactionStatus', 'redaction_status', (v) => v],
  ];
  for (const [camel, snake, coerce] of fields) {
    const val = row[camel] ?? row[snake];
    if (val !== undefined) result[camel] = coerce(val);
  }
  if (mode === 'detail' && typeof row.preview === 'string') result.preview = row.preview;
  if (mode === 'raw' && typeof row.content === 'string') result.content = row.content;
  return result;
}

const serializeRelation = (relation: any) => ({
  ...relation,
  validFrom: relation.validFrom instanceof Date ? relation.validFrom.toISOString() : relation.validFrom,
  validUntil: relation.validUntil instanceof Date ? relation.validUntil.toISOString() : relation.validUntil ?? null,
});

export async function registerNetworkDeviceRoutes(
  fastify: FastifyInstance,
  verifyToken: preHandlerHookHandler,
  dependencies: {
    backupScheduleStore?: Pick<BackupScheduleStore, 'get' | 'save'>;
    collector?: Pick<NetworkDeviceCollector, 'collectDevice'>;
    backupService?: Pick<ConfigBackupService, 'collect' | 'capture' | 'list' | 'get' | 'diff'> & {
      recordAudit?: (event: ConfigBackupAuditEvent) => Promise<void> | void;
    };
    sshProbe?: typeof verifySshHostKey;
    snmpAdapter?: Pick<HuaweiAdapter, 'probe'>;
    authorizeTarget?: typeof authorizeNetworkDeviceTarget;
    mutations?: Pick<typeof inventoryMutations, 'createNetworkDevice' | 'updateNetworkDevice'>;
  } = {},
): Promise<void> {
  const collector = dependencies.collector ?? networkDeviceCollector;
  const backups = dependencies.backupService ?? configBackupService;
  const schedules = dependencies.backupScheduleStore ?? backupScheduleStore;
  const sshProbe = dependencies.sshProbe ?? verifySshHostKey;
  const snmpAdapter = dependencies.snmpAdapter ?? new HuaweiAdapter(new SnmpClient());
  const authorizeTarget = dependencies.authorizeTarget ?? authorizeNetworkDeviceTarget;
  const mutations = dependencies.mutations ?? inventoryMutations;
  const view = [verifyToken, requirePermission('network_devices:view')];
  const manage = [verifyToken, requirePermission('network_devices:manage')];
  const backupWrite = [verifyToken, requirePermission('network_devices:backup')];
  const actor = (request: FastifyRequest): ActorContext => (request as any).user as ActorContext;
  const sendError = (reply: FastifyReply, error: unknown, map500To?: number, extra?: Record<string, unknown>) => {
    const failure = safeNetworkError(error);
    return reply.code(failure.status === 500 && map500To ? map500To : failure.status).send({ ...extra, error: failure.error });
  };
  const withDeviceId = (fn: (id: number, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const id = parsePositiveId((request.params as any)?.id);
      if (id === null) return reply.code(400).send({ error: '资源 ID 无效' });
      return fn(id, request, reply);
    };
  const runSshProbe = async (request: FastifyRequest, host: string, port: number, rawSsh: unknown) => {
    const ssh = validateSshCredential(rawSsh);
    if (ssh.credentialType === 'key') await recordSshTrustRequest(Number((request as any).user?.userId), 'network_probe', host, ssh.sshTrustMode);
    return sshProbe({
      host, port, username: ssh.username, credentialType: ssh.credentialType,
      credentialValue: ssh.credentialValue, sshTrustMode: ssh.sshTrustMode, hostKeyFingerprint: ssh.hostKeyFingerprint,
    });
  };

  fastify.get('/api/network-devices', { preHandler: view }, async (request, reply) => {
    try {
      const devices = await networkDeviceDatabaseService.getAllDevices();
      const current = await revalidateIdentityRead(request, reply, 'network_device');
      if (!current) return;
      return reply.send(devices.filter(d => canReadIdentity(current, { type: 'network_device', id: d.id })).map(d => publicNetworkDeviceDto(d as any)));
    } catch { return reply.code(500).send({ error: '获取网络设备列表失败' }); }
  });

  // Keep static probe endpoint before /:id.
  fastify.post('/api/network-devices/test-connection', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } }, preHandler: manage }, async (request, reply) => {
    try {
      const check = strictBody(request.body as Record<string, unknown>, ['mode', 'host', 'version', 'snmpPort', 'snmp_port', 'sshPort', 'ssh_port', 'snmpv3', 'snmpv2c', 'snmpv2', 'snmp', 'ssh', 'vendor'], 'POST /api/network-devices/test-connection');
      if (check.error) return reply.code(400).send(check.error);
      const body = check.body as Record<string, unknown>;
      if (body.mode !== undefined && body.mode !== 'snmp' && body.mode !== 'ssh') return reply.code(400).send({ success: false, error: 'NETWORK_DEVICE_TEST_MODE_INVALID' });
      if (body.mode === 'ssh') {
        const host = validateNetworkHost(body.host);
        const port = validatePort(body.sshPort ?? body.ssh_port, 'ssh_port', 22);
        return reply.send({ success: true, ssh: await runSshProbe(request, host, port, body.ssh) });
      }
      if (body.vendor !== undefined && body.vendor !== 'huawei' && body.vendor !== 'cisco') return reply.code(400).send({ success: false, error: 'NETWORK_DEVICE_VENDOR_UNSUPPORTED' });
      if (body.version !== undefined && body.version !== 2 && body.version !== 3) return reply.code(400).send({ success: false, error: 'SNMP_UNSUPPORTED_SECURITY' });
      const host = validateNetworkHost(body.host);
      const port = validatePort(body.snmpPort ?? body.snmp_port, 'snmp_port', 161);
      const version = body.version === 2 || body.snmpv2c !== undefined || body.snmpv2 !== undefined || (body.snmp && typeof body.snmp === 'object' && ((body.snmp as any).version === 2 || 'community' in (body.snmp as any) || 'communityString' in (body.snmp as any))) ? 2 : 3;
      const credential: any = version === 2 ? validateSnmpV2Credential(body.snmpv2c ?? body.snmpv2 ?? body.snmp) : validateSnmpV3Credential(body.snmpv3 ?? body.snmp);
      const target = await authorizeTarget({ host, port });
      const probe = await snmpAdapter.probe(version === 2
        ? { version: 2, host: target.address, port, community: credential.community }
        : { host: target.address, port, username: credential.username, securityLevel: credential.securityLevel, authProtocol: credential.authProtocol as any, authSecret: credential.authSecret, privacyProtocol: credential.privacyProtocol as any, privacySecret: credential.privacySecret });
      const sshResult = body.ssh !== undefined
        ? await runSshProbe(request, host, validatePort(body.sshPort ?? body.ssh_port, 'ssh_port', 22), body.ssh)
        : undefined;
      return reply.send({
        success: Boolean(probe.reachable),
        probe: { reachable: Boolean(probe.reachable), quality: probe.quality, reason: probe.reason, observedAt: probe.observedAt.toISOString(), sysName: probe.sysName, uptimeSeconds: probe.uptimeSeconds },
        ...(sshResult ? { ssh: sshResult } : {}),
      });
    } catch (error) {
      return sendError(reply, error, 502, { success: false });
    }
  });

  fastify.get('/api/network-devices/test-connection', { preHandler: view }, async (_req, reply) =>
    reply.code(405).send({ error: 'SNMP_TEST_REQUIRES_POST' }));

  fastify.get('/api/network-devices/:id', { preHandler: view }, withDeviceId(async (id, request, reply) => {
    try {
      const device = await networkDeviceDatabaseService.getDeviceById(id);
      if (!await revalidateIdentityRead(request, reply, 'network_device', id)) return;
      return device ? reply.send(publicNetworkDeviceDto(device as any)) : reply.code(404).send({ error: '网络设备不存在' });
    } catch { return reply.code(500).send({ error: '获取网络设备详情失败' }); }
  }));

  fastify.post('/api/network-devices/:id/probe', { preHandler: manage }, withDeviceId(async (id, request, reply) => {
    try {
      const live = await actorContextService.revalidateActor(actor(request), request.id);
      if (!canManageResource(live, { type: 'network_device', id })) return reply.code(403).send({ error: 'RESOURCE_FORBIDDEN' });
      const result = await collector.collectDevice(id);
      return reply.code(result.success ? 200 : 502).send(result);
    } catch (error) {
      if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'AUTHENTICATION_REQUIRED' });
      return sendError(reply, error);
    }
  }));

  fastify.get('/api/network-devices/:id/capabilities', { preHandler: view }, withDeviceId(async (id, request, reply) => {
    try {
      const currentActor = actor(request);
      if (!canReadResource(currentActor, { type: 'network_device', id })) return reply.code(403).send({ error: 'RESOURCE_FORBIDDEN' });
      if (!await networkDeviceDatabaseService.getDeviceById(id)) return reply.code(404).send({ error: '网络设备不存在' });
      const key = typeof (request.query as any)?.key === 'string' ? String((request.query as any).key) : undefined;
      if (key) {
        const value = await capabilityService.get(currentActor, { type: 'network_device', id }, key);
        return reply.send({ deviceId: id, capabilities: value ? [serializeCapability(value)] : [] });
      }
      const values = await capabilityService.list(currentActor, { type: 'network_device', id });
      return reply.send({ deviceId: id, capabilities: values.map(serializeCapability) });
    } catch (error) { return sendError(reply, error); }
  }));

  fastify.post('/api/network-devices', { preHandler: manage }, async (request, reply) => {
    try {
      const check = strictBody(request.body as Record<string, unknown>, BASE_DEVICE_FIELDS, 'POST /api/network-devices');
      if (check.error) return reply.code(400).send(check.error);
      const result = await mutations.createNetworkDevice({ body: check.body as Record<string, unknown>, actorUserId: Number((request as any).user?.userId) });
      if (!result.success) return reply.code(result.statusCode ?? (result.error?.includes('已被纳管') ? 409 : 400)).send({ error: result.error });
      const created = await networkDeviceDatabaseService.getDeviceById(result.deviceId!);
      return reply.code(201).send(mergeNetworkDeviceHertzBeatReply(publicNetworkDeviceDto(created as any), result.hertzbeat, false));
    } catch (error: any) {
      if (error instanceof InventoryActionError) return reply.code(error.status).send({ error: error.code });
      return reply.code(400).send({ error: error?.message || '网络设备参数无效' });
    }
  });

  fastify.put('/api/network-devices/:id', { preHandler: manage }, withDeviceId(async (id, request, reply) => {
    try {
      const check = strictBody(request.body as Record<string, unknown>, [...BASE_DEVICE_FIELDS, 'sshTrust'], 'PUT /api/network-devices/:id');
      if (check.error) return reply.code(400).send(check.error);
      const result = await mutations.updateNetworkDevice({ id, body: check.body as Record<string, unknown>, actorUserId: Number((request as any).user?.userId) });
      if (!result.success) {
        const status = result.statusCode ?? (result.error === '网络设备不存在' ? 404 : result.error === 'MANAGED_MONITOR_IDENTITY_LOCKED' ? 409 : 400);
        return reply.code(status).send({ error: result.error });
      }
      const updated = await networkDeviceDatabaseService.getDeviceById(id);
      return reply.send(mergeNetworkDeviceHertzBeatReply(publicNetworkDeviceDto(updated as any), result.hertzbeat, true));
    } catch (error: any) {
      if (error instanceof InventoryActionError) return reply.code(error.status).send({ error: error.code });
      return reply.code(400).send({ error: error?.message || '网络设备参数无效' });
    }
  }));

  fastify.delete('/api/network-devices/:id', { preHandler: manage }, withDeviceId(async (id, request, reply) => {
    const query = (request.query ?? {}) as { deleteRemote?: string; forceLocal?: string };
    const removedBy = Number((request as any).user?.userId) || null;
    const result = await managedInventoryService.deleteNetworkDevice(id, {
      deleteRemote: query.deleteRemote !== 'false',
      forceLocal: query.forceLocal === 'true',
    }, (deviceId) => networkDeviceDatabaseService.deleteDevice(deviceId, removedBy));
    if (!result.success) {
      const status = result.statusCode ?? (result.error === '网络设备不存在' ? 404 : result.error === 'NETWORK_DEVICE_HAS_RELATIONS' ? 409 : 400);
      return reply.code(status).send({ error: result.error, ...(result.forceLocalAllowed ? { forceLocalAllowed: true } : {}) });
    }
    return reply.send({ ok: true });
  }));

  fastify.get('/api/network-devices/:id/metrics', { preHandler: view }, withDeviceId(async (id, request, reply) => {
    try {
      if (!await networkDeviceDatabaseService.getDeviceById(id)) return reply.code(404).send({ error: '网络设备不存在' });
      return reply.send({ deviceId: id, ...await resourceMetricRead(actor(request), { type: 'network_device', id }) });
    } catch (error) {
      if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      if (error instanceof PolicyError) return reply.code(error.status).send({ error: error.code });
      return reply.code(503).send({ error: 'METRIC_QUERY_UNAVAILABLE' });
    }
  }));

  fastify.get('/api/network-devices/:id/interfaces', { preHandler: view }, withDeviceId(async (id, request, reply) => {
    if (!canReadIdentity(actor(request), { type: 'network_device', id })) return reply.code(403).send({ error: 'RESOURCE_FORBIDDEN' });
    const pool = dbConnection.getPool();
    if (!pool) return reply.code(500).send({ error: '数据库未连接' });
    if (!await networkDeviceDatabaseService.getDeviceById(id)) return reply.code(404).send({ error: '网络设备不存在' });
    const [rows] = await pool.execute<any[]>(
      `SELECT id, device_id AS deviceId, if_index AS ifIndex, if_name AS ifName, if_alias AS ifAlias, speed_bps AS speedBps, admin_status AS adminStatus, oper_status AS operStatus, last_seen_at AS lastSeenAt
       FROM network_device_interfaces WHERE device_id = ? ORDER BY if_index`, [id]);
    if (!await revalidateIdentityRead(request, reply, 'network_device', id)) return reply;
    return reply.send({ interfaces: rows.map((row) => ({ ...row, lastSeenAt: row.lastSeenAt ? new Date(row.lastSeenAt).toISOString() : null })) });
  }));

  fastify.post('/api/network-devices/:id/config-backups', { preHandler: backupWrite }, withDeviceId(async (id, request, reply) => {
    try {
      const result = await backups.capture!(id, Number((request as any).user?.userId ?? 0) || null);
      if (!result.success) {
        const error = result.error ?? 'CONFIG_BACKUP_FAILED';
        if (error === 'CONFIG_BACKUP_SAVED_AUDIT_FAILED' && result.backupSaved === true) {
          return reply.code(409).send({ error, backupSaved: true, retryable: false, backup: serializeBackup(result.backup), duplicate: result.duplicate === true });
        }
        const status = error === 'NETWORK_DEVICE_NOT_FOUND' ? 404
          : ['SSH_CREDENTIAL_REQUIRED', 'SSH_HOST_KEY_FINGERPRINT_REQUIRED'].includes(error) ? 400 : 502;
        return reply.code(status).send({ error });
      }
      return reply.code(201).send(serializeBackup(result.backup ?? result, 'detail'));
    } catch (error) { return sendError(reply, error, 502); }
  }));

  fastify.get('/api/network-devices/:id/backup-schedule', { preHandler: view }, withDeviceId(async (id, _request, reply) => {
    try {
      if (!await networkDeviceDatabaseService.getDeviceById(id)) return reply.code(404).send({ error: 'NETWORK_DEVICE_NOT_FOUND' });
      return reply.send(await schedules.get(id));
    } catch { return reply.code(500).send({ error: '获取定时备份设置失败' }); }
  }));

  fastify.put('/api/network-devices/:id/backup-schedule', { preHandler: backupWrite }, withDeviceId(async (id, request, reply) => {
    let input;
    try { input = parseBackupSchedule(request.body); }
    catch { return reply.code(400).send({ error: '请提供备份开关和有效的每日执行时间（HH:mm）' }); }
    try {
      if (!await networkDeviceDatabaseService.getDeviceById(id)) return reply.code(404).send({ error: 'NETWORK_DEVICE_NOT_FOUND' });
      await schedules.save(id, input);
      return reply.send(await schedules.get(id));
    } catch { return reply.code(500).send({ error: '保存定时备份设置失败' }); }
  }));

  fastify.get('/api/network-devices/:id/config-backups', { preHandler: view }, withDeviceId(async (id, _request, reply) => {
    try {
      return reply.send({ backups: (await backups.list!(id, 100)).map((backup) => serializeBackup(backup)) });
    } catch (error) { return sendError(reply, error); }
  }));

  fastify.get('/api/network-devices/:id/config-backups/:backupId', { preHandler: view }, withDeviceId(async (id, request, reply) => {
    const backupId = parsePositiveId((request.params as any)?.backupId);
    if (backupId === null) return reply.code(400).send({ error: '资源 ID 无效' });
    const raw = String((request.query as any)?.raw ?? '').toLowerCase() === 'true';
    if (raw && !hasPermission(new Set((request as any).user?.permissions ?? []), 'network_devices:backup')) {
      try {
        await backups.recordAudit?.({
          action: 'read_denied', deviceId: id, backupId,
          reason: 'NETWORK_DEVICE_BACKUP_PERMISSION_REQUIRED',
          actorId: Number((request as any).user?.userId ?? 0) || null,
        });
      } catch { /* access remains denied even if audit persistence is unavailable */ }
      return reply.code(403).send({ error: '权限不足' });
    }
    try {
      const value = await backups.get!(id, backupId, raw, Number((request as any).user?.userId ?? 0) || null);
      return value ? reply.send(serializeBackup(value, raw ? 'raw' : 'detail')) : reply.code(404).send({ error: 'CONFIG_BACKUP_NOT_FOUND' });
    } catch (error) { return sendError(reply, error); }
  }));

  fastify.get('/api/network-devices/:id/config-backups/:backupId/diff', { preHandler: view }, withDeviceId(async (id, request, reply) => {
    const backupId = parsePositiveId((request.params as any)?.backupId);
    const fromId = Number((request.query as any)?.from ?? (request.query as any)?.fromId);
    if (backupId === null || !Number.isSafeInteger(fromId) || fromId < 1) return reply.code(400).send({ error: 'CONFIG_BACKUP_DIFF_INVALID' });
    try {
      const value = await backups.diff!(id, fromId, backupId);
      return value?.success === false ? reply.code(404).send({ error: value.error }) : reply.send(value);
    } catch (error) { return sendError(reply, error); }
  }));

  fastify.get('/api/network-devices/:id/relations', { preHandler: view }, withDeviceId(async (id, request, reply) => {
    try {
      const relations = await resourceService.currentRelations(actor(request), { type: 'network_device', id });
      return reply.send({ relations: relations.map(serializeRelation) });
    } catch (error) { return sendError(reply, error); }
  }));

  fastify.put('/api/network-devices/:id/relations', { preHandler: manage }, withDeviceId(async (id, request, reply) => {
    const body = request.body as any;
    const input = Array.isArray(body) ? body : body?.relations;
    if (!Array.isArray(input) || input.length > 32) return reply.code(400).send({ error: 'RESOURCE_RELATIONS_INVALID' });
    try {
      for (const raw of input) {
        const target = raw?.target;
        const relationType = raw?.relationType as ResourceRelationType;
        if (!target || !['server', 'network_device'].includes(target.type) || !['connected_to', 'serves'].includes(relationType)) throw new Error('RESOURCE_RELATION_TOPOLOGY_INVALID');
        await resourceService.createRelation(actor(request), {
          source: { type: 'network_device' as const, id }, target: { type: target.type, id: Number(target.id) }, relationType,
          provenance: typeof raw.provenance === 'string' ? raw.provenance : 'api', metadata: raw.metadata ?? null,
          validFrom: raw.validFrom ? new Date(raw.validFrom) : new Date(), validUntil: raw.validUntil ? new Date(raw.validUntil) : null,
        } as any);
      }
      const relations = await resourceService.currentRelations(actor(request), { type: 'network_device', id });
      return reply.send({ relations: relations.map(serializeRelation) });
    } catch (error) { return sendError(reply, error, 400); }
  }));
}
