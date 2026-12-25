import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scoringConfigService, DEFAULT_WEIGHTS } from './scoring-config-service.js';
import { dbConnection } from './db-connection.js';
import { requirePermission } from './auth/require-permission.js';

vi.mock('./db-connection.js', () => ({ dbConnection: { getPool: vi.fn() } }));
const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
const start = src.indexOf("  fastify.get('/api/scoring/config'");
const compiled = ts.transpileModule(src.slice(start, src.indexOf('  // 获取品牌配置', start)), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(a => a.close())); vi.restoreAllMocks(); });

function setup() {
  const app = Fastify(); apps.push(app);
  const execute = vi.fn().mockResolvedValue([{}]);
  vi.mocked(dbConnection.getPool).mockReturnValue({ execute } as any);
  new Function('fastify', 'verifyToken', 'requirePermission', 'scoringConfigService', compiled)(
    app, async (req: any) => { req.user = { permissions: ['metric:view', 'metric:manage'] }; }, requirePermission, scoringConfigService);
  return {
    execute,
    get: () => app.inject({ method: 'GET', url: '/api/scoring/config' }),
    put: (payload: unknown) => app.inject({ method: 'PUT', url: '/api/scoring/config', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(payload) }),
  };
}

describe('S08 / #369 scoring configuration HTTP contract', () => {
  it('returns defaults for missing rows, preserves stored precision, and conceals SQL read failures', async () => {
    const { get, execute } = setup();
    const weights = { availability: .355, performance: .345, capacity: .25, security: .05 };
    execute.mockResolvedValueOnce([[]]).mockResolvedValueOnce([[{ config_value: JSON.stringify(weights) }]]).mockRejectedValueOnce(new Error('SQL READ INTERNAL SENTINEL'));
    const r1 = await get(); expect(r1.statusCode).toBe(200); expect(r1.json()).toEqual(DEFAULT_WEIGHTS);
    const r2 = await get(); expect(r2.statusCode).toBe(200); expect(r2.json()).toEqual(weights);
    const r3 = await get(); expect(r3.statusCode).toBe(500); expect(r3.json()).toEqual({ error: '无法读取有效的评分权重，请检查配置后重试' });
  });

  it.each([null, 'null', 'BROKEN_PRIVATE_JSON', JSON.stringify({ availability: .35 }),
    JSON.stringify({ ...DEFAULT_WEIGHTS, security: '0.10' }), JSON.stringify({ ...DEFAULT_WEIGHTS, capacity: .25 })])('fails closed for invalid stored weights %s', async raw => {
    const { get, execute } = setup();
    execute.mockResolvedValueOnce([[{ config_value: raw }]]);
    const res = await get();
    expect(res.statusCode).toBe(500); expect(res.json()).toEqual({ error: '无法读取有效的评分权重，请检查配置后重试' });
  });

  it.each([null, false, true, 1, 'text', [], [DEFAULT_WEIGHTS], {}, { availability: .35 },
    { ...DEFAULT_WEIGHTS, security: null }, { ...DEFAULT_WEIGHTS, security: '0.1' }, { ...DEFAULT_WEIGHTS, security: -1 },
    { ...DEFAULT_WEIGHTS, security: 2 }, { ...DEFAULT_WEIGHTS, availability: .1 }])('rejects invalid input %j before any write', async input => {
    const { put, execute } = setup();
    const res = await put(input);
    expect(res.statusCode).toBe(400); expect(res.json().error).toEqual(expect.any(String));
    expect(res.body).not.toMatch(/TypeError|Cannot read|stack/); expect(execute).not.toHaveBeenCalled();
  });

  it.each([DEFAULT_WEIGHTS, { availability: 1, performance: 0, capacity: 0, security: 0 },
    { ...DEFAULT_WEIGHTS, availability: .345 }, { ...DEFAULT_WEIGHTS, availability: .355 }])('preserves valid weights and tolerance %j', async weights => {
    const { put, execute } = setup();
    expect((await put(weights)).statusCode).toBe(200);
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0][1]).toEqual(['scoring.weights', JSON.stringify(weights)]);
  });

  it('conceals storage, service, and unavailable-pool errors on PUT', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { put, execute } = setup();
    execute.mockRejectedValueOnce(new Error('SQL INTERNAL SENTINEL'));
    const r1 = await put(DEFAULT_WEIGHTS); expect(r1.statusCode).toBe(500); expect(r1.json()).toEqual({ error: '保存评分权重失败' });
    vi.spyOn(scoringConfigService, 'saveWeights').mockRejectedValueOnce(new Error('INTERNAL SENTINEL'));
    const r2 = await put(DEFAULT_WEIGHTS); expect(r2.statusCode).toBe(500); expect(r2.json()).toEqual({ error: '保存评分权重失败' });
    vi.mocked(dbConnection.getPool).mockReturnValue(null);
    expect((await put(DEFAULT_WEIGHTS)).statusCode).toBe(500);
  });
});
