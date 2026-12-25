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

async function appWithAccess(permissions: string[] = ['instance:view'], instanceScopes: Record<number, string> = { 991: 'read-only' }, env: NodeJS.ProcessEnv = {}) {
  const app = Fastify();
  await registerHttpSecurity(app, env);
  const verifyToken = async (req: any) => { req.user = { permissions, instanceScopes }; };
  await registerInstanceQueryRoutes(app, verifyToken);
  app.get('/api/database/instances/:id/databases', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, (req, rep) => handleInstanceDatabasesRequest(req, rep));
  return app;
}

describe('instance query routes serve HertzBeat snapshots and never fall back to direct DB reads', () => {
  it('serves MySQL/Oracle snapshots, returns 503 on missing/stale samples, serves on-demand schema-objects, and blocks unauthorized access', async () => {
    const fp = 'a'.repeat(64);
    vi.spyOn(snapshots, 'readDatabaseSnapshot')
      .mockResolvedValueOnce({ app: 'mysql', observedAt: Date.parse('2026-12-10T03:00:00Z'), rows: [{ 'statement-id': 'none', calls: 0, 'avg-time-ms': 0, 'total-time-ms': 0 }, { 'statement-id': fp, calls: '2.0000', 'avg-time-ms': '1.2500', 'total-time-ms': '2.5000' }], group: { id: 'workload-rank', label: '语句统计', columns: [] }, dimensions: [null, null] })
      .mockResolvedValueOnce({ app: 'oracle', observedAt: 1796871600000, group: { id: 'tablespace', label: '数据文件', columns: [{ id: 'file-id', label: '文件', type: 'text', unit: null }, { id: 'tablespace-name', label: '表空间', type: 'text', unit: null }, { id: 'bytes', label: '分配量', type: 'number', unit: 'MB' }] }, rows: [{ bytes: 512 }, { bytes: '256' }], dimensions: ['file-1', 'file-2'] });
    const app = await appWithAccess();
    try {
      const top = await app.inject('/api/database/instances/991/topsql');
      expect([top.statusCode, top.headers['x-slide-query-source'], top.json()]).toEqual([200, 'monitoring-mysql', [expect.objectContaining({ id: fp, avg_time_ms: 1.25, total_time_ms: 2.5 })]]);
      const cap = await app.inject('/api/database/instances/991/capacity');
      expect([cap.statusCode, cap.json()]).toEqual([200, expect.objectContaining({ total_size_gb: 0.75, details_unavailable: true, top_tables: [] })]);

      vi.spyOn(instanceDatabaseService, 'getInstanceById').mockResolvedValue({ id: 991, name: 'mysql-main', db_type: 'mysql', lifecycle_state: 'available' } as any);
      const sample = vi.spyOn(snapshots, 'readDatabaseSnapshot').mockImplementation(async (_id, kind) => { throw new Error(kind === 'sessions' ? 'SOURCE_NOT_BOUND' : kind === 'topsql' ? 'SOURCE_NOT_COLLECTED' : 'SOURCE_STALE'); });
      sample.mockClear();
      const schemaSpy = vi.spyOn(databaseService, 'getSchemaObjects').mockResolvedValue([{ schema: 'app', tables: [] }] as any);
      for (const [k, code] of [['sessions', 'SOURCE_NOT_BOUND'], ['topsql', 'SOURCE_NOT_COLLECTED'], ['capacity', 'SOURCE_STALE']] as const) {
        const r = await app.inject(`/api/database/instances/991/${k}`);
        expect([r.statusCode, r.json()]).toEqual([503, { error: code }]);
      }
      const sr = await app.inject('/api/database/instances/991/schema-objects');
      expect([sr.statusCode, sr.json(), sample.mock.calls.map(([, k]) => k)]).toEqual([200, [{ schema: 'app', tables: [] }], ['sessions', 'topsql', 'capacity']]);
      expect(schemaSpy).toHaveBeenCalledExactlyOnceWith(991, expect.any(Function));
    } finally { await app.close(); }

    // Unauthorized blocked before DB/snapshot calls
    for (const [perms, scopes] of [[[], { 991: 'read-only' }], [['instance:view'], {}]] as const) {
      vi.restoreAllMocks();
      const s1 = vi.spyOn(snapshots, 'readDatabaseSnapshot'), s2 = vi.spyOn(instanceDatabaseService, 'getInstanceById'), s3 = vi.spyOn(databaseService, 'getSchemaObjects'), s4 = vi.spyOn(onDemandDb, 'listDatabasesOnDemand');
      const a = await appWithAccess([...perms], scopes);
      try {
        for (const k of ['topsql', 'sessions', 'schema-objects', 'capacity', 'databases']) expect((await a.inject(`/api/database/instances/991/${k}`)).statusCode).toBe(403);
        expect([s1, s2, s3, s4].map(s => s.mock.calls.length)).toEqual([0, 0, 0, 0]);
      } finally { await a.close(); }
    }
  });

  it('handles production unavailable/missing/deleting/deleted/concurrent-delete and non-connection errors (#1260)', async () => {
    const prodEnv = { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' };
    const getInst = vi.spyOn(instanceDatabaseService, 'getInstanceById');
    const schemaSpy = vi.spyOn(databaseService, 'getSchemaObjects');
    const listDbs = vi.spyOn(databaseService, 'listDatabases');
    const listOnDemand = vi.spyOn(onDemandDb, 'listDatabasesOnDemand');

    const app = await appWithAccess(['*'], {}, prodEnv);
    try {
      // Missing 404 & deleting/deleted 410 before touching DB
      getInst.mockResolvedValue(null);
      for (const ep of ['schema-objects', 'databases']) {
        const r = await app.inject(`/api/database/instances/99999/${ep}`);
        expect([r.statusCode, r.json()]).toEqual([404, { error: '实例不存在' }]);
      }
      for (const st of ['deleting', 'deleted'] as const) {
        getInst.mockResolvedValue({ id: 991, lifecycle_state: st } as any);
        for (const ep of ['schema-objects', 'databases']) {
          const r = await app.inject(`/api/database/instances/991/${ep}`);
          expect([r.statusCode, r.json()]).toEqual([410, { error: 'INSTANCE_REMOVED', lifecycle_state: st }]);
        }
      }
      expect([schemaSpy, listDbs, listOnDemand].map(s => s.mock.calls.length)).toEqual([0, 0, 0]);

      // Unreachable -> 503 with unmasked code
      getInst.mockResolvedValue({ id: 991, name: 'pg-unreachable', db_type: 'postgresql', lifecycle_state: 'available' } as any);
      schemaSpy.mockImplementationOnce(async (_id, cb) => { cb?.('not-connected'); return null; });
      listDbs.mockResolvedValueOnce(null);
      expect([(await app.inject('/api/database/instances/991/schema-objects')).statusCode, (await app.inject('/api/database/instances/991/databases')).json()]).toEqual([503, { error: 'SOURCE_UNAVAILABLE' }]);
      schemaSpy.mockImplementationOnce(async (_id, cb) => { cb?.('not-connected'); return null; });
      expect((await app.inject('/api/database/instances/991/schema-objects')).json()).toEqual({ error: '无法获取结构目录，实例未连接', code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' });

      // Concurrent delete between pre-check and failure
      getInst.mockResolvedValueOnce({ id: 991, lifecycle_state: 'available' } as any).mockResolvedValueOnce({ id: 991, lifecycle_state: 'deleting' } as any);
      schemaSpy.mockImplementationOnce(async (_id, cb) => { cb?.('read-failed'); return null; });
      expect((await app.inject('/api/database/instances/991/schema-objects')).json()).toEqual({ error: 'INSTANCE_REMOVED', lifecycle_state: 'deleting' });
      getInst.mockResolvedValueOnce({ id: 991, lifecycle_state: 'available' } as any).mockResolvedValueOnce({ id: 991, lifecycle_state: 'deleted' } as any);
      listDbs.mockResolvedValueOnce(null);
      expect((await app.inject('/api/database/instances/991/databases')).json()).toEqual({ error: 'INSTANCE_REMOVED', lifecycle_state: 'deleted' });

      // Successful databases & non-connection schema issues
      getInst.mockResolvedValue({ id: 991, name: 'mysql-main', db_type: 'mysql', lifecycle_state: 'available' } as any);
      listDbs.mockResolvedValueOnce(['app', 'analytics']);
      expect((await app.inject('/api/database/instances/991/databases')).json()).toEqual(['app', 'analytics']);
      for (const [issue, status, error] of [['source-forbidden', 424, 'SOURCE_PERMISSION_DENIED'], ['source-unavailable', 503, 'SOURCE_UNAVAILABLE'], ['read-failed', 502, 'SOURCE_READ_FAILED']] as const) {
        schemaSpy.mockImplementationOnce(async (_id, cb) => { cb?.(issue); return null; });
        const r = await app.inject('/api/database/instances/991/schema-objects');
        expect([r.statusCode, r.json()]).toEqual([status, { error }]);
      }
    } finally { await app.close(); }
  });
});
