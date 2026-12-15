import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import { operationsContentHash, type ActionPlanVersion } from './contracts.js';
import type { OperationsFlags } from './feature-flags.js';
import { proposedContent } from './actions/approval-binding.js';
import { ActionPlanService } from './actions/plan-service.js';
import { CaseCursorCodec } from './knowledge/search.js';
import { OperationsUiIntegration, registerOperationsUiRoutes } from './ui-integration.js';

const PLAN_ID = '11111111-1111-4111-8111-111111111111';
const INVESTIGATION_ID = '22222222-2222-4222-8222-222222222222';
const EVIDENCE_ID = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-10-17T00:00:00.000Z');

const operator: ActorContext = {
  userId: 2,
  username: 'operator',
  roles: [],
  permissions: [
    'chat:view',
    'servers:view',
    'servers:manage',
    'operations:actions:view',
    'operations:actions:propose',
    'operations:actions:approve',
    'operations:actions:execute',
  ],
  sessionVersion: 1,
  instanceScopes: {},
  requestId: 'req-operator',
};

function demoPlan(state: ActionPlanVersion['state'] = 'approved'): ActionPlanVersion {
  const content = proposedContent(
    {
      schemaVersion: 1,
      investigationId: INVESTIGATION_ID,
      resultVersion: 1,
      target: { type: 'server', id: 1 },
      tool: { name: 'restart_demo_service', version: '1', hash: 'a'.repeat(64) },
      parameters: { unit: 'slide-action-demo.service' },
      evidence: [{ id: EVIDENCE_ID, version: 1, hash: 'b'.repeat(64), validUntil: '2026-10-17T01:00:00.000Z' }],
      relations: [],
      baselines: [],
      preconditions: [{ kind: 'target_config_hash', expected: 'c'.repeat(64) }],
      risk: 'medium',
      impact: 'Dedicated demo service restart',
      policyVersion: '1',
      verifier: {
        id: 'demo-service',
        version: '1',
        definitionHash: 'd'.repeat(64),
        beforeSeconds: 120,
        readinessSeconds: 60,
        observationSeconds: 300,
        intervalSeconds: 10,
        maxExtraRestarts: 0,
        requireAllHealthy: true,
      },
      rollback: { capability: 'none', description: 'Process memory cannot be restored' },
    },
    { ...operator, userId: 1, username: 'author' },
    NOW,
  );
  return {
    id: PLAN_ID,
    version: 1,
    schemaVersion: 1,
    contentHash: operationsContentHash(content),
    state,
    content,
  };
}

const retiredCases: Array<{ label: string; flags: OperationsFlags; nodeEnv?: string }> = [
  {
    label: 'allowDemoAction=false',
    flags: { context: false, cases: false, baselines: false, attention: false, plans: true, dispatch: true, allowDemoAction: false },
  },
  {
    label: 'allowDemoAction=undefined',
    flags: { context: false, cases: false, baselines: false, attention: false, plans: true, dispatch: true },
  },
  {
    label: 'plans=false',
    flags: { context: false, cases: false, baselines: false, attention: false, plans: false, dispatch: false, allowDemoAction: true },
  },
  {
    label: 'NODE_ENV=production even with allowDemoAction=true',
    flags: { context: false, cases: false, baselines: false, attention: false, plans: true, dispatch: true, allowDemoAction: true },
    nodeEnv: 'production',
  },
];

describe('OperationsUiIntegration demo-action retirement', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  describe.each(retiredCases)('$label', ({ flags, nodeEnv }) => {
    const applyEnv = () => {
      if (nodeEnv !== undefined) process.env.NODE_ENV = nodeEnv;
    };

    it('fails draft() fast with OPERATIONS_FEATURE_DISABLED before DB or environment.proposal()', async () => {
      applyEnv();
      const store = {
        transaction: vi.fn(async () => {
          throw new Error('store.transaction must not be called when demo action is retired');
        }),
        now: vi.fn(async () => NOW),
      };
      const plans = new ActionPlanService(store as any, {} as any, {} as any, () => flags);
      const createSpy = vi.spyOn(plans, 'create');
      const environment = {
        proposal: vi.fn(async () => {
          throw new Error('environment.proposal must not be called when demo action is retired');
        }),
      };
      const ui = new OperationsUiIntegration(
        store as any,
        plans,
        {} as any,
        new CaseCursorCodec(Buffer.alloc(32, 7)),
        environment,
      );

      const input = {
        investigationId: INVESTIGATION_ID,
        resultVersion: 1,
        targetId: 1,
        impact: 'Attempt to draft retired demo service restart',
      };
      await expect(ui.draft(operator, input)).rejects.toMatchObject({
        code: 'OPERATIONS_FEATURE_DISABLED',
        statusCode: 422,
      });
      expect(store.transaction).not.toHaveBeenCalled();
      expect(environment.proposal).not.toHaveBeenCalled();
      expect(createSpy).not.toHaveBeenCalled();

      // Even without an environment port configured, retired demo drafts fail with 422 (not 503).
      const uiNoEnv = new OperationsUiIntegration(
        store as any,
        plans,
        {} as any,
        new CaseCursorCodec(Buffer.alloc(32, 7)),
        undefined,
      );
      await expect(uiNoEnv.draft(operator, input)).rejects.toMatchObject({
        code: 'OPERATIONS_FEATURE_DISABLED',
        statusCode: 422,
      });

      const app = Fastify();
      await registerOperationsUiRoutes(
        app,
        async (req: any) => {
          req.user = operator;
        },
        ui,
      );
      await app.ready();
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/operations/actions/drafts',
          payload: input,
        });
        expect(res.statusCode).toBe(422);
        expect(res.json()).toEqual({ reasonCode: 'OPERATIONS_FEATURE_DISABLED' });
        expect(store.transaction).not.toHaveBeenCalled();
        expect(environment.proposal).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    });

    it('skips retired demo plans in workspaceAttention() while preserving read-only discover()', async () => {
      applyEnv();
      const plan = demoPlan('approved');
      const conn = {
        execute: vi.fn(async (sql: string) => {
          if (sql.includes('FROM investigations WHERE id>?')) {
            return [[{
              id: INVESTIGATION_ID,
              title: 'Historical demo investigation',
              updated_at: NOW,
              active_request_id: null,
              problem_status: 'unconfirmed',
            }], undefined];
          }
          if (sql.includes('FROM investigation_results WHERE investigation_id=?')) {
            return [[], undefined];
          }
          if (sql.includes('FROM investigation_create_keys')) {
            return [[], undefined];
          }
          if (sql.includes('FROM action_plans WHERE investigation_id=?')) {
            return [[{ id: PLAN_ID }], undefined];
          }
          if (sql.includes('FROM action_plans WHERE id>?')) {
            return [[{ id: PLAN_ID, updated_at: NOW }], undefined];
          }
          if (sql.includes('FROM action_executions WHERE plan_id=?')) {
            return [[], undefined];
          }
          if (sql.includes('FROM agent_tool_approvals')) {
            return [[{ id: 10, status: 'approved' }], undefined];
          }
          if (sql.includes('FROM servers WHERE id=?')) {
            return [[{ label: 'demo-srv-1' }], undefined];
          }
          return [[], undefined];
        }),
      };
      const store = {
        transaction: vi.fn(async (work: (c: any) => Promise<any>) => work(conn)),
        load: vi.fn(async () => plan),
        now: vi.fn(async () => NOW),
      };
      const sources = {
        scope: vi.fn(async () => [{ type: 'server' as const, id: 1 }]),
        lock: vi.fn(async () => {
          throw new Error('sources.lock must not run for retired demo plans');
        }),
      };
      const authorization = {
        authorize: vi.fn(async (_c: unknown, actor: ActorContext) => actor),
      };
      const plans = new ActionPlanService(store as any, sources as any, authorization as any, () => flags);
      const contexts = {
        loadInvestigationActorFrom: vi.fn(async () => operator),
      };
      const investigations = {
        load: vi.fn(async () => ({
          id: INVESTIGATION_ID,
          version: 1,
          scopeVersion: 1,
          lifecycle: 'open',
          resources: [{ type: 'server', id: 1 }],
        })),
        authorize: vi.fn(async () => ({ actor: operator, tools: [] })),
      };
      const ui = new OperationsUiIntegration(
        store as any,
        plans,
        {} as any,
        new CaseCursorCodec(Buffer.alloc(32, 7)),
        undefined,
        contexts as any,
        investigations as any,
      );

      // workspaceAttention skips the retired approved demo plan (never emits approve/execute or unavailable).
      const attention = await ui.workspaceAttention(operator, { limit: 20 });
      expect(attention.unavailable).toBe(false);
      expect(attention.items).toHaveLength(1);
      expect(attention.items[0]).toMatchObject({
        investigationId: INVESTIGATION_ID,
        kind: 'continue',
        planId: null,
        approvalId: null,
        executionId: null,
      });
      expect(sources.lock).not.toHaveBeenCalled();

      // discover() still returns the retained historical demo plan read-only through its ACL.
      const discovered = await ui.discover(operator, { planId: PLAN_ID });
      expect(discovered.items).toHaveLength(1);
      expect(discovered.items[0]).toMatchObject({
        id: PLAN_ID,
        version: 1,
        state: 'approved',
        targetName: 'demo-srv-1',
        approvalId: '10',
      });
    });
  });
});
