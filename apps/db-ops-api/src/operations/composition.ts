import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { ActorContextService, type ActorContext } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { createVerifyToken } from '../auth-middleware.js';
import { freezeInvestigationCaller, InvestigationAuthorization } from '../investigations/authorization.js';
import { InvestigationResultStore, resultEvidenceIds } from '../investigations/result-schema.js';
import { InvestigationStoreError } from '../investigations/store.js';
import { tb } from '../validation/typebox-schema.js';
import { OperationsAuthorization } from './authorization.js';
import { OperationsError, operationsContentHash } from './contracts.js';
import { decisionSummary } from './decision-summary.js';
import { operationsFlags } from './feature-flags.js';
import { registerKnowledgeRoutes } from './knowledge/routes.js';
import { CaseCursorCodec } from './knowledge/search.js';
import { KnowledgeService } from './knowledge/service.js';
import { KnowledgeStore } from './knowledge/store.js';

const attentionQuerySchema = tb.strictObject({
  limit: tb.coerce.number().int().min(1).max(50).default(20),
  cursor: tb.string().max(2048).optional(),
});

async function queryRows(connection: PoolConnection, sql: string, params: unknown[] = []): Promise<RowDataPacket[]> {
  const [rows] = await connection.execute<RowDataPacket[]>(sql, params as never);
  return rows;
}

function decodeJson(value: unknown): any {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function cursorAuthority(actor: ActorContext) {
  return {
    userId: actor.userId,
    principalKind: actor.principalKind ?? 'user',
    permissions: [...actor.permissions].sort(),
    instanceScopes: Object.entries(actor.instanceScopes).sort(([a], [b]) => Number(a) - Number(b)),
    resourceBoundary: actor.resourceBoundary
      ? {
          instanceIds: [...actor.resourceBoundary.instanceIds].sort((a, b) => a - b),
          serverIds: [...actor.resourceBoundary.serverIds].sort((a, b) => a - b),
          networkDeviceIds: [...actor.resourceBoundary.networkDeviceIds].sort((a, b) => a - b),
        }
      : null,
  };
}

/** Shared by the real server and isolated HTTP qualification. Mounts the retained
 * operations knowledge base and the workbench pending-investigations attention feed. */
export function createOperationsComposition(pool: () => Pool | null, options: {
  jwtSecret: string;
  env?: Readonly<Record<string, string | undefined>>;
}) {
  if (options.jwtSecret.length < 32) throw new Error('OPERATIONS_CURSOR_SECRET_INVALID');
  const contexts = new ActorContextService(pool as never);
  const authorization = new OperationsAuthorization(contexts);
  const investigations = new InvestigationAuthorization(contexts);
  const env = options.env ?? process.env;
  const flags = () => operationsFlags(env);
  const key = createHmac('sha256', options.jwtSecret).update('slide:operations:case-cursor:v1').digest();
  const cursors = new CaseCursorCodec(key);
  const knowledge = new KnowledgeService(new KnowledgeStore(pool, cursors, authorization, contexts, investigations), flags);

  async function workspaceAttention(caller: ActorContext, input: unknown) {
    const parsed = attentionQuerySchema.safeParse(input);
    if (!parsed.success) throw new OperationsError('OPERATIONS_INPUT_INVALID');
    const q = parsed.data;
    caller = freezeInvestigationCaller(caller);
    const currentPool = pool();
    if (!currentPool) throw new OperationsError('OPERATIONS_DEPENDENCY_UNAVAILABLE');
    const c = await currentPool.getConnection();
    try {
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await c.beginTransaction();
      const current = await contexts.loadInvestigationActorFrom(c as never, caller.userId, caller.principalKind ?? 'user', caller.sessionVersion, caller.requestId);
      if (![caller, current].every(a => hasPermission(new Set(a.permissions), 'chat:view'))) throw new OperationsError('OPERATIONS_NOT_FOUND');
      const [clock] = await queryRows(c, 'SELECT UTC_TIMESTAMP(3) AS now');
      const now = new Date(clock.now);
      const filter = operationsContentHash(['workspace-attention-v1', q.limit]);
      const authority = operationsContentHash([cursorAuthority(caller), cursorAuthority(current)]);
      const position = q.cursor ? cursors.decode(q.cursor, filter, authority, +now) : null;
      const candidates = await queryRows(c, `SELECT * FROM investigations WHERE id>? AND created_at<=?
        AND lifecycle IN ('open','waiting') ORDER BY id LIMIT 301 FOR SHARE`, [position?.after ?? '', new Date(position?.asOf ?? now)]);
      const items = [];
      let after = '', consumed = 0;
      for (const row of candidates.slice(0, 300)) {
        after = row.id; consumed++;
        try {
          const inv = await investigations.load(c as never, row.id);
          await investigations.authorize(c as never, caller, inv, 'content');
          if ((caller.principalKind ?? 'user') !== 'user') continue;
          if (row.active_request_id || row.problem_status === 'resolved') continue;
          const [result] = await queryRows(c, 'SELECT * FROM investigation_results WHERE investigation_id=? ORDER BY version DESC LIMIT 1 FOR SHARE', [inv.id]);
          const parsedResult = result ? decodeJson(result.result_json) : null;
          const evidenceIds = parsedResult ? resultEvidenceIds(parsedResult) : [];
          if (result) {
            await new InvestigationResultStore(undefined, investigations).authorizedBindings(
              c as never, caller, inv, { investigationId: inv.id, requestId: result.request_id, runId: result.run_id }, evidenceIds,
            );
          }
          const [creation] = await queryRows(c, 'SELECT command_snapshot FROM investigation_create_keys WHERE investigation_id=? LIMIT 1 FOR SHARE', [inv.id]);
          const context = creation ? decodeJson(creation.command_snapshot)?.context : null;
          await investigations.authorize(c as never, caller, inv, 'patch');
          items.push({
            context,
            investigationId: inv.id,
            investigationVersion: inv.version,
            scopeVersion: inv.scopeVersion,
            resultId: result?.id ?? null,
            resultVersion: result ? Number(result.version) : null,
            title: row.title,
            updatedAt: new Date(row.updated_at).toISOString(),
            decisionSummary: decisionSummary({
              result: parsedResult,
              resultId: result?.id ?? null,
              resultVersion: result ? Number(result.version) : null,
              evidenceIds,
              asOf: result?.created_at ? new Date(result.created_at).toISOString() : null,
            }),
            planUpdatedAt: null,
            expiresAt: null,
            kind: 'continue' as const,
            planId: null,
            planVersion: null,
            planHash: null,
            approvalId: null,
            executionId: null,
          });
          if (items.length === q.limit) break;
        } catch (error) {
          if ((error instanceof InvestigationStoreError || error instanceof OperationsError) && [403, 404].includes(error.statusCode)) continue;
          throw error;
        }
      }
      await c.commit();
      return {
        items,
        unavailable: false,
        countScope: 'page' as const,
        nextCursor: consumed < candidates.length && after
          ? cursors.encode({ after, asOf: position?.asOf ?? now.toISOString(), filter, authority, expires: +now + 300000 })
          : null,
      };
    } catch (error) {
      await c.rollback().catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }

  async function registerWorkspaceAttentionRoute(app: FastifyInstance, verify: ReturnType<typeof createVerifyToken>) {
    await app.register(async scope => {
      scope.addHook('preHandler', verify);
      scope.addHook('onRequest', async (_r, p) => { p.header('Cache-Control', 'private, no-store'); });
      scope.setErrorHandler((error, _r, p) => p.code(error instanceof OperationsError || error instanceof InvestigationStoreError ? error.statusCode : 503)
        .send({ reasonCode: error instanceof OperationsError || error instanceof InvestigationStoreError ? error.code : 'OPERATIONS_DEPENDENCY_UNAVAILABLE' }));
      scope.get('/api/operations/workspace-attention', r => {
        const actor = (r as any).user as ActorContext | undefined;
        if (!actor) throw new OperationsError('OPERATIONS_FORBIDDEN');
        return workspaceAttention(actor, r.query);
      });
    });
  }

  return {
    flags,
    knowledge,
    workspaceAttention,
    registerWorkspaceAttentionRoute,
    async register(app: FastifyInstance) {
      await app.register(async scope => {
        scope.addHook('onRequest', async (_request, reply) => { reply.header('Cache-Control', 'private, no-store'); });
        const verify = createVerifyToken(options.jwtSecret, contexts);
        await registerKnowledgeRoutes(scope, verify, knowledge);
        await registerWorkspaceAttentionRoute(scope, verify);
      });
    },
  };
}
