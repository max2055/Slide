import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVerifyToken } from './auth-middleware.js';
import { databaseService } from './database-service.js';
import { registerQueryAnalysisRoutes } from './query-analysis-routes.js';
const connections = (databaseService as any).connections as Map<number, any>;
afterEach(() => { connections.delete(99537); vi.restoreAllMocks(); });
function install(query: ReturnType<typeof vi.fn>, db_type = 'mysql') {
  connections.set(99537, { id: 99537, connected: true, db_type, pool: { query }, pgClient: { query } });
}
describe('MAX-537 / #669 QAN executable samples', () => {
  it('returns a sample separately from the digest and requires complete SQL in the selected schema', async () => {
    const query = vi.fn().mockResolvedValue([[{ fingerprint: 'SELECT ?', sql_text: 'SELECT 42', calls: 1 }]]); install(query);
    expect(await databaseService.getQueryAnalytics(99537, 5)).toEqual([{ fingerprint: 'SELECT ?', sql_text: 'SELECT 42', calls: 1 }]);
    expect(query.mock.calls[0][0]).toContain('QUERY_SAMPLE_TEXT'); expect(query.mock.calls[0][0]).toContain('OCTET_LENGTH');
    expect(query.mock.calls[0][0]).toContain('SCHEMA_NAME <=> DATABASE()'); expect(query.mock.calls[0][1]).toEqual([5]);
  });
  it.each([null, '', 'SELECT ?', 'SELECT * FROM t WHERE id = ?', 'DELETE FROM t', 'SELECT 1; DROP TABLE t'])('does not expose an unavailable or unsafe sample: %s', async sql_text => {
    install(vi.fn().mockResolvedValue([[{ fingerprint: 'digest', sql_text }]]));
    expect((await databaseService.getQueryAnalytics(99537))![0].sql_text).toBeNull();
  });
  it('preserves a literal question mark without treating it as an unbound parameter', async () => {
    install(vi.fn().mockResolvedValue([[{ fingerprint: 'SELECT ?', sql_text: "SELECT '?'" }]]));
    expect((await databaseService.getQueryAnalytics(99537))![0].sql_text).toBe("SELECT '?'");
  });
  it.each(['ER_BAD_FIELD_ERROR', 'ER_UNKNOWN_SYSTEM_VARIABLE'])('preserves statistics on older MySQL (%s) without using the digest', async code => {
    const query = vi.fn().mockRejectedValueOnce({ code }).mockResolvedValueOnce([[{ fingerprint: 'SELECT ?', sql_text: null, calls: 2 }]]); install(query);
    expect(await databaseService.getQueryAnalytics(99537)).toEqual([{ fingerprint: 'SELECT ?', sql_text: null, calls: 2 }]);
    expect(query.mock.calls[1][0]).toContain('NULL as sql_text');
  });
  it('does not retry privilege failures as version compatibility', async () => {
    const query = vi.fn().mockRejectedValue({ code: 'ER_TABLEACCESS_DENIED_ERROR' }); install(query); vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await databaseService.getQueryAnalytics(99537)).toBeNull(); expect(query).toHaveBeenCalledTimes(1);
  });
  it('does not treat normalized PostgreSQL statements as executable SQL', async () => {
    install(vi.fn().mockResolvedValue({ rows: [{ fingerprint: 'SELECT $1', calls: 1 }] }), 'postgresql');
    expect((await databaseService.getQueryAnalytics(99537))![0].sql_text).toBeNull();
  });
});

describe('#1119 QAN reads through the production HTTP route', () => {
  let app: FastifyInstance;
  let url: string;
  const headers = { authorization: 'Bearer reader' };
  const driverDetail = 'internal SQL and connection detail from fixture';
  const execute = vi.fn();
  function installVendor(db_type: 'oracle' | 'dameng') {
    const driver = db_type === 'oracle' ? 'oracleConnection' : 'dmConnection';
    connections.set(99537, { id: 99537, connected: true, db_type, [driver]: { execute } });
  }

  beforeEach(async () => {
    execute.mockReset();
    app = Fastify();
    const verify = createVerifyToken('test', {
      authenticateAccessToken: async (token, _secret, requestId) => ({
        userId: 1, username: 'fixture', roles: [], sessionVersion: 1, requestId,
        permissions: token === 'no-permission' ? [] : ['instance:view'],
        instanceScopes: token === 'no-scope' ? {} : { 99537: 'read-only' },
      }),
    });
    await registerQueryAnalysisRoutes(app, verify);
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    url = origin + '/api/database/instances/99537/qan?limit=5';
  });
  afterEach(async () => { await app.close(); });

  describe.each(['oracle', 'dameng'] as const)('%s', vendor => {
    beforeEach(() => installVendor(vendor));

    it('preserves nonempty statistics and successful zero rows', async () => {
      const row = vendor === 'oracle' ? ['SELECT 1', 2, 4, 8, 9] : ['SELECT 1', 2, 4, 6, 8, 0];
      execute.mockResolvedValueOnce({ rows: [row] }).mockResolvedValueOnce({ rows: [] });
      const loaded = await fetch(url, { headers });
      expect(loaded.status).toBe(200);
      expect(await loaded.json()).toEqual([{
        fingerprint: 'SELECT 1', calls: 2, avg_time_ms: 4, max_time_ms: vendor === 'oracle' ? 0 : 6,
        total_time_ms: 8, rows_examined: vendor === 'oracle' ? 9 : 0,
      }]);
      const empty = await fetch(url, { headers });
      expect(empty.status).toBe(200);
      expect(await empty.json()).toEqual([]);
      expect(execute).toHaveBeenLastCalledWith(
        expect.stringContaining(vendor === 'oracle' ? 'V$SQLAREA' : 'V$SQL_HISTORY'),
        vendor === 'oracle' ? [5] : { limit: 5 },
      );
    });

    it.each([
      ['source privilege', { errorNum: 1031 }, { errCode: -5504 }, 424, 'SOURCE_PERMISSION_DENIED'],
      ['source view unavailable', { errorNum: 942 }, { errCode: -2106 }, 503, 'SOURCE_UNAVAILABLE'],
      ['lost connection', { code: 'ECONNRESET' }, { code: 'ECONNRESET' }, 503, 'SOURCE_UNAVAILABLE'],
      ['driver error', {}, {}, 502, 'SOURCE_READ_FAILED'],
      ['missing row set', null, null, 502, 'SOURCE_READ_FAILED'],
    ] as const)('reports %s without exposing driver detail', async (_kind, oracleCode, dmCode, status, error) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const code = vendor === 'oracle' ? oracleCode : dmCode;
      if (code === null) execute.mockResolvedValue({});
      else execute.mockRejectedValue(Object.assign(new Error(driverDetail), code));
      const response = await fetch(url, { headers });
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(log.mock.calls.flat().map(String).join(' ')).not.toContain(driverDetail);
    });
  });

  it.each([
    ['oracle', { errorNum: 3113 }], ['oracle', { code: 'ORA-03113' }],
    ['oracle', { code: 'NJS-500' }], ['oracle', { message: 'ORA-03135: fixture connection lost' }],
    ['dameng', { errCode: 6001 }], ['dameng', { errCode: 6060 }],
  ] as const)('reports %s native disconnect %j as a source outage', async (vendor, code) => {
    installVendor(vendor);
    execute.mockRejectedValue(Object.assign(new Error(driverDetail), code));
    const response = await fetch(url, { headers });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'SOURCE_UNAVAILABLE' });
  });

  it('preserves the unavailable-instance response when a connection cannot be opened', async () => {
    const response = await fetch(url, { headers });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: '无法获取 QAN 数据，实例可能未连接或数据库不支持', code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' });
  });

  it('redacts an unexpected service error before completing the HTTP response', async () => {
    vi.spyOn(databaseService, 'getQueryAnalytics').mockRejectedValue(new Error(driverDetail));
    const response = await fetch(url, { headers });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'SOURCE_READ_FAILED' });
  });

  it.each([
    [undefined, 401], ['Bearer no-permission', 403], ['Bearer no-scope', 403],
  ] as const)('rejects %s before reaching the database', async (authorization, status) => {
    installVendor('oracle');
    const response = await fetch(url, { headers: authorization ? { authorization } : {} });
    expect(response.status).toBe(status);
    expect(execute).not.toHaveBeenCalled();
  });
});
