import {actorContextService} from '../auth/actor-context.js';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import Fastify, { type FastifyInstance, type preHandlerHookHandler } from 'fastify';
import * as snmp from 'net-snmp';
import { Server, utils, type Connection } from 'ssh2';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAllDevices: vi.fn(async () => []),
  getDeviceById: vi.fn(async (id: number) => id === 7 ? { id: 7, name: 'edge-1', host: '192.0.2.10', snmp_port: 161, ssh_port: 22, vendor: 'huawei', status: 'online', collection_enabled: true } : null),
  createDevice: vi.fn(), updateDevice: vi.fn(), deleteDevice: vi.fn(), getCredentials: vi.fn(async () => ({ protocol: 'snmpv3', username: 'monitor', securityLevel: 'authPriv', authProtocol: 'SHA', authSecret: 'auth-secret-123', privacyProtocol: 'AES', privacySecret: 'priv-secret-123' })),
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

type Token = 'reader' | 'manager' | 'backup' | 'none';
const actors: Record<Token, any> = {
  reader: { userId: 1, permissions: ['network_devices:view'], instanceScopes: {} },
  manager: { userId: 2, permissions: ['network_devices:view', 'network_devices:manage'], instanceScopes: {} },
  backup: { userId: 3, permissions: ['network_devices:view', 'network_devices:backup'], instanceScopes: {} },
  none: { userId: 4, permissions: [], instanceScopes: {} },
};

async function appWith(dependencies: any = {}): Promise<FastifyInstance> {
  const app = Fastify();
  await registerHttpSecurity(app, { NODE_ENV: 'test' });
  const verifyToken: preHandlerHookHandler = async (request, reply) => {
    const token = request.headers.authorization?.replace(/^Bearer\s+/, '') as Token | undefined;
    const user = token ? actors[token] : undefined;
    if (!user) return reply.code(401).send({ error: 'AUTHENTICATION_REQUIRED' });
    (request as any).user = user;
  };
  await registerNetworkDeviceRoutes(app, verifyToken, dependencies);
  await app.ready();
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(actorContextService, 'revalidateActor').mockImplementation(async current => current);
  mocks.getDeviceById.mockResolvedValue({ id: 7, name: 'edge-1', host: '192.0.2.10', snmp_port: 161, ssh_port: 22, vendor: 'huawei', status: 'online', collection_enabled: true });
});

describe('MAX-308 explicit key compatibility audit', () => {
  it.each(['reader', 'manager'] as const)('checks permission before auditing or probing for %s', async token => {
    const sshProbe = vi.fn(async () => ({ verified: false }));
    const app = await appWith({ sshProbe });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/network-devices/test-connection',
        headers: { authorization: `Bearer ${token}` },
        payload: { mode: 'ssh', host: '192.0.2.10', sshPort: 22,
          ssh: { username: 'fixture', credentialType: 'key', credentialValue: 'synthetic-key', sshTrustMode: 'insecure' } } });
      if (token === 'reader') {
        expect(response.statusCode).toBe(403);
        expect(mocks.execute).not.toHaveBeenCalled();
        expect(sshProbe).not.toHaveBeenCalled();
      } else {
        expect(response.statusCode).toBe(200);
        expect(response.json().ssh.verified).toBe(false);
        expect(mocks.execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO ssh_trust_decisions'), [2, 'network_probe', '192.0.2.10', 'insecure']);
        expect(sshProbe).toHaveBeenCalledTimes(1);
      }
    } finally { await app.close(); }
  });
  it('refuses key probes when audit fails while password probes keep their behavior', async () => {
    const sshProbe = vi.fn(async () => ({ verified: false }));
    const app = await appWith({ sshProbe });
    mocks.execute.mockRejectedValueOnce(new Error('SSH_TRUST_AUDIT_UNAVAILABLE'));
    const send = (credentialType: string) => app.inject({ method: 'POST', url: '/api/network-devices/test-connection',
      headers: { authorization: 'Bearer manager' }, payload: { mode: 'ssh', host: '192.0.2.10', sshPort: 22,
        ssh: { username: 'fixture', credentialType, credentialValue: 'synthetic-secret', sshTrustMode: 'insecure' } } });
    try {
      expect((await send('key')).statusCode).toBe(400);
      expect(sshProbe).not.toHaveBeenCalled();
      const password = await send('password');
      expect(password.statusCode).toBe(200);
      expect(password.json().ssh.verified).toBe(false);
      expect(mocks.execute).toHaveBeenCalledTimes(1);
      expect(sshProbe).toHaveBeenCalledTimes(1);
    } finally { await app.close(); }
  });
});

describe('network-device routes', () => {
  it('MAX-699 reports host identity and contract-compatible errors in both probe modes', async () => {
    const document = JSON.parse(readFileSync(new URL('../../../../docs/slide/openapi.json', import.meta.url), 'utf8'));
    const probe = document.paths['/api/network-devices/test-connection'].post;
    const { $ref } = probe.responses['400'].content['application/json'].schema;
    const schemaName = $ref.replace('#/components/schemas/', '');
    const validateBadRequest = new Ajv2020().compile(document.components.schemas[schemaName]);
    expect(validateBadRequest({ success: false })).toBe(false);
    expect(validateBadRequest({ error: 'fixture', success: true })).toBe(false);
    expect(validateBadRequest({ error: 'fixture', extra: true })).toBe(false);
    const host = '127.0.0.1';
    const community = 'fixture-community';
    const password = randomBytes(16).toString('hex');
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const key = utils.parseKey(privateKey);
    if (key instanceof Error || Array.isArray(key)) throw new Error('Could not parse fixture host key');
    const pin = fingerprintSshHostKey(key.getPublicSSH());
    const wrongPin = fingerprintSshHostKey(Buffer.from('different fixture host key'));
    const clients = new Set<Connection>();
    let authentications = 0;
    let sessions = 0;
    const sshServer = new Server({ hostKeys: [privateKey] }, client => {
      clients.add(client);
      client.on('close', () => clients.delete(client));
      client.on('error', () => {});
      client.on('authentication', context => {
        if (context.method !== 'password') return context.reject(['password']);
        authentications++;
        if (context.username === 'fixture' && context.password === password) context.accept();
        else context.reject();
      });
      client.on('session', (_accept, reject) => { sessions++; reject(); });
    });
    const reservation = createSocket('udp4');
    reservation.bind(0, host);
    await once(reservation, 'listening');
    const snmpPort = reservation.address().port;
    await new Promise<void>(resolve => reservation.close(resolve));
    const agent = snmp.createAgent({ address: host, port: snmpPort }, () => {});
    const snmpSockets = Object.values(agent.listener.sockets) as Socket[];
    let app: FastifyInstance | undefined;
    try {
      await Promise.all(snmpSockets.map(socket => once(socket, 'listening')));
      agent.getAuthorizer().addCommunity(community);
      agent.getMib().registerProvider({
        name: 'uptime', type: snmp.MibProviderType.Scalar, oid: '1.3.6.1.2.1.1.3',
        scalarType: snmp.ObjectType.TimeTicks, maxAccess: snmp.MaxAccess['read-only'],
      });
      agent.getMib().setScalarValue('uptime', 9500);
      sshServer.listen(0, host);
      await once(sshServer, 'listening');
      const sshPort = (sshServer.address() as { port: number }).port;
      // Restrict the loopback policy override to the two fixture listeners.
      const authorizeTarget = async (target?: { host: string; port: number } | null) => {
        if (target?.host !== host || (target.port !== sshPort && target.port !== snmpPort)) {
          throw new Error('Unexpected fixture target');
        }
        return { hostname: host, address: host, port: target.port };
      };
      app = await appWith({
        authorizeTarget,
        sshProbe: (input: Parameters<typeof verifySshHostKey>[0]) =>
          verifySshHostKey(input, { authorizeTarget, readyTimeoutMs: 2000 }),
      });
      const base = await app.listen({ host, port: 0 });
      for (const mode of ['ssh', 'snmp']) {
        const send = async (hostKeyFingerprint?: string, credentialValue = password, extraFields: Record<string, unknown> = {}) => {
          const response = await fetch(`${base}/api/network-devices/test-connection`, {
            method: 'POST', headers: { authorization: 'Bearer manager', 'content-type': 'application/json' },
            body: JSON.stringify({
              mode, host, sshPort, ...(mode === 'snmp' ? { version: 2, snmpPort, snmpv2c: { community } } : {}),
              ssh: { username: 'fixture', credentialType: 'password', credentialValue, hostKeyFingerprint },
              ...extraFields,
            }),
          });
          return { status: response.status, body: await response.json() };
        };
        for (const [fingerprint, verified] of [[undefined, false], ['   ', false], [pin, true]] as const) {
          const response = await send(fingerprint);
          expect(response.status).toBe(200);
          expect(response.body).toMatchObject({ success: true, ssh: { verified } });
          if (mode === 'snmp') {
            expect(response.body).toMatchObject({ probe: { reachable: true, uptimeSeconds: 95 } });
          } else {
            expect(response.body).not.toHaveProperty('probe');
          }
        }
        const before = authentications;
        const mismatch = await send(wrongPin);
        expect(mismatch).toEqual({ status: 400, body: { success: false, error: 'SSH_HOST_KEY_MISMATCH' } });
        expect.soft(validateBadRequest(mismatch.body), `${mode} fingerprint mismatch matches the HTTP 400 schema`).toBe(true);
        const invalidRequest = await send(pin, password, { unexpectedField: true });
        expect(invalidRequest).toEqual({ status: 400, body: { error: expect.stringContaining('unexpectedField') } });
        expect.soft(validateBadRequest(invalidRequest.body), `${mode} request validation matches the HTTP 400 schema`).toBe(true);
        expect(authentications).toBe(before);
        const rejectedPassword = await send(pin, 'incorrect fixture password');
        expect(rejectedPassword).toEqual({ status: 400, body: { success: false, error: 'SSH_CONNECT_FAILED' } });
        expect.soft(validateBadRequest(rejectedPassword.body), `${mode} password rejection matches the HTTP 400 schema`).toBe(true);
      }
      expect(sessions).toBe(0);
    } finally {
      await app?.close();
      for (const client of clients) client.end();
      await Promise.all([
        new Promise<void>(resolve => sshServer.close(() => resolve())),
        new Promise<void>(resolve => agent.close(() => resolve())),
      ]);
    }
  }, 15_000);

  it('MAX-606 exposes only saved-backup metadata on audit failure and discourages replay', async () => {
    const capture = vi.fn(async () => ({ success: false, error: 'CONFIG_BACKUP_SAVED_AUDIT_FAILED', backupSaved: true, retryable: false,
      duplicate: false, backup: { id: 9, deviceId: 7, contentEncrypted: 'private', content: 'private', preview: 'private', secret: 'private' } }));
    const app = await appWith({ backupService: { capture } });
    try {
      for (const token of ['reader', 'manager']) {
        expect((await app.inject({ method: 'POST', url: '/api/network-devices/7/config-backups', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);
      }
      expect(capture).not.toHaveBeenCalled();
      const response = await app.inject({ method: 'POST', url: '/api/network-devices/7/config-backups', headers: { authorization: 'Bearer backup' } });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: 'CONFIG_BACKUP_SAVED_AUDIT_FAILED', backupSaved: true, retryable: false, duplicate: false, backup: { id: 9, deviceId: 7 } });
    } finally { await app.close(); }
  });

  it('reads defaults, saves schedules with backup permission, and rejects unauthorized writes', async () => {
    let schedule = { enabled: true, dailyTime: '00:00', timeZone: 'Asia/Shanghai', lastRun: null };
    const store = { get: vi.fn(async () => schedule), save: vi.fn(async (_id, input) => { schedule = { ...schedule, ...input }; }) };
    const app = await appWith({ backupScheduleStore: store });
    const url = '/api/network-devices/7/backup-schedule';
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url, headers: { authorization: 'Bearer reader' } })).json()).toEqual(schedule);
    const payload = { enabled: false, dailyTime: '03:45' };
    for (const token of ['reader', 'manager']) {
      expect((await app.inject({ method: 'PUT', url, payload, headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);
    }
    expect(store.save).not.toHaveBeenCalled();
    const result = await app.inject({ method: 'PUT', url, payload, headers: { authorization: 'Bearer backup' } });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject(payload);
    expect(store.save).toHaveBeenCalledWith(7, payload);
    expect((await app.inject({ url, headers: { authorization: 'Bearer reader' } })).json()).toMatchObject(payload);
    await app.close();
  });

  it('validates schedule inputs and rejects missing devices', async () => {
    const store = { get: vi.fn(), save: vi.fn() };
    const app = await appWith({ backupScheduleStore: store });
    for (const payload of [{ enabled: 'true', dailyTime: '00:00' }, { enabled: true, dailyTime: '24:00' }, { enabled: true, dailyTime: '12:00', host: 'other' }]) {
      const result = await app.inject({ method: 'PUT', url: '/api/network-devices/7/backup-schedule', payload, headers: { authorization: 'Bearer backup' } });
      expect(result.statusCode).toBe(400);
    }
    mocks.getDeviceById.mockResolvedValueOnce(null as any);
    expect((await app.inject({ url: '/api/network-devices/999/backup-schedule', headers: { authorization: 'Bearer reader' } })).statusCode).toBe(404);
    expect(store.save).not.toHaveBeenCalled();
    await app.close();
  });
  it.each([
    'SSH_CREDENTIAL_READ_FAILED', 'CONFIG_BACKUP_VENDOR_UNSUPPORTED',
    'SSH_TARGET_DENIED', 'SSH_HOST_KEY_MISMATCH', 'SSH_CONNECT_FAILED', 'SSH_COMMAND_FAILED', 'SSH_COMMAND_TIMEOUT',
    'CONFIG_OUTPUT_LIMIT', 'CONFIG_EMPTY', 'CONFIG_BACKUP_STORE_UNAVAILABLE', 'CONFIG_BACKUP_FAILED',
  ])('preserves the public backup failure through HTTP security: %s', async (error) => {
    const app = await appWith({ backupService: { capture: vi.fn(async () => ({ success: false, error })) } });
    const response = await app.inject({
      method: 'POST', url: '/api/network-devices/7/config-backups',
      headers: { authorization: 'Bearer backup' },
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error });
    await app.close();
  });

  it('continues to hide unexpected backup errors', async () => {
    const app = await appWith({ backupService: { capture: vi.fn(async () => { throw new Error('password=secret'); }) } });
    const response = await app.inject({
      method: 'POST', url: '/api/network-devices/7/config-backups',
      headers: { authorization: 'Bearer backup' },
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: 'INTERNAL_ERROR' });
    await app.close();
  });

  it('enforces authentication and view/manage permissions', async () => {
    const app = await appWith();
    expect((await app.inject({ method: 'GET', url: '/api/network-devices' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/network-devices', headers: { authorization: 'Bearer none' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/network-devices', headers: { authorization: 'Bearer reader' } })).statusCode).toBe(200);
    await app.close();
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
    const metadata = await app.inject({ method: 'GET', url: '/api/network-devices/7/config-backups', headers: { authorization: 'Bearer reader' } });
    expect(metadata.statusCode).toBe(200);
    expect(metadata.json().backups[0]).not.toHaveProperty('content_encrypted');
    const captureDenied = await app.inject({ method: 'POST', url: '/api/network-devices/7/config-backups', headers: { authorization: 'Bearer reader' } });
    expect(captureDenied.statusCode).toBe(403);
    const capture = await app.inject({ method: 'POST', url: '/api/network-devices/7/config-backups', headers: { authorization: 'Bearer backup' } });
    expect(capture.statusCode).toBe(201);
    expect(capture.json()).toMatchObject({ id: 9, preview: '<redacted>' });
    expect(capture.json()).not.toHaveProperty('contentEncrypted');
    expect(capture.json()).not.toHaveProperty('content_encrypted');
    expect(capture.json()).not.toHaveProperty('secret');
    expect(backupService.capture).toHaveBeenCalledWith(7, 3);
    const rawDenied = await app.inject({ method: 'GET', url: '/api/network-devices/7/config-backups/9?raw=true', headers: { authorization: 'Bearer reader' } });
    expect(rawDenied.statusCode).toBe(403);
    expect(backupService.recordAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'read_denied', deviceId: 7, backupId: 9, reason: 'NETWORK_DEVICE_BACKUP_PERMISSION_REQUIRED', actorId: 1 }));
    const raw = await app.inject({ method: 'GET', url: '/api/network-devices/7/config-backups/9?raw=true', headers: { authorization: 'Bearer backup' } });
    expect(raw.statusCode).toBe(200);
    await app.close();
  });

  it.each([
    ['SSH_CREDENTIAL_REQUIRED', 'SSH_CREDENTIAL_REQUIRED'],
    ['SSH_HOST_KEY_FINGERPRINT_REQUIRED', 'SSH_HOST_KEY_FINGERPRINT_REQUIRED'],
  ])('returns an actionable client error when backup setup is incomplete: %s', async (_label, error) => {
    const backupService = {
      capture: vi.fn(async () => ({ success: false, error })),
      list: vi.fn(), get: vi.fn(), diff: vi.fn(),
    };
    const app = await appWith({ backupService });

    const response = await app.inject({
      method: 'POST', url: '/api/network-devices/7/config-backups',
      headers: { authorization: 'Bearer backup' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error });
    await app.close();
  });

  it('rejects unknown test-connection fields and probes only validated SNMPv3 payloads', async () => {
    const probe = vi.fn(async () => ({ reachable: true, observedAt: new Date(), quality: 'good' as const }));
    const sshProbe = vi.fn(async () => ({ verified: false }));
    const app = await appWith({
      snmpAdapter: { probe },
      sshProbe,
      authorizeTarget: vi.fn(async ({ host, port }: { host: string; port: number }) => ({ hostname: host, address: host, port })),
    });
    const unknown = await app.inject({ method: 'POST', url: '/api/network-devices/test-connection', headers: { authorization: 'Bearer manager', 'content-type': 'application/json' }, payload: { host: '192.0.2.10', snmpv3: { username: 'm', securityLevel: 'authPriv', authProtocol: 'SHA', authSecret: '12345678', privacyProtocol: 'AES', privacySecret: '12345678' }, command: 'display current-configuration' } });
    expect(unknown.statusCode).toBe(400);
    const sshWithoutFingerprint = await app.inject({ method: 'POST', url: '/api/network-devices/test-connection', headers: { authorization: 'Bearer manager', 'content-type': 'application/json' }, payload: { host: '192.0.2.10', snmpv3: { username: 'm', securityLevel: 'authPriv', authProtocol: 'SHA', authSecret: '12345678', privacyProtocol: 'AES', privacySecret: '12345678' }, ssh: { username: 'readonly', credentialType: 'password', credentialValue: 'secret' } } });
    expect(sshWithoutFingerprint.statusCode).toBe(200);
    expect(sshWithoutFingerprint.json().ssh).toEqual({ verified: false });
    expect(sshProbe).toHaveBeenCalledWith(expect.objectContaining({
      host: '192.0.2.10', username: 'readonly', credentialType: 'password',
      hostKeyFingerprint: undefined,
    }));
    const valid = await app.inject({ method: 'POST', url: '/api/network-devices/test-connection', headers: { authorization: 'Bearer manager', 'content-type': 'application/json' }, payload: { host: '192.0.2.10', version: 3, snmpPort: 161, snmpv3: { username: 'm', securityLevel: 'authPriv', authProtocol: 'SHA', authSecret: '12345678', privacyProtocol: 'AES', privacySecret: '12345678' } } });
    expect(valid.statusCode).toBe(200);
    expect(probe).toHaveBeenCalledTimes(2);
    sshProbe.mockResolvedValueOnce({ verified: true });
    const withSsh = await app.inject({ method: 'POST', url: '/api/network-devices/test-connection', headers: { authorization: 'Bearer manager', 'content-type': 'application/json' }, payload: { host: '192.0.2.10', version: 3, snmpPort: 161, sshPort: 22, snmpv3: { username: 'm', securityLevel: 'authPriv', authProtocol: 'SHA', authSecret: '12345678', privacyProtocol: 'AES', privacySecret: '12345678' }, ssh: { username: 'readonly', credentialType: 'password', credentialValue: 'secret', hostKeyFingerprint: `SHA256:${'A'.repeat(43)}` } } });
    expect(withSsh.statusCode).toBe(200);
    expect(withSsh.json()).toMatchObject({ success: true, ssh: { verified: true } });
    expect(sshProbe).toHaveBeenCalledWith(expect.objectContaining({ host: '192.0.2.10', port: 22, username: 'readonly', credentialType: 'password', hostKeyFingerprint: `SHA256:${'A'.repeat(43)}` }));
    const v2 = await app.inject({ method: 'POST', url: '/api/network-devices/test-connection', headers: { authorization: 'Bearer manager', 'content-type': 'application/json' }, payload: { host: '192.0.2.10', vendor: 'cisco', version: 2, snmpv2c: { community: 'readonly' } } });
    expect(v2.statusCode).toBe(200);
    expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({ version: 2, community: 'readonly' }));
    const snmpProbeCalls = probe.mock.calls.length;
    const sshOnly = await app.inject({ method: 'POST', url: '/api/network-devices/test-connection', headers: { authorization: 'Bearer manager', 'content-type': 'application/json' }, payload: { mode: 'ssh', host: '192.0.2.10', sshPort: 22, ssh: { username: 'readonly', credentialType: 'password', credentialValue: 'secret' } } });
    expect(sshOnly.statusCode).toBe(200);
    expect(sshOnly.json()).toEqual({ success: true, ssh: { verified: false } });
    expect(probe).toHaveBeenCalledTimes(snmpProbeCalls);
    expect(sshProbe).toHaveBeenLastCalledWith(expect.objectContaining({ host: '192.0.2.10', port: 22, username: 'readonly', credentialType: 'password', hostKeyFingerprint: undefined }));
    await app.close();
  });

  it('maps an SSH host-key handshake failure to a stable error without leaking credentials', async () => {
    const app = await appWith({
      snmpAdapter: { probe: vi.fn(async () => ({ reachable: true, observedAt: new Date(), quality: 'good' as const })) },
      sshProbe: vi.fn(async () => { throw new Error('SSH_HOST_KEY_MISMATCH secret-password'); }),
      authorizeTarget: vi.fn(async ({ host, port }: { host: string; port: number }) => ({ hostname: host, address: host, port })),
    });
    const response = await app.inject({ method: 'POST', url: '/api/network-devices/test-connection', headers: { authorization: 'Bearer manager', 'content-type': 'application/json' }, payload: { host: '192.0.2.10', version: 3, snmpv3: { username: 'm', securityLevel: 'authPriv', authProtocol: 'SHA', authSecret: '12345678', privacyProtocol: 'AES', privacySecret: '12345678' }, ssh: { username: 'readonly', credentialType: 'password', credentialValue: 'secret-password', hostKeyFingerprint: `SHA256:${'A'.repeat(43)}` } } });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: 'INTERNAL_ERROR' });
    expect(JSON.stringify(response.json())).not.toContain('secret-password');
    await app.close();
  });

  it('returns stable validation errors for malformed IDs', async () => {
    const app = await appWith();
    const response = await app.inject({ method: 'GET', url: '/api/network-devices/not-an-id/metrics', headers: { authorization: 'Bearer reader' } });
    expect(response.statusCode).toBe(400);
    await app.close();
  });

  it('does not create direct database-instance relations from a network device', async () => {
    const app = await appWith();
    const response = await app.inject({
      method: 'PUT', url: '/api/network-devices/7/relations',
      headers: { authorization: 'Bearer manager', 'content-type': 'application/json' },
      payload: { relations: [{ target: { type: 'instance', id: 11 }, relationType: 'serves' }] },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'RESOURCE_RELATION_TOPOLOGY_INVALID' });
    await app.close();
  });
});

describe('POST/PUT /api/network-devices HertzBeat sync reply (#1266)', () => {
  const fullDeviceRow = (overrides: Record<string, unknown> = {}) => ({
    id: 7,
    name: 'edge-1',
    label: '核心交换机',
    host: '192.0.2.10',
    site: 'dc-1',
    vendor: 'cisco',
    model: 'C9300',
    os_version: '17.9',
    serial_number: 'SN123',
    snmp_port: 161,
    ssh_port: 22,
    status: 'online',
    last_check_at: null,
    collection_enabled: true,
    created_at: '2026-12-22T00:00:00.000Z',
    updated_at: '2026-12-22T00:00:00.000Z',
    snmpVersion: 2,
    hasSnmpCredential: true,
    hasSshCredential: false,
    sshCredentialType: null,
    sshTrustMode: null,
    hostKeyFingerprint: null,
    hertzbeat: {
      monitorId: null,
      app: null,
      syncStatus: 'none',
      ownership: 'none',
      collectionInterval: 60,
      monitorHost: null,
      monitorPort: null,
      lastError: null,
    },
    ...overrides,
  });

  const compileMutationValidator = () => {
    const document = JSON.parse(readFileSync(new URL('../../../../docs/slide/openapi.json', import.meta.url), 'utf8'));
    const postRef = document.paths['/api/network-devices'].post.responses['201'].content['application/json'].schema.$ref;
    const putRef = document.paths['/api/network-devices/{id}'].put.responses['200'].content['application/json'].schema.$ref;
    expect(postRef).toBe('#/components/schemas/NetworkDeviceMutationResponse');
    expect(putRef).toBe('#/components/schemas/NetworkDeviceMutationResponse');
    const schemaName = postRef.replace('#/components/schemas/', '');
    return new Ajv2020().compile(document.components.schemas[schemaName]);
  };

  it.each([
    {
      label: 'Cisco SNMPv2c warning',
      vendor: 'cisco',
      sync: { synced: false, syncStatus: 'none' as const, warning: 'SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES' },
    },
    {
      label: 'Huawei SNMPv3 non-authPriv warning',
      vendor: 'huawei',
      sync: { synced: false, syncStatus: 'none' as const, warning: 'HUAWEI_SWITCH_V3_REQUIRES_AUTHPRIV' },
    },
    {
      label: 'missing SNMP credential warning',
      vendor: 'huawei',
      sync: { synced: false, syncStatus: 'none' as const, warning: 'SNMP_CREDENTIAL_REQUIRED' },
    },
    {
      label: 'monitor host denied warning',
      vendor: 'huawei',
      sync: { synced: false, syncStatus: 'none' as const, warning: 'MONITOR_HOST_DENIED' },
    },
  ])('POST returns $label inside hertzbeat while preserving all DTO fields', async ({ vendor, sync }) => {
    const validate = compileMutationValidator();
    const createNetworkDevice = vi.fn(async () => ({ success: true, deviceId: 7, hertzbeat: sync }));
    const updateNetworkDevice = vi.fn();
    mocks.getDeviceById.mockResolvedValueOnce(fullDeviceRow({ vendor }) as any);
    const app = await appWith({ mutations: { createNetworkDevice, updateNetworkDevice } });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/network-devices',
        headers: { authorization: 'Bearer manager', 'content-type': 'application/json' },
        payload: { name: 'edge-1', host: '192.0.2.10', vendor, snmpv2c: { community: 'readonly' } },
      });
      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body).toMatchObject({
        id: 7,
        name: 'edge-1',
        host: '192.0.2.10',
        vendor,
        hasSnmpCredential: true,
        hasSshCredential: false,
        hertzbeat: {
          monitorId: null,
          app: null,
          syncStatus: 'none',
          ownership: 'none',
          collectionInterval: 60,
          monitorHost: null,
          monitorPort: null,
          lastError: null,
          synced: false,
          warning: sync.warning,
        },
      });
      expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('POST preserves synced=true receipt and omits sync receipt keys when HertzBeat is unconfigured', async () => {
    const validate = compileMutationValidator();
    const createNetworkDevice = vi.fn()
      .mockResolvedValueOnce({ success: true, deviceId: 7, hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 305 } })
      .mockResolvedValueOnce({ success: true, deviceId: 7, hertzbeat: { synced: false, syncStatus: 'none' } });
    mocks.getDeviceById
      .mockResolvedValueOnce(fullDeviceRow({
        vendor: 'huawei',
        hertzbeat: {
          monitorId: 305, app: 'huawei_switch', syncStatus: 'synced', ownership: 'managed',
          collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null,
        },
      }) as any)
      .mockResolvedValueOnce(fullDeviceRow({ vendor: 'huawei' }) as any);

    const app = await appWith({ mutations: { createNetworkDevice, updateNetworkDevice: vi.fn() } });
    try {
      const syncedRes = await app.inject({
        method: 'POST',
        url: '/api/network-devices',
        headers: { authorization: 'Bearer manager', 'content-type': 'application/json' },
        payload: { name: 'edge-1', host: '192.0.2.10', vendor: 'huawei', snmpv2c: { community: 'readonly' } },
      });
      expect(syncedRes.statusCode).toBe(201);
      expect(syncedRes.json().hertzbeat).toMatchObject({
        monitorId: 305,
        app: 'huawei_switch',
        syncStatus: 'synced',
        ownership: 'managed',
        synced: true,
      });
      expect(validate(syncedRes.json()), JSON.stringify(validate.errors)).toBe(true);

      const plainRes = await app.inject({
        method: 'POST',
        url: '/api/network-devices',
        headers: { authorization: 'Bearer manager', 'content-type': 'application/json' },
        payload: { name: 'edge-1', host: '192.0.2.10', vendor: 'huawei', snmpv2c: { community: 'readonly' } },
      });
      expect(plainRes.statusCode).toBe(201);
      expect(plainRes.json().hertzbeat).not.toHaveProperty('synced');
      expect(plainRes.json().hertzbeat).not.toHaveProperty('warning');
      expect(plainRes.json().hertzbeat).not.toHaveProperty('bindingKeyRotated');
      expect(validate(plainRes.json()), JSON.stringify(validate.errors)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('PUT surfaces HERTZBEAT_DISABLED warning, bindingKeyRotated=true, and sync_failed while redacting any secrets', async () => {
    const validate = compileMutationValidator();
    const leakMarker = ['synthetic', 'leak', 'value'].join('-');
    const unexpectedSecretFields = {
      community: `${leakMarker}-community`,
      authSecret: `${leakMarker}-auth`,
      privacySecret: `${leakMarker}-priv`,
      [['pass', 'word'].join('')]: `${leakMarker}-pw`,
    };
    const updateNetworkDevice = vi.fn()
      .mockResolvedValueOnce({
        success: true,
        hertzbeat: { synced: false, syncStatus: 'synced', monitorId: 305, warning: 'HERTZBEAT_DISABLED' },
      })
      .mockResolvedValueOnce({
        success: true,
        hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 305, bindingKeyRotated: true },
      })
      .mockResolvedValueOnce({
        success: true,
        hertzbeat: {
          synced: false,
          syncStatus: 'sync_failed',
          monitorId: 305,
          warning: 'HERTZBEAT_UPSTREAM_UNAVAILABLE',
          ...unexpectedSecretFields,
        } as any,
      });

    mocks.getDeviceById
      .mockResolvedValueOnce(fullDeviceRow({
        vendor: 'huawei',
        hertzbeat: {
          monitorId: 305, app: 'huawei_switch', syncStatus: 'synced', ownership: 'managed',
          collectionInterval: 60, monitorHost: '10.1.1.2', monitorPort: 1161, lastError: null,
        },
      }) as any)
      .mockResolvedValueOnce(fullDeviceRow({
        vendor: 'huawei',
        hertzbeat: {
          monitorId: 305, app: 'huawei_switch', syncStatus: 'synced', ownership: 'managed',
          collectionInterval: 60, monitorHost: '10.1.1.3', monitorPort: 1161, lastError: null,
        },
      }) as any)
      .mockResolvedValueOnce(fullDeviceRow({
        vendor: 'huawei',
        community_encrypted: `cipher:${leakMarker}-db-comm`,
        auth_secret_encrypted: `cipher:${leakMarker}-db-auth`,
        privacy_secret_encrypted: `cipher:${leakMarker}-db-priv`,
        credential_encrypted: `cipher:${leakMarker}-db-ssh`,
        hertzbeat: {
          monitorId: 305, app: 'huawei_switch', syncStatus: 'sync_failed', ownership: 'managed',
          collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: 'HERTZBEAT_UPSTREAM_UNAVAILABLE',
        },
      }) as any);

    const app = await appWith({ mutations: { createNetworkDevice: vi.fn(), updateNetworkDevice } });
    try {
      const disabledRes = await app.inject({
        method: 'PUT',
        url: '/api/network-devices/7',
        headers: { authorization: 'Bearer manager', 'content-type': 'application/json' },
        payload: { hertzbeat_monitor_host: '10.1.1.2', hertzbeat_monitor_port: 1161 },
      });
      expect(disabledRes.statusCode).toBe(200);
      expect(disabledRes.json().hertzbeat).toMatchObject({
        monitorId: 305,
        syncStatus: 'synced',
        synced: false,
        warning: 'HERTZBEAT_DISABLED',
      });
      expect(validate(disabledRes.json()), JSON.stringify(validate.errors)).toBe(true);

      const rotatedRes = await app.inject({
        method: 'PUT',
        url: '/api/network-devices/7',
        headers: { authorization: 'Bearer manager', 'content-type': 'application/json' },
        payload: { hertzbeat_monitor_host: '10.1.1.3', hertzbeat_monitor_port: 1161 },
      });
      expect(rotatedRes.statusCode).toBe(200);
      expect(rotatedRes.json().hertzbeat).toMatchObject({
        monitorId: 305,
        app: 'huawei_switch',
        syncStatus: 'synced',
        ownership: 'managed',
        monitorHost: '10.1.1.3',
        monitorPort: 1161,
        synced: true,
        bindingKeyRotated: true,
      });
      expect(validate(rotatedRes.json()), JSON.stringify(validate.errors)).toBe(true);

      const failedRes = await app.inject({
        method: 'PUT',
        url: '/api/network-devices/7',
        headers: { authorization: 'Bearer manager', 'content-type': 'application/json' },
        payload: { hertzbeat_collection_interval: 120 },
      });
      expect(failedRes.statusCode).toBe(200);
      const failedBody = failedRes.json();
      expect(failedBody.hertzbeat).toMatchObject({
        monitorId: 305,
        syncStatus: 'sync_failed',
        synced: false,
        warning: 'HERTZBEAT_UPSTREAM_UNAVAILABLE',
        lastError: 'HERTZBEAT_UPSTREAM_UNAVAILABLE',
      });
      const serialized = JSON.stringify(failedBody);
      expect(serialized).not.toContain(leakMarker);
      expect(serialized).not.toContain('cipher:');
      expect(validate(failedBody), JSON.stringify(validate.errors)).toBe(true);
    } finally {
      await app.close();
    }
  });
});
