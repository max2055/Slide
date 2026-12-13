import Fastify, { type preHandlerHookHandler } from 'fastify';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { ActorAuthenticationError, type ActorContext } from '../../auth/actor-context.js';
import { requirePermission } from '../../auth/require-permission.js';
import { registerAlertEscalationRoute } from '../../alert-escalation-routes.js';
import { registerMetricPolicyRoutes } from '../../metrics/policy/routes.js';
import { registerMetricConfigurationRoutes } from '../../metrics/config/routes.js';
import { registerMetricConsumerRoutes } from '../../metrics/consumers/routes.js';
import { registerMetricTemplateRoutes } from '../../metrics/templates/routes.js';
import { registerTemplateAuthoringRoutes } from '../../metrics/templates/authoring-routes.js';
import { registerDiscoveryRoutes } from '../../metrics/templates/discovery-routes.js';
import { registerTemplateTriggerRoutes } from '../../metrics/triggers/routes.js';
import { registerTemplateGovernanceRoutes } from '../../metrics/templates/governance-routes.js';
import { installLegacyMetricWriteRetirement } from './legacy-metric-retirement.js';

function actor(permissions: string[]): ActorContext {
  return {
    userId: 7,
    username: 'operator',
    roles: ['operator'],
    permissions,
    sessionVersion: 1,
    instanceScopes: {},
    requestId: 'req-test',
  };
}

describe('legacy Slide metric write and discovery-preview retirement', () => {
  async function createHarness() {
    const app = Fastify();
    const poolSpy = vi.fn(() => {
      throw new Error('LEGACY_POOL_MUST_NOT_BE_CALLED');
    });
    const accessResolveSpy = vi.fn(async () => {
      throw new Error('LEGACY_COLLECTOR_MUST_NOT_BE_CALLED');
    });
    let currentActor: ActorContext | null = null;
    let revoked = false;
    const verifyToken: preHandlerHookHandler = async (request, reply) => {
      if (!currentActor) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      (request as unknown as { user?: ActorContext }).user = currentActor;
    };
    const reloadActor = async (input: ActorContext) => {
      if (revoked) throw new ActorAuthenticationError();
      return input;
    };

    await registerMetricConsumerRoutes(app, verifyToken);
    await app.register(async scoped => {
      installLegacyMetricWriteRetirement(scoped, verifyToken, reloadActor);
      await registerMetricPolicyRoutes(scoped, verifyToken);
      await registerMetricConfigurationRoutes(scoped, verifyToken);
      await registerMetricTemplateRoutes(scoped, verifyToken);
      await registerTemplateAuthoringRoutes(scoped, verifyToken, poolSpy as any);
      await registerDiscoveryRoutes(scoped, verifyToken, poolSpy as any, { resolve: accessResolveSpy } as any);
      await registerTemplateTriggerRoutes(scoped, verifyToken, () => null);
      await registerTemplateGovernanceRoutes(scoped, verifyToken, poolSpy as any);
    });
    await app.ready();

    return {
      app,
      poolSpy,
      accessResolveSpy,
      setActor(next: ActorContext | null, isRevoked = false) {
        currentActor = next;
        revoked = isRevoked;
      },
    };
  }

  it('blocks template authoring, publishing, bindings, discovery preview, triggers, policy, and governance writes with 401/403/409 without touching DB or targets', async () => {
    const harness = await createHarness();
    try {
      const retiredEndpoints = [
        '/api/metrics/templates',
        '/api/metrics/templates/tpl-1/copy',
        '/api/metrics/templates/tpl-1/name',
        '/api/metrics/templates/tpl-1/item',
        '/api/metrics/templates/tpl-1/draft',
        '/api/metrics/templates/tpl-1/save',
        '/api/metrics/templates/tpl-1/publish',
        '/api/metrics/templates/tpl-1/repin',
        '/api/metrics/templates/tpl-1/discovery-preview',
        '/api/metrics/templates/tpl-1/triggers',
        '/api/metrics/templates/tpl-1/triggers/delete',
        '/api/metrics/template-bindings/instance/1/probe',
        '/api/metrics/template-bindings/instance/1/preview',
        '/api/metrics/template-bindings/instance/1/unbind-preview',
        '/api/metrics/template-bindings/instance/1/trial',
        '/api/metrics/template-bindings/instance/1/apply',
        '/api/metrics/template-bindings/instance/1/collect',
        '/api/metrics/discovery/instance/1/stop',
        '/api/metrics/policy/groups/grp-1/preview',
        '/api/metrics/policy/groups/grp-1/publish',
        '/api/metrics/template-governance/preview',
        '/api/metrics/template-governance/batches',
        '/api/metrics/template-governance/batches/batch-1/instance/1',
      ];

      for (const url of retiredEndpoints) {
        harness.setActor(null);
        const unauth = await harness.app.inject({ method: 'POST', url, payload: {} });
        expect(unauth.statusCode, `unauth ${url}`).toBe(401);

        harness.setActor(actor(['metric:view']));
        const forbidden = await harness.app.inject({ method: 'POST', url, payload: {} });
        expect(forbidden.statusCode, `viewer ${url}`).toBe(403);
        expect(forbidden.json()).toEqual({ error: 'TEMPLATE_FORBIDDEN' });

        harness.setActor(actor(['metric:manage']), true);
        const revokedResp = await harness.app.inject({ method: 'POST', url, payload: {} });
        expect(revokedResp.statusCode, `revoked ${url}`).toBe(401);

        harness.setActor(actor(['metric:view', 'metric:manage']));
        const retired = await harness.app.inject({ method: 'POST', url, payload: {} });
        expect(retired.statusCode, `manager ${url}`).toBe(409);
        expect(retired.headers['cache-control']).toBe('private, no-store');
        expect(retired.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });
      }

      expect(harness.poolSpy).not.toHaveBeenCalled();
      expect(harness.accessResolveSpy).not.toHaveBeenCalled();
    } finally {
      await harness.app.close();
    }
  });

  it('retires legacy template-event acknowledge and close behind alert:manage and preserves read-only inspection and consumer queries', async () => {
    const harness = await createHarness();
    try {
      harness.setActor(actor(['metric:view', 'alert:view', 'alert:manage']));

      // Consumer query route stays outside the write-retirement scope (validates input -> 400, not 409).
      const consumer = await harness.app.inject({ method: 'POST', url: '/api/metrics/query', payload: {} });
      expect(consumer.statusCode).not.toBe(409);

      // Historical template-event read stays active (returns 503 TRIGGER_STORE_UNAVAILABLE in this no-DB harness).
      const readRes = await harness.app.inject({ method: 'GET', url: '/api/metrics/template-events/42' });
      expect(readRes.statusCode).toBe(503);
      expect(readRes.json()).toEqual({ error: 'TRIGGER_STORE_UNAVAILABLE' });

      // Historical template-event acknowledge/close mutations are retired with 401/403/409.
      for (const action of ['acknowledge', 'close'] as const) {
        const url = `/api/metrics/template-events/42/${action}`;
        harness.setActor(null);
        expect((await harness.app.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(401);

        harness.setActor(actor(['alert:view', 'metric:manage']));
        const forbidden = await harness.app.inject({ method: 'POST', url, payload: {} });
        expect(forbidden.statusCode).toBe(403);
        expect(forbidden.json()).toEqual({ error: 'TRIGGER_FORBIDDEN' });

        harness.setActor(actor(['alert:view', 'alert:manage']), true);
        expect((await harness.app.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(401);

        harness.setActor(actor(['alert:view', 'alert:manage']));
        const retired = await harness.app.inject({ method: 'POST', url, payload: {} });
        expect(retired.statusCode).toBe(409);
        expect(retired.headers['cache-control']).toBe('private, no-store');
        expect(retired.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });
      }
    } finally {
      await harness.app.close();
    }
  });

  it('retires server.ts /api/metrics/registry writes, /api/metrics/generate-sql, and /api/alerts/:id/escalate behind auth and permission checks', async () => {
    const app = Fastify();
    const source = readFileSync(resolve(import.meta.dirname, '../../../server.ts'), 'utf8');
    const registryStart = source.indexOf("  fastify.post('/api/metrics/registry'");
    const registryEnd = source.indexOf("  // --- 基线计算", registryStart);
    expect(registryStart).toBeGreaterThan(-1);
    expect(registryEnd).toBeGreaterThan(registryStart);
    const registryCode = ts.transpileModule(source.slice(registryStart, registryEnd), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;

    let currentActor: ActorContext | null = null;
    const verifyToken: preHandlerHookHandler = async (request, reply) => {
      if (!currentActor) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      (request as unknown as { user?: ActorContext }).user = currentActor;
    };
    const hasInstanceAccess = (user: ActorContext, instanceId: number) =>
      user.permissions.includes('*') || Boolean(user.instanceScopes[instanceId]);

    new Function('fastify', 'verifyToken', 'requirePermission', 'hasInstanceAccess', 'SLIDE_MONITORING_CUTOVER', registryCode)(
      app, verifyToken, requirePermission, hasInstanceAccess, 'SLIDE_MONITORING_CUTOVER',
    );
    await registerAlertEscalationRoute(app, verifyToken, { retired: true });
    await app.ready();

    try {
      const registryRequests = [
        { method: 'POST' as const, url: '/api/metrics/registry', payload: { id: 'custom_sql' } },
        { method: 'PUT' as const, url: '/api/metrics/registry/cpu_usage', payload: { default_interval: 10 } },
        { method: 'DELETE' as const, url: '/api/metrics/registry/cpu_usage' },
        { method: 'POST' as const, url: '/api/metrics/generate-sql', payload: { description: 'qps', instance_id: 1 } },
      ];
      for (const req of registryRequests) {
        currentActor = null;
        expect((await app.inject(req)).statusCode, `unauth ${req.method} ${req.url}`).toBe(401);

        currentActor = actor(['metric:view']);
        expect((await app.inject(req)).statusCode, `viewer ${req.method} ${req.url}`).toBe(403);

        currentActor = { ...actor(['metric:write']), instanceScopes: { 1: 'read-only' } };
        const retired = await app.inject(req);
        expect(retired.statusCode, `writer ${req.method} ${req.url}`).toBe(409);
        expect(retired.headers['cache-control']).toBe('private, no-store');
        expect(retired.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });
      }

      // Instance scope check still blocks unauthorized instance_id before 409 on generate-sql.
      currentActor = { ...actor(['metric:write']), instanceScopes: {} };
      expect((await app.inject({ method: 'POST', url: '/api/metrics/generate-sql', payload: { instance_id: 99 } })).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('retires server.ts /api/alert-rule-templates writes behind auth and alert:manage checks', async () => {
    const app = Fastify();
    const source = readFileSync(resolve(import.meta.dirname, '../../../server.ts'), 'utf8');
    const tplStart = source.indexOf("  fastify.post('/api/alert-rule-templates'");
    const tplEnd = source.indexOf("  // 告警引擎状态", tplStart);
    expect(tplStart).toBeGreaterThan(-1);
    expect(tplEnd).toBeGreaterThan(tplStart);
    const tplCode = ts.transpileModule(source.slice(tplStart, tplEnd), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;

    let currentActor: ActorContext | null = null;
    const verifyToken: preHandlerHookHandler = async (request, reply) => {
      if (!currentActor) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      (request as unknown as { user?: ActorContext }).user = currentActor;
    };

    new Function('fastify', 'verifyToken', 'requirePermission', 'SLIDE_MONITORING_CUTOVER', tplCode)(
      app, verifyToken, requirePermission, 'SLIDE_MONITORING_CUTOVER',
    );
    await app.ready();

    try {
      const requests = [
        { method: 'POST' as const, url: '/api/alert-rule-templates', payload: { name: 'tpl' } },
        { method: 'PUT' as const, url: '/api/alert-rule-templates/1', payload: { enabled: false } },
        { method: 'DELETE' as const, url: '/api/alert-rule-templates/1' },
      ];
      for (const req of requests) {
        currentActor = null;
        expect((await app.inject(req)).statusCode, `unauth ${req.method} ${req.url}`).toBe(401);

        currentActor = actor(['alert:view']);
        expect((await app.inject(req)).statusCode, `viewer ${req.method} ${req.url}`).toBe(403);

        currentActor = actor(['alert:manage']);
        const retired = await app.inject(req);
        expect(retired.statusCode, `manager ${req.method} ${req.url}`).toBe(409);
        expect(retired.headers['cache-control']).toBe('private, no-store');
        expect(retired.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });
      }
    } finally {
      await app.close();
    }
  });

  it('retires /api/alerts/escalation/rules writes and returns parseable JSON on all historical read-only GET routes under an async onSend hook', async () => {
    const app = Fastify();
    // Mirror server.ts's production async onSend hook so missing `return reply.send(...)` reproduces empty 200 bodies.
    app.addHook('onSend', async (_request, _reply, payload) => {
      if (payload !== undefined) await new Promise<void>(resolve => setImmediate(resolve));
      return payload;
    });
    const source = readFileSync(resolve(import.meta.dirname, '../../../server.ts'), 'utf8');
    const slice = (startMarker: string, endMarker: string) => {
      const s = source.indexOf(startMarker);
      const e = source.indexOf(endMarker, s);
      expect(s, startMarker).toBeGreaterThan(-1);
      expect(e, endMarker).toBeGreaterThan(s);
      return ts.transpileModule(source.slice(s, e), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText;
    };
    const alertRulesCode = slice("  fastify.get('/api/alert-rules'", "  // 创建告警模板（本地告警评估已退役）");
    const registryGetCode = slice("  const metricTargetType =", "  // --- 指标注册表写操作");
    const escalationCode = slice("  fastify.get('/api/alerts/escalation/rules'", "  await registerAlertEscalationRoute(");

    let currentActor: ActorContext | null = null;
    const verifyToken: preHandlerHookHandler = async (request, reply) => {
      if (!currentActor) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      (request as unknown as { user?: ActorContext }).user = currentActor;
    };
    const alertDatabaseService = {
      getAlertRules: vi.fn(async () => [
        { id: 1, name: 'rule-inst-1', instance_ids: [1] },
        { id: 2, name: 'rule-inst-2', instance_ids: [2] },
      ]),
    };
    const filterAlertRulesForActor = (u: ActorContext, rules: Array<{ id: number; instance_ids: number[] }>) =>
      u.permissions.includes('*') ? rules : rules.filter(r => r.instance_ids.every(id => Boolean(u.instanceScopes[id])));
    const alertRuleTemplateService = {
      listTemplates: vi.fn(async () => [{ id: 10, name: 'tpl-1' }]),
      getTemplate: vi.fn(async (id: number) => (id === 10 ? { id: 10, name: 'tpl-1' } : null)),
    };
    const metricRegistry = {
      getAll: vi.fn(() => [{ id: 'connections', name: '连接数' }]),
      getByTargetType: vi.fn(() => [{ id: 'connections', name: '连接数' }]),
      getById: vi.fn((id: string) => (id === 'connections' ? { id: 'connections', name: '连接数' } : null)),
      getByDbType: vi.fn(() => [{ id: 'connections', name: '连接数' }]),
    };
    const alertEscalationService = {
      getEscalationRules: vi.fn(async () => [{ id: 5, from_level: 'warning', to_level: 'critical', enabled: 0 }]),
    };
    const requireUnrestrictedInstanceAccess = () => async (request: any, reply: any) => {
      if (!request.user?.permissions?.includes('*')) return reply.code(403).send({ error: 'UNRESTRICTED_REQUIRED' });
    };

    new Function(
      'fastify', 'verifyToken', 'requirePermission', 'alertDatabaseService', 'filterAlertRulesForActor',
      'validateAlertRuleInstanceIds', 'requireAlertRuleAccess', 'alertRuleTemplateService', 'SLIDE_MONITORING_CUTOVER',
      alertRulesCode,
    )(app, verifyToken, requirePermission, alertDatabaseService, filterAlertRulesForActor, () => null, async () => ({ id: 1 }), alertRuleTemplateService, 'SLIDE_MONITORING_CUTOVER');

    new Function('fastify', 'verifyToken', 'requirePermission', 'metricRegistry', registryGetCode)(
      app, verifyToken, requirePermission, metricRegistry,
    );

    new Function(
      'fastify', 'verifyToken', 'requirePermission', 'requireUnrestrictedInstanceAccess', 'alertEscalationService', 'SLIDE_MONITORING_CUTOVER',
      escalationCode,
    )(app, verifyToken, requirePermission, requireUnrestrictedInstanceAccess, alertEscalationService, 'SLIDE_MONITORING_CUTOVER');

    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      // Scoped viewer checks real JSON payload & instance filtering over TCP socket.
      currentActor = { ...actor(['alert:view', 'metric:view']), instanceScopes: { 1: 'read-only' } };
      for (const [path, expected] of [
        ['/api/alert-rules', [{ id: 1, name: 'rule-inst-1', instance_ids: [1] }]],
        ['/api/alert-rule-templates', [{ id: 10, name: 'tpl-1' }]],
        ['/api/alert-rule-templates/10', { id: 10, name: 'tpl-1' }],
        ['/api/metrics/registry', [{ id: 'connections', name: '连接数' }]],
        ['/api/metrics/registry/connections', { id: 'connections', name: '连接数' }],
        ['/api/metrics/registry/db-types/mysql', [{ id: 'connections', name: '连接数' }]],
        ['/api/alerts/escalation/rules', [{ id: 5, from_level: 'warning', to_level: 'critical', enabled: 0 }]],
      ] as const) {
        const res = await fetch(`${address}${path}`);
        expect(res.status, path).toBe(200);
        const raw = await res.text();
        expect(Buffer.byteLength(raw), `empty body for ${path}`).toBeGreaterThan(0);
        expect(JSON.parse(raw), path).toEqual(expected);
      }

      // Escalation rule write routes enforce 401 -> 403 -> 409 SLIDE_MONITORING_CUTOVER.
      for (const req of [
        { method: 'POST', path: '/api/alerts/escalation/rules', body: { from_level: 'warning', to_level: 'critical', trigger_value: 15, enabled: true } },
        { method: 'PUT', path: '/api/alerts/escalation/rules/5', body: { enabled: true } },
        { method: 'DELETE', path: '/api/alerts/escalation/rules/5' },
      ]) {
        currentActor = null;
        expect((await fetch(`${address}${req.path}`, {
          method: req.method,
          ...(req.body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(req.body) } : {}),
        })).status, `unauth ${req.method} ${req.path}`).toBe(401);

        currentActor = actor(['alert:view']);
        expect((await fetch(`${address}${req.path}`, {
          method: req.method,
          ...(req.body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(req.body) } : {}),
        })).status, `viewer ${req.method} ${req.path}`).toBe(403);

        currentActor = actor(['alert:manage']);
        const retired = await fetch(`${address}${req.path}`, {
          method: req.method,
          ...(req.body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(req.body) } : {}),
        });
        expect(retired.status, `manager ${req.method} ${req.path}`).toBe(409);
        expect(retired.headers.get('cache-control')).toBe('private, no-store');
        expect(await retired.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });
      }
    } finally {
      await app.close();
    }
  });
});
