import { readFileSync } from 'node:fs';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type preHandlerHookHandler } from 'fastify';
import { Value } from '@sinclair/typebox/value';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestActor } from '../tests/helpers/index.js';
import type { ActorContext } from './auth/actor-context.js';
import * as contracts from './contracts/public-api.js';
import { buildClientTypes, buildOpenApiDocument } from './contracts/generate-public-api.js';
import type { InstanceDiagnosticContext } from './instance-diagnostic-context-service.js';
import { InstanceHostService, type HostedInstanceDetail, type InstanceHostDetail, type InstanceHostMapping, type InstanceHostStore } from './resources/instance-host-service.js';

interface InstanceHostRouteService {
  listHosts(actor: ActorContext, instanceId: number): Promise<InstanceHostDetail[]>;
  replaceHosts(actor: ActorContext, instanceId: number, mappings: InstanceHostMapping[]): Promise<InstanceHostDetail[]>;
  unlinkHost(actor: ActorContext, instanceId: number, serverId: number): Promise<boolean>;
  listInstances(actor: ActorContext, serverId: number): Promise<HostedInstanceDetail[]>;
}
interface EvidenceService { collect(actor: ActorContext, instanceId: number): Promise<InstanceDiagnosticContext>; }
type RegisterInstanceHostRoutes = (app: FastifyInstance, deps: { verifyToken: preHandlerHookHandler; service: InstanceHostRouteService; serverLookup: { getServerById(id: number): Promise<{ id: number } | null> }; evidenceService: EvidenceService }) => Promise<void>;

let registerInstanceHostRoutes: RegisterInstanceHostRoutes | undefined;
beforeAll(async () => { registerInstanceHostRoutes = await import('./instance-host-routes.js').then(m => m.registerInstanceHostRoutes as RegisterInstanceHostRoutes).catch(() => undefined); });

const mkActor = (permissions: string[], scopes: Record<number, 'read-only' | 'read-write' | 'admin'>, extra: Partial<ActorContext> = {}): ActorContext =>
  Object.freeze(createTestActor({ userId: 7, username: 'operator', roles: Object.freeze(['dba']), permissions: Object.freeze(permissions), instanceScopes: Object.freeze(scopes), requestId: 'instance-host-route-test', ...extra }));

const actors: Record<string, ActorContext> = {
  manager: mkActor(['instance:manage', 'servers:manage'], { 10: 'admin' }),
  reader: mkActor(['servers:view'], { 10: 'read-only' }),
  boundedReader: mkActor(['servers:view'], { 10: 'read-only' }, { resourceBoundary: { instanceIds: [10], serverIds: [20], networkDeviceIds: [] } }),
  evidenceReader: mkActor(['instance:view', 'servers:view', 'metric:view', 'alert:view', 'log:view'], { 10: 'read-only' }),
  noInstanceView: mkActor(['servers:view'], { 10: 'read-only' }),
  noScope: mkActor(['servers:view'], {}),
  noServer: mkActor([], { 10: 'read-only' }),
};

const hasPerm = (a: ActorContext, p: string) => a.permissions.includes('*') || a.permissions.includes(p) || a.permissions.includes(`${p.split(':')[0]}:*`);
const requireRead = (a: ActorContext, id: number) => { if (!a.instanceScopes[id] || !hasPerm(a, 'servers:view')) throw new Error('RESOURCE_FORBIDDEN'); };
const requireManage = (a: ActorContext, id: number) => { if ((a.instanceScopes[id] !== 'read-write' && a.instanceScopes[id] !== 'admin') || !hasPerm(a, 'instance:manage') || !hasPerm(a, 'servers:manage')) throw new Error('RESOURCE_FORBIDDEN'); };
const host = (m: InstanceHostMapping): InstanceHostDetail => ({ ...m, host: `host-${m.serverId}.internal`, port: 22, label: m.serverId === 20 ? 'primary-host' : null, osType: 'rhel8', status: 'online', collectionEnabled: true, validFrom: new Date('2026-08-10T00:00:00.000Z') });

function fakeService(): InstanceHostRouteService {
  let mappings: InstanceHostMapping[] = [];
  return {
    listHosts: vi.fn(async (a, id) => { requireRead(a, id); return mappings.map(host); }),
    replaceHosts: vi.fn(async (a, id, next) => { requireManage(a, id); mappings = next.map(m => ({ ...m })); return mappings.map(host); }),
    unlinkHost: vi.fn(async (a, id, sid) => { requireManage(a, id); const prev = mappings.length; mappings = mappings.filter(m => m.serverId !== sid); return mappings.length !== prev; }),
    listInstances: vi.fn(async (a, sid) => {
      if (!hasPerm(a, 'servers:view')) throw new Error('RESOURCE_FORBIDDEN');
      return mappings.filter(m => m.serverId === sid && a.instanceScopes[10]).map(m => ({ ...m, instanceId: 10, name: 'db-10', dbType: 'mysql', environment: 'production', status: 'active', healthStatus: 'healthy', validFrom: new Date('2026-08-10T00:00:00.000Z') }));
    }),
  };
}

function evidencePack(gaps: InstanceDiagnosticContext['gaps'] = []): InstanceDiagnosticContext {
  const collectedAt = '2026-08-10T00:00:00.000Z';
  return {
    schemaVersion: 1, subject: { type: 'instance', id: 10 }, collectedAt,
    database: { instance: { id: 10, name: 'orders', db_type: 'mysql' }, realtimeMetrics: { qps: 12, recorded_at: collectedAt }, metricHistory: [], alerts: [], logs: [], slowQueries: [] },
    storage: [{ path: '/data/orders.db', kind: 'data-file', source: 'mysql', hostInspectable: true }],
    hosts: [{
      server: host({ serverId: 20, role: 'primary' }),
      evidence: {
        schemaVersion: 1, serverId: 20, collectedAt, expiresAt: '2026-08-10T00:05:00.000Z', quality: 'partial', truncated: false,
        metrics: { source: ['procfs'], collectedAt, quality: 'good', values: { cpu: 12 } },
        filesystems: { source: ['df'], collectedAt, quality: 'good', items: [{ mount: '/data', device: '/dev/mapper/data', fsType: 'xfs', sizeBytes: 1000, usedBytes: 750, availableBytes: 250, usagePercent: 75, inodeTotal: 100, inodeUsed: 20, inodeAvailable: 80, inodeUsagePercent: 20, inodeSupported: false }] },
        systemLogs: { source: ['journald'], collectedAt, quality: 'partial', entries: [{ timestamp: collectedAt, severity: 'warning', unit: 'mysqld.service', identifier: 'mysqld', pid: '10', message: 'I/O warning' }] },
        physicalFiles: { source: ['stat'], collectedAt, quality: 'good', items: [{ path: '/data/orders.db', quality: 'good' }] },
        gaps: [{ section: 'systemLogs', reason: 'SYSTEM_LOG_SOURCE_PARTIAL' }],
      },
    }],
    gaps,
  };
}

async function withApp(run: (app: FastifyInstance) => Promise<void>, service: InstanceHostRouteService = fakeService(), evidenceService: EvidenceService = { collect: vi.fn(async () => evidencePack()) }) {
  expect(registerInstanceHostRoutes).toBeTypeOf('function'); if (!registerInstanceHostRoutes) return;
  const app = Fastify(); await app.register(rateLimit, { global: false });
  await registerInstanceHostRoutes(app, {
    verifyToken: async (req, reply) => {
      const tok = req.headers.authorization?.replace(/^Bearer\s+/, ''), authenticated = tok ? actors[tok] : undefined;
      if (!authenticated) return reply.code(401).send({ error: 'AUTHENTICATION_REQUIRED' });
      (req as any).user = authenticated;
    },
    service, serverLookup: { getServerById: async id => (id === 20 || id === 21 ? { id } : null) }, evidenceService,
  });
  await app.ready();
  try { await run(app); } finally { await app.close(); }
}

const auth = (who: string) => ({ authorization: `Bearer ${who}` });

describe('instance-host Fastify routes', () => {
  it('rate-limits repeated live host evidence collection', async () => {
    const collect = vi.fn(async () => evidencePack());
    await withApp(async app => {
      const responses = [];
      for (let i = 0; i < 11; i++) responses.push(await app.inject({ method: 'GET', url: '/api/database/instances/10/host-evidence', headers: auth('evidenceReader') }));
      expect(responses.slice(0, 10).every(r => r.statusCode === 200)).toBe(true); expect(responses[10].statusCode).toBe(429); expect(collect).toHaveBeenCalledTimes(10);
    }, fakeService(), { collect });
  });

  it('returns bounded host evidence with the original actor and complete host section shape', async () => {
    const collect = vi.fn(async () => ({ ...evidencePack(), internalOnly: 'must-not-cross-contract' }) as any);
    await withApp(async app => {
      const response = await app.inject({ method: 'GET', url: '/api/database/instances/10/host-evidence', headers: auth('evidenceReader') });
      expect(response.statusCode).toBe(200); expect(collect).toHaveBeenCalledWith(actors.evidenceReader, 10); expect(response.json()).not.toHaveProperty('internalOnly');
      expect(response.json()).toMatchObject({
        subject: { type: 'instance', id: 10 },
        hosts: [{
          server: { serverId: 20, role: 'primary', validFrom: '2026-08-10T00:00:00.000Z' },
          evidence: { collectedAt: '2026-08-10T00:00:00.000Z', expiresAt: '2026-08-10T00:05:00.000Z', quality: 'partial', filesystems: { source: ['df'], quality: 'good', items: [{ mount: '/data' }] }, systemLogs: { source: ['journald'], quality: 'partial', entries: [{ message: 'I/O warning' }] }, physicalFiles: { source: ['stat'], quality: 'good', items: [{ path: '/data/orders.db' }] }, gaps: [{ reason: 'SYSTEM_LOG_SOURCE_PARTIAL' }] },
        }],
      });
    }, fakeService(), { collect });
  });

  it('returns degraded evidence as 200 and maps stable request failures', async () => {
    await withApp(async app => {
      const r = await app.inject({ method: 'GET', url: '/api/database/instances/10/host-evidence', headers: auth('evidenceReader') });
      expect(r.statusCode).toBe(200); expect(r.json().gaps).toContainEqual(expect.objectContaining({ code: 'SSH_COMMAND_TIMEOUT' }));
    }, fakeService(), { collect: vi.fn(async () => evidencePack([{ scope: 'host', section: 'hostEvidence', code: 'SSH_COMMAND_TIMEOUT', resource: { type: 'server', id: 20 } }])) });

    for (const [who, url, failure, expectedStatus, expectedCode] of [
      ['evidenceReader', '/api/database/instances/not-a-number/host-evidence', null, 400, 'RESOURCE_REF_INVALID'],
      ['evidenceReader', '/api/database/instances/10/host-evidence', 'INSTANCE_NOT_FOUND', 404, 'INSTANCE_NOT_FOUND'],
      ['evidenceReader', '/api/database/instances/10/host-evidence', 'RESOURCE_FORBIDDEN', 404, 'RESOURCE_FORBIDDEN'],
      ['evidenceReader', '/api/database/instances/10/host-evidence', 'database connection details', 500, 'HOST_EVIDENCE_COLLECTION_FAILED'],
      ['noInstanceView', '/api/database/instances/10/host-evidence', null, 403, 'RESOURCE_FORBIDDEN'],
    ] as const) {
      await withApp(async app => {
        const r = await app.inject({ method: 'GET', url, headers: auth(who) });
        expect(r.statusCode, `${url} as ${who}`).toBe(expectedStatus); expect(r.json()).toEqual({ error: expectedCode });
      }, fakeService(), { collect: vi.fn(async () => { if (failure) throw new Error(failure); return evidencePack(); }) });
    }
  });

  it('supports PUT, GET, reverse GET, and DELETE without requiring servers:view for the write response', async () => {
    await withApp(async app => {
      const replace = await app.inject({ method: 'PUT', url: '/api/database/instances/10/hosts', headers: auth('manager'), payload: { hosts: [{ serverId: 20, role: 'primary', notes: 'writer' }] } });
      expect(replace.statusCode).toBe(200); expect(replace.json()).toMatchObject({ ok: true, hosts: [{ serverId: 20, role: 'primary', host: 'host-20.internal' }] });
      const hosts = await app.inject({ method: 'GET', url: '/api/database/instances/10/hosts', headers: auth('reader') });
      expect(hosts.statusCode).toBe(200); expect(hosts.json().hosts).toHaveLength(1);
      const instances = await app.inject({ method: 'GET', url: '/api/servers/20/instances', headers: auth('reader') });
      expect(instances.statusCode).toBe(200); expect(instances.json()).toMatchObject({ instances: [{ instanceId: 10, role: 'primary' }] });
      const unlink = await app.inject({ method: 'DELETE', url: '/api/database/instances/10/hosts/20', headers: auth('manager') });
      expect(unlink.statusCode).toBe(200); expect(unlink.json()).toEqual({ ok: true });
    });
  });

  it('conceals instance scope and server permission failures as 404', async () => {
    await withApp(async app => {
      for (const [who, method, url, payload] of [
        ['noScope', 'GET', '/api/database/instances/10/hosts', undefined], ['noServer', 'GET', '/api/database/instances/10/hosts', undefined],
        ['noServer', 'PUT', '/api/database/instances/10/hosts', { hosts: [] }], ['noScope', 'DELETE', '/api/database/instances/10/hosts/20', undefined],
        ['noServer', 'GET', '/api/servers/20/instances', undefined],
      ] as const) {
        const r = await app.inject({ method, url, payload, headers: auth(who) });
        expect(r.statusCode, `${method} ${url} as ${who}`).toBe(404); expect(r.json()).toEqual({ error: 'RESOURCE_FORBIDDEN' });
      }
    });
  });

  it('omits excluded hosts and denies reverse reads before accessing their relationship rows', async () => {
    const listServerInstances = vi.fn(async () => []);
    const store: InstanceHostStore = { instanceExists: async () => true, serversExist: vi.fn(), replaceInstanceHosts: vi.fn(), expireInstanceHost: vi.fn(), listInstanceHosts: async () => [host({ serverId: 20, role: 'primary' }), host({ serverId: 21, role: 'replica' })], listServerInstances, countActiveForServer: vi.fn() };
    await withApp(async app => {
      const headers = auth('boundedReader'), hosts = await app.inject({ url: '/api/database/instances/10/hosts', headers });
      expect(hosts.statusCode).toBe(200); expect(hosts.json().hosts.map((e: InstanceHostDetail) => e.serverId)).toEqual([20]);
      const reverse = await app.inject({ url: '/api/servers/21/instances', headers });
      expect(reverse.statusCode).toBe(404); expect(reverse.json()).toEqual({ error: 'RESOURCE_FORBIDDEN' }); expect(listServerInstances).not.toHaveBeenCalled();
    }, new InstanceHostService(store));
  });

  it('returns 401 for every relationship route without authentication', async () => {
    await withApp(async app => {
      for (const req of [{ method: 'GET', url: '/api/database/instances/10/host-evidence' }, { method: 'GET', url: '/api/database/instances/10/hosts' }, { method: 'PUT', url: '/api/database/instances/10/hosts', payload: { hosts: [] } }, { method: 'DELETE', url: '/api/database/instances/10/hosts/20' }, { method: 'GET', url: '/api/servers/20/instances' }] as const) {
        expect((await app.inject(req)).statusCode).toBe(401);
      }
    });
  });

  it('rejects additional properties, invalid roles, and invalid types with a stable 400 code', async () => {
    await withApp(async app => {
      for (const payload of [{ hosts: [], unexpected: true }, { hosts: [{ serverId: 20, role: 'writer' }] }, { hosts: 'not-an-array' }]) {
        const r = await app.inject({ method: 'PUT', url: '/api/database/instances/10/hosts', payload, headers: auth('manager') });
        expect(r.statusCode).toBe(400); expect(r.json()).toEqual({ error: 'INSTANCE_HOST_PAYLOAD_INVALID' });
      }
    });
  });

  it('returns a stable 404 when unlinking a relation that does not exist', async () => {
    await withApp(async app => {
      const r = await app.inject({ method: 'DELETE', url: '/api/database/instances/10/hosts/20', headers: auth('manager') });
      expect(r.statusCode).toBe(404); expect(r.json()).toEqual({ error: 'INSTANCE_HOST_RELATION_NOT_FOUND' });
    });
  });
});

describe('instance-host public contract', () => {
  const exported = contracts as Record<string, any>;

  it('keeps strict payload schemas and documents actual authentication errors', () => {
    expect(Value.Check(exported.ReplaceInstanceHostsBodySchema, { hosts: [{ serverId: 20, role: 'primary' }] })).toBe(true);
    expect(Value.Check(exported.ReplaceInstanceHostsBodySchema, { hosts: [], unexpected: true })).toBe(false);
    const document = buildOpenApiDocument() as any;
    for (const path of ['/api/database/instances/{id}/host-evidence', '/api/database/instances/{id}/hosts', '/api/database/instances/{id}/hosts/{serverId}', '/api/servers/{id}/instances']) {
      for (const op of Object.values(document.paths[path]) as any[]) { expect(op.responses).toHaveProperty('401'); expect(op.responses).toHaveProperty('500'); }
    }
    expect(document.paths['/api/database/instances/{id}/host-evidence'].get.responses).toHaveProperty('403');
    const types = buildClientTypes();
    for (const s of ['export interface InstanceHostMapping', 'export interface HostedInstance', 'export interface InstanceHostEvidenceResponse', 'systemLogs: EvidenceSection & { entries: JournalEvidence[] }']) expect(types).toContain(s);
  });

  it('keeps server deletion protection transactional', () => {
    const source = readFileSync(new URL('./server-database-service.ts', import.meta.url), 'utf8');
    const resourceSource = readFileSync(new URL('./resources/resource-service.ts', import.meta.url), 'utf8');
    const queryHelperSource = readFileSync(new URL('./db/query-helper.ts', import.meta.url), 'utf8');
    const method = source.slice(source.indexOf('async deleteServer'), source.indexOf('async testConnection'));
    const relationHelper = resourceSource.slice(resourceSource.indexOf('export async function hasActiveServerRelations'));
    expect(method).toContain('withTransaction('); expect(queryHelperSource).toContain('beginTransaction()');
    expect(method).toMatch(/SELECT id, host, port, credential_type, host_key_fingerprint FROM servers WHERE id = \? AND lifecycle_state <> 'deleted' FOR UPDATE/);
    expect(method).toContain('hasActiveServerRelations(connection, id)');
    expect(relationHelper).toMatch(/source_type = 'server'.*target_type = 'server'.*valid_until IS NULL OR \(valid_until > NOW\(6\) AND valid_until > valid_from\)/s);
    expect(relationHelper).not.toContain('valid_from <='); expect(method).toContain("lifecycle_state = 'deleted'");
    expect(method.indexOf('FOR UPDATE')).toBeLessThan(method.indexOf('UPDATE servers'));

    const serverSource = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
    const deletionRoute = serverSource.slice(serverSource.indexOf("fastify.delete('/api/servers/:id'"), serverSource.indexOf("fastify.post('/api/servers/test-connection'"));
    expect(deletionRoute).toContain("result.error === 'SERVER_HAS_INSTANCE_RELATIONS'"); expect(deletionRoute).toContain('reply.code(409)');
    const testConnectionRoute = serverSource.slice(serverSource.indexOf("fastify.post('/api/servers/test-connection'"), serverSource.indexOf("fastify.post('/api/servers/:id/rotate-key'"));
    expect(testConnectionRoute).not.toContain('if (!host_key_fingerprint)'); expect(testConnectionRoute).toContain('host_key_fingerprint?: string');
  });
});
