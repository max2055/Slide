import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { requirePermission } from './auth/require-permission.js';
import { hasInstanceAccess } from './auth/require-instance-access.js';
import { ActorAuthenticationError } from './auth/actor-context.js';
import { PolicyError } from './resources/policy-primitives.js';
import { canReadResource } from './resources/resource-service.js';
import { registerHttpSecurity } from './security/http-security.js';
import { dbConnection } from './db-connection.js';
import { getReportAccessScope } from './report-access.js';
import { reportDatabaseService } from './report-database-service.js';
import { reportAttachmentDisposition } from './report-download.js';
import { reportExporter } from './report-exporter.js';
import { reportConfigService, ReportConfigTargetConflictError } from './report-config-database-service.js';
import { assertReportTarget } from './report-target.js';
import { InvalidReportCronError } from './report-cron.js';
import { createDeferred } from '../tests/helpers/index.js';

const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
function compileRoutes(starts: string[]) {
  const code = starts.map(start => {
    const offset = source.indexOf(`  fastify.${start}`), end = source.indexOf('\n  });', offset);
    if (offset < 0 || end < 0) throw new Error(`Missing report route: ${start}`);
    return source.slice(offset, end + '\n  });'.length);
  }).join('\n');
  return ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}
function mountRoutes(starts: string[], deps: Record<string, unknown>, app = Fastify()) {
  const all = { fastify: app, ...deps };
  new Function(...Object.keys(all), compileRoutes(starts))(...Object.values(all));
  return app;
}

describe('MAX-687 / P04 / MAX-621 report routes and target boundaries', () => {
  it.each([
    [{ permissions: ['report:view'], instanceScopes: {} }, [], []],
    [{ permissions: ['report:view', 'servers:view'], instanceScopes: { 4: 'read-only' } }, [4], null],
    [{ permissions: ['*'], instanceScopes: {} }, null, null],
    [{ permissions: ['report:view', 'report:create', 'servers:view'], instanceScopes: { 4: 'read-only', 5: 'read-only' }, resourceBoundary: { instanceIds: [4], serverIds: [9], networkDeviceIds: [] } }, [4], [9]],
    [{ permissions: [], instanceScopes: {}, resourceBoundary: { instanceIds: [], serverIds: [9], networkDeviceIds: [] } }, [], []],
  ])('passes both server-owned scopes to /api/reports/stats: %j', async (actor, instanceIds, serverIds) => {
    const service = { getReportStats: vi.fn(async () => ({ total: 0, completed: 0, running: 0, failed: 0 })) };
    const app = mountRoutes(["get('/api/reports/stats'"], { verifyToken: async (r: any) => { r.user = actor; }, requirePermission: () => async () => {}, reportDatabaseService: service, getReportAccessScope });
    try {
      expect((await app.inject({ method: 'GET', url: '/api/reports/stats' })).statusCode).toBe(200);
      expect(service.getReportStats).toHaveBeenCalledExactlyOnceWith(instanceIds, serverIds);
    } finally { await app.close(); }
  });

  it('enforces server-owned boundaries on read/delete, excludes expired reports (P04), and validates scheduled targets (MAX-621)', async () => {
    const svc = { getReportsByFilters: vi.fn(async () => []), getReportById: vi.fn(async () => null), getNotificationDeliveries: vi.fn(), deleteReport: vi.fn(async () => false), getConfigs: vi.fn(async () => []), deleteConfig: vi.fn(async () => false) };
    const actor = { permissions: ['report:view', 'report:create', 'servers:view'], instanceScopes: { 4: 'read-only', 5: 'read-only' }, resourceBoundary: { instanceIds: [4], serverIds: [9], networkDeviceIds: [] } };
    const app1 = mountRoutes(["get('/api/reports'", "get('/api/reports/configs'", "get('/api/reports/:id'", "get('/api/reports/:id/download'", "get('/api/reports/:id/notifications'", "delete('/api/reports/:id'", "delete('/api/reports/configs/:id'"], { verifyToken: async (r: any) => { r.user = actor; }, requirePermission, reportDatabaseService: svc, reportConfigService: svc, getReportAccessScope });
    try {
      const scope = { instanceIds: [4], serverIds: [9] };
      expect((await app1.inject('/api/reports?page=2&limit=1')).json()).toEqual([]);
      expect(svc.getReportsByFilters).toHaveBeenCalledWith(expect.objectContaining({ offset: 1, limit: 1 }), scope);
      expect((await app1.inject('/api/reports/configs')).json()).toEqual([]);
      expect(svc.getConfigs).toHaveBeenCalledWith(scope);
      for (const s of ['', '/download', '/notifications']) {
        const res = await app1.inject(`/api/reports/12${s}`);
        expect([res.statusCode, res.json()]).toEqual([404, { error: '报表不存在' }]);
        expect(svc.getReportById).toHaveBeenLastCalledWith(12, scope);
      }
      expect([svc.getReportById.mock.calls.length, svc.getNotificationDeliveries.mock.calls.length]).toEqual([3, 0]);
      expect((await app1.inject({ method: 'DELETE', url: '/api/reports/12' })).statusCode).toBe(404);
      expect(svc.deleteReport).toHaveBeenCalledWith(12, scope);
      actor.permissions = ['report:view', 'report:create'];
      expect((await app1.inject({ method: 'DELETE', url: '/api/reports/configs/12' })).statusCode).toBe(404);
      expect(svc.deleteConfig).toHaveBeenCalledWith(12, { ...scope, serverIds: [] });
    } finally { await app1.close(); }

    // P04 expired reports
    const now = '2026-11-25 12:00:00', row = { id: 4, instance_id: 4, name: '可下载报表', type: 'health', format: 'html', content: '<p>报表验收正文</p>', data: null, status: 'completed', expires_at: null as string | null };
    const vis = (s: string) => !s.includes('(r.expires_at IS NULL OR r.expires_at > UTC_TIMESTAMP())') || row.expires_at === null || row.expires_at > now;
    const pool = vi.spyOn(dbConnection, 'getPool').mockReturnValue({ query: async (s: string) => [vis(s) ? [row] : []], execute: async (s: string, p: number[]) => s.includes('COUNT(*)') ? [[{ total: vis(s) ? 1 : 0, completed: vis(s) ? 1 : 0, running: 0, failed: 0 }]] : [p[0] === 4 && vis(s) ? [row] : []] } as any);
    const expSpy = vi.spyOn(reportExporter, 'export');
    const app2 = mountRoutes(["get('/api/reports'", "get('/api/reports/:id'", "get('/api/reports/:id/download'", "get('/api/reports/stats'"], { verifyToken: async (r: any) => { r.user = { permissions: ['report:view'], instanceScopes: { 4: 'read-only' } }; }, requirePermission, reportDatabaseService, getReportAccessScope, reportExporter, reportAttachmentDisposition });
    try {
      for (const exp of [null, '2026-11-25 12:00:01']) {
        row.expires_at = exp;
        const dl = await app2.inject('/api/reports/4/download');
        expect([dl.statusCode, dl.body.includes(row.content), /^attachment;/.test(String(dl.headers['content-disposition'])), (await app2.inject('/api/reports/4')).json().content, (await app2.inject('/api/reports')).json().length]).toEqual([200, true, true, row.content, 1]);
      }
      const missing = await app2.inject('/api/reports/5/download'); expect(missing.statusCode).toBe(404);
      for (const exp of [now, '2026-11-25 11:59:59']) {
        row.expires_at = exp;
        for (const s of ['/download', '/download?format=json', '']) {
          const r = await app2.inject(`/api/reports/4${s}`);
          expect([r.statusCode, r.json(), r.headers['content-disposition']]).toEqual([404, missing.json(), undefined]);
        }
        expect([(await app2.inject('/api/reports')).json(), (await app2.inject('/api/reports/stats')).json()]).toEqual([[], { total: 0, completed: 0, running: 0, failed: 0 }]);
      }
      expect(expSpy).toHaveBeenCalledTimes(2);
    } finally { expSpy.mockRestore(); pool.mockRestore(); await app2.close(); }

    // MAX-621 target assertions
    for (const bad of ['701', 0, -1, 1.5, NaN, Infinity, null, undefined, true, [], {}]) expect(() => assertReportTarget({ type: 'server_health', server_id: bad })).toThrow('REPORT_CONFIG_SERVER_TARGET_INVALID');
    for (const type of ['health', 'performance', 'slow_query', 'capacity'] as const) {
      expect(() => assertReportTarget({ type, instance_id: 701 })).not.toThrow();
      expect(() => assertReportTarget({ type, server_id: 701 })).toThrow('REPORT_CONFIG_INSTANCE_TARGET_INVALID');
    }
  });

  it('handles plan edit target validation, concurrent target transfer conflicts, and manual report ID serialization', async () => {
    const svc = { getConfigById: vi.fn(async () => ({ type: 'health', instance_id: 4, server_id: null })), updateConfig: vi.fn(async () => true) };
    const actor = { permissions: ['report:create', 'servers:view'], instanceScopes: { 4: 'read-only' }, resourceBoundary: { instanceIds: [4], serverIds: [9], networkDeviceIds: [] } };
    const putDeps = (reportConfigSvc: unknown, a = actor) => ({ verifyToken: async (r: any) => { r.user = a; }, requirePermission, reportConfigService: reportConfigSvc, getReportAccessScope, hasInstanceAccess, canReadResource, assertReportTarget, notificationDatabaseService: {}, InvalidReportCronError, ReportConfigTargetConflictError, serverDatabaseService: { getServerById: async (id: number) => (id === 9 ? { id: 9 } : null) } });
    const appEdit = mountRoutes(["put('/api/reports/configs/:id'"], putDeps(svc));
    const edit = (payload: object) => appEdit.inject({ method: 'PUT', url: '/api/reports/configs/12', payload });
    const scope = { instanceIds: [4], serverIds: [9] }, orig = { type: 'health', instance_id: 4, server_id: null };
    try {
      expect((await edit({ name: 'database plan', instance_id: 4, server_id: null })).statusCode).toBe(200);
      expect(svc.updateConfig).toHaveBeenLastCalledWith(12, expect.objectContaining({ instance_id: 4, server_id: null }), scope, orig);
      expect((await edit({ name: 'metadata only' })).statusCode).toBe(200);
      expect(svc.updateConfig).toHaveBeenLastCalledWith(12, expect.objectContaining({ instance_id: undefined, server_id: undefined }), scope, orig);
      expect((await edit({ type: 'server_health', instance_id: null, server_id: 9 })).statusCode).toBe(200);
      expect(svc.updateConfig).toHaveBeenLastCalledWith(12, expect.objectContaining({ instance_id: null, server_id: 9 }), scope, orig);
      actor.resourceBoundary.serverIds.push(11);
      expect((await edit({ type: 'server_health', instance_id: null, server_id: 11 })).statusCode).toBe(404);
      actor.resourceBoundary.serverIds.pop();
      for (const [payload, status] of [
        [{ type: 'server_health', instance_id: null, server_id: 10 }, 403], [{ instance_id: 5, server_id: null }, 403],
        [{ instance_id: null, server_id: null }, 400], [{ type: 'server_health', instance_id: 4, server_id: 9 }, 400], [{ instance_id: '4', server_id: null }, 400],
      ] as const) expect((await edit(payload)).statusCode).toBe(status);
      expect(svc.updateConfig).toHaveBeenCalledTimes(3);
    } finally { await appEdit.close(); }

    // Concurrent stale partial update conflict
    for (const partial of [{ type: 'capacity' }, { instance_id: 5 }]) {
      const aConf = { permissions: ['report:create', 'servers:view'], instanceScopes: { 4: 'read-only', 5: 'read-only' }, resourceBoundary: { instanceIds: [4, 5], serverIds: [9], networkDeviceIds: [] } };
      const stored = { type: 'health', instance_id: 4 as number | null, server_id: null as number | null, cron: '@daily' };
      let reads = 0; const bothRead = createDeferred(), transferred = createDeferred();
      const execute = vi.fn(async (sql: string, params: unknown[]) => {
        if (sql.startsWith('SELECT')) { const snap = { ...stored }; if (++reads <= 2) { if (reads === 2) bothRead.resolve(); await bothRead.promise; } return [[snap]]; }
        const cols = sql.slice('UPDATE report_configs SET '.length, sql.indexOf(' WHERE')).split(', ').map(s => s.split(' = ')[0]);
        const isTransfer = cols.length === 3; if (!isTransfer) await transferred.promise;
        if (sql.includes('AND type = ? AND instance_id <=> ? AND server_id <=> ?')) {
          const [t, iid, sid] = params.slice(-3);
          if (t !== stored.type || iid !== stored.instance_id || sid !== stored.server_id) return [{ affectedRows: 0 }];
        }
        cols.forEach((c, i) => Object.assign(stored, { [c]: params[i] }));
        if (isTransfer) transferred.resolve();
        return [{ affectedRows: 1 }];
      });
      const poolSpy = vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
      const appConf = mountRoutes(["put('/api/reports/configs/:id'"], putDeps(reportConfigService, aConf));
      try {
        const [tr, cf] = await Promise.all([appConf.inject({ method: 'PUT', url: '/api/reports/configs/12', payload: { type: 'server_health', instance_id: null, server_id: 9 } }), appConf.inject({ method: 'PUT', url: '/api/reports/configs/12', payload: partial })]);
        expect([tr.statusCode, cf.statusCode, cf.json().code, stored]).toEqual([200, 409, 'REPORT_CONFIG_TARGET_CONFLICT', expect.objectContaining({ type: 'server_health', instance_id: null, server_id: 9 })]);
        const updates = execute.mock.calls.filter(([s]) => s.startsWith('UPDATE'));
        expect(updates).toHaveLength(2);
        for (const [s, p] of updates) { expect([s.includes('instance_id IN (?, ?)'), s.includes('server_id IN (?)'), p.slice(-7)]).toEqual([true, true, [12, 4, 5, 9, 'health', 4, null]]); }
      } finally { poolSpy.mockRestore(); await appConf.close(); }
    }

    // Manual report IDs with async preSerialization
    const dbSvc = { generateReport: vi.fn(async () => ({ id: 21, status: 'completed', name: 'database report' })) };
    const srvSvc = { generateAndPersist: vi.fn(async () => ({ success: true, reportId: 22 })) };
    const aGen = { permissions: ['report:create', 'servers:manage'], instanceScopes: { 4: 'read-only' } };
    const appGen = Fastify();
    await registerHttpSecurity(appGen, { NODE_ENV: 'test' });
    appGen.addHook('preSerialization', async (_req, _rep, payload) => { await new Promise<void>(r => setImmediate(r)); return payload; });
    mountRoutes(["post('/api/reports/generate'", "post('/api/servers/reports/generate'"], { verifyToken: async (r: any) => { r.user = aGen; }, requirePermission, hasInstanceAccess, reportService: dbSvc, serverReportService: srvSvc, ActorAuthenticationError, PolicyError }, appGen);
    try {
      expect((await appGen.inject({ method: 'POST', url: '/api/reports/generate', payload: { type: 'health', instanceId: 4 } })).json()).toEqual({ id: 21, status: 'completed', name: 'database report' });
      expect((await appGen.inject({ method: 'POST', url: '/api/servers/reports/generate', payload: { server_id: 9 } })).json()).toEqual({ reportId: 22, message: '报告生成并持久化成功' });
      expect(srvSvc.generateAndPersist).toHaveBeenCalledExactlyOnceWith([9], aGen);
      for (const server_id of [0, false, '', '9', -1, 1.5]) {
        const inv = await appGen.inject({ method: 'POST', url: '/api/servers/reports/generate', payload: { server_id } });
        expect([inv.statusCode, inv.json()]).toEqual([400, { error: 'SERVER_ID_INVALID' }]);
      }
      for (const payload of [{}, { server_id: null }]) {
        expect((await appGen.inject({ method: 'POST', url: '/api/servers/reports/generate', payload })).statusCode).toBe(200);
        expect(srvSvc.generateAndPersist).toHaveBeenLastCalledWith(undefined, aGen);
      }
      expect((await appGen.inject({ method: 'POST', url: '/api/reports/generate', payload: { type: 'health', instanceId: 5 } })).statusCode).toBe(403);
      aGen.permissions = [];
      expect((await appGen.inject({ method: 'POST', url: '/api/servers/reports/generate', payload: {} })).statusCode).toBe(403);
      expect([dbSvc.generateReport.mock.calls.length, srvSvc.generateAndPersist.mock.calls.length]).toEqual([1, 3]);
    } finally { await appGen.close(); }
  });
});
