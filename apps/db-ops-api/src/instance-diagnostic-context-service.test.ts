import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { createTestActor } from '../tests/helpers/index.js';
import { registerInstanceHostRoutes } from './instance-host-routes.js';
import type { ActorContext } from './auth/actor-context.js';
import {
  EVIDENCE_PACK_MAX_BYTES, InstanceDiagnosticContextService, SafeInstanceMetadataProvider,
  instanceDiagnosticContextService, type DiagnosticContextDependencies,
} from './instance-diagnostic-context-service.js';

const actor: ActorContext = Object.freeze(createTestActor({
  userId: 3, username: 'dba', roles: Object.freeze(['dba']),
  permissions: Object.freeze(['instance:view', 'servers:view', 'metric:view', 'alert:view', 'log:view']),
  instanceScopes: Object.freeze({ 7: 'read-only' }), requestId: 'diagnostic-context-test',
}));

const mkHost = (serverId: number, role: 'primary' | 'standalone' | 'replica' | 'shard' | 'arbiter' | 'unknown' = 'primary', label: string | null = null) => ({
  serverId, role, host: `db-${role === 'primary' && label === 'DB A' ? 'a' : serverId}`, port: 22, label,
  osType: 'RHEL 8', status: 'online' as const, collectionEnabled: true, validFrom: new Date('2026-08-01T00:00:00Z'),
});

const dependencies = (overrides: Partial<DiagnosticContextDependencies> = {}): DiagnosticContextDependencies => ({
  getInstance: async () => ({ id: 7, name: 'orders', db_type: 'mysql', environment: 'production', health_status: 'warning' }),
  getRealtimeMetrics: async () => ({ qps: 120, connections: 40, recorded_at: new Date('2026-08-10T00:00:00Z') }),
  getMetricHistory: async () => [{ qps: 100, recorded_at: new Date('2026-08-09T23:55:00Z') }],
  getAlerts: async () => ({ items: [{ id: 31, level: 'warning', title: 'Connections high' }] }),
  getLogs: async () => ({ logs: [{ id: 41, log_level: 'error', message: 'Too many connections' }] }),
  getSlowQueries: async () => [{ id: 51, avg_time_ms: 900 }],
  listHosts: async () => [mkHost(20, 'primary', 'DB A')],
  discoverStorage: async () => ({ descriptors: [{ path: '/var/lib/mysql/ibdata1', kind: 'data-file', source: 'mysql:information_schema', hostInspectable: true }], gaps: [] }),
  collectHostEvidence: async (_serverId, request) => ({
    collectedAt: '2026-08-10T00:00:00.000Z', quality: 'good', filesystems: [{ mount: '/var/lib/mysql', usedPercent: 88 }],
    logs: [{ source: 'journal:mysql', message: 'I/O warning' }], physicalFiles: request.paths.map((path) => ({ path, exists: true, sizeBytes: 1024, mount: '/var/lib/mysql' })),
  }),
  ...overrides,
});

describe('InstanceDiagnosticContextService', () => {
  it.each([
    ['rejects missing instance scope before calling any evidence dependency', { instanceScopes: Object.freeze({}) }],
    ['requires instance:view before calling any evidence dependency', { permissions: Object.freeze(['servers:view', 'metric:view', 'alert:view', 'log:view']) }],
  ])('%s', async (_label, actorPatch) => {
    const guarded = Object.fromEntries(Object.entries(dependencies()).map(([n, dep]) => [n, vi.fn(dep)])) as unknown as DiagnosticContextDependencies;
    await expect(new InstanceDiagnosticContextService(guarded).collect({ ...actor, ...actorPatch }, 7)).rejects.toThrow('RESOURCE_FORBIDDEN');
    for (const dep of Object.values(guarded)) expect(dep).not.toHaveBeenCalled();
  });

  it('aggregates database evidence and every related host into one bounded pack', async () => {
    const result = await new InstanceDiagnosticContextService(dependencies()).collect(actor, 7, new Date('2026-08-10T00:00:00Z'));
    expect(result.subject).toEqual({ type: 'instance', id: 7 });
    expect(result.database).toMatchObject({ instance: { name: 'orders', db_type: 'mysql' }, realtimeMetrics: { qps: 120 } });
    expect(result.database.metricHistory).toHaveLength(1); expect(result.database.alerts).toHaveLength(1);
    expect(result.database.logs).toHaveLength(1); expect(result.database.slowQueries).toHaveLength(1);
    expect(result.hosts).toEqual([expect.objectContaining({ server: expect.objectContaining({ serverId: 20, role: 'primary' }), evidence: expect.objectContaining({ quality: 'good' }) })]);
    expect(result.storage).toEqual([{ path: '/var/lib/mysql/ibdata1', kind: 'data-file', source: 'mysql:information_schema', hostInspectable: true }]);
    expect(result.gaps).toEqual([]);
  });

  it('records an explicit gap instead of leaking host data when server access is denied', async () => {
    const collectHostEvidence = vi.fn(async () => ({ quality: 'good' }));
    const result = await new InstanceDiagnosticContextService(dependencies({ listHosts: async () => { throw new Error('RESOURCE_FORBIDDEN'); }, collectHostEvidence })).collect(actor, 7);
    expect(result.hosts).toEqual([]); expect(result.gaps).toContainEqual(expect.objectContaining({ code: 'HOST_EVIDENCE_FORBIDDEN' })); expect(collectHostEvidence).not.toHaveBeenCalled();
  });

  it('does not call either host dependency when servers:view is missing', async () => {
    const listHosts = vi.fn(dependencies().listHosts), collectHostEvidence = vi.fn(dependencies().collectHostEvidence);
    const result = await new InstanceDiagnosticContextService(dependencies({ listHosts, collectHostEvidence }))
      .collect({ ...actor, permissions: Object.freeze(['instance:view', 'metric:view', 'alert:view', 'log:view']) }, 7);
    expect(listHosts).not.toHaveBeenCalled(); expect(collectHostEvidence).not.toHaveBeenCalled(); expect(result.hosts).toEqual([]);
    expect(result.database).toMatchObject({ realtimeMetrics: { qps: 120 }, metricHistory: [expect.objectContaining({ qps: 100 })], alerts: [expect.objectContaining({ id: 31 })], logs: [expect.objectContaining({ id: 41 })], slowQueries: [expect.objectContaining({ id: 51 })] });
    expect(result.gaps).toContainEqual(expect.objectContaining({ code: 'HOST_EVIDENCE_FORBIDDEN' }));
  });

  it('records missing relations and per-host failures without discarding database evidence', async () => {
    await expect(new InstanceDiagnosticContextService(dependencies({ listHosts: async () => [] })).collect(actor, 7)).resolves.toMatchObject({ database: { realtimeMetrics: { qps: 120 } }, gaps: [expect.objectContaining({ code: 'HOST_RELATION_MISSING' })] });
    const result = await new InstanceDiagnosticContextService(dependencies({ collectHostEvidence: async () => { throw new Error('SSH_COMMAND_TIMEOUT'); } })).collect(actor, 7);
    expect(result.hosts[0]).toMatchObject({ evidence: null });
    expect(result.gaps).toContainEqual(expect.objectContaining({ code: 'SSH_COMMAND_TIMEOUT', resource: { type: 'server', id: 20 } }));
  });

  it('pushes every evidence limit into the real dependency boundary and unwraps service results', async () => {
    const getMetricHistory = vi.fn(async () => [{ qps: 101 }]), getAlerts = vi.fn(async () => ({ items: [{ id: 32 }] }));
    const getLogs = vi.fn(async () => ({ logs: [{ id: 42, message: 'bounded' }] })), getSlowQueries = vi.fn(async () => [{ id: 52 }]);
    const discoverStorage = vi.fn(async () => ({ descriptors: [{ path: '/data/orders.db', kind: 'data-file', source: 'database', hostInspectable: true }], gaps: [{ code: 'STORAGE_DISCOVERY_LIMIT_REACHED', source: 'database' }] }));
    const now = new Date('2026-08-10T00:00:00.000Z'), start = new Date('2026-08-09T00:00:00.000Z');
    const result = await new InstanceDiagnosticContextService(dependencies({ getMetricHistory, getAlerts, getLogs, getSlowQueries, discoverStorage } as any)).collect(actor, 7, now);
    expect(getMetricHistory).toHaveBeenCalledWith(7, start, now, 288, actor); expect(getAlerts).toHaveBeenCalledWith(7, 50, actor);
    expect(getLogs).toHaveBeenCalledWith(7, start, now, 50); expect(getSlowQueries).toHaveBeenCalledWith(7, 20, actor);
    expect(result.database.alerts).toEqual([{ id: 32 }]); expect(result.database.logs).toEqual([{ id: 42, message: 'bounded' }]);
    expect(result.storage).toHaveLength(1); expect(result.gaps).toContainEqual(expect.objectContaining({ scope: 'storage', code: 'STORAGE_DISCOVERY_LIMIT_REACHED', source: 'database' }));
  });

  it('omits unauthorized database sections without calling their dependencies', async () => {
    const fns = { getRealtimeMetrics: vi.fn(async () => ({ qps: 120 })), getMetricHistory: vi.fn(async () => [{ qps: 101 }]), getAlerts: vi.fn(async () => ({ items: [{ id: 32 }] })), getLogs: vi.fn(async () => ({ logs: [{ id: 42 }] })), getSlowQueries: vi.fn(async () => [{ id: 52 }]) };
    const result = await new InstanceDiagnosticContextService(dependencies(fns)).collect({ ...actor, permissions: Object.freeze(['instance:view', 'servers:view']) }, 7);
    for (const fn of Object.values(fns)) expect(fn).not.toHaveBeenCalled();
    expect(result.database).toMatchObject({ instance: { id: 7 }, realtimeMetrics: null, metricHistory: [], alerts: [], logs: [], slowQueries: [] });
    expect(result.storage).toHaveLength(1); expect(result.hosts).toHaveLength(1);
    expect(result.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ section: 'realtime', code: 'METRIC_EVIDENCE_FORBIDDEN' }), expect.objectContaining({ section: 'history', code: 'METRIC_EVIDENCE_FORBIDDEN' }),
      expect.objectContaining({ section: 'slowQueries', code: 'METRIC_EVIDENCE_FORBIDDEN' }), expect.objectContaining({ section: 'alerts', code: 'ALERT_EVIDENCE_FORBIDDEN' }),
      expect.objectContaining({ section: 'logs', code: 'LOG_EVIDENCE_FORBIDDEN' }),
    ]));
  });

  it('records an explicit gap when realtime metrics are absent', async () => {
    const result = await new InstanceDiagnosticContextService(dependencies({ getRealtimeMetrics: async () => null })).collect(actor, 7);
    expect(result.database.realtimeMetrics).toBeNull(); expect(result.gaps).toContainEqual(expect.objectContaining({ section: 'realtime', code: 'REALTIME_METRICS_UNAVAILABLE' }));
  });

  it.each([
    ['metadata', { getInstance: async () => { throw new Error('INSTANCE_METADATA_UNAVAILABLE'); } }, 'INSTANCE_METADATA_UNAVAILABLE', (r: any) => r.database.instance, null],
    ['realtime', { getRealtimeMetrics: async () => { throw new Error('METRICS_BACKEND_DOWN'); } }, 'METRICS_BACKEND_DOWN', (r: any) => r.database.realtimeMetrics, null],
    ['history', { getMetricHistory: async () => { throw new Error('HISTORY_QUERY_FAILED'); } }, 'HISTORY_QUERY_FAILED', (r: any) => r.database.metricHistory, []],
    ['alerts', { getAlerts: async () => { throw new Error('ALERT_QUERY_FAILED'); } }, 'ALERT_QUERY_FAILED', (r: any) => r.database.alerts, []],
    ['logs', { getLogs: async () => { throw new Error('LOG_QUERY_FAILED'); } }, 'LOG_QUERY_FAILED', (r: any) => r.database.logs, []],
    ['slowQueries', { getSlowQueries: async () => { throw new Error('SLOW_QUERY_FAILED'); } }, 'SLOW_QUERY_FAILED', (r: any) => r.database.slowQueries, []],
    ['storage', { discoverStorage: async () => { throw new Error('STORAGE_DISCOVERY_CONNECTION_UNAVAILABLE'); } }, 'STORAGE_DISCOVERY_CONNECTION_UNAVAILABLE', (r: any) => r.storage, []],
  ])('degrades the %s section without discarding other evidence', async (_section, overrides, code, select, fallback) => {
    const result = await new InstanceDiagnosticContextService(dependencies(overrides as any)).collect(actor, 7);
    expect(select(result)).toEqual(fallback); expect(result.database.alerts).toEqual(_section === 'alerts' ? [] : [expect.objectContaining({ id: 31 })]);
    expect(result.gaps).toContainEqual(expect.objectContaining({ code }));
  });

  it('caps related hosts at 32 and collects with at most four concurrent SSH operations', async () => {
    let active = 0, maxActive = 0;
    const collectHostEvidence = vi.fn(async (serverId: number) => { active++; maxActive = Math.max(maxActive, active); await new Promise(r => setTimeout(r, 2)); active--; return { serverId, collectedAt: '2026-08-10T00:00:00.000Z', quality: 'good' }; });
    const result = await new InstanceDiagnosticContextService(dependencies({ listHosts: async () => Array.from({ length: 40 }, (_, i) => mkHost(i + 1)), collectHostEvidence })).collect(actor, 7);
    expect(result.hosts).toHaveLength(32); expect(collectHostEvidence).toHaveBeenCalledTimes(32); expect(maxActive).toBeLessThanOrEqual(4);
    expect(result.gaps).toContainEqual(expect.objectContaining({ code: 'HOST_EVIDENCE_LIMIT_REACHED' }));
  });

  it('only sends inspectable physical paths to primary and standalone hosts', async () => {
    const roles = ['primary', 'standalone', 'replica', 'shard', 'arbiter', 'unknown'] as const, requests = new Map<number, string[]>();
    const result = await new InstanceDiagnosticContextService(dependencies({
      listHosts: async () => roles.map((role, i) => ({ ...mkHost(i + 20, role), host: `db-${role}` })),
      discoverStorage: async () => ({ descriptors: [{ path: '/data/orders.db', kind: 'data-file', source: 'database', hostInspectable: true }, { path: '+DATA/ORDERS/DATAFILE/system.dbf', kind: 'data-file', source: 'database', hostInspectable: false }], gaps: [] }),
      collectHostEvidence: async (serverId, req) => { requests.set(serverId, req.paths); return { collectedAt: '2026-08-10T00:00:00.000Z', quality: 'good' }; },
    })).collect(actor, 7);
    expect(requests.get(20)).toEqual(['/data/orders.db']); expect(requests.get(21)).toEqual(['/data/orders.db']);
    for (const serverId of [22, 23, 24, 25]) expect(requests.get(serverId)).toEqual([]);
    expect(result.gaps.filter(g => g.code === 'PHYSICAL_PATH_ROLE_UNCERTAIN')).toEqual([22, 23, 24, 25].map(id => expect.objectContaining({ resource: { type: 'server', id } })));
  });

  it('recursively redacts credentials and common secret formats from the entire evidence pack', async () => {
    const serialized = JSON.stringify(await new InstanceDiagnosticContextService(dependencies({
      getInstance: async () => ({ id: 7, name: 'orders', db_type: 'mysql', password: 'hunter2', connection_string: 'postgresql://dba:uri-password@db/orders', description: 'token=plain-token' }),
      getRealtimeMetrics: async () => ({ nested: { authorization: 'Bearer bearer-secret' } }),
      getAlerts: async () => ({ items: [{ message: 'api_key=sk-ant-api-secret-value' }] }),
      getLogs: async () => ({ logs: [{ raw_content: 'aws key AKIAIOSFODNN7EXAMPLE' }] }),
      collectHostEvidence: async () => ({ collectedAt: '2026-08-10T00:00:00.000Z', quality: 'partial', nested: [{ credential: 'host-secret' }, { message: 'mysql://root:host-password@db/orders' }, { dynamic: { 'token=key-secret': 'must-redact-key' } }] }),
    })).collect(actor, 7));
    for (const sens of ['hunter2', 'uri-password', 'plain-token', 'bearer-secret', 'sk-ant-api-secret-value', 'AKIAIOSFODNN7EXAMPLE', 'host-secret', 'host-password', 'key-secret']) expect(serialized).not.toContain(sens);
    expect(serialized).toContain('[REDACTED]');
  });

  it('deterministically truncates the serialized UTF-8 pack while preserving freshness and quality metadata', async () => {
    const collectedAt = '2026-08-10T00:00:00.000Z';
    const service = new InstanceDiagnosticContextService(dependencies({
      getLogs: async () => ({ logs: Array.from({ length: 50 }, (_, id) => ({ id, message: `数据库错误-${'x'.repeat(800)}` })) }),
      collectHostEvidence: async (serverId) => ({
        schemaVersion: 1, serverId, collectedAt, expiresAt: '2026-08-10T00:05:00.000Z', quality: 'partial', truncated: false,
        metrics: { source: ['procfs'], collectedAt, quality: 'good', values: { cpu: 10 } },
        filesystems: { source: ['df'], collectedAt, quality: 'good', items: Array.from({ length: 20 }, (_, id) => ({ mount: `/data/${id}`, detail: 'x'.repeat(500) })) },
        systemLogs: { source: ['journald'], collectedAt, quality: 'partial', reason: 'SYSTEM_LOG_SOURCE_PARTIAL', entries: Array.from({ length: 50 }, (_, id) => ({ id, message: 'y'.repeat(500) })) },
        physicalFiles: { source: ['stat'], collectedAt, quality: 'good', items: Array.from({ length: 20 }, (_, id) => ({ path: `/data/file-${id}`, detail: 'z'.repeat(500) })) },
        gaps: [{ section: 'systemLogs', reason: 'SYSTEM_LOG_SOURCE_PARTIAL' }],
      }),
    }), { maxBytes: 4096 });
    const now = new Date(collectedAt), first = await service.collect(actor, 7, now), second = await service.collect(actor, 7, now), serialized = JSON.stringify(first);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(4096); expect(JSON.stringify(second)).toBe(serialized);
    expect(first.collectedAt).toBe(collectedAt); expect(first.gaps).toContainEqual(expect.objectContaining({ code: 'EVIDENCE_PACK_TRUNCATED' }));
    expect(first.hosts[0].evidence).toMatchObject({ collectedAt, quality: 'partial', systemLogs: { source: ['journald'], collectedAt, quality: 'partial', reason: 'SYSTEM_LOG_SOURCE_PARTIAL' } });
  });

  it('rejects a missing instance before collecting secondary evidence', async () => {
    const service = new InstanceDiagnosticContextService(dependencies({ getInstance: async () => null }));
    await expect(service.collect({ ...actor, instanceScopes: Object.freeze({ 404: 'read-only' as const }) }, 404)).rejects.toThrow('INSTANCE_NOT_FOUND');
  });
});

describe('SafeInstanceMetadataProvider', () => {
  it('uses a fixed parameterized public-field query and projects away credential columns', async () => {
    const execute = vi.fn(async (_sql: string, _values: unknown[]): Promise<[Array<Record<string, unknown>>, unknown[]]> => [[{
      id: 7, name: 'orders', db_type: 'mysql', environment: 'production', health_status: 'warning',
      password: 'plaintext-secret', password_encrypted: 'ciphertext', connection_string: 'mysql://operator:secret@db/orders',
    }], []]);
    const metadata = await new SafeInstanceMetadataProvider(() => ({ execute })).getInstance(7), [sql, values] = execute.mock.calls[0];
    expect(sql).toContain('FROM database_instances'); expect(sql).toContain('WHERE id = ?'); expect(sql).toContain('LIMIT 1');
    expect(sql).not.toMatch(/password|connection_string|private_key|secret/i); expect(values).toEqual([7]);
    expect(metadata).toMatchObject({ id: 7, name: 'orders', db_type: 'mysql' });
    for (const k of ['password', 'password_encrypted', 'connection_string']) expect(metadata).not.toHaveProperty(k);
  });

  it('exports a reusable production diagnostic context singleton', () => { expect(instanceDiagnosticContextService).toBeInstanceOf(InstanceDiagnosticContextService); });
});

it('rejects the full instance pack if a section swallows a read-time revocation', async () => {
  let live = actor;
  const service = new InstanceDiagnosticContextService(dependencies({ getRealtimeMetrics: async () => { live = { ...actor, instanceScopes: {} }; throw new Error('revoked'); } }), { reloadActor: async () => live });
  await expect(service.collect(actor, 7)).rejects.toThrow('POLICY_FORBIDDEN');
});

describe('MAX-402 host diagnostics budget', () => {
  const collectedAt = '2026-08-10T00:00:00.000Z';
  const diagnostics = (serverId: number) => {
    const section = (source: string) => ({ source: [source], collectedAt, expiresAt: '2026-08-10T00:05:00.000Z', validForMs: 300000, quality: 'good' as const, truncated: false, items: [] });
    const systemLogs = { ...section('journald'), items: Array.from({ length: 200 }, (_, id) => ({ timestamp: collectedAt, severity: 'warning', unit: null, identifier: null, message: String(id) + '数据库警告'.repeat(27) })) };
    const sections = { services: section('systemctl'), listeningPorts: section('ss'), topProcesses: section('ps'), systemLogs, interfaceErrors: section('/proc/net/dev') };
    return { schemaVersion: 1 as const, serverId, osType: 'rhel', collectedAt, expiresAt: systemLogs.expiresAt, validForMs: 300000, quality: 'good' as const, truncated: false, sections, serviceStatus: sections.services, listeningPorts: sections.listeningPorts, topProcesses: sections.topProcesses, recentSystemLogs: systemLogs, interfaceErrors: sections.interfaceErrors, gaps: [] };
  };

  it('retains database facts and all 16 hosts when duplicated diagnostic logs exceed the default budget', async () => {
    const host = mkHost(20, 'primary', 'DB A'), original = diagnostics(20);
    const service = new InstanceDiagnosticContextService(dependencies({ listHosts: async () => Array.from({ length: 16 }, (_, i) => ({ ...host, serverId: i + 20 })), collectServerDiagnostics: async id => (id === 20 ? original : diagnostics(id)) }));
    const result = await service.collect(actor, 7, new Date(collectedAt));
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(EVIDENCE_PACK_MAX_BYTES);
    expect(result.database.instance).toMatchObject({ id: 7, name: 'orders' }); expect(result.database.realtimeMetrics).toMatchObject({ qps: 120 });
    expect(result.database.alerts).toHaveLength(1); expect(result.database.logs).toHaveLength(1); expect(result.hosts).toHaveLength(16);
    for (const h of result.hosts) {
      const diag = h.diagnostics!;
      expect(diag).toMatchObject({ serverId: h.server.serverId, collectedAt, quality: 'good' });
      expect(diag.sections.systemLogs).toMatchObject({ source: ['journald'], collectedAt }); expect(diag.recentSystemLogs).toEqual(diag.sections.systemLogs);
      if (diag.sections.systemLogs.items.length < 200) {
        expect(diag.truncated).toBe(true); expect(diag.sections.systemLogs.truncated).toBe(true);
        expect(result.gaps).toContainEqual(expect.objectContaining({ scope: 'host', code: 'HOST_DIAGNOSTICS_TRUNCATED', resource: { type: 'server', id: h.server.serverId }, source: expect.stringContaining('systemLogs') }));
      }
    }
    expect(result.gaps).toContainEqual(expect.objectContaining({ code: 'EVIDENCE_PACK_TRUNCATED' }));
    expect(original.sections.systemLogs.items).toHaveLength(200); expect(original.truncated).toBe(false);
    expect(await service.collect(actor, 7, new Date(collectedAt))).toEqual(result);
  });

  it('preserves host and database evidence on diagnostic failure and recovers on the next collection', async () => {
    const service = new InstanceDiagnosticContextService(dependencies({ collectServerDiagnostics: vi.fn().mockRejectedValueOnce(new Error('SSH_COMMAND_TIMEOUT')).mockResolvedValue(diagnostics(20)) }));
    const failed = await service.collect(actor, 7);
    expect(failed.hosts[0].evidence).not.toBeNull(); expect(failed.database.instance).toMatchObject({ id: 7 });
    expect(failed.gaps).toContainEqual(expect.objectContaining({ scope: 'host', code: 'SSH_COMMAND_TIMEOUT', resource: { type: 'server', id: 20 } }));
    const recovered = await service.collect(actor, 7);
    expect(recovered.hosts[0].diagnostics?.serverId).toBe(20); expect(recovered.gaps.some(g => g.code === 'SSH_COMMAND_TIMEOUT')).toBe(false);
  });

  it('serializes bounded diagnostics through the real host-evidence HTTP route', async () => {
    const app = Fastify(), host = mkHost(20, 'primary', 'DB A');
    const evidenceService = new InstanceDiagnosticContextService(dependencies({
      listHosts: async () => Array.from({ length: 16 }, (_, i) => ({ ...host, serverId: i + 20 })), collectServerDiagnostics: async id => diagnostics(id),
      collectHostEvidence: async serverId => ({
        schemaVersion: 1, serverId, collectedAt, expiresAt: '2026-08-10T00:05:00.000Z', quality: 'good', truncated: false,
        metrics: { source: ['procfs'], collectedAt, quality: 'good', values: {} }, filesystems: { source: ['df'], collectedAt, quality: 'good', items: [] },
        systemLogs: { source: ['journald'], collectedAt, quality: 'good', entries: [] }, physicalFiles: { source: ['stat'], collectedAt, quality: 'good', items: [] }, gaps: [],
      }),
    }));
    await registerInstanceHostRoutes(app, { verifyToken: async r => { (r as any).user = actor; }, service: {} as any, serverLookup: { getServerById: async () => null }, evidenceService });
    try {
      const response = await app.inject({ method: 'GET', url: '/api/database/instances/7/host-evidence' });
      expect(response.statusCode).toBe(200); expect(Buffer.byteLength(response.body)).toBeLessThanOrEqual(EVIDENCE_PACK_MAX_BYTES);
      const result = response.json();
      expect(result.hosts).toHaveLength(16); expect(result.database.instance).toMatchObject({ id: 7 }); expect(result.database.realtimeMetrics).toMatchObject({ qps: 120 });
      for (const h of result.hosts) { expect(h.diagnostics).toMatchObject({ serverId: h.server.serverId }); expect(h.diagnostics.recentSystemLogs).toEqual(h.diagnostics.sections.systemLogs); }
    } finally { await app.close(); }
  });

  it('summarizes unexpected section payloads without erasing database identity or hosts', async () => {
    const result = await new InstanceDiagnosticContextService(dependencies({ collectServerDiagnostics: async id => ({ ...diagnostics(id), unexpected: Array.from({ length: 1000 }, () => 'x'.repeat(400)) }) })).collect(actor, 7, new Date(collectedAt));
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(EVIDENCE_PACK_MAX_BYTES);
    expect(result.database.instance).toMatchObject({ id: 7 }); expect(result.database.realtimeMetrics).toMatchObject({ qps: 120 });
    expect(result.hosts).toHaveLength(1); expect(result.database.logs).toHaveLength(1); expect(result.database.alerts).toHaveLength(1);
    expect(result.hosts[0].diagnostics).toMatchObject({ truncated: true, sections: { systemLogs: { source: ['journald'], items: [] } } });
  });
});
