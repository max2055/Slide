import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../auth/actor-context.js';
import { operationsContentHash, type ActionPlanVersion } from '../contracts.js';
import type { OperationsFlags } from '../feature-flags.js';
import { proposedContent } from './approval-binding.js';
import { ActionExecutionStore } from './execution-store.js';
import { ActionPlanService } from './plan-service.js';
import { registerActionPlanRoutes } from './routes.js';
import { registerActionExecutionRoutes } from './workflow-handler.js';

const PLAN_ID = '11111111-1111-4111-8111-111111111111';
const INVESTIGATION_ID = '22222222-2222-4222-8222-222222222222';
const EVIDENCE_ID = '33333333-3333-4333-8333-333333333333';
const EXECUTION_ID = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2026-10-17T00:00:00.000Z');

const author: ActorContext = {
  userId: 1,
  username: 'author',
  roles: [],
  permissions: ['chat:view', 'servers:view', 'servers:manage', 'operations:actions:view', 'operations:actions:propose'],
  sessionVersion: 1,
  instanceScopes: {},
  requestId: 'req-author',
};

const reviewer: ActorContext = {
  userId: 2,
  username: 'reviewer',
  roles: [],
  permissions: [
    'chat:view',
    'servers:view',
    'servers:manage',
    'operations:actions:view',
    'operations:actions:approve',
    'operations:actions:execute',
  ],
  sessionVersion: 1,
  instanceScopes: {},
  requestId: 'req-reviewer',
};

function demoProposal() {
  return {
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
  };
}

function demoPlan(state: ActionPlanVersion['state']): ActionPlanVersion {
  const content = proposedContent(demoProposal(), author, NOW);
  return {
    id: PLAN_ID,
    version: 1,
    schemaVersion: 1,
    contentHash: operationsContentHash(content),
    state,
    content,
  };
}

function createHarness(
  plan: ActionPlanVersion,
  flags: OperationsFlags,
  options: { executionRows?: Array<Record<string, unknown>> } = {},
) {
  const executedSql: string[] = [];
  const conn = {
    execute: vi.fn(async (sql: string) => {
      executedSql.push(sql);
      if (sql.includes('FROM action_executions WHERE plan_id=?')) {
        return [options.executionRows ?? [], undefined];
      }
      if (sql.includes('FROM action_executions WHERE actor_id=? AND request_key=?')) {
        return [[], undefined];
      }
      if (sql.includes('FROM action_verification_reports WHERE execution_id=?')) {
        return [[], undefined];
      }
      return [[], undefined];
    }),
  };
  const store = {
    transaction: vi.fn(async (work: (c: any) => Promise<any>) => work(conn)),
    load: vi.fn(async () => plan),
    now: vi.fn(async () => NOW),
    insert: vi.fn(async () => undefined),
  };
  const sources = {
    scope: vi.fn(async () => [{ type: 'server' as const, id: 1 }]),
    lock: vi.fn(async () => ({ resources: [{ type: 'server' as const, id: 1 }], validUntil: NOW.getTime() + 600_000 })),
  };
  const authorization = {
    authorize: vi.fn(async (_c: unknown, actor: ActorContext) => actor),
  };
  const service = new ActionPlanService(
    store as any,
    sources as any,
    authorization as any,
    () => flags,
  );
  return { service, store, sources, authorization, conn, executedSql };
}

const retiredScenarios: Array<{ label: string; flags: OperationsFlags; nodeEnv?: string }> = [
  {
    label: 'allowDemoAction=false in test',
    flags: { context: false, cases: false, baselines: false, attention: false, plans: true, dispatch: true, allowDemoAction: false },
  },
  {
    label: 'allowDemoAction omitted (undefined) in test',
    flags: { context: false, cases: false, baselines: false, attention: false, plans: true, dispatch: true },
  },
  {
    label: 'allowDemoAction=true outside test (NODE_ENV=production)',
    flags: { context: false, cases: false, baselines: false, attention: false, plans: true, dispatch: true, allowDemoAction: true },
    nodeEnv: 'production',
  },
];

describe('ActionPlanService demo-action retirement enforcement', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  describe.each(retiredScenarios)('$label', ({ flags, nodeEnv }) => {
    const applyEnv = () => {
      if (nodeEnv !== undefined) process.env.NODE_ENV = nodeEnv;
    };

    it('blocks create, revise, submit, review (approve & reject), and enqueueApproved with OPERATIONS_FEATURE_DISABLED', async () => {
      applyEnv();
      const draft = demoPlan('draft');
      const draftHarness = createHarness(draft, flags);
      await expect(draftHarness.service.create(author, demoProposal())).rejects.toMatchObject({
        code: 'OPERATIONS_FEATURE_DISABLED',
        statusCode: 422,
      });
      expect(draftHarness.store.insert).not.toHaveBeenCalled();
      expect(draftHarness.sources.lock).not.toHaveBeenCalled();

      await expect(
        draftHarness.service.revise(author, { planId: PLAN_ID, expectedVersion: 1 }, demoProposal()),
      ).rejects.toMatchObject({
        code: 'OPERATIONS_FEATURE_DISABLED',
        statusCode: 422,
      });
      expect(draftHarness.store.insert).not.toHaveBeenCalled();
      expect(draftHarness.sources.lock).not.toHaveBeenCalled();

      await expect(
        draftHarness.service.submit(author, { planId: PLAN_ID, expectedVersion: 1 }),
      ).rejects.toMatchObject({
        code: 'OPERATIONS_FEATURE_DISABLED',
        statusCode: 422,
      });
      expect(draftHarness.executedSql).toEqual([]);
      expect(draftHarness.sources.lock).not.toHaveBeenCalled();

      const pendingHarness = createHarness(demoPlan('pending_approval'), flags);
      for (const action of ['approve', 'reject'] as const) {
        await expect(
          pendingHarness.service.review(reviewer, { planId: PLAN_ID, expectedVersion: 1, approvalId: '10', action }),
        ).rejects.toMatchObject({
          code: 'OPERATIONS_FEATURE_DISABLED',
          statusCode: 422,
        });
      }
      expect(pendingHarness.executedSql).toEqual([]);
      expect(pendingHarness.sources.lock).not.toHaveBeenCalled();

      const approvedHarness = createHarness(demoPlan('approved'), flags);
      const enqueueCallback = vi.fn(async () => 'should-not-run');
      await expect(
        approvedHarness.service.enqueueApproved(
          reviewer,
          { planId: PLAN_ID, expectedVersion: 1, approvalId: '10' },
          enqueueCallback,
        ),
      ).rejects.toMatchObject({
        code: 'OPERATIONS_FEATURE_DISABLED',
        statusCode: 422,
      });
      expect(enqueueCallback).not.toHaveBeenCalled();
      expect(approvedHarness.executedSql).toEqual([]);
      expect(approvedHarness.sources.lock).not.toHaveBeenCalled();
    });

    it('returns null from attentionIn for retained non-executed demo plans while preserving readIn/get and historical execution reconciliation', async () => {
      applyEnv();
      for (const state of ['draft', 'pending_approval', 'approved'] as const) {
        const harness = createHarness(demoPlan(state), flags);
        await expect(harness.service.attentionIn(harness.conn as any, reviewer, PLAN_ID)).resolves.toBeNull();
        expect(harness.executedSql.some((sql) => sql.includes('agent_tool_approvals'))).toBe(false);
        expect(harness.sources.lock).not.toHaveBeenCalled();

        // Retained historical records remain readable through ACLs.
        await expect(harness.service.readIn(harness.conn as any, reviewer, PLAN_ID)).resolves.toMatchObject({
          id: PLAN_ID,
          state,
        });
        await expect(harness.service.get(reviewer, PLAN_ID)).resolves.toMatchObject({
          id: PLAN_ID,
          state,
        });
      }

      // Already-dispatched historical execution retains read-only reconciliation/verification attention.
      const reconcileHarness = createHarness(demoPlan('approved'), flags, {
        executionRows: [{ id: EXECUTION_ID, state: 'outcome_unknown', plan_version: 1 }],
      });
      await expect(
        reconcileHarness.service.attentionIn(reconcileHarness.conn as any, reviewer, PLAN_ID),
      ).resolves.toMatchObject({
        kind: 'reconcile',
        executionId: EXECUTION_ID,
        approvalId: null,
      });

      const verifyHarness = createHarness(demoPlan('approved'), flags, {
        executionRows: [{ id: EXECUTION_ID, state: 'succeeded', plan_version: 1 }],
      });
      await expect(
        verifyHarness.service.attentionIn(verifyHarness.conn as any, reviewer, PLAN_ID),
      ).resolves.toMatchObject({
        kind: 'verify',
        executionId: EXECUTION_ID,
        approvalId: null,
      });
    });

    it('returns HTTP 422 (never 202) on submit/review/execute routes while GET remains 200', async () => {
      applyEnv();
      const app = Fastify();
      const plan = demoPlan('approved');
      const harness = createHarness(plan, flags);
      const executionStore = new ActionExecutionStore(
        harness.store as any,
        harness.sources as any,
        harness.service,
        harness.authorization as any,
      );
      const verify = async (req: any) => {
        req.user = reviewer;
      };
      await registerActionPlanRoutes(app, verify, harness.service);
      await registerActionExecutionRoutes(app, verify, executionStore, {} as any);
      await app.ready();
      try {
        const readRes = await app.inject({ method: 'GET', url: `/api/operations/actions/plans/${PLAN_ID}` });
        expect(readRes.statusCode).toBe(200);
        expect(readRes.json()).toMatchObject({ plan: { id: PLAN_ID, state: 'approved' } });

        const submitRes = await app.inject({
          method: 'POST',
          url: `/api/operations/actions/plans/${PLAN_ID}/submit`,
          payload: { expectedVersion: 1 },
        });
        expect(submitRes.statusCode).toBe(422);
        expect(submitRes.json()).toEqual({ reasonCode: 'OPERATIONS_FEATURE_DISABLED' });

        const reviewRes = await app.inject({
          method: 'POST',
          url: `/api/operations/actions/plans/${PLAN_ID}/review`,
          payload: { expectedVersion: 1, approvalId: '10', action: 'approve' },
        });
        expect(reviewRes.statusCode).toBe(422);
        expect(reviewRes.json()).toEqual({ reasonCode: 'OPERATIONS_FEATURE_DISABLED' });

        const execRes = await app.inject({
          method: 'POST',
          url: `/api/operations/action-plans/${PLAN_ID}/versions/1/execute`,
          payload: { approvalId: '10', requestKey: 'req-demo-1' },
        });
        expect(execRes.statusCode).toBe(422);
        expect(execRes.json()).toEqual({ reasonCode: 'OPERATIONS_FEATURE_DISABLED' });
        expect(harness.executedSql.some((sql) => sql.includes('INSERT INTO action_executions'))).toBe(false);
        expect(harness.executedSql.some((sql) => sql.includes('UPDATE agent_tool_approvals'))).toBe(false);
      } finally {
        await app.close();
      }
    });
  });
});
