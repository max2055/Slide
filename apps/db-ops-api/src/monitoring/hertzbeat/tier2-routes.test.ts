import Fastify, { type preHandlerHookHandler } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../auth/actor-context.js';
import { createTestActor } from '../../../tests/helpers/index.js';
import { ALLOWED_HERTZBEAT_APPS } from './app-profiles.js';
import { HertzBeatClient } from './client.js';
import { createDirectHertzBeatReaderCache } from './direct-reader.js';
import type { ActiveHertzBeatRuntime } from './runtime.js';
import { registerHertzBeatTier2Routes } from './tier2-routes.js';
import {
  HertzBeatTier2Service,
  TIER2_MAX_GROUP_ROWS,
  TIER2_MAX_SCAN_PAGES,
  isSensitiveTier2FieldName,
  parseTier2AppDefine,
  sanitizeTier2DisplayText,
  sanitizeTier2Instance,
  sanitizeTier2Labels,
  type Tier2RuntimeSource,
} from './tier2-service.js';

const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const okData = (data: unknown) => jsonRes({ code: 0, data });
const mkActor = (overrides: Partial<ActorContext> = {}): ActorContext => ({
  ...createTestActor({ userId: 7, username: 'ops-viewer', roles: ['viewer'], permissions: ['metric:view'] }),
  instanceScopes: null as unknown as ActorContext['instanceScopes'],
  ...overrides,
});

function mkTestApp(actorRef: { current: ActorContext | null }, runtimeOrService: Tier2RuntimeSource | HertzBeatTier2Service) {
  const app = Fastify();
  const verifyToken: preHandlerHookHandler = async (req, reply) => {
    if (!actorRef.current) return reply.code(401).send({ error: 'UNAUTHORIZED' });
    (req as { user?: ActorContext }).user = actorRef.current;
  };
  registerHertzBeatTier2Routes(app, verifyToken, runtimeOrService);
  return app;
}

function mkRuntime(request: typeof fetch, opts: { sourceId?: string; configState?: 'enabled' | 'disabled' | 'error'; enabled?: boolean } = {}) {
  const listeners = new Set<() => void>();
  const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture-tok' }, request });
  const readCache = createDirectHertzBeatReaderCache();
  let activeEnabled = opts.enabled ?? true;
  let configState = opts.configState ?? (activeEnabled ? 'enabled' : 'disabled');
  const sourceId = opts.sourceId ?? 'hb-main';

  return {
    async resolve(): Promise<ActiveHertzBeatRuntime | null> {
      if (!activeEnabled) return null;
      return {
        mode: 'db', sourceId, apiOrigin: 'http://127.0.0.1:1157', uiOrigin: 'http://localhost:1157',
        allowedMonitorHosts: [], client, readCache,
        reader: {} as ActiveHertzBeatRuntime['reader'],
        createReader: () => ({} as ActiveHertzBeatRuntime['reader']),
        bindings: async () => [],
      };
    },
    async inspectConfigState() { return configState; },
    onChange(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    triggerChange() { readCache.clear(); for (const l of listeners) l(); },
    setEnabled(enabled: boolean, state?: 'enabled' | 'disabled' | 'error') { activeEnabled = enabled; configState = state ?? (enabled ? 'enabled' : 'disabled'); },
  } satisfies Tier2RuntimeSource & { triggerChange: () => void; setEnabled: (e: boolean, s?: 'enabled' | 'disabled' | 'error') => void };
}

const BASE = '/api/monitoring/hertzbeat/tier2';

describe('Tier 2 sanitizers and define parser', () => {
  it('strips URL userinfo, query parameters, fragments, JDBC attributes, and secret key=value pairs (deny-by-default)', () => {
    const exactCases: Array<[string, string]> = [
      [['https://', 'admin', ':', 'p@ssw0rd', '@api.internal:8443/v1/health?subscription-key=sub123&x-api-key=k999&clientSecret=cs1#frag'].join(''), 'https://api.internal:8443/v1/health'],
      [['jdbc:sqlserver://', 'sa', ':', 'Secr3t!', '@10.0.0.5:1433;databaseName=prod;password=xyz;encrypt=true'].join(''), 'jdbc:sqlserver://10.0.0.5:1433'],
      [['jdbc:oracle:thin:', 'scott/tiger', '@//10.0.0.5:1521/orcl?ssl=true&pwd=abc'].join(''), 'jdbc:oracle:thin://10.0.0.5:1521/orcl'],
      [['jdbc:oracle:thin:', 'scott/p@ss', '@//10.0.0.5:1521/orcl'].join(''), 'jdbc:oracle:thin://10.0.0.5:1521/orcl'],
      ['jdbc:oracle:thin:@//10.0.0.5:1521/orcl', 'jdbc:oracle:thin:@//10.0.0.5:1521/orcl'],
      [['redis://', ':mysecret', '@10.0.0.6:6379/0?auth=xyz'].join(''), 'redis://10.0.0.6:6379/0'],
      [['admin', ':', 'secret123', '@10.0.0.6:6379'].join(''), '10.0.0.6:6379'],
      ['10.0.0.6:6379', '10.0.0.6:6379'],
      ['[2001:db8::1]:6379', '[2001:db8::1]:6379'],
      ['ok\u0000\u0007\u001fname', 'okname'],
      [[':', 'mysecret', '@10.0.0.6:6379'].join(''), '10.0.0.6:6379'],
      [['master ', 'admin', ':', 'secret123', '@10.0.0.6:6379'].join(''), 'master 10.0.0.6:6379'],
      ['ops@example.com', 'ops@example.com'],
      [['jdbc:oracle:thin:', 'scott/a,b', '@//10.0.0.5:1521/orcl'].join(''), 'jdbc:oracle:thin://10.0.0.5:1521/orcl'],
      [['jdbc:oracle:thin:', 'scott/p;ss', '@//10.0.0.5:1521/orcl'].join(''), 'jdbc:oracle:thin://10.0.0.5:1521/orcl'],
      [['status;ok ', 'https://', 'u', ':', 'p', '@b.internal/v2?k=secval'].join(''), 'status;ok https://b.internal/v2'],
      ['/api/v1/health?%70%61%73%73=leak123', '/api/v1/health'],
      [['admin', ':', 'p@ssw0rd', '@10.0.0.6:6379'].join(''), '10.0.0.6:6379'],
      [[':', 'p@ssw0rd', '@10.0.0.6:6379'].join(''), '10.0.0.6:6379'],
    ];
    for (const [input, expected] of exactCases) expect(sanitizeTier2DisplayText(input, 200)).toBe(expected);

    expect(sanitizeTier2DisplayText('GET /status?pwd=p1&sig=s2&jwt=j3&subscription-key=k4', 200)).not.toMatch(/p1|s2|j3|k4/);
    expect(sanitizeTier2DisplayText(['Bearer ', 'eyJhbGciOiJIUzI1NiJ9', '.fixture.sig'].join(''), 200)).not.toContain('eyJhbGci');
    expect(sanitizeTier2Instance('10.0.0.5:8080/health?s=tok456', 200)).toBe('10.0.0.5:8080/health');
    expect(sanitizeTier2Instance('10.0.0.5:1433;databaseName=prod;pwd=leak789', 200)).toBe('10.0.0.5:1433');
    expect(sanitizeTier2Instance(['jdbc:sqlserver://10.0.0.5:1433;databaseName=prod;', 'password', '=my@SecretPass;encrypt=true'].join(''), 200)).toBe('jdbc:sqlserver://10.0.0.5:1433');
    expect(sanitizeTier2Instance(['https://api.internal:8443;', 'token', '=a@SecretVal'].join(''), 200)).toBe('https://api.internal:8443');

    const kvMix = 'appKey=k123 dbPwd=p123 authPassphrase=pp123 privPassphrase=pp456 azure_key=k789 db_pwd=p789 snmp_community=comm123 hmac_sig=sig123 password_raw=pw123 secret_val=sec123 api_key_v2=k999 token_str=t999 access_key_id=ak999';
    expect(sanitizeTier2DisplayText(kvMix, 500)).not.toMatch(/k123|p123|pp123|pp456|k789|p789|comm123|sig123|pw123|sec123|k999|t999|ak999/);
    expect(sanitizeTier2DisplayText(`subscription-key="sub123" pwd="pw123" client_secret="cs123" db_pwd='pw456'`, 300)).not.toMatch(/sub123|pw123|cs123|pw456|\]\]/);

    const redactedJson = sanitizeTier2DisplayText(JSON.stringify({ 'subscription-key': 'sub123', authPassphrase: 'pp123', community: 'comm123', clientSecret: 'cs123', status: 'ok' }), 300);
    expect(redactedJson).not.toMatch(/sub123|pp123|comm123|cs123/);
    expect(redactedJson).toContain('"status":"ok"');

    const redactedOdbc = sanitizeTier2DisplayText('Server=10.0.0.1;Uid=sa;Pwd=my spaced val;Encrypt=true', 200);
    expect(redactedOdbc).not.toContain('my spaced val');
    expect(redactedOdbc).toContain('Server=10.0.0.1');
    expect(redactedOdbc).toContain('Encrypt=true');

    expect(sanitizeTier2DisplayText(['Basic ', 'dXNlcjpwYXNz'].join(''), 200)).not.toContain('dXNlcjpwYXNz');
    expect(sanitizeTier2DisplayText(['eyJhbGciOiJIUzI1NiJ9', '.eyJzdWIiOiIxIn0', '.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join(''), 200)).not.toContain('eyJhbGci');
    expect(sanitizeTier2DisplayText('status;appKey:k123;dbPwd:p456', 200)).not.toMatch(/k123|p456/);
    expect(sanitizeTier2DisplayText('probe?appKey=k123&dbPwd=p456', 200)).not.toMatch(/k123|p456/);
    expect(sanitizeTier2DisplayText('[appKey=k123]', 200)).not.toContain('k123');

    const redactedNested = sanitizeTier2DisplayText(JSON.stringify({ 'subscription-key': ['sub123', 'sub456'], authPassphrase: { v: 'pp123' }, status: 'ok' }), 300);
    expect(redactedNested).not.toMatch(/sub123|sub456|pp123/);
    expect(redactedNested).toContain('"status":"ok"');
  });

  it('sanitizes labels across array and object shapes while dropping sensitive keys, variants, non-primitives, and slide_owner', () => {
    const endpointWithCreds = ['https://', 'usr', ':', 'pw', '@svc.internal:8080/live?token=t1'].join('');
    expect(sanitizeTier2Labels({
      env: 'prod', slide_owner: 'uuid-1', [['api', 'key'].join('_')]: 'fixture-val-1',
      webhook: 'https://hook.internal/abc', web_hook: 'https://hook2.internal/abc',
      pass_word: 'v1', 'pass-word': 'v2', 'pass-phrase': 'v3', bearer: 'v4', x_subscription: 'v5',
      x_token: 'fixture-val-2', certFingerprint: 'abc', nestedObj: { inner: 'drop' }, nestedArr: ['a', 'b'], endpoint: endpointWithCreds,
    })).toEqual([{ key: 'env', value: 'prod' }, { key: 'endpoint', value: 'https://svc.internal:8080/live' }]);

    expect(sanitizeTier2Labels([
      { name: 'team', value: 'core' }, { key: 'community', value: 'public-secret' }, { key: 'region', value: 'cn-east' },
    ])).toEqual([{ key: 'team', value: 'core' }, { key: 'region', value: 'cn-east' }]);
  });

  it('deduplicates colliding group/field display IDs, skips sensitive fields, and handles dotted/numeric names', () => {
    const parsed = parseTier2AppDefine({
      app: 'custom_svc', category: 'Mid', params: [{ field: 'password', type: 'password' }],
      metrics: [
        {
          name: 'foo_bar', priority: 1, visible: true, i18n: { 'zh-CN': '下划线组' },
          fields: [
            { field: '0_rate', type: 0, unit: '%' },
            ...['authToken', 'api.key', 'db_pwd', 'user_jwt', 'redis_dsn', 'subscription_key', 'webhook_url', 'connection_string', 'last_query', 'a.b', 'a-b'].map((field) => ({ field, type: 1 })),
          ],
        },
        { name: 'foo-bar', priority: 2, visible: true, fields: [{ field: 'status', type: 1 }] },
        { name: 'secret_internal', priority: 9, visible: false, fields: [{ field: 'count', type: 0 }] },
      ],
    }, 'custom_svc');
    expect(parsed).not.toBeNull();
    expect(parsed!.category).toBe('mid');
    expect(parsed!.visibleGroups.map((g) => ({ id: g.id, name: g.name }))).toEqual([{ id: 'foo-bar', name: 'foo_bar' }, { id: 'foo-bar-2', name: 'foo-bar' }]);
    expect(parsed!.visibleGroups[0].columns.map((c) => ({ id: c.id, name: c.name }))).toEqual([{ id: 'f-0-rate', name: '0_rate' }, { id: 'a-b', name: 'a.b' }, { id: 'a-b-2', name: 'a-b' }]);
    expect(parsed!.revision).toMatch(/^[a-f0-9]{64}$/u);
    expect(isSensitiveTier2FieldName('api.key')).toBe(true);
    expect(isSensitiveTier2FieldName('db_pwd')).toBe(true);
    expect(isSensitiveTier2FieldName('key_name')).toBe(false);
    expect(isSensitiveTier2FieldName('keys')).toBe(false);
  });
});

describe('HertzBeat Tier 2 routes', () => {
  it('enforces OR permissions (metric:view / config:view / admin:*) and rejects service, resourceBoundary, and network-operator actors', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => new URL(String(input)).pathname === '/api/summary'
      ? okData({ apps: [{ app: 'website', category: 'service', size: 2, availableSize: 2, unAvailableSize: 0, unManageSize: 0 }] })
      : new Response('unexpected', { status: 500 }));
    const actorRef: { current: ActorContext | null } = { current: null };
    const app = mkTestApp(actorRef, mkRuntime(mockFetch));

    expect((await app.inject({ method: 'GET', url: `${BASE}/summary` })).statusCode).toBe(401);
    for (const denied of [
      mkActor({ principalKind: 'service', permissions: ['metric:view', 'config:view'] }),
      mkActor({ permissions: ['metric:view'], resourceBoundary: { instanceIds: [1] } as unknown as ActorContext['resourceBoundary'] }),
      mkActor({ roles: ['network-operator'], permissions: ['network_devices:*'] }),
    ]) {
      actorRef.current = denied;
      expect((await app.inject({ method: 'GET', url: `${BASE}/summary` })).statusCode).toBe(403);
    }

    for (const permissions of [['metric:view'], ['config:view'], ['admin:*']]) {
      actorRef.current = mkActor({ permissions });
      const res = await app.inject({ method: 'GET', url: `${BASE}/summary` });
      expect(res.statusCode, JSON.stringify(permissions)).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.json().total).toBe(2);
    }
    await app.close();
  });

  it('excludes all 9 Tier 1 apps from summary, list, metrics, and query; never forwards search to upstream (anti-oracle)', async () => {
    const upstreamUrls: string[] = [];
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      upstreamUrls.push(url.toString());
      if (url.pathname === '/api/summary') {
        return okData({
          apps: [
            ...ALLOWED_HERTZBEAT_APPS.map((tier1App) => ({ app: tier1App, category: 'db', size: 5, availableSize: 5, unAvailableSize: 0, unManageSize: 0 })),
            { app: 'redis', category: 'cache', size: 2, availableSize: 1, unAvailableSize: 1, unManageSize: 0 },
            { app: 'website', size: 1, availableSize: 0, unAvailableSize: 0, unManageSize: 1 },
            { app: 'nginx', category: 'webserver', size: 0, availableSize: 0, unAvailableSize: 0, unManageSize: 0 },
          ],
        });
      }
      if (url.pathname === '/api/monitors') {
        return okData({
          last: true, totalElements: 3, totalPages: 1, number: 0, size: 100,
          content: [
            { id: 10, app: 'mysql', name: 'tier1-mysql', instance: '10.0.0.1:3306', status: 1, params: [{ field: 'password', paramValue: 'mysql-secret' }] },
            {
              id: 201, app: 'redis', name: 'Cache Primary',
              instance: ['redis://', ':topsecret99', '@10.0.0.9:6379/0?subscription-key=subsecret'].join(''),
              status: 1, intervals: 60, gmtUpdate: '2026-12-20T10:15:30Z', description: 'contains-secret-desc', annotations: { note: 'drop-me' },
              params: [{ field: 'password', paramValue: 'redis-pass-secret', type: 1 }],
              labels: { env: 'prod', slide_owner: 'internal-id', ['api' + '_key']: 'drop-val-key' },
            },
            {
              id: 202, app: 'website', name: 'Docs Portal',
              instance: ['https://', 'u', ':', 'pw', '@docs.internal/health?x-api-key=leakme'].join(''),
              status: 0, intervals: 30, gmtUpdate: '2026-12-20 11:00:00',
              labels: [{ name: 'tier', value: 'public' }, { name: 'token', value: 'tok-drop' }],
            },
          ],
        });
      }
      if (url.pathname === '/api/monitor/10') {
        return okData({ monitor: { id: 10, app: 'mysql', name: 'tier1-mysql', status: 1 }, params: [{ field: 'password', paramValue: 'tier1-secret', type: 2 }] });
      }
      return new Response('not found', { status: 404 });
    });

    const app = mkTestApp({ current: mkActor() }, mkRuntime(mockFetch));

    const summaryRes = await app.inject({ method: 'GET', url: `${BASE}/summary` });
    expect(summaryRes.statusCode).toBe(200);
    expect(summaryRes.json()).toEqual({
      configured: true, total: 3, available: 1, unavailable: 1, paused: 1,
      categories: [{ category: 'cache', total: 2, available: 1, unavailable: 1, paused: 0 }, { category: 'other', total: 1, available: 0, unavailable: 0, paused: 1 }],
      apps: [{ app: 'redis', category: 'cache', total: 2, available: 1, unavailable: 1, paused: 0 }, { app: 'website', category: 'other', total: 1, available: 0, unavailable: 0, paused: 1 }],
    });

    const tier1Query = await app.inject({ method: 'GET', url: `${BASE}/monitors?app=mysql` });
    expect(tier1Query.statusCode).toBe(400);
    expect(tier1Query.json().error).toBe('TIER1_APP_EXCLUDED');

    const badQuery = await app.inject({ method: 'GET', url: `${BASE}/monitors?search=secret` });
    expect(badQuery.statusCode).toBe(400);
    expect(badQuery.json().error).toBe('HERTZBEAT_QUERY_INVALID');

    const listRes = await app.inject({ method: 'GET', url: `${BASE}/monitors` });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).not.toMatch(/topsecret99|subsecret|redis-pass-secret|contains-secret-desc|drop-me|drop-val-key|leakme|tok-drop|mysql-secret/);
    const listData = listRes.json();
    expect(listData.total).toBe(2);
    expect(listData.items.map((item: { id: number }) => item.id)).toEqual([202, 201]);
    expect(listData.items[1]).toEqual({
      id: 201, name: 'Cache Primary', app: 'redis', category: 'cache', instance: 'redis://10.0.0.9:6379/0',
      status: 'up', intervals: 60, labels: [{ key: 'env', value: 'prod' }], updatedAt: '2026-12-20 10:15:30',
    });

    const oracleRes = await app.inject({ method: 'GET', url: `${BASE}/monitors?keyword=topsecret99` });
    expect(oracleRes.statusCode).toBe(200);
    expect(oracleRes.json().items).toEqual([]);
    expect(upstreamUrls.some((u) => u.includes('search='))).toBe(false);

    const hitRes = await app.inject({ method: 'GET', url: `${BASE}/monitors?keyword=10.0.0.9` });
    expect(hitRes.statusCode).toBe(200);
    expect(hitRes.json().items.map((i: { id: number }) => i.id)).toEqual([201]);

    const tier1Detail = await app.inject({ method: 'GET', url: `${BASE}/monitors/10/metrics` });
    expect(tier1Detail.statusCode).toBe(409);
    expect(tier1Detail.json().error).toBe('TIER1_USE_TIER1_ROUTE');

    const tier1MetricQuery = await app.inject({ method: 'POST', url: `${BASE}/monitors/10/metrics/query`, payload: { operation: 'latest-group', metricId: 'basic' } });
    expect(tier1MetricQuery.statusCode).toBe(409);
    expect(tier1MetricQuery.json().error).toBe('TIER1_USE_TIER1_ROUTE');
    await app.close();
  });

  it('serves visible groups only, rejects hidden groups, truncates >500 rows, redacts text cells, and caches monitor detail & define', async () => {
    let monitorCalls = 0;
    let defineCalls = 0;
    const nowMs = 1_700_000_000_000;

    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/301') {
        monitorCalls += 1;
        return okData({
          monitor: { id: 301, app: 'redis', name: 'Redis Prod', instance: 'redis://:pw123@10.1.2.3:6379?auth=abc', status: 1, intervals: 60, gmtUpdate: '2026-12-20T12:00:00Z' },
          params: [{ field: 'password', paramValue: 'super-secret-type1', type: 1 }, { field: 'host', paramValue: '10.1.2.3', type: 1 }],
        });
      }
      if (pathname === '/api/apps/redis/define') {
        defineCalls += 1;
        return okData({
          app: 'redis', category: 'cache', params: [{ field: 'password', type: 'password' }],
          metrics: [
            {
              name: 'server', priority: 0, visible: true, i18n: { 'zh-CN': '服务概览' },
              fields: [
                { field: 'key_name', type: 1, label: true, i18n: { 'zh-CN': '键空间' } },
                { field: 'connected_clients', type: 0, i18n: { 'zh-CN': '连接数' } },
                { field: 'info_text', type: 1, i18n: { 'zh-CN': '附加信息' } },
              ],
            },
            { name: 'hidden_debug', priority: 99, visible: false, fields: [{ field: 'dump', type: 1 }] },
          ],
        });
      }
      if (pathname === '/api/monitor/301/metrics/server') {
        const cellUrl = ['https://', 'usr', ':', 'pw', '@hook.local/p?api_key=leak999'].join('');
        return okData({
          id: 301, app: 'redis', metrics: 'server', time: nowMs - 10_000,
          fields: [{ name: 'key_name', type: 1, label: true }, { name: 'connected_clients', type: 0, label: false }, { name: 'info_text', type: 1, label: false }],
          valueRows: Array.from({ length: TIER2_MAX_GROUP_ROWS + 25 }, (_, i) => ({
            labels: { key_name: `db${i}` }, values: [{ origin: `db${i}` }, { origin: String(10 + i) }, { origin: i === 0 ? cellUrl : `ok-${i}` }],
          })),
        });
      }
      return new Response('not found', { status: 404 });
    });

    const runtime = mkRuntime(mockFetch);
    const app = mkTestApp({ current: mkActor({ permissions: ['config:view'] }) }, new HertzBeatTier2Service(runtime, () => nowMs));

    const profileRes = await app.inject({ method: 'GET', url: `${BASE}/monitors/301/metrics` });
    expect(profileRes.statusCode).toBe(200);
    expect(profileRes.body).not.toMatch(/super-secret-type1|pw123|auth=abc/);
    const profile = profileRes.json();
    expect(profile.monitor.instance).toBe('redis://10.1.2.3:6379');
    expect(profile.groups.map((g: { id: string }) => g.id)).toEqual(['server']);

    const queryRes = await app.inject({ method: 'POST', url: `${BASE}/monitors/301/metrics/query`, payload: { operation: 'latest-group', metricId: 'server', catalogRevision: profile.catalogRevision } });
    expect(queryRes.statusCode).toBe(200);
    const result = queryRes.json().data;
    expect(result.status).toBe('available');
    expect(result.truncated).toBe(true);
    expect(result.rows).toHaveLength(TIER2_MAX_GROUP_ROWS);
    expect(result.rows[0].values[2]).toBe('https://hook.local/p');
    expect(queryRes.body).not.toMatch(/user:pass|leak999/);
    expect(monitorCalls).toBe(1);
    expect(defineCalls).toBe(1);

    const hiddenRes = await app.inject({ method: 'POST', url: `${BASE}/monitors/301/metrics/query`, payload: { operation: 'latest-group', metricId: 'hidden-debug' } });
    expect(hiddenRes.statusCode).toBe(400);
    expect(hiddenRes.json().error).toBe('HERTZBEAT_METRIC_UNAVAILABLE');

    const staleRevRes = await app.inject({ method: 'POST', url: `${BASE}/monitors/301/metrics/query`, payload: { operation: 'latest-group', metricId: 'server', catalogRevision: '0'.repeat(64) } });
    expect(staleRevRes.statusCode).toBe(409);
    expect(staleRevRes.json().error).toBe('HERTZBEAT_CATALOG_CHANGED');

    runtime.triggerChange();
    await app.inject({ method: 'GET', url: `${BASE}/monitors/301/metrics` });
    expect(monitorCalls).toBe(2);
    expect(defineCalls).toBe(2);
    await app.close();
  });

  it('handles disabled/error states, zero-monitor short-circuit, single-page fast path, and truncated 2,000-item scans', async () => {
    let listCalls = 0;
    let mode: 'empty' | 'overflow' = 'empty';
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/summary') {
        return okData({
          apps: [mode === 'empty'
            ? { app: 'mysql', category: 'db', size: 10, availableSize: 10 }
            : { app: 'website', category: 'service', size: 2500, availableSize: 2500 }],
        });
      }
      if (url.pathname === '/api/monitors') {
        listCalls += 1;
        const pageIndex = Number(url.searchParams.get('pageIndex') ?? '0');
        const pageSize = Number(url.searchParams.get('pageSize') ?? '100');
        return okData({
          content: Array.from({ length: pageSize }, (_, idx) => ({ id: pageIndex * 100 + idx + 1, app: 'website', name: `site-${pageIndex}-${idx}`, status: 1 })),
          totalElements: 2500, totalPages: 25, number: pageIndex, size: pageSize, last: false,
        });
      }
      return new Response('not found', { status: 404 });
    });

    const runtime = mkRuntime(mockFetch, { enabled: false, configState: 'disabled' });
    const app = mkTestApp({ current: mkActor({ permissions: ['admin:*'] }) }, new HertzBeatTier2Service(runtime));

    const disabledSummary = await app.inject({ method: 'GET', url: `${BASE}/summary` });
    expect(disabledSummary.statusCode).toBe(200);
    expect(disabledSummary.json().configured).toBe(false);

    const disabledList = await app.inject({ method: 'GET', url: `${BASE}/monitors` });
    expect(disabledList.statusCode).toBe(200);
    expect(disabledList.json().configured).toBe(false);

    const disabledDetail = await app.inject({ method: 'GET', url: `${BASE}/monitors/1/metrics` });
    expect(disabledDetail.statusCode).toBe(409);
    expect(disabledDetail.json().error).toBe('HERTZBEAT_NOT_ENABLED');

    runtime.setEnabled(false, 'error');
    expect((await app.inject({ method: 'GET', url: `${BASE}/summary` })).statusCode).toBe(503);

    runtime.setEnabled(true, 'enabled');
    const emptyList = await app.inject({ method: 'GET', url: `${BASE}/monitors` });
    expect(emptyList.statusCode).toBe(200);
    expect(emptyList.json()).toEqual({ configured: true, items: [], total: 0, page: 0, pageSize: 20, truncated: false });
    expect(listCalls).toBe(0);

    mode = 'overflow';
    runtime.triggerChange();
    const fastRes = await app.inject({ method: 'GET', url: `${BASE}/monitors?app=website&page=1&pageSize=10` });
    expect(fastRes.statusCode).toBe(200);
    expect(listCalls).toBe(1);
    expect(fastRes.json().items).toHaveLength(10);
    expect(fastRes.json().total).toBe(2500);
    expect(fastRes.json().truncated).toBe(false);

    listCalls = 0;
    const scanRes = await app.inject({ method: 'GET', url: `${BASE}/monitors?page=0&pageSize=20` });
    expect(scanRes.statusCode).toBe(200);
    expect(listCalls).toBe(TIER2_MAX_SCAN_PAGES);
    expect(scanRes.json().truncated).toBe(true);
    expect(scanRes.json().total).toBe(TIER2_MAX_SCAN_PAGES * 100);

    const cachedRes = await app.inject({ method: 'GET', url: `${BASE}/monitors?page=1&pageSize=20` });
    expect(cachedRes.statusCode).toBe(200);
    expect(listCalls).toBe(TIER2_MAX_SCAN_PAGES);
    await app.close();
  });

  it('maps upstream 404 on summary or define to 502 HERTZBEAT_UPSTREAM_UNAVAILABLE rather than 404 MONITOR_NOT_FOUND', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/4041') return okData({ monitor: { id: 4041, app: 'mystery_tpl', name: 'M', status: 1 }, params: [] });
      return new Response('missing', { status: 404 });
    });
    const app = mkTestApp({ current: mkActor() }, mkRuntime(mockFetch));

    for (const [url, status, error] of [
      [`${BASE}/summary`, 502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE'],
      [`${BASE}/monitors/4041/metrics`, 502, 'HERTZBEAT_UPSTREAM_UNAVAILABLE'],
      [`${BASE}/monitors/4042/metrics`, 404, 'MONITOR_NOT_FOUND'],
    ] as const) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(status);
      expect(res.json().error).toBe(error);
    }
    await app.close();
  });

  it('returns an empty summary when empty HertzBeat 1.9.1 responds with { apps: null } (#1276)', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) =>
      new URL(String(input)).pathname === '/api/summary' ? okData({ apps: null }) : new Response('unexpected', { status: 500 }));
    const app = mkTestApp({ current: mkActor() }, mkRuntime(mockFetch));
    const res = await app.inject({ method: 'GET', url: `${BASE}/summary` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ configured: true, total: 0, available: 0, unavailable: 0, paused: 0, categories: [], apps: [] });
    await app.close();
  });
});
