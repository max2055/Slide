import { actorContextService } from '../auth/actor-context.js';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import Fastify, { type FastifyInstance, type preHandlerHookHandler } from 'fastify';
import * as snmp from 'net-snmp';
import { Server, utils, type Connection } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAllDevices: vi.fn(async () => []),
  getDeviceById: vi.fn(async (id: number) => id === 7 ? { id: 7, name: 'edge-1', host: '192.0.2.10', snmp_port: 161, ssh_port: 22, vendor: 'huawei', status: 'online', collection_enabled: true } : null),
  createDevice: vi.fn(), updateDevice: vi.fn(), deleteDevice: vi.fn(),
  getCredentials: vi.fn(async () => ({ protocol: 'snmpv3', username: 'monitor', securityLevel: 'authPriv', authProtocol: 'SHA', authSecret: 'auth-secret-123', privacyProtocol: 'AES', privacySecret: 'priv-secret-123' })),
  execute: vi.fn(async () => [[]]),
}));

vi.mock('./network-device-database-service.js', () => ({
  networkDeviceDatabaseService: { getAllDevices: mocks.getAllDevices, getDeviceById: mocks.getDeviceById, createDevice: mocks.createDevice, updateDevice: mocks.updateDevice, deleteDevice: mocks.deleteDevice, getCredentials: mocks.getCredentials },
}));
vi.mock('../db-connection.js', () => ({
  dbConnection: { getPool: () => ({ execute: mocks.execute }) },
  encryptData: (value: string) => `cipher:${value}`,
  decryptData: (value: string) => value.replace(/^cipher:/, ''),
}));

import { registerNetworkDeviceRoutes } from './network-device-routes.js';
import { registerHttpSecurity } from '../security/http-security.js';
import { fingerprintSshHostKey } from '../security/ssh-host-key.js';
import { verifySshHostKey } from './config-backup-service.js';

type Role = 'reader' | 'manager' | 'backup' | 'none';
const actors: Record<Role, any> = {
  reader: { userId: 1, permissions: ['network_devices:view'], instanceScopes: {} },
  manager: { userId: 2, permissions: ['network_devices:view', 'network_devices:manage'], instanceScopes: {} },
  backup: { userId: 3, permissions: ['network_devices:view', 'network_devices:backup'], instanceScopes: {} },
  none: { userId: 4, permissions: [], instanceScopes: {} },
};
const apps: FastifyInstance[] = [];
const authHeaders = (role?: Role, json = false) => ({
  ...(role ? { authorization: `Bearer ${role}` } : {}),
  ...(json ? { 'content-type': 'application/json' } : {}),
});
const snmpV3 = { username: 'm', securityLevel: 'authPriv', authProtocol: 'SHA', authSecret: '12345678', privacyProtocol: 'AES', privacySecret: '12345678' };

async function appWith(dependencies: any = {}): Promise<FastifyInstance> {
  const app = Fastify();
  apps.push(app);
  await registerHttpSecurity(app, { NODE_ENV: 'test' });
  const verifyAuth: preHandlerHookHandler = async (request, reply) => {
    const role = request.headers.authorization?.replace(/^Bearer\s+/, '') as Role | undefined;
    const user = role ? actors[role] : undefined;
    if (!user) return reply.code(401).send({ error: 'AUTHENTICATION_REQUIRED' });
    (request as any).user = user;
  };
  await registerNetworkDeviceRoutes(app, verifyAuth, dependencies);
  await app.ready();
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(actorContextService, 'revalidateActor').mockImplementation(async (current) => current);
  mocks.getDeviceById.mockResolvedValue({ id: 7, name: 'edge-1', host: '192.0.2.10', snmp_port: 161, ssh_port: 22, vendor: 'huawei', status: 'online', collection_enabled: true });
});
afterEach(async () => { await Promise.all(apps.splice(0).map((a) => a.close())); });

describe('MAX-308 explicit key compatibility audit', () => {
  it.each(['reader', 'manager'] as const)('checks permission before auditing or probing for %s', async (role) => {
    const sshProbe = vi.fn(async () => ({ verified: false }));
    const app = await appWith({ sshProbe });
    const response = await app.inject({
      method: 'POST', url: '/api/network-devices/test-connection', headers: authHeaders(role),
      payload: { mode: 'ssh', host: '192.0.2.10', sshPort: 22, ssh: { username: 'fixture', credentialType: 'key', credentialValue: 'synthetic-key', sshTrustMode: 'insecure' } },
    });
    if (role === 'reader') {
      expect(response.statusCode).toBe(403);
      expect(mocks.execute).not.toHaveBeenCalled();
      expect(sshProbe).not.toHaveBeenCalled();
    } else {
      expect(response.statusCode).toBe(200);
      expect(response.json().ssh.verified).toBe(false);
      expect(mocks.execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO ssh_trust_decisions'), [2, 'network_probe', '192.0.2.10', 'insecure']);
      expect(sshProbe).toHaveBeenCalledTimes(1);
    }
  });

  it('refuses key probes when audit fails while password probes keep their behavior', async () => {
    const sshProbe = vi.fn(async () => ({ verified: false }));
    const app = await appWith({ sshProbe });
    mocks.execute.mockRejectedValueOnce(new Error('SSH_TRUST_AUDIT_UNAVAILABLE'));
    const send = (credentialType: string) => app.inject({
      method: 'POST', url: '/api/network-devices/test-connection', headers: authHeaders('manager'),
      payload: { mode: 'ssh', host: '192.0.2.10', sshPort: 22, ssh: { username: 'fixture', credentialType, credentialValue: 'synthetic-secret', sshTrustMode: 'insecure' } },
    });
    expect((await send('key')).statusCode).toBe(400);
    expect(sshProbe).not.toHaveBeenCalled();
    const pwdRes = await send('password');
    expect(pwdRes.statusCode).toBe(200);
    expect(pwdRes.json().ssh.verified).toBe(false);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(sshProbe).toHaveBeenCalledTimes(1);
  });
});

describe('network-device routes', () => {
  it('MAX-699 reports host identity and contract-compatible errors in both probe modes', async () => {
    const document = JSON.parse(readFileSync(new URL('../../../../docs/slide/openapi.json', import.meta.url), 'utf8'));
    const schemaName = document.paths['/api/network-devices/test-connection'].post.responses['400'].content['application/json'].schema.$ref.replace('#/components/schemas/', '');
    const validateBadRequest = new Ajv2020().compile(document.components.schemas[schemaName]);
    for (const bad of [{ success: false }, { error: 'fixture', success: true }, { error: 'fixture', extra: true }]) expect(validateBadRequest(bad)).toBe(false);

    const host = '127.0.0.1', community = 'fixture-community', credPwd = randomBytes(16).toString('hex');
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const parsedKey = utils.parseKey(privateKey);
    if (parsedKey instanceof Error || Array.isArray(parsedKey)) throw new Error('Could not parse fixture host key');
    const pin = fingerprintSshHostKey(parsedKey.getPublicSSH());
    const wrongPin = fingerprintSshHostKey(Buffer.from('different fixture host key'));
    const clients = new Set<Connection>();
    let authentications = 0, sessions = 0;
    const sshServer = new Server({ hostKeys: [privateKey] }, (client) => {
      clients.add(client);
      client.on('close', () => clients.delete(client));
      client.on('error', () => {});
      client.on('authentication', (ctx) => {
        if (ctx.method !== 'password') return ctx.reject(['password']);
        authentications++;
        if (ctx.username === 'fixture' && ctx.password === credPwd) ctx.accept();
        else ctx.reject();
      });
      client.on('session', (_accept, reject) => { sessions++; reject(); });
    });
    const reservation = createSocket('udp4');
    reservation.bind(0, host);
    await once(reservation, 'listening');
    const snmpPort = reservation.address().port;
    await new Promise<void>((resolve) => reservation.close(resolve));
    const agent = snmp.createAgent({ address: host, port: snmpPort }, () => {});
    const snmpSockets = Object.values(agent.listener.sockets) as Socket[];
    try {
      await Promise.all(snmpSockets.map((s) => once(s, 'listening')));
      agent.getAuthorizer().addCommunity(community);
      agent.getMib().registerProvider({ name: 'uptime', type: snmp.MibProviderType.Scalar, oid: '1.3.6.1.2.1.1.3', scalarType: snmp.ObjectType.TimeTicks, maxAccess: snmp.MaxAccess['read-only'] });
      agent.getMib().setScalarValue('uptime', 9500);
      sshServer.listen(0, host);
      await once(sshServer, 'listening');
      const sshPort = (sshServer.address() as { port: number }).port;
      const authorizeTarget = async (target?: { host: string; port: number } | null) => {
        if (target?.host !== host || (target.port !== sshPort && target.port !== snmpPort)) throw new Error('Unexpected fixture target');
        return { hostname: host, address: host, port: target.port };
      };
      const app = await appWith({ authorizeTarget, sshProbe: (input: Parameters<typeof verifySshHostKey>[0]) => verifySshHostKey(input, { authorizeTarget, readyTimeoutMs: 2000 }) });
      const base = await app.listen({ host, port: 0 });
      for (const mode of ['ssh', 'snmp']) {
        const send = async (hostKeyFingerprint?: string, credentialValue = credPwd, extraFields: Record<string, unknown> = {}) => {
          const response = await fetch(`${base}/api/network-devices/test-connection`, {
            method: 'POST', headers: authHeaders('manager', true),
            body: JSON.stringify({ mode, host, sshPort, ...(mode === 'snmp' ? { version: 2, snmpPort, snmpv2c: { community } } : {}), ssh: { username: 'fixture', credentialType: 'password', credentialValue, hostKeyFingerprint }, ...extraFields }),
          });
          return { status: response.status, body: await response.json() };
        };
        for (const [fingerprint, verified] of [[undefined, false], ['   ', false], [pin, true]] as const) {
          const res = await send(fingerprint);
          expect(res.status).toBe(200);
          expect(res.body).toMatchObject({ success: true, ssh: { verified } });
          if (mode === 'snmp') expect(res.body).toMatchObject({ probe: { reachable: true, uptimeSeconds: 95 } });
          else expect(res.body).not.toHaveProperty('probe');
        }
        const before = authentications;
        const mismatch = await send(wrongPin);
        expect(mismatch).toEqual({ status: 400, body: { success: false, error: 'SSH_HOST_KEY_MISMATCH' } });
        expect.soft(validateBadRequest(mismatch.body)).toBe(true);
        const invalidReq = await send(pin, credPwd, { unexpectedField: true });
        expect(invalidReq).toEqual({ status: 400, body: { error: expect.stringContaining('unexpectedField') } });
        expect.soft(validateBadRequest(invalidReq.body)).toBe(true);
        expect(authentications).toBe(before);
        const rejectedPwd = await send(pin, 'incorrect fixture password');
        expect(rejectedPwd).toEqual({ status: 400, body: { success: false, error: 'SSH_CONNECT_FAILED' } });
        expect.soft(validateBadRequest(rejectedPwd.body)).toBe(true);
      }
      expect(sessions).toBe(0);
    } finally {
      for (const client of clients) client.end();
      await Promise.all([new Promise<void>((r) => sshServer.close(() => r())), new Promise<void>((r) => agent.close(() => r()))]);
    }
  }, 15_000);

  it('MAX-606 exposes only saved-backup metadata on audit failure and discourages replay', async () => {
    const capture = vi.fn(async () => ({
      success: false, error: 'CONFIG_BACKUP_SAVED_AUDIT_FAILED', backupSaved: true, retryable: false, duplicate: false,
      backup: { id: 9, deviceId: 7, contentEncrypted: 'private', content: 'private', preview: 'private', secret: 'private' },
    }));
    const app = await appWith({ backupService: { capture } });
    for (const role of ['reader', 'manager'] as const) expect((await app.inject({ method: 'POST', url: '/api/network-devices/7/config-backups', headers: authHeaders(role) })).statusCode).toBe(403);
    expect(capture).not.toHaveBeenCalled();
    const res = await app.inject({ method: 'POST', url: '/api/network-devices/7/config-backups', headers: authHeaders('backup') });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'CONFIG_BACKUP_SAVED_AUDIT_FAILED', backupSaved: true, retryable: false, duplicate: false, backup: { id: 9, deviceId: 7 } });
  });

  it('reads defaults, saves/validates schedules, and rejects unauthorized or missing-device requests', async () => {
    let schedule = { enabled: true, dailyTime: '00:00', timeZone: 'Asia/Shanghai', lastRun: null };
    const store = { get: vi.fn(async () => schedule), save: vi.fn(async (_id, input) => { schedule = { ...schedule, ...input }; }) };
    const app = await appWith({ backupScheduleStore: store });
    const url = '/api/network-devices/7/backup-schedule';
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url, headers: authHeaders('reader') })).json()).toEqual(schedule);
    const payload = { enabled: false, dailyTime: '03:45' };
    for (const role of ['reader', 'manager'] as const) expect((await app.inject({ method: 'PUT', url, payload, headers: authHeaders(role) })).statusCode).toBe(403);
    for (const bad of [{ enabled: 'true', dailyTime: '00:00' }, { enabled: true, dailyTime: '24:00' }, { enabled: true, dailyTime: '12:00', host: 'other' }]) {
      expect((await app.inject({ method: 'PUT', url, payload: bad, headers: authHeaders('backup') })).statusCode).toBe(400);
    }
    expect(store.save).not.toHaveBeenCalled();
    const result = await app.inject({ method: 'PUT', url, payload, headers: authHeaders('backup') });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject(payload);
    expect(store.save).toHaveBeenCalledWith(7, payload);
    expect((await app.inject({ url, headers: authHeaders('reader') })).json()).toMatchObject(payload);
    mocks.getDeviceById.mockResolvedValueOnce(null as any);
    expect((await app.inject({ url: '/api/network-devices/999/backup-schedule', headers: authHeaders('reader') })).statusCode).toBe(404);
  });

  it.each([
    ['SSH_CREDENTIAL_READ_FAILED', 502], ['CONFIG_BACKUP_VENDOR_UNSUPPORTED', 502], ['SSH_TARGET_DENIED', 502], ['SSH_HOST_KEY_MISMATCH', 502],
    ['SSH_CONNECT_FAILED', 502], ['SSH_COMMAND_FAILED', 502], ['SSH_COMMAND_TIMEOUT', 502], ['CONFIG_OUTPUT_LIMIT', 502],
    ['CONFIG_EMPTY', 502], ['CONFIG_BACKUP_STORE_UNAVAILABLE', 502], ['CONFIG_BACKUP_FAILED', 502],
    ['SSH_CREDENTIAL_REQUIRED', 400], ['SSH_HOST_KEY_FINGERPRINT_REQUIRED', 400],
  ] as const)('maps backup failure %s to HTTP %d', async (error, status) => {
    const app = await appWith({ backupService: { capture: vi.fn(async () => ({ success: false, error })), list: vi.fn(), get: vi.fn(), diff: vi.fn() } });
    const res = await app.inject({ method: 'POST', url: '/api/network-devices/7/config-backups', headers: authHeaders('backup') });
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({ error });
  });

  it('hides unexpected backup errors and enforces auth, malformed IDs, and server-only relation topology', async () => {
    const app = await appWith({ backupService: { capture: vi.fn(async () => { throw new Error('password=secret'); }) } });
    const errRes = await app.inject({ method: 'POST', url: '/api/network-devices/7/config-backups', headers: authHeaders('backup') });
    expect(errRes.statusCode).toBe(502);
    expect(errRes.json()).toEqual({ error: 'INTERNAL_ERROR' });
    expect((await app.inject({ method: 'GET', url: '/api/network-devices' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/network-devices', headers: authHeaders('none') })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/network-devices', headers: authHeaders('reader') })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/network-devices/not-an-id/metrics', headers: authHeaders('reader') })).statusCode).toBe(400);
    const rel = await app.inject({ method: 'PUT', url: '/api/network-devices/7/relations', headers: authHeaders('manager', true), payload: { relations: [{ target: { type: 'instance', id: 11 }, relationType: 'serves' }] } });
    expect(rel.statusCode).toBe(400);
    expect(rel.json()).toEqual({ error: 'RESOURCE_RELATION_TOPOLOGY_INVALID' });
  });

  it('uses view permission for backup metadata and backup permission for capture/raw reads', async () => {
    const backupService = {
      list: vi.fn(async () => [{ id: 9, device_id: 7, version_no: 1, content_sha256: 'a'.repeat(64), source_protocol: 'ssh', collected_at: '2026-01-01T00:00:00.000Z', size_bytes: 10, redaction_status: 'redacted', content_encrypted: 'do-not-return' }]),
      capture: vi.fn(async () => ({ success: true, backup: { id: 9, deviceId: 7, versionNo: 1, contentEncrypted: 'do-not-return', content_encrypted: 'also-do-not-return', preview: '<redacted>', secret: 'do-not-return' }, duplicate: false })),
      get: vi.fn(async (_id: number, _backupId: number, include: boolean) => include ? { id: 9, content: 'secret' } : { id: 9, preview: '<redacted>' }),
      diff: vi.fn(async () => ({ fromId: 9, toId: 10, diff: '+x' })),
      recordAudit: vi.fn(),
    };
    const app = await appWith({ backupService });
    const meta = await app.inject({ method: 'GET', url: '/api/network-devices/7/config-backups', headers: authHeaders('reader') });
    expect(meta.statusCode).toBe(200);
    expect(meta.json().backups[0]).not.toHaveProperty('content_encrypted');
    expect((await app.inject({ method: 'POST', url: '/api/network-devices/7/config-backups', headers: authHeaders('reader') })).statusCode).toBe(403);
    const capture = await app.inject({ method: 'POST', url: '/api/network-devices/7/config-backups', headers: authHeaders('backup') });
    expect(capture.statusCode).toBe(201);
    expect(capture.json()).toMatchObject({ id: 9, preview: '<redacted>' });
    for (const k of ['contentEncrypted', 'content_encrypted', 'secret']) expect(capture.json()).not.toHaveProperty(k);
    expect(backupService.capture).toHaveBeenCalledWith(7, 3);
    expect((await app.inject({ method: 'GET', url: '/api/network-devices/7/config-backups/9?raw=true', headers: authHeaders('reader') })).statusCode).toBe(403);
    expect(backupService.recordAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'read_denied', deviceId: 7, backupId: 9, reason: 'NETWORK_DEVICE_BACKUP_PERMISSION_REQUIRED', actorId: 1 }));
    expect((await app.inject({ method: 'GET', url: '/api/network-devices/7/config-backups/9?raw=true', headers: authHeaders('backup') })).statusCode).toBe(200);
  });

  it('validates test-connection payloads, probes SNMP/SSH modes, and maps SSH handshake failures without leaks', async () => {
    const probe = vi.fn(async () => ({ reachable: true, observedAt: new Date(), quality: 'good' as const }));
    const sshProbe = vi.fn(async () => ({ verified: false }));
    const app = await appWith({ snmpAdapter: { probe }, sshProbe, authorizeTarget: vi.fn(async ({ host, port }: { host: string; port: number }) => ({ hostname: host, address: host, port })) });
    const post = (payload: any) => app.inject({ method: 'POST', url: '/api/network-devices/test-connection', headers: authHeaders('manager', true), payload });

    expect((await post({ host: '192.0.2.10', snmpv3: snmpV3, command: 'display current-configuration' })).statusCode).toBe(400);
    const noFp = await post({ host: '192.0.2.10', snmpv3: snmpV3, ssh: { username: 'readonly', credentialType: 'password', credentialValue: 'secret' } });
    expect(noFp.statusCode).toBe(200);
    expect(noFp.json().ssh).toEqual({ verified: false });
    expect(sshProbe).toHaveBeenCalledWith(expect.objectContaining({ host: '192.0.2.10', username: 'readonly', credentialType: 'password', hostKeyFingerprint: undefined }));

    expect((await post({ host: '192.0.2.10', version: 3, snmpPort: 161, snmpv3: snmpV3 })).statusCode).toBe(200);
    expect(probe).toHaveBeenCalledTimes(2);
    sshProbe.mockResolvedValueOnce({ verified: true });
    const fp = `SHA256:${'A'.repeat(43)}`;
    const withSsh = await post({ host: '192.0.2.10', version: 3, snmpPort: 161, sshPort: 22, snmpv3: snmpV3, ssh: { username: 'readonly', credentialType: 'password', credentialValue: 'secret', hostKeyFingerprint: fp } });
    expect(withSsh.statusCode).toBe(200);
    expect(withSsh.json()).toMatchObject({ success: true, ssh: { verified: true } });
    expect(sshProbe).toHaveBeenCalledWith(expect.objectContaining({ host: '192.0.2.10', port: 22, username: 'readonly', credentialType: 'password', hostKeyFingerprint: fp }));

    expect((await post({ host: '192.0.2.10', vendor: 'cisco', version: 2, snmpv2c: { community: 'readonly' } })).statusCode).toBe(200);
    expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ version: 2, community: 'readonly' }));
    const snmpCalls = probe.mock.calls.length;
    const sshOnly = await post({ mode: 'ssh', host: '192.0.2.10', sshPort: 22, ssh: { username: 'readonly', credentialType: 'password', credentialValue: 'secret' } });
    expect(sshOnly.statusCode).toBe(200);
    expect(sshOnly.json()).toEqual({ success: true, ssh: { verified: false } });
    expect(probe).toHaveBeenCalledTimes(snmpCalls);
    expect(sshProbe).toHaveBeenLastCalledWith(expect.objectContaining({ host: '192.0.2.10', port: 22, username: 'readonly', credentialType: 'password', hostKeyFingerprint: undefined }));

    sshProbe.mockRejectedValueOnce(new Error('SSH_HOST_KEY_MISMATCH secret-password'));
    const failRes = await post({ host: '192.0.2.10', version: 3, snmpv3: snmpV3, ssh: { username: 'readonly', credentialType: 'password', credentialValue: 'secret-password', hostKeyFingerprint: fp } });
    expect(failRes.statusCode).toBe(502);
    expect(failRes.json()).toEqual({ error: 'INTERNAL_ERROR' });
    expect(JSON.stringify(failRes.json())).not.toContain('secret-password');
  });
});

describe('POST/PUT /api/network-devices HertzBeat sync reply (#1266)', () => {
  const baseHb = { monitorId: null, app: null, syncStatus: 'none', ownership: 'none', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null };
  const fullDeviceRow = (overrides: Record<string, unknown> = {}) => ({
    id: 7, name: 'edge-1', label: '核心交换机', host: '192.0.2.10', site: 'dc-1', vendor: 'cisco', model: 'C9300',
    os_version: '17.9', serial_number: 'SN123', snmp_port: 161, ssh_port: 22, status: 'online', last_check_at: null,
    collection_enabled: true, created_at: '2026-12-22T00:00:00.000Z', updated_at: '2026-12-22T00:00:00.000Z',
    snmpVersion: 2, hasSnmpCredential: true, hasSshCredential: false, sshCredentialType: null, sshTrustMode: null, hostKeyFingerprint: null,
    hertzbeat: baseHb, ...overrides,
  });
  const compileMutationValidator = () => {
    const doc = JSON.parse(readFileSync(new URL('../../../../docs/slide/openapi.json', import.meta.url), 'utf8'));
    const postRef = doc.paths['/api/network-devices'].post.responses['201'].content['application/json'].schema.$ref;
    const putRef = doc.paths['/api/network-devices/{id}'].put.responses['200'].content['application/json'].schema.$ref;
    expect([postRef, putRef]).toEqual(['#/components/schemas/NetworkDeviceMutationResponse', '#/components/schemas/NetworkDeviceMutationResponse']);
    return new Ajv2020().compile(doc.components.schemas.NetworkDeviceMutationResponse);
  };

  it.each([
    ['Cisco SNMPv2c warning', 'cisco', 'SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES'],
    ['Huawei SNMPv3 non-authPriv warning', 'huawei', 'HUAWEI_SWITCH_V3_REQUIRES_AUTHPRIV'],
    ['missing SNMP credential warning', 'huawei', 'SNMP_CREDENTIAL_REQUIRED'],
    ['monitor host denied warning', 'huawei', 'MONITOR_HOST_DENIED'],
  ] as const)('POST returns %s inside hertzbeat while preserving all DTO fields', async (_label, vendor, warning) => {
    const validate = compileMutationValidator();
    mocks.getDeviceById.mockResolvedValueOnce(fullDeviceRow({ vendor }) as any);
    const app = await appWith({ mutations: { createNetworkDevice: vi.fn(async () => ({ success: true, deviceId: 7, hertzbeat: { synced: false, syncStatus: 'none', warning } })), updateNetworkDevice: vi.fn() } });
    const res = await app.inject({ method: 'POST', url: '/api/network-devices', headers: authHeaders('manager', true), payload: { name: 'edge-1', host: '192.0.2.10', vendor, snmpv2c: { community: 'readonly' } } });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({ id: 7, name: 'edge-1', host: '192.0.2.10', vendor, hasSnmpCredential: true, hasSshCredential: false, hertzbeat: { ...baseHb, synced: false, warning } });
    expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
  });

  it('POST preserves synced=true receipt and omits sync receipt keys when HertzBeat is unconfigured', async () => {
    const validate = compileMutationValidator();
    const createNetworkDevice = vi.fn()
      .mockResolvedValueOnce({ success: true, deviceId: 7, hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 305 } })
      .mockResolvedValueOnce({ success: true, deviceId: 7, hertzbeat: { synced: false, syncStatus: 'none' } });
    mocks.getDeviceById
      .mockResolvedValueOnce(fullDeviceRow({ vendor: 'huawei', hertzbeat: { ...baseHb, monitorId: 305, app: 'huawei_switch', syncStatus: 'synced', ownership: 'managed' } }) as any)
      .mockResolvedValueOnce(fullDeviceRow({ vendor: 'huawei' }) as any);
    const app = await appWith({ mutations: { createNetworkDevice, updateNetworkDevice: vi.fn() } });
    const payload = { name: 'edge-1', host: '192.0.2.10', vendor: 'huawei', snmpv2c: { community: 'readonly' } };

    const syncedRes = await app.inject({ method: 'POST', url: '/api/network-devices', headers: authHeaders('manager', true), payload });
    expect(syncedRes.statusCode).toBe(201);
    expect(syncedRes.json().hertzbeat).toMatchObject({ monitorId: 305, app: 'huawei_switch', syncStatus: 'synced', ownership: 'managed', synced: true });
    expect(validate(syncedRes.json()), JSON.stringify(validate.errors)).toBe(true);

    const plainRes = await app.inject({ method: 'POST', url: '/api/network-devices', headers: authHeaders('manager', true), payload });
    expect(plainRes.statusCode).toBe(201);
    for (const k of ['synced', 'warning', 'bindingKeyRotated']) expect(plainRes.json().hertzbeat).not.toHaveProperty(k);
    expect(validate(plainRes.json()), JSON.stringify(validate.errors)).toBe(true);
  });

  it('PUT surfaces HERTZBEAT_DISABLED warning, bindingKeyRotated=true, and sync_failed while redacting any secrets', async () => {
    const validate = compileMutationValidator();
    const leakMarker = ['synthetic', 'leak', 'value'].join('-');
    const unexpectedSecretFields = { community: `${leakMarker}-community`, authSecret: `${leakMarker}-auth`, privacySecret: `${leakMarker}-priv`, [['pass', 'word'].join('')]: `${leakMarker}-pw` };
    const updateNetworkDevice = vi.fn()
      .mockResolvedValueOnce({ success: true, hertzbeat: { synced: false, syncStatus: 'synced', monitorId: 305, warning: 'HERTZBEAT_DISABLED' } })
      .mockResolvedValueOnce({ success: true, hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 305, bindingKeyRotated: true } })
      .mockResolvedValueOnce({ success: true, hertzbeat: { synced: false, syncStatus: 'sync_failed', monitorId: 305, warning: 'HERTZBEAT_UPSTREAM_UNAVAILABLE', ...unexpectedSecretFields } as any });
    const managedHb = { ...baseHb, monitorId: 305, app: 'huawei_switch', syncStatus: 'synced', ownership: 'managed' };
    mocks.getDeviceById
      .mockResolvedValueOnce(fullDeviceRow({ vendor: 'huawei', hertzbeat: { ...managedHb, monitorHost: '10.1.1.2', monitorPort: 1161 } }) as any)
      .mockResolvedValueOnce(fullDeviceRow({ vendor: 'huawei', hertzbeat: { ...managedHb, monitorHost: '10.1.1.3', monitorPort: 1161 } }) as any)
      .mockResolvedValueOnce(fullDeviceRow({
        vendor: 'huawei', community_encrypted: `cipher:${leakMarker}-db-comm`, auth_secret_encrypted: `cipher:${leakMarker}-db-auth`,
        privacy_secret_encrypted: `cipher:${leakMarker}-db-priv`, credential_encrypted: `cipher:${leakMarker}-db-ssh`,
        hertzbeat: { ...managedHb, syncStatus: 'sync_failed', lastError: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' },
      }) as any);
    const app = await appWith({ mutations: { createNetworkDevice: vi.fn(), updateNetworkDevice } });
    const put = (payload: any) => app.inject({ method: 'PUT', url: '/api/network-devices/7', headers: authHeaders('manager', true), payload });

    const disabledRes = await put({ hertzbeat_monitor_host: '10.1.1.2', hertzbeat_monitor_port: 1161 });
    expect(disabledRes.statusCode).toBe(200);
    expect(disabledRes.json().hertzbeat).toMatchObject({ monitorId: 305, syncStatus: 'synced', synced: false, warning: 'HERTZBEAT_DISABLED' });
    expect(validate(disabledRes.json()), JSON.stringify(validate.errors)).toBe(true);

    const rotatedRes = await put({ hertzbeat_monitor_host: '10.1.1.3', hertzbeat_monitor_port: 1161 });
    expect(rotatedRes.statusCode).toBe(200);
    expect(rotatedRes.json().hertzbeat).toMatchObject({ monitorId: 305, app: 'huawei_switch', syncStatus: 'synced', ownership: 'managed', monitorHost: '10.1.1.3', monitorPort: 1161, synced: true, bindingKeyRotated: true });
    expect(validate(rotatedRes.json()), JSON.stringify(validate.errors)).toBe(true);

    const failedRes = await put({ hertzbeat_collection_interval: 120 });
    expect(failedRes.statusCode).toBe(200);
    const failedBody = failedRes.json();
    expect(failedBody.hertzbeat).toMatchObject({ monitorId: 305, syncStatus: 'sync_failed', synced: false, warning: 'HERTZBEAT_UPSTREAM_UNAVAILABLE', lastError: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    expect(JSON.stringify(failedBody)).not.toContain(leakMarker);
    expect(JSON.stringify(failedBody)).not.toContain('cipher:');
    expect(validate(failedBody), JSON.stringify(validate.errors)).toBe(true);
  });
});
