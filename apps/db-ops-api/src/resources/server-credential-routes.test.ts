import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActorAuthenticationError, type ActorContext } from '../auth/actor-context.js';
import { CredentialRotationRequiredError } from '../credential-rotation.js';
import type { ServerRow } from '../server-database-service.js';
import { registerServerCredentialRoutes } from './server-credential-routes.js';

const makeActor = (overrides: Partial<ActorContext> = {}): ActorContext => Object.freeze({
  userId: 7,
  username: 'ops-admin',
  roles: ['admin'],
  permissions: ['servers:view', 'servers:manage'],
  sessionVersion: 1,
  instanceScopes: {},
  requestId: 'req-server-cred-test',
  ...overrides,
});

const storedCredVal = ['fixture', 'stored', 'val'].join('-');
const makeServer = (overrides: Partial<ServerRow> = {}): ServerRow => ({
  id: 12,
  host: '192.0.2.64',
  port: 22,
  label: 'test-host',
  environment: 'testing',
  os_type: 'centos',
  credential_type: 'password',
  credential_encrypted: 'v2:001122334455:00112233445566778899aabb:00112233445566778899aabbccddeeff:aabb',
  host_key_fingerprint: null,
  ssh_trust_mode: null,
  status: 'online',
  last_check_at: null,
  collection_enabled: 1,
  created_at: new Date('2026-12-28T00:00:00Z'),
  updated_at: new Date('2026-12-28T00:00:00Z'),
  ...overrides,
});

const apps: Array<ReturnType<typeof Fastify>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
});

async function buildApp(options: {
  actor?: ActorContext;
  revalidatedActor?: ActorContext | Error;
  server?: ServerRow | null;
  decrypted?: { username: string; password?: string; privateKey?: string } | Error | null;
  testConnectionResult?: { success: boolean; message?: string; error?: string };
  auditError?: Error;
} = {}) {
  const app = Fastify();
  apps.push(app);
  const actor = options.actor ?? makeActor();
  const serverService = {
    getServerById: vi.fn(async () => ('server' in options ? options.server ?? null : makeServer())),
    getDecryptedCredentials: vi.fn(async () => {
      if (options.decrypted instanceof Error) throw options.decrypted;
      return 'decrypted' in options ? options.decrypted ?? null : { username: 'slide_ro', password: storedCredVal };
    }),
    testConnection: vi.fn(async () => options.testConnectionResult ?? { success: true, message: '连接成功：192.0.2.64:22' }),
  };
  const revalidateActor = vi.fn(async () => {
    if (options.revalidatedActor instanceof Error) throw options.revalidatedActor;
    return options.revalidatedActor ?? actor;
  });
  const recordSshTrust = vi.fn(async () => undefined);
  const audit = {
    logSystemOperation: vi.fn(async () => {
      if (options.auditError) throw options.auditError;
    }),
  };
  await registerServerCredentialRoutes(
    app,
    async (request) => { (request as any).user = actor; },
    { serverService, revalidateActor, recordSshTrust, audit },
  );
  return { app, serverService, revalidateActor, recordSshTrust, audit };
}

describe('server credential test-connection and reveal routes', () => {
  it('tests an existing server using its saved credential when credential_value is omitted', async () => {
    const { app, serverService } = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/12/test-connection',
      payload: { host: '192.0.2.64', port: 22, credential_type: 'password', credential_username: 'slide_ro' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, message: '连接成功：192.0.2.64:22' });
    expect(serverService.getDecryptedCredentials).toHaveBeenCalledWith(12);
    expect(serverService.testConnection).toHaveBeenCalledWith(
      '192.0.2.64', 22, 'password', storedCredVal, 'slide_ro', undefined, undefined,
    );
  });

  it('blocks reusing saved credentials when host, port, or auth type changed to prevent exfiltration', async () => {
    const { app, serverService } = await buildApp();
    for (const payload of [
      { host: '198.51.100.99', port: 22, credential_type: 'password', credential_username: 'slide_ro' },
      { host: '192.0.2.64', port: 2222, credential_type: 'password', credential_username: 'slide_ro' },
      { host: '192.0.2.64', port: 22, credential_type: 'key', credential_username: 'slide_ro' },
    ]) {
      const res = await app.inject({ method: 'POST', url: '/api/servers/12/test-connection', payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().success).toBe(false);
    }
    expect(serverService.getDecryptedCredentials).not.toHaveBeenCalled();
    expect(serverService.testConnection).not.toHaveBeenCalled();
  });

  it('tests with a newly supplied credential value even when host/port changed without inheriting old host-key fingerprint', async () => {
    const { app, serverService, recordSshTrust } = await buildApp({
      server: makeServer({ credential_type: 'key', host_key_fingerprint: 'SHA256:' + 'A'.repeat(43), ssh_trust_mode: 'pinned' }),
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/servers/12/test-connection',
      payload: {
        host: '198.51.100.8',
        port: 2222,
        credential_type: 'key',
        credential_username: 'ops',
        credential_value: 'synthetic-key-material',
        ssh_trust_mode: 'insecure',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(serverService.getDecryptedCredentials).not.toHaveBeenCalled();
    expect(recordSshTrust).toHaveBeenCalledWith(7, 'server_probe', '198.51.100.8', 'insecure');
    expect(serverService.testConnection).toHaveBeenCalledWith(
      '198.51.100.8', 2222, 'key', 'synthetic-key-material', 'ops', undefined, 'insecure',
    );
  });

  it('blocks host-key fingerprint clearing/replacement and ssh_trust_mode downgrade when reusing saved credentials', async () => {
    const { app, serverService } = await buildApp({
      server: makeServer({
        credential_type: 'password',
        host_key_fingerprint: 'SHA256:' + 'A'.repeat(43),
        ssh_trust_mode: 'pinned',
      }),
    });
    for (const payload of [
      { host_key_fingerprint: '' },
      { host_key_fingerprint: 'SHA256:' + 'B'.repeat(43) },
      { ssh_trust_mode: 'insecure' },
    ]) {
      const res = await app.inject({ method: 'POST', url: '/api/servers/12/test-connection', payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().success).toBe(false);
    }
    expect(serverService.getDecryptedCredentials).not.toHaveBeenCalled();
    expect(serverService.testConnection).not.toHaveBeenCalled();

    const pendingServer = makeServer({ credential_type: 'key', ssh_trust_mode: 'pending', host_key_fingerprint: null });
    const { app: pendingApp, serverService: pendingSvc } = await buildApp({ server: pendingServer });
    const downgraded = await pendingApp.inject({
      method: 'POST',
      url: '/api/servers/12/test-connection',
      payload: { ssh_trust_mode: 'insecure' },
    });
    expect(downgraded.statusCode).toBe(400);
    expect(pendingSvc.getDecryptedCredentials).not.toHaveBeenCalled();
  });

  it('rejects non-numeric and adversarial port payloads on test-connection', async () => {
    const { app, serverService } = await buildApp();
    for (const port of [true, false, [22], '0x16', ' 22 ', 0, 65536, 22.5, '022', null]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/servers/12/test-connection',
        payload: { port },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().success).toBe(false);
    }
    expect(serverService.getServerById).not.toHaveBeenCalled();
  });

  it('rejects unknown fields, invalid ids, missing servers, and unusable stored credentials on test-connection', async () => {
    const { app } = await buildApp({ decrypted: new CredentialRotationRequiredError() });
    expect((await app.inject({ method: 'POST', url: '/api/servers/0/test-connection', payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/servers/12/test-connection', payload: { extra: true } })).statusCode).toBe(400);
    const rot = await app.inject({ method: 'POST', url: '/api/servers/12/test-connection', payload: {} });
    expect(rot.statusCode).toBe(400);
    expect(rot.json().error).toContain('轮换');

    const { app: missingApp } = await buildApp({ server: null });
    expect((await missingApp.inject({ method: 'POST', url: '/api/servers/12/test-connection', payload: {} })).statusCode).toBe(404);
  });

  it('reveals saved server password with no-store headers and audit entry, refuses SSH private keys, and fails closed if audit write fails', async () => {
    const { app, audit } = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/api/servers/12/reveal-credential' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers.pragma).toBe('no-cache');
    expect(res.json()).toEqual({
      credential_type: 'password',
      credential_username: 'slide_ro',
      credential_value: storedCredVal,
    });
    expect(audit.logSystemOperation).toHaveBeenCalledWith(expect.objectContaining({
      userId: '7',
      username: 'ops-admin',
      method: 'POST',
      route: '/api/servers/:id/reveal-credential',
      resourceType: 'server',
      resourceId: '12',
      statusCode: 200,
    }));
    expect(JSON.stringify(audit.logSystemOperation.mock.calls)).not.toContain(storedCredVal);

    const { app: keyApp, serverService: keySvc } = await buildApp({
      server: makeServer({ credential_type: 'key' }),
      decrypted: { username: 'ops', privateKey: 'synthetic-ssh-key-fixture' },
    });
    const keyDenied = await keyApp.inject({ method: 'POST', url: '/api/servers/12/reveal-credential' });
    expect(keyDenied.statusCode).toBe(403);
    expect(keyDenied.json().code).toBe('CREDENTIAL_REVEAL_UNSUPPORTED');
    expect(keyDenied.body).not.toContain('synthetic-ssh-key-fixture');
    expect(keySvc.getDecryptedCredentials).not.toHaveBeenCalled();

    const { app: failClosedApp } = await buildApp({ auditError: new Error('audit db down') });
    const denied = await failClosedApp.inject({ method: 'POST', url: '/api/servers/12/reveal-credential' });
    expect(denied.statusCode).toBe(503);
    expect(denied.body).not.toContain(storedCredVal);
  });

  it('enforces servers:manage RBAC (including manage-only and *:manage), resource boundary, live revalidation, and unsaved/unusable reveal errors', async () => {
    for (const perms of [['servers:manage'], ['*:manage']]) {
      const manageOnly = makeActor({ roles: ['operator'], permissions: perms });
      const { app: manageApp } = await buildApp({ actor: manageOnly });
      expect((await manageApp.inject({ method: 'POST', url: '/api/servers/12/reveal-credential' })).statusCode).toBe(200);
      expect((await manageApp.inject({ method: 'POST', url: '/api/servers/12/test-connection', payload: {} })).statusCode).toBe(200);
    }

    const viewOnly = makeActor({ roles: ['viewer'], permissions: ['servers:view'] });
    const { app: viewApp, serverService: viewSvc } = await buildApp({ actor: viewOnly });
    expect((await viewApp.inject({ method: 'POST', url: '/api/servers/12/reveal-credential' })).statusCode).toBe(403);
    expect((await viewApp.inject({ method: 'POST', url: '/api/servers/12/test-connection', payload: {} })).statusCode).toBe(403);
    expect(viewSvc.getDecryptedCredentials).not.toHaveBeenCalled();

    const scoped = makeActor({ resourceBoundary: { instanceIds: [], serverIds: [99], networkDeviceIds: [] } });
    const { app: scopedApp, serverService: scopedSvc } = await buildApp({ actor: scoped });
    expect((await scopedApp.inject({ method: 'POST', url: '/api/servers/12/reveal-credential' })).statusCode).toBe(403);
    expect((await scopedApp.inject({ method: 'POST', url: '/api/servers/12/test-connection', payload: {} })).statusCode).toBe(403);
    expect(scopedSvc.getServerById).not.toHaveBeenCalled();

    const { app: revokedApp, serverService: revokedSvc } = await buildApp({ revalidatedActor: new ActorAuthenticationError() });
    expect((await revokedApp.inject({ method: 'POST', url: '/api/servers/12/reveal-credential' })).statusCode).toBe(401);
    expect(revokedSvc.getDecryptedCredentials).not.toHaveBeenCalled();

    const { app: unsavedApp } = await buildApp({ server: makeServer({ credential_encrypted: '' }) });
    expect((await unsavedApp.inject({ method: 'POST', url: '/api/servers/12/reveal-credential' })).statusCode).toBe(404);

    const { app: corruptApp } = await buildApp({ decrypted: null });
    expect((await corruptApp.inject({ method: 'POST', url: '/api/servers/12/reveal-credential' })).statusCode).toBe(409);
  });
});
