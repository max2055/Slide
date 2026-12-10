import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseService } from './database-service.js';
import * as snapshots from './monitoring/hertzbeat/database-snapshots.js';
import { registerInstanceQueryRoutes } from './instance-query-routes.js';
import { registerHttpSecurity } from './security/http-security.js';
beforeEach(() => vi.spyOn(snapshots, 'databaseMonitoringOnly').mockResolvedValue(false));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
async function appWithAccess(permissions: string[] = ['instance:view'], instanceScopes: Record<number, string> = { 991: 'read-only' }) {
  const app = Fastify();
  await registerHttpSecurity(app, {});
  await registerInstanceQueryRoutes(app, async request => { (request as any).user = { permissions, instanceScopes }; });
  return app;
}
describe('instance query routes keep array success and unavailable distinct', () => {
  it('preserves MySQL timer decimals and reads only the approved monitoring snapshot', async () => {
    vi.mocked(snapshots.databaseMonitoringOnly).mockResolvedValue(true);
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

  it('keeps missing or stale samples off all legacy database reads in cutover', async () => {
    vi.stubEnv('SLIDE_HERTZBEAT_MONITORING_CUTOVER', 'true');
    const sample = vi.spyOn(snapshots, 'readDatabaseSnapshot').mockImplementation(async (_id, kind) => {
      throw new Error(kind === 'sessions' ? 'SOURCE_NOT_BOUND' : kind === 'topsql' ? 'SOURCE_NOT_COLLECTED' : 'SOURCE_STALE');
    });
    const legacy = [vi.spyOn(databaseService, 'getActiveSessions'), vi.spyOn(databaseService, 'getSlowQueries'),
      vi.spyOn(databaseService, 'getSchemaObjects'), vi.spyOn(databaseService, 'getCapacityInfo')];
    const app = await appWithAccess();
    try {
      for (const [kind, code] of Object.entries({ sessions: 'SOURCE_NOT_BOUND', topsql: 'SOURCE_NOT_COLLECTED',
        capacity: 'SOURCE_STALE', 'schema-objects': 'SOURCE_NOT_COLLECTED' })) {
        const response = await app.inject(`/api/database/instances/991/${kind}`);
        expect(response.statusCode).toBe(503);
        expect(response.json()).toEqual({ error: code });
      }
      expect(sample.mock.calls.map(([, kind]) => kind)).toEqual(['sessions', 'topsql', 'capacity']);
      for (const method of legacy) expect(method).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('projects approved Oracle capacity samples with a single unit conversion', async () => {
    vi.stubEnv('SLIDE_HERTZBEAT_MONITORING_CUTOVER', 'true');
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

  it('keeps the array body and attaches the actual fallback source', async () => {
    vi.spyOn(databaseService, 'getSlowQueries').mockImplementation(async (_id, _limit, source) => { source?.('mysql-slow-log'); return []; });
    const app = await appWithAccess();
    try {
      const response = await app.inject('/api/database/instances/991/topsql');
      expect(response.statusCode).toBe(200); expect(response.json()).toEqual([]);
      expect(response.headers['x-slide-query-source']).toBe('mysql-slow-log');
    } finally { await app.close(); }
  });
  it('returns successful arrays over an actual HTTP socket and limits topsql to ten', async () => {
    const slow = vi.spyOn(databaseService, 'getSlowQueries').mockImplementation(async (_id, _limit, source) => {
      source?.('mysql-performance-schema');
      return [];
    });
    vi.spyOn(databaseService, 'getActiveSessions').mockResolvedValue([{ id: 7 }]);
    const app = await appWithAccess();
    await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const base = app.listeningOrigin + '/api/database/instances/991/';
      const top = await fetch(base + 'topsql?limit=80');
      expect(top.status).toBe(200);
      expect(await top.json()).toEqual([]);
      expect(top.headers.get('x-slide-query-source')).toBe('mysql-performance-schema');
      expect(slow.mock.calls[0][1]).toBe(10);
      const sessions = await fetch(base + 'sessions');
      expect(sessions.status).toBe(200);
      expect(await sessions.json()).toEqual([{ id: 7 }]);
    } finally { await app.close(); }
  });
  it('reads Oracle 11g sessions without using USER as a column alias', async () => {
    const execute = vi.fn(async (sql: string) => {
      expect(sql).toMatch(/s\.username,/);
      expect(sql).toMatch(/ORDER BY s\.last_call_et DESC\s*\) WHERE ROWNUM <= 50/);
      return { rows: [[17, 11, 'reader', 'fixture', 'sql-client', 'ACTIVE', 'sql-key', null, 3]] };
    });
    const connections = (databaseService as unknown as { connections: Map<number, unknown> }).connections;
    connections.set(991, { id: 991, connected: true, db_type: 'oracle', oraclePool: {}, oracleConnection: { execute } });
    const app = await appWithAccess();
    try {
      const response = await app.inject('/api/database/instances/991/sessions');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([{
        id: 17, serial_num: 11, user: 'reader', host: 'fixture', program: 'sql-client',
        command: 'ACTIVE', state: 'ACTIVE', time_seconds: 3, query: null,
      }]);
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      connections.delete(991);
      await app.close();
    }
  });

  it.each([
    ['source-forbidden', 424, 'SOURCE_PERMISSION_DENIED'],
    ['source-unavailable', 503, 'SOURCE_UNAVAILABLE'],
    ['read-failed', 502, 'SOURCE_READ_FAILED'],
  ] as const)('%s is distinct from no connection and from object permissions', async (issue, status, error) => {
    vi.spyOn(databaseService, 'getSlowQueries').mockImplementation(async (_id, _limit, _source, report) => {
      report?.(issue);
      return null;
    });
    const app = await appWithAccess();
    try {
      const response = await app.inject('/api/database/instances/991/topsql');
      expect(response.statusCode).toBe(status);
      expect(response.json()).toEqual({ error });
    } finally { await app.close(); }
  });
  it.each(['topsql', 'sessions'])('%s unavailable does not return a successful empty array', async kind => {
    vi.spyOn(databaseService, kind === 'topsql' ? 'getSlowQueries' : 'getActiveSessions').mockResolvedValue(null);
    const app = await appWithAccess();
    try { const response = await app.inject(`/api/database/instances/991/${kind}`); expect(response.statusCode).toBe(404); expect(response.json()).toHaveProperty('error'); }
    finally { await app.close(); }
  });
  it.each([['no permission', [], { 991: 'read-only' }], ['no instance access', ['instance:view'], {}]] as const)('blocks %s before querying either source', async (_name, permissions, scopes) => {
    const slow = vi.spyOn(databaseService, 'getSlowQueries'), sessions = vi.spyOn(databaseService, 'getActiveSessions');
    const app = await appWithAccess([...permissions], scopes);
    try {
      for (const kind of ['topsql', 'sessions']) expect((await app.inject(`/api/database/instances/991/${kind}`)).statusCode).toBe(403);
      expect(slow).not.toHaveBeenCalled(); expect(sessions).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});

describe('instance structure and capacity read failures', () => {
  it.each([
    ['schema-objects', 'getSchemaObjects'], ['capacity', 'getCapacityInfo'],
  ] as const)('keeps %s failure classes through the HTTP error sanitization hook', async (kind, method) => {
    const load = vi.spyOn(databaseService, method).mockImplementation(async (_id, report) => {
      report?.('not-connected');
      return null;
    });
    const app = await appWithAccess();
    try {
      const url = `/api/database/instances/991/${kind}`;
      const disconnected = await app.inject(url);
      expect(disconnected.statusCode).toBe(404);
      expect(disconnected.json()).toMatchObject({ code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' });

      for (const [issue, status, error] of [
        ['source-forbidden', 424, 'SOURCE_PERMISSION_DENIED'],
        ['source-unavailable', 503, 'SOURCE_UNAVAILABLE'],
        ['read-failed', 502, 'SOURCE_READ_FAILED'],
      ] as const) {
        load.mockImplementationOnce(async (_id, report) => { report?.(issue); return null; });
        const response = await app.inject(url);
        expect(response.statusCode).toBe(status);
        expect(response.json()).toEqual({ error });
      }
    } finally {
      await app.close();
    }
  });

  it('keeps an empty schema and partial capacity as successful GET results', async () => {
    vi.spyOn(databaseService, 'getSchemaObjects').mockResolvedValue([]);
    const partial = { details_unavailable: true, top_tables: [{ name: 'known', size_gb: 0.25 }] };
    vi.spyOn(databaseService, 'getCapacityInfo').mockResolvedValue(partial);
    const app = await appWithAccess();
    try {
      const base = '/api/database/instances/991/';
      const schema = await app.inject(base + 'schema-objects');
      const capacity = await app.inject(base + 'capacity');
      expect(schema.statusCode).toBe(200);
      expect(schema.json()).toEqual([]);
      expect(capacity.statusCode).toBe(200);
      expect(capacity.json()).toEqual(partial);
    } finally {
      await app.close();
    }
  });

  it('checks resource access before reading structure and capacity', async () => {
    const schema = vi.spyOn(databaseService, 'getSchemaObjects');
    const capacity = vi.spyOn(databaseService, 'getCapacityInfo');
    const app = await appWithAccess(['instance:view'], {});
    try {
      for (const kind of ['schema-objects', 'capacity']) {
        expect((await app.inject(`/api/database/instances/991/${kind}`)).statusCode).toBe(403);
      }
      expect(schema).not.toHaveBeenCalled();
      expect(capacity).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
