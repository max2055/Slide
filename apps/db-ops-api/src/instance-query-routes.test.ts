import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { databaseService } from './database-service.js';
import { instanceDatabaseService } from './instance-database-service.js';
import * as onDemandDb from './on-demand-db.js';
import * as snapshots from './monitoring/hertzbeat/database-snapshots.js';
import { requirePermission } from './auth/require-permission.js';
import { requireInstanceAccess } from './auth/require-instance-access.js';
import { handleInstanceDatabasesRequest, registerInstanceQueryRoutes } from './instance-query-routes.js';
import { registerHttpSecurity } from './security/http-security.js';
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
async function appWithAccess(
  permissions: string[] = ['instance:view'],
  instanceScopes: Record<number, string> = { 991: 'read-only' },
  env: NodeJS.ProcessEnv = {},
) {
  const app = Fastify();
  await registerHttpSecurity(app, env);
  const verifyToken = async (request: any) => { request.user = { permissions, instanceScopes }; };
  await registerInstanceQueryRoutes(app, verifyToken);
  app.get(
    '/api/database/instances/:id/databases',
    { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] },
    async (request, reply) => handleInstanceDatabasesRequest(request, reply),
  );
  return app;
}
describe('instance query routes serve HertzBeat snapshots and never fall back to direct DB reads', () => {
  it('preserves MySQL timer decimals and reads only the approved monitoring snapshot', async () => {
    const fallback = vi.spyOn(databaseService, 'getSlowQueries');
    const observedAt = Date.parse('2026-12-10T03:00:00Z');
    const fingerprint = 'a'.repeat(64);
    vi.spyOn(snapshots, 'readDatabaseSnapshot').mockResolvedValue({ app: 'mysql', observedAt, rows: [
      { 'statement-id': 'none', calls: 0, 'avg-time-ms': 0, 'total-time-ms': 0 },
      { 'statement-id': fingerprint, calls: '2.0000', 'avg-time-ms': '1.2500', 'total-time-ms': '2.5000' },
    ], group: { id: 'workload-rank', label: '语句统计', columns: [] }, dimensions: [null, null] });
    const app = await appWithAccess();
    try {
      const response = await app.inject('/api/database/instances/991/topsql');
      expect(response.statusCode).toBe(200);
      expect(response.headers['x-slide-query-source']).toBe('monitoring-mysql');
      expect(response.json()).toEqual([expect.objectContaining({ id: fingerprint, avg_time_ms: 1.25, total_time_ms: 2.5 })]);
      expect(fallback).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('keeps missing or stale monitoring samples off legacy DB reads while restoring on-demand schema-objects', async () => {
    vi.spyOn(instanceDatabaseService, 'getInstanceById').mockResolvedValue({
      id: 991,
      name: 'mysql-main',
      db_type: 'mysql',
      lifecycle_state: 'available',
    } as any);
    const sample = vi.spyOn(snapshots, 'readDatabaseSnapshot').mockImplementation(async (_id, kind) => {
      throw new Error(kind === 'sessions' ? 'SOURCE_NOT_BOUND' : kind === 'topsql' ? 'SOURCE_NOT_COLLECTED' : 'SOURCE_STALE');
    });
    const legacy = [vi.spyOn(databaseService, 'getActiveSessions'), vi.spyOn(databaseService, 'getSlowQueries'),
      vi.spyOn(databaseService, 'getCapacityInfo')];
    const schemaSpy = vi.spyOn(databaseService, 'getSchemaObjects').mockResolvedValue([{ schema: 'app', tables: [] }] as any);
    const app = await appWithAccess();
    try {
      for (const [kind, code] of Object.entries({ sessions: 'SOURCE_NOT_BOUND', topsql: 'SOURCE_NOT_COLLECTED',
        capacity: 'SOURCE_STALE' })) {
        const response = await app.inject(`/api/database/instances/991/${kind}`);
        expect(response.statusCode).toBe(503);
        expect(response.json()).toEqual({ error: code });
      }
      const schemaResp = await app.inject('/api/database/instances/991/schema-objects');
      expect(schemaResp.statusCode).toBe(200);
      expect(schemaResp.json()).toEqual([{ schema: 'app', tables: [] }]);
      expect(schemaSpy).toHaveBeenCalledExactlyOnceWith(991, expect.any(Function));
      expect(sample.mock.calls.map(([, kind]) => kind)).toEqual(['sessions', 'topsql', 'capacity']);
      for (const method of legacy) expect(method).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('projects approved Oracle capacity samples with a single unit conversion', async () => {
    vi.spyOn(snapshots, 'readDatabaseSnapshot').mockResolvedValue({ app: 'oracle', observedAt: 1796871600000,
      group: { id: 'tablespace', label: '数据文件', columns: [
        { id: 'file-id', label: '文件', type: 'text', unit: null },
        { id: 'tablespace-name', label: '表空间', type: 'text', unit: null },
        { id: 'bytes', label: '分配量', type: 'number', unit: 'MB' },
      ] }, rows: [{ bytes: 512 }, { bytes: '256' }], dimensions: ['file-1', 'file-2'],
    });
    const app = await appWithAccess();
    try {
      const response = await app.inject('/api/database/instances/991/capacity');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ total_size_gb: 0.75, details_unavailable: true, top_tables: [] });
    } finally { await app.close(); }
  });

  it.each([['no permission', [], { 991: 'read-only' }], ['no instance access', ['instance:view'], {}]] as const)('blocks %s before querying monitoring snapshots or instance existence', async (_name, permissions, scopes) => {
    const sample = vi.spyOn(snapshots, 'readDatabaseSnapshot');
    const getInstanceSpy = vi.spyOn(instanceDatabaseService, 'getInstanceById');
    const schemaSpy = vi.spyOn(databaseService, 'getSchemaObjects');
    const listDbsOnDemandSpy = vi.spyOn(onDemandDb, 'listDatabasesOnDemand');
    const app = await appWithAccess([...permissions], scopes);
    try {
      for (const kind of ['topsql', 'sessions', 'schema-objects', 'capacity', 'databases']) {
        expect((await app.inject(`/api/database/instances/991/${kind}`)).statusCode).toBe(403);
      }
      expect(sample).not.toHaveBeenCalled();
      expect(getInstanceSpy).not.toHaveBeenCalled();
      expect(schemaSpy).not.toHaveBeenCalled();
      expect(listDbsOnDemandSpy).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('returns 503 with unmasked connection-unavailable semantics in production when an existing instance cannot connect (#1260)', async () => {
    vi.spyOn(instanceDatabaseService, 'getInstanceById').mockResolvedValue({
      id: 991,
      name: 'pg-unreachable',
      db_type: 'postgresql',
      lifecycle_state: 'available',
    } as any);
    vi.spyOn(databaseService, 'getSchemaObjects').mockImplementation(async (_id, onUnavailable) => {
      onUnavailable?.('not-connected');
      return null;
    });
    vi.spyOn(databaseService, 'listDatabases').mockResolvedValue(null);

    const app = await appWithAccess(
      ['instance:view'],
      { 991: 'read-only' },
      { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' },
    );
    try {
      const schemaResp = await app.inject('/api/database/instances/991/schema-objects');
      expect(schemaResp.statusCode).toBe(503);
      expect(schemaResp.json()).toEqual({
        error: '无法获取结构目录，实例未连接',
        code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE',
      });

      const dbResp = await app.inject('/api/database/instances/991/databases');
      expect(dbResp.statusCode).toBe(503);
      expect(dbResp.json()).toEqual({ error: 'SOURCE_UNAVAILABLE' });
    } finally { await app.close(); }
  });

  it('rejects missing (404), deleting (410), and deleted (410) instances before touching on-demand DB connections (#1260)', async () => {
    const schemaSpy = vi.spyOn(databaseService, 'getSchemaObjects');
    const listDbsSpy = vi.spyOn(databaseService, 'listDatabases');
    const listDbsOnDemandSpy = vi.spyOn(onDemandDb, 'listDatabasesOnDemand');
    const getInstanceSpy = vi.spyOn(instanceDatabaseService, 'getInstanceById');

    const app = await appWithAccess(
      ['*'],
      {},
      { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' },
    );
    try {
      getInstanceSpy.mockResolvedValue(null);
      const missingSchema = await app.inject('/api/database/instances/99999/schema-objects');
      expect(missingSchema.statusCode).toBe(404);
      expect(missingSchema.json()).toEqual({ error: '实例不存在' });

      const missingDbs = await app.inject('/api/database/instances/99999/databases');
      expect(missingDbs.statusCode).toBe(404);
      expect(missingDbs.json()).toEqual({ error: '实例不存在' });

      for (const lifecycleState of ['deleting', 'deleted'] as const) {
        getInstanceSpy.mockResolvedValue({ id: 991, lifecycle_state: lifecycleState } as any);
        const removedSchema = await app.inject('/api/database/instances/991/schema-objects');
        expect(removedSchema.statusCode).toBe(410);
        expect(removedSchema.json()).toEqual({ error: 'INSTANCE_REMOVED', lifecycle_state: lifecycleState });

        const removedDbs = await app.inject('/api/database/instances/991/databases');
        expect(removedDbs.statusCode).toBe(410);
        expect(removedDbs.json()).toEqual({ error: 'INSTANCE_REMOVED', lifecycle_state: lifecycleState });
      }

      expect(schemaSpy).not.toHaveBeenCalled();
      expect(listDbsSpy).not.toHaveBeenCalled();
      expect(listDbsOnDemandSpy).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('catches concurrent instance deletion between pre-check and DB failure even for non-connection issues (#1260)', async () => {
    const getInstanceSpy = vi.spyOn(instanceDatabaseService, 'getInstanceById');
    const schemaSpy = vi.spyOn(databaseService, 'getSchemaObjects').mockImplementation(async (_id, onUnavailable) => {
      onUnavailable?.('read-failed');
      return null;
    });
    vi.spyOn(databaseService, 'listDatabases').mockResolvedValue(null);

    const app = await appWithAccess(
      ['instance:view'],
      { 991: 'read-only' },
      { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' },
    );
    try {
      getInstanceSpy
        .mockResolvedValueOnce({ id: 991, lifecycle_state: 'available' } as any)
        .mockResolvedValueOnce({ id: 991, lifecycle_state: 'deleting' } as any);
      const schemaResp = await app.inject('/api/database/instances/991/schema-objects');
      expect(schemaResp.statusCode).toBe(410);
      expect(schemaResp.json()).toEqual({ error: 'INSTANCE_REMOVED', lifecycle_state: 'deleting' });
      expect(schemaSpy).toHaveBeenCalledTimes(1);

      getInstanceSpy
        .mockResolvedValueOnce({ id: 991, lifecycle_state: 'available' } as any)
        .mockResolvedValueOnce({ id: 991, lifecycle_state: 'deleted' } as any);
      const dbResp = await app.inject('/api/database/instances/991/databases');
      expect(dbResp.statusCode).toBe(410);
      expect(dbResp.json()).toEqual({ error: 'INSTANCE_REMOVED', lifecycle_state: 'deleted' });
    } finally { await app.close(); }
  });

  it('preserves non-connection schema-objects issues and successful databases reads (#1260)', async () => {
    vi.spyOn(instanceDatabaseService, 'getInstanceById').mockResolvedValue({
      id: 991,
      name: 'mysql-main',
      db_type: 'mysql',
      lifecycle_state: 'available',
    } as any);
    vi.spyOn(databaseService, 'listDatabases').mockResolvedValue(['app', 'analytics']);
    const schemaSpy = vi.spyOn(databaseService, 'getSchemaObjects');

    const app = await appWithAccess(
      ['instance:view'],
      { 991: 'read-only' },
      { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' },
    );
    try {
      const dbResp = await app.inject('/api/database/instances/991/databases');
      expect(dbResp.statusCode).toBe(200);
      expect(dbResp.json()).toEqual(['app', 'analytics']);

      for (const [issue, status, error] of [
        ['source-forbidden', 424, 'SOURCE_PERMISSION_DENIED'],
        ['source-unavailable', 503, 'SOURCE_UNAVAILABLE'],
        ['read-failed', 502, 'SOURCE_READ_FAILED'],
      ] as const) {
        schemaSpy.mockImplementationOnce(async (_id, onUnavailable) => {
          onUnavailable?.(issue);
          return null;
        });
        const resp = await app.inject('/api/database/instances/991/schema-objects');
        expect(resp.statusCode).toBe(status);
        expect(resp.json()).toEqual({ error });
      }
    } finally { await app.close(); }
  });
});
