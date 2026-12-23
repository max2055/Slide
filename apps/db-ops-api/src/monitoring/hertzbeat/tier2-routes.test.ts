import Fastify, { type preHandlerHookHandler } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../auth/actor-context.js';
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: 7,
    username: 'ops-viewer',
    roles: ['viewer'],
    permissions: ['metric:view'],
    instanceScopes: null,
    principalKind: 'user',
    ...overrides,
  } as ActorContext;
}

function makeTestApp(
  actorRef: { current: ActorContext | null },
  runtimeOrService: Tier2RuntimeSource | HertzBeatTier2Service,
) {
  const app = Fastify();
  const verifyToken: preHandlerHookHandler = async (request, reply) => {
    if (!actorRef.current) {
      return reply.code(401).send({ error: 'UNAUTHORIZED' });
    }
    (request as { user?: ActorContext }).user = actorRef.current;
  };
  registerHertzBeatTier2Routes(app, verifyToken, runtimeOrService);
  return app;
}

function makeRuntime(
  request: typeof fetch,
  options: { sourceId?: string; configState?: 'enabled' | 'disabled' | 'error'; enabled?: boolean } = {},
) {
  const listeners = new Set<() => void>();
  const client = new HertzBeatClient({
    origin: 'http://127.0.0.1:1157',
    auth: { mode: 'token', token: 'fixture-tok' },
    request,
  });
  const readCache = createDirectHertzBeatReaderCache();
  let activeEnabled = options.enabled ?? true;
  let configState = options.configState ?? (activeEnabled ? 'enabled' : 'disabled');
  const sourceId = options.sourceId ?? 'hb-main';

  const runtime: Tier2RuntimeSource & {
    triggerChange: () => void;
    setEnabled: (enabled: boolean, state?: 'enabled' | 'disabled' | 'error') => void;
  } = {
    async resolve(): Promise<ActiveHertzBeatRuntime | null> {
      if (!activeEnabled) return null;
      return {
        mode: 'db',
        sourceId,
        apiOrigin: 'http://127.0.0.1:1157',
        uiOrigin: 'http://localhost:1157',
        allowedMonitorHosts: [],
        client,
        readCache,
        reader: {} as ActiveHertzBeatRuntime['reader'],
        createReader: () => ({} as ActiveHertzBeatRuntime['reader']),
        bindings: async () => [],
      };
    },
    async inspectConfigState() {
      return configState;
    },
    onChange(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    triggerChange() {
      readCache.clear();
      for (const listener of listeners) listener();
    },
    setEnabled(enabled: boolean, state?: 'enabled' | 'disabled' | 'error') {
      activeEnabled = enabled;
      configState = state ?? (enabled ? 'enabled' : 'disabled');
    },
  };
  return runtime;
}

describe('Tier 2 sanitizers and define parser', () => {
  it('strips URL userinfo, query parameters, fragments, JDBC attributes, and secret key=value pairs (deny-by-default)', () => {
    const httpsWithCreds = ['https://', 'admin', ':', 'p@ssw0rd', '@api.internal:8443/v1/health?subscription-key=sub123&x-api-key=k999&clientSecret=cs1#frag'].join('');
    const sqlServerJdbc = ['jdbc:sqlserver://', 'sa', ':', 'Secr3t!', '@10.0.0.5:1433;databaseName=prod;password=xyz;encrypt=true'].join('');
    const oracleJdbc = ['jdbc:oracle:thin:', 'scott/tiger', '@//10.0.0.5:1521/orcl?ssl=true&pwd=abc'].join('');
    const oracleWithAt = ['jdbc:oracle:thin:', 'scott/p@ss', '@//10.0.0.5:1521/orcl'].join('');
    const redisUri = ['redis://', ':mysecret', '@10.0.0.6:6379/0?auth=xyz'].join('');
    const bareCreds = ['admin', ':', 'secret123', '@10.0.0.6:6379'].join('');
    const bearerHeader = ['Bearer ', 'eyJhbGciOiJIUzI1NiJ9', '.fixture.sig'].join('');

    expect(sanitizeTier2DisplayText(httpsWithCreds, 200)).toBe('https://api.internal:8443/v1/health');
    expect(sanitizeTier2DisplayText(sqlServerJdbc, 200)).toBe('jdbc:sqlserver://10.0.0.5:1433');
    expect(sanitizeTier2DisplayText(oracleJdbc, 200)).toBe('jdbc:oracle:thin://10.0.0.5:1521/orcl');
    expect(sanitizeTier2DisplayText(oracleWithAt, 200)).toBe('jdbc:oracle:thin://10.0.0.5:1521/orcl');
    expect(sanitizeTier2DisplayText('jdbc:oracle:thin:@//10.0.0.5:1521/orcl', 200)).toBe('jdbc:oracle:thin:@//10.0.0.5:1521/orcl');
    expect(sanitizeTier2DisplayText(redisUri, 200)).toBe('redis://10.0.0.6:6379/0');
    expect(sanitizeTier2DisplayText(bareCreds, 200)).toBe('10.0.0.6:6379');
    expect(sanitizeTier2DisplayText('10.0.0.6:6379', 200)).toBe('10.0.0.6:6379');
    expect(sanitizeTier2DisplayText('[2001:db8::1]:6379', 200)).toBe('[2001:db8::1]:6379');
    expect(sanitizeTier2DisplayText('GET /status?pwd=p1&sig=s2&jwt=j3&subscription-key=k4', 200)).not.toMatch(/p1|s2|j3|k4/);
    expect(sanitizeTier2DisplayText(bearerHeader, 200)).not.toContain('eyJhbGci');
    expect(sanitizeTier2DisplayText('ok\u0000\u0007\u001fname', 200)).toBe('okname');

    // Adversarial regression cases from #1196 PR 1 independent review:
    // 1. Userless bare credentials & mid-line bare credentials
    expect(sanitizeTier2DisplayText([':', 'mysecret', '@10.0.0.6:6379'].join(''), 200)).toBe('10.0.0.6:6379');
    expect(sanitizeTier2DisplayText(['master ', 'admin', ':', 'secret123', '@10.0.0.6:6379'].join(''), 200)).toBe('master 10.0.0.6:6379');
    expect(sanitizeTier2DisplayText('ops@example.com', 200)).toBe('ops@example.com');

    // 2. Oracle JDBC credentials containing `,` or `;`
    expect(sanitizeTier2DisplayText(['jdbc:oracle:thin:', 'scott/a,b', '@//10.0.0.5:1521/orcl'].join(''), 200))
      .toBe('jdbc:oracle:thin://10.0.0.5:1521/orcl');
    expect(sanitizeTier2DisplayText(['jdbc:oracle:thin:', 'scott/p;ss', '@//10.0.0.5:1521/orcl'].join(''), 200))
      .toBe('jdbc:oracle:thin://10.0.0.5:1521/orcl');

    // 3. Preserves benign text before embedded URL containing `;`
    expect(sanitizeTier2DisplayText(['status;ok ', 'https://', 'u', ':', 'p', '@b.internal/v2?k=secval'].join(''), 200))
      .toBe('status;ok https://b.internal/v2');

    // 4. Relative path query strings & instance unconditional truncation (including percent-encoded param names)
    expect(sanitizeTier2DisplayText('/api/v1/health?%70%61%73%73=leak123', 200)).toBe('/api/v1/health');
    expect(sanitizeTier2Instance('10.0.0.5:8080/health?s=tok456', 200)).toBe('10.0.0.5:8080/health');
    expect(sanitizeTier2Instance('10.0.0.5:1433;databaseName=prod;pwd=leak789', 200)).toBe('10.0.0.5:1433');

    // 5. camelCase / snake_case / suffixed / quoted / JSON / ODBC / Basic / bare JWT redaction
    const kvMix = 'appKey=k123 dbPwd=p123 authPassphrase=pp123 privPassphrase=pp456 azure_key=k789 db_pwd=p789 snmp_community=comm123 hmac_sig=sig123 password_raw=pw123 secret_val=sec123 api_key_v2=k999 token_str=t999 access_key_id=ak999';
    expect(sanitizeTier2DisplayText(kvMix, 500)).not.toMatch(/k123|p123|pp123|pp456|k789|p789|comm123|sig123|pw123|sec123|k999|t999|ak999/);

    const quotedKv = `subscription-key="sub123" pwd="pw123" client_secret="cs123" db_pwd='pw456'`;
    const redactedQuoted = sanitizeTier2DisplayText(quotedKv, 300);
    expect(redactedQuoted).not.toMatch(/sub123|pw123|cs123|pw456|\]\]/);

    const jsonSecrets = JSON.stringify({
      'subscription-key': 'sub123',
      authPassphrase: 'pp123',
      community: 'comm123',
      clientSecret: 'cs123',
      status: 'ok',
    });
    const redactedJson = sanitizeTier2DisplayText(jsonSecrets, 300);
    expect(redactedJson).not.toMatch(/sub123|pp123|comm123|cs123/);
    expect(redactedJson).toContain('"status":"ok"');

    const odbc = 'Server=10.0.0.1;Uid=sa;Pwd=my spaced val;Encrypt=true';
    const redactedOdbc = sanitizeTier2DisplayText(odbc, 200);
    expect(redactedOdbc).not.toContain('my spaced val');
    expect(redactedOdbc).toContain('Server=10.0.0.1');
    expect(redactedOdbc).toContain('Encrypt=true');

    expect(sanitizeTier2DisplayText(['Basic ', 'dXNlcjpwYXNz'].join(''), 200)).not.toContain('dXNlcjpwYXNz');
    expect(sanitizeTier2DisplayText(['eyJhbGciOiJIUzI1NiJ9', '.eyJzdWIiOiIxIn0', '.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join(''), 200))
      .not.toContain('eyJhbGci');

    // 6. Round-2 independent review adversarial regressions:
    // - SCHEME_USERINFO_RE must not cross `;` into JDBC/matrix params containing `@`
    expect(sanitizeTier2Instance(['jdbc:sqlserver://10.0.0.5:1433;databaseName=prod;', 'password', '=my@SecretPass;encrypt=true'].join(''), 200))
      .toBe('jdbc:sqlserver://10.0.0.5:1433');
    expect(sanitizeTier2Instance(['https://api.internal:8443;', 'token', '=a@SecretVal'].join(''), 200))
      .toBe('https://api.internal:8443');
    // - Bare credentials with `@` inside password
    expect(sanitizeTier2DisplayText(['admin', ':', 'p@ssw0rd', '@10.0.0.6:6379'].join(''), 200)).toBe('10.0.0.6:6379');
    expect(sanitizeTier2DisplayText([':', 'p@ssw0rd', '@10.0.0.6:6379'].join(''), 200)).toBe('10.0.0.6:6379');
    // - KV prefixes `;`, `?`, `[`
    expect(sanitizeTier2DisplayText('status;appKey:k123;dbPwd:p456', 200)).not.toMatch(/k123|p456/);
    expect(sanitizeTier2DisplayText('probe?appKey=k123&dbPwd=p456', 200)).not.toMatch(/k123|p456/);
    expect(sanitizeTier2DisplayText('[appKey=k123]', 200)).not.toContain('k123');
    // - Nested JSON array/object values under extended sensitive keys
    const nestedJson = JSON.stringify({
      'subscription-key': ['sub123', 'sub456'],
      authPassphrase: { v: 'pp123' },
      status: 'ok',
    });
    const redactedNestedJson = sanitizeTier2DisplayText(nestedJson, 300);
    expect(redactedNestedJson).not.toMatch(/sub123|sub456|pp123/);
    expect(redactedNestedJson).toContain('"status":"ok"');
  });

  it('sanitizes labels across array and object shapes while dropping sensitive keys, variants, non-primitives, and slide_owner', () => {
    const endpointWithCreds = ['https://', 'usr', ':', 'pw', '@svc.internal:8080/live?token=t1'].join('');
    expect(
      sanitizeTier2Labels({
        env: 'prod',
        slide_owner: 'uuid-1',
        [['api', 'key'].join('_')]: 'fixture-val-1',
        webhook: 'https://hook.internal/abc',
        web_hook: 'https://hook2.internal/abc',
        pass_word: 'v1',
        'pass-word': 'v2',
        'pass-phrase': 'v3',
        bearer: 'v4',
        x_subscription: 'v5',
        x_token: 'fixture-val-2',
        certFingerprint: 'abc',
        nestedObj: { inner: 'drop' },
        nestedArr: ['a', 'b'],
        endpoint: endpointWithCreds,
      }),
    ).toEqual([
      { key: 'env', value: 'prod' },
      { key: 'endpoint', value: 'https://svc.internal:8080/live' },
    ]);

    expect(
      sanitizeTier2Labels([
        { name: 'team', value: 'core' },
        { key: 'community', value: 'public-secret' },
        { key: 'region', value: 'cn-east' },
      ]),
    ).toEqual([
      { key: 'team', value: 'core' },
      { key: 'region', value: 'cn-east' },
    ]);
  });

  it('deduplicates colliding group/field display IDs, skips sensitive fields, and handles dotted/numeric names', () => {
    const parsed = parseTier2AppDefine(
      {
        app: 'custom_svc',
        category: 'Mid',
        params: [{ field: 'password', type: 'password' }],
        metrics: [
          {
            name: 'foo_bar',
            priority: 1,
            visible: true,
            i18n: { 'zh-CN': '下划线组' },
            fields: [
              { field: '0_rate', type: 0, unit: '%' },
              { field: 'authToken', type: 1 },
              { field: 'api.key', type: 1 },
              { field: 'db_pwd', type: 1 },
              { field: 'user_jwt', type: 1 },
              { field: 'redis_dsn', type: 1 },
              { field: 'subscription_key', type: 1 },
              { field: 'webhook_url', type: 1 },
              { field: 'connection_string', type: 1 },
              { field: 'last_query', type: 1 },
              { field: 'a.b', type: 1 },
              { field: 'a-b', type: 1 },
            ],
          },
          {
            name: 'foo-bar',
            priority: 2,
            visible: true,
            fields: [{ field: 'status', type: 1 }],
          },
          {
            name: 'secret_internal',
            priority: 9,
            visible: false,
            fields: [{ field: 'count', type: 0 }],
          },
        ],
      },
      'custom_svc',
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.category).toBe('mid');
    expect(parsed!.visibleGroups.map((g) => ({ id: g.id, name: g.name }))).toEqual([
      { id: 'foo-bar', name: 'foo_bar' },
      { id: 'foo-bar-2', name: 'foo-bar' },
    ]);
    expect(parsed!.visibleGroups[0].columns.map((c) => ({ id: c.id, name: c.name }))).toEqual([
      { id: 'f-0-rate', name: '0_rate' },
      { id: 'a-b', name: 'a.b' },
      { id: 'a-b-2', name: 'a-b' },
    ]);
    expect(parsed!.revision).toMatch(/^[a-f0-9]{64}$/u);
    expect(isSensitiveTier2FieldName('api.key')).toBe(true);
    expect(isSensitiveTier2FieldName('db_pwd')).toBe(true);
    expect(isSensitiveTier2FieldName('key_name')).toBe(false);
    expect(isSensitiveTier2FieldName('keys')).toBe(false);
  });
});

describe('HertzBeat Tier 2 routes', () => {
  it('enforces OR permissions (metric:view / config:view / admin:*) and rejects service, resourceBoundary, and network-operator actors', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/summary') {
        return jsonResponse({
          code: 0,
          data: {
            apps: [
              { app: 'website', category: 'service', size: 2, availableSize: 2, unAvailableSize: 0, unManageSize: 0 },
            ],
          },
        });
      }
      return new Response('unexpected', { status: 500 });
    });
    const runtime = makeRuntime(mockFetch);
    const actorRef: { current: ActorContext | null } = { current: null };
    const app = makeTestApp(actorRef, runtime);

    // Unauthenticated -> 401
    expect((await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/summary' })).statusCode).toBe(401);

    // Service actor even with metric:view + config:view -> 403
    actorRef.current = makeActor({ principalKind: 'service', permissions: ['metric:view', 'config:view'] });
    expect((await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/summary' })).statusCode).toBe(403);

    // Delegated actor with resourceBoundary -> 403
    actorRef.current = makeActor({
      permissions: ['metric:view'],
      resourceBoundary: { instanceIds: [1] } as unknown as ActorContext['resourceBoundary'],
    });
    expect((await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/summary' })).statusCode).toBe(403);

    // network-operator (only network_devices:*) -> 403
    actorRef.current = makeActor({ roles: ['network-operator'], permissions: ['network_devices:*'] });
    expect((await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/summary' })).statusCode).toBe(403);

    // OR permissions: metric:view, config:view, admin:* all succeed with Cache-Control: private, no-store
    for (const permissions of [['metric:view'], ['config:view'], ['admin:*']]) {
      actorRef.current = makeActor({ permissions });
      const res = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/summary' });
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
        return jsonResponse({
          code: 0,
          data: {
            apps: [
              ...ALLOWED_HERTZBEAT_APPS.map((tier1App) => ({
                app: tier1App,
                category: 'db',
                size: 5,
                availableSize: 5,
                unAvailableSize: 0,
                unManageSize: 0,
              })),
              { app: 'redis', category: 'cache', size: 2, availableSize: 1, unAvailableSize: 1, unManageSize: 0 },
              { app: 'website', size: 1, availableSize: 0, unAvailableSize: 0, unManageSize: 1 },
              { app: 'nginx', category: 'webserver', size: 0, availableSize: 0, unAvailableSize: 0, unManageSize: 0 },
            ],
          },
        });
      }
      if (url.pathname === '/api/monitors') {
        return jsonResponse({
          code: 0,
          data: {
            last: true,
            totalElements: 3,
            totalPages: 1,
            number: 0,
            size: 100,
            content: [
              {
                id: 10,
                app: 'mysql',
                name: 'tier1-mysql',
                instance: '10.0.0.1:3306',
                status: 1,
                params: [{ field: 'password', paramValue: 'mysql-secret' }],
              },
              {
                id: 201,
                app: 'redis',
                name: 'Cache Primary',
                instance: ['redis://', ':topsecret99', '@10.0.0.9:6379/0?subscription-key=subsecret'].join(''),
                status: 1,
                intervals: 60,
                gmtUpdate: '2026-12-20T10:15:30Z',
                description: 'contains-secret-desc',
                annotations: { note: 'drop-me' },
                params: [{ field: 'password', paramValue: 'redis-pass-secret', type: 1 }],
                labels: { env: 'prod', slide_owner: 'internal-id', ['api' + '_key']: 'drop-val-key' },
              },
              {
                id: 202,
                app: 'website',
                name: 'Docs Portal',
                instance: ['https://', 'u', ':', 'pw', '@docs.internal/health?x-api-key=leakme'].join(''),
                status: 0,
                intervals: 30,
                gmtUpdate: '2026-12-20 11:00:00',
                labels: [{ name: 'tier', value: 'public' }, { name: 'token', value: 'tok-drop' }],
              },
            ],
          },
        });
      }
      if (url.pathname === '/api/monitor/10') {
        return jsonResponse({
          code: 0,
          data: {
            monitor: { id: 10, app: 'mysql', name: 'tier1-mysql', status: 1 },
            params: [{ field: 'password', paramValue: 'tier1-secret', type: 2 }],
          },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const runtime = makeRuntime(mockFetch);
    const actorRef: { current: ActorContext | null } = { current: makeActor() };
    const app = makeTestApp(actorRef, runtime);

    // Summary excludes all 9 Tier 1 apps and zero-size apps; missing category normalizes to 'other'.
    const summaryRes = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/summary' });
    expect(summaryRes.statusCode).toBe(200);
    expect(summaryRes.json()).toEqual({
      configured: true,
      total: 3,
      available: 1,
      unavailable: 1,
      paused: 1,
      categories: [
        { category: 'cache', total: 2, available: 1, unavailable: 1, paused: 0 },
        { category: 'other', total: 1, available: 0, unavailable: 0, paused: 1 },
      ],
      apps: [
        { app: 'redis', category: 'cache', total: 2, available: 1, unavailable: 1, paused: 0 },
        { app: 'website', category: 'other', total: 1, available: 0, unavailable: 0, paused: 1 },
      ],
    });

    // Rejects Tier 1 app in query
    const tier1Query = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors?app=mysql' });
    expect(tier1Query.statusCode).toBe(400);
    expect(tier1Query.json().error).toBe('TIER1_APP_EXCLUDED');

    // Rejects unknown query parameter
    const badQuery = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors?search=secret' });
    expect(badQuery.statusCode).toBe(400);
    expect(badQuery.json().error).toBe('HERTZBEAT_QUERY_INVALID');

    // List returns sanitized Tier 2 items only (no params, no userinfo, no query strings, no description/annotations)
    const listRes = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors' });
    expect(listRes.statusCode).toBe(200);
    const bodyText = listRes.body;
    expect(bodyText).not.toMatch(/topsecret99|subsecret|redis-pass-secret|contains-secret-desc|drop-me|drop-val-key|leakme|tok-drop|mysql-secret/);
    const listData = listRes.json();
    expect(listData.total).toBe(2);
    expect(listData.items.map((item: { id: number }) => item.id)).toEqual([202, 201]);
    expect(listData.items[1]).toEqual({
      id: 201,
      name: 'Cache Primary',
      app: 'redis',
      category: 'cache',
      instance: 'redis://10.0.0.9:6379/0',
      status: 'up',
      intervals: 60,
      labels: [{ key: 'env', value: 'prod' }],
      updatedAt: '2026-12-20 10:15:30',
    });

    // Anti-oracle: searching for stripped secret yields 0 hits and NEVER passes `search=` to upstream.
    const oracleRes = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors?keyword=topsecret99' });
    expect(oracleRes.statusCode).toBe(200);
    expect(oracleRes.json().items).toEqual([]);
    expect(upstreamUrls.some((u) => u.includes('search='))).toBe(false);

    // Searching for sanitized visible text succeeds in memory.
    const hitRes = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors?keyword=10.0.0.9' });
    expect(hitRes.statusCode).toBe(200);
    expect(hitRes.json().items.map((i: { id: number }) => i.id)).toEqual([201]);

    // Tier 1 monitorId on detail & query routes returns 409 TIER1_USE_TIER1_ROUTE
    const tier1Detail = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors/10/metrics' });
    expect(tier1Detail.statusCode).toBe(409);
    expect(tier1Detail.json().error).toBe('TIER1_USE_TIER1_ROUTE');

    const tier1MetricQuery = await app.inject({
      method: 'POST',
      url: '/api/monitoring/hertzbeat/tier2/monitors/10/metrics/query',
      payload: { operation: 'latest-group', metricId: 'basic' },
    });
    expect(tier1MetricQuery.statusCode).toBe(409);
    expect(tier1MetricQuery.json().error).toBe('TIER1_USE_TIER1_ROUTE');

    await app.close();
  });

  it('serves visible groups only, rejects hidden groups, truncates >500 rows, redacts text cells, and caches monitor detail & define', async () => {
    let monitorCalls = 0;
    let defineCalls = 0;
    const nowMs = 1_700_000_000_000;

    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/monitor/301') {
        monitorCalls += 1;
        return jsonResponse({
          code: 0,
          data: {
            monitor: {
              id: 301,
              app: 'redis',
              name: 'Redis Prod',
              instance: 'redis://:pw123@10.1.2.3:6379?auth=abc',
              status: 1,
              intervals: 60,
              gmtUpdate: '2026-12-20T12:00:00Z',
            },
            params: [
              { field: 'password', paramValue: 'super-secret-type1', type: 1 },
              { field: 'host', paramValue: '10.1.2.3', type: 1 },
            ],
          },
        });
      }
      if (url.pathname === '/api/apps/redis/define') {
        defineCalls += 1;
        return jsonResponse({
          code: 0,
          data: {
            app: 'redis',
            category: 'cache',
            params: [{ field: 'password', type: 'password' }],
            metrics: [
              {
                name: 'server',
                priority: 0,
                visible: true,
                i18n: { 'zh-CN': '服务概览' },
                fields: [
                  { field: 'key_name', type: 1, label: true, i18n: { 'zh-CN': '键空间' } },
                  { field: 'connected_clients', type: 0, i18n: { 'zh-CN': '连接数' } },
                  { field: 'info_text', type: 1, i18n: { 'zh-CN': '附加信息' } },
                ],
              },
              {
                name: 'hidden_debug',
                priority: 99,
                visible: false,
                fields: [{ field: 'dump', type: 1 }],
              },
            ],
          },
        });
      }
      if (url.pathname === '/api/monitor/301/metrics/server') {
        const cellUrl = ['https://', 'usr', ':', 'pw', '@hook.local/p?api_key=leak999'].join('');
        const valueRows = Array.from({ length: TIER2_MAX_GROUP_ROWS + 25 }, (_, i) => ({
          labels: { key_name: `db${i}` },
          values: [
            { origin: `db${i}` },
            { origin: String(10 + i) },
            { origin: i === 0 ? cellUrl : `ok-${i}` },
          ],
        }));
        return jsonResponse({
          code: 0,
          data: {
            id: 301,
            app: 'redis',
            metrics: 'server',
            time: nowMs - 10_000,
            fields: [
              { name: 'key_name', type: 1, label: true },
              { name: 'connected_clients', type: 0, label: false },
              { name: 'info_text', type: 1, label: false },
            ],
            valueRows,
          },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const runtime = makeRuntime(mockFetch);
    const service = new HertzBeatTier2Service(runtime, () => nowMs);
    const actorRef: { current: ActorContext | null } = { current: makeActor({ permissions: ['config:view'] }) };
    const app = makeTestApp(actorRef, service);

    const profileRes = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors/301/metrics' });
    expect(profileRes.statusCode).toBe(200);
    expect(profileRes.body).not.toMatch(/super-secret-type1|pw123|auth=abc/);
    const profile = profileRes.json();
    expect(profile.monitor.instance).toBe('redis://10.1.2.3:6379');
    expect(profile.groups.map((g: { id: string }) => g.id)).toEqual(['server']);

    // Query visible group with matching catalogRevision
    const queryRes = await app.inject({
      method: 'POST',
      url: '/api/monitoring/hertzbeat/tier2/monitors/301/metrics/query',
      payload: { operation: 'latest-group', metricId: 'server', catalogRevision: profile.catalogRevision },
    });
    expect(queryRes.statusCode).toBe(200);
    const result = queryRes.json().data;
    expect(result.status).toBe('available');
    expect(result.truncated).toBe(true);
    expect(result.rows).toHaveLength(TIER2_MAX_GROUP_ROWS);
    expect(result.rows[0].values[2]).toBe('https://hook.local/p');
    expect(queryRes.body).not.toMatch(/user:pass|leak999/);

    // Monitor detail and define were cached (1 call each across profile + query).
    expect(monitorCalls).toBe(1);
    expect(defineCalls).toBe(1);

    // Query hidden group -> 400 HERTZBEAT_METRIC_UNAVAILABLE
    const hiddenRes = await app.inject({
      method: 'POST',
      url: '/api/monitoring/hertzbeat/tier2/monitors/301/metrics/query',
      payload: { operation: 'latest-group', metricId: 'hidden-debug' },
    });
    expect(hiddenRes.statusCode).toBe(400);
    expect(hiddenRes.json().error).toBe('HERTZBEAT_METRIC_UNAVAILABLE');

    // Stale catalogRevision -> 409 HERTZBEAT_CATALOG_CHANGED
    const staleRevRes = await app.inject({
      method: 'POST',
      url: '/api/monitoring/hertzbeat/tier2/monitors/301/metrics/query',
      payload: { operation: 'latest-group', metricId: 'server', catalogRevision: '0'.repeat(64) },
    });
    expect(staleRevRes.statusCode).toBe(409);
    expect(staleRevRes.json().error).toBe('HERTZBEAT_CATALOG_CHANGED');

    // Runtime onChange invalidates caches.
    runtime.triggerChange();
    await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors/301/metrics' });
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
        if (mode === 'empty') {
          return jsonResponse({
            code: 0,
            data: {
              apps: [{ app: 'mysql', category: 'db', size: 10, availableSize: 10 }],
            },
          });
        }
        return jsonResponse({
          code: 0,
          data: {
            apps: [{ app: 'website', category: 'service', size: 2500, availableSize: 2500 }],
          },
        });
      }
      if (url.pathname === '/api/monitors') {
        listCalls += 1;
        const pageIndex = Number(url.searchParams.get('pageIndex') ?? '0');
        const pageSize = Number(url.searchParams.get('pageSize') ?? '100');
        return jsonResponse({
          code: 0,
          data: {
            content: Array.from({ length: pageSize }, (_, idx) => ({
              id: pageIndex * 100 + idx + 1,
              app: 'website',
              name: `site-${pageIndex}-${idx}`,
              status: 1,
            })),
            totalElements: 2500,
            totalPages: 25,
            number: pageIndex,
            size: pageSize,
            last: false,
          },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const runtime = makeRuntime(mockFetch, { enabled: false, configState: 'disabled' });
    const service = new HertzBeatTier2Service(runtime);
    const actorRef: { current: ActorContext | null } = { current: makeActor({ permissions: ['admin:*'] }) };
    const app = makeTestApp(actorRef, service);

    // Disabled returns configured: false without upstream calls
    const disabledSummary = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/summary' });
    expect(disabledSummary.statusCode).toBe(200);
    expect(disabledSummary.json().configured).toBe(false);

    const disabledList = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors' });
    expect(disabledList.statusCode).toBe(200);
    expect(disabledList.json().configured).toBe(false);

    const disabledDetail = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors/1/metrics' });
    expect(disabledDetail.statusCode).toBe(409);
    expect(disabledDetail.json().error).toBe('HERTZBEAT_NOT_ENABLED');

    // Config error returns 503
    runtime.setEnabled(false, 'error');
    expect((await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/summary' })).statusCode).toBe(503);

    // Enabled with only Tier 1 apps -> 0 /api/monitors calls
    runtime.setEnabled(true, 'enabled');
    const emptyList = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors' });
    expect(emptyList.statusCode).toBe(200);
    expect(emptyList.json()).toEqual({ configured: true, items: [], total: 0, page: 0, pageSize: 20, truncated: false });
    expect(listCalls).toBe(0);

    // Fast path when app specified without keyword: exactly 1 upstream page call
    mode = 'overflow';
    runtime.triggerChange();
    const fastRes = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors?app=website&page=1&pageSize=10' });
    expect(fastRes.statusCode).toBe(200);
    expect(listCalls).toBe(1);
    expect(fastRes.json().items).toHaveLength(10);
    expect(fastRes.json().total).toBe(2500);
    expect(fastRes.json().truncated).toBe(false);

    // Full scan without app caps at 20 pages (2,000 items) and marks truncated: true
    listCalls = 0;
    const scanRes = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors?page=0&pageSize=20' });
    expect(scanRes.statusCode).toBe(200);
    expect(listCalls).toBe(TIER2_MAX_SCAN_PAGES);
    expect(scanRes.json().truncated).toBe(true);
    expect(scanRes.json().total).toBe(TIER2_MAX_SCAN_PAGES * 100);

    // Second request hits cached snapshot (0 additional upstream calls)
    const cachedRes = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors?page=1&pageSize=20' });
    expect(cachedRes.statusCode).toBe(200);
    expect(listCalls).toBe(TIER2_MAX_SCAN_PAGES);

    await app.close();
  });

  it('maps upstream 404 on summary or define to 502 HERTZBEAT_UPSTREAM_UNAVAILABLE rather than 404 MONITOR_NOT_FOUND', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/summary') {
        return new Response('missing', { status: 404 });
      }
      if (url.pathname === '/api/monitor/4041') {
        return jsonResponse({
          code: 0,
          data: { monitor: { id: 4041, app: 'mystery_tpl', name: 'M', status: 1 }, params: [] },
        });
      }
      if (url.pathname === '/api/apps/mystery_tpl/define') {
        return new Response('define missing', { status: 404 });
      }
      if (url.pathname === '/api/monitor/4042') {
        return new Response('monitor missing', { status: 404 });
      }
      return new Response('not found', { status: 404 });
    });

    const runtime = makeRuntime(mockFetch);
    const app = makeTestApp({ current: makeActor() }, runtime);

    const summaryRes = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/summary' });
    expect(summaryRes.statusCode).toBe(502);
    expect(summaryRes.json().error).toBe('HERTZBEAT_UPSTREAM_UNAVAILABLE');

    const define404Res = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors/4041/metrics' });
    expect(define404Res.statusCode).toBe(502);
    expect(define404Res.json().error).toBe('HERTZBEAT_UPSTREAM_UNAVAILABLE');

    const monitor404Res = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/monitors/4042/metrics' });
    expect(monitor404Res.statusCode).toBe(404);
    expect(monitor404Res.json().error).toBe('MONITOR_NOT_FOUND');

    await app.close();
  });

  it('returns an empty summary when empty HertzBeat 1.9.1 responds with { apps: null } (#1276)', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/summary') {
        return jsonResponse({ code: 0, data: { apps: null } });
      }
      return new Response('unexpected', { status: 500 });
    });

    const runtime = makeRuntime(mockFetch);
    const app = makeTestApp({ current: makeActor() }, runtime);

    const res = await app.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/tier2/summary' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      configured: true,
      total: 0,
      available: 0,
      unavailable: 0,
      paused: 0,
      categories: [],
      apps: [],
    });

    await app.close();
  });
});
