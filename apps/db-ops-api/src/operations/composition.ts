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

const attentionQuerySchema = tb.strictObject({ limit: tb.coerce.number().int().min(1).max(50).default(20), cursor: tb.string().max(2048).optional() });
const queryRows = async (c: PoolConnection, sql: string, params: unknown[] = []): Promise<RowDataPacket[]> => (await c.execute<RowDataPacket[]>(sql, params as never))[0];
const decodeJson = (v: unknown): any => (typeof v === 'string' ? JSON.parse(v) : v);

const LEGACY_ATTENTION_GAPS = new Set([
  '以上仅表示工具检查与返回内容；观测范围、缺失或过期的证据仍需核对。',
  '没有可引用的有效检查证据，不能判断资源健康、根因或恢复。',
  '模型分析未发布：最终输出格式、字段限制或本次有效证据引用不符合要求；原始回执已保留，不自动修复或重放。',
  '本次未完成后续分析；执行部分完成与业务问题未解决分别记录。',
]);
const DB_TYPE_LABELS: Record<string, string> = {
  mysql: 'MySQL', postgresql: 'PostgreSQL', oracle: 'Oracle', dameng: '达梦',
  mongodb: 'MongoDB', redis: 'Redis', elasticsearch: 'Elasticsearch',
};

async function resolvePrimaryResourceMeta(
  c: PoolConnection,
  ref: { type: 'instance' | 'server' | 'network_device'; id: number } | undefined,
): Promise<{ type: 'instance' | 'server' | 'network_device'; id: number; name: string | null; kindLabel: string } | null> {
  if (!ref) return null;
  if (ref.type === 'instance') {
    const [r] = await queryRows(c, 'SELECT name, db_type FROM database_instances WHERE id = ? LIMIT 1', [ref.id]);
    const name = typeof r?.name === 'string' && r.name.trim() ? r.name.trim() : null;
    const dbType = typeof r?.db_type === 'string' ? r.db_type.toLowerCase() : '';
    return { type: ref.type, id: ref.id, name, kindLabel: DB_TYPE_LABELS[dbType] ?? '数据库' };
  }
  if (ref.type === 'server') {
    const [r] = await queryRows(c, 'SELECT label, host, os_type FROM servers WHERE id = ? LIMIT 1', [ref.id]);
    const label = typeof r?.label === 'string' && r.label.trim() ? r.label.trim() : null;
    const host = typeof r?.host === 'string' && r.host.trim() ? r.host.trim() : null;
    const os = typeof r?.os_type === 'string' && r.os_type.trim() ? r.os_type.trim() : '';
    const kindLabel = /kylin/i.test(os) ? 'Kylin' : /ubuntu/i.test(os) ? 'Ubuntu' : /centos/i.test(os) ? 'CentOS' : 'Linux';
    return { type: ref.type, id: ref.id, name: label || host, kindLabel };
  }
  const [r] = await queryRows(c, 'SELECT label, name, host FROM network_devices WHERE id = ? LIMIT 1', [ref.id]);
  const name = [r?.label, r?.name, r?.host].find((v): v is string => typeof v === 'string' && Boolean(v.trim()))?.trim() ?? null;
  return { type: ref.type, id: ref.id, name, kindLabel: '网络设备' };
}

const cursorAuthority = (actor: ActorContext) => ({
  userId: actor.userId, principalKind: actor.principalKind ?? 'user',
  permissions: [...actor.permissions].sort(),
  instanceScopes: Object.entries(actor.instanceScopes).sort(([a], [b]) => Number(a) - Number(b)),
  resourceBoundary: actor.resourceBoundary ? {
    instanceIds: [...actor.resourceBoundary.instanceIds].sort((a, b) => a - b),
    serverIds: [...actor.resourceBoundary.serverIds].sort((a, b) => a - b),
    networkDeviceIds: [...actor.resourceBoundary.networkDeviceIds].sort((a, b) => a - b),
  } : null,
});

export function createOperationsComposition(pool: () => Pool | null, options: { jwtSecret: string; env?: Readonly<Record<string, string | undefined>> }) {
  if (options.jwtSecret.length < 32) throw new Error('OPERATIONS_CURSOR_SECRET_INVALID');
  const contexts = new ActorContextService(pool as never);
  const authorization = new OperationsAuthorization(contexts);
  const investigations = new InvestigationAuthorization(contexts);
  const flags = () => operationsFlags(options.env ?? process.env);
  const cursors = new CaseCursorCodec(createHmac('sha256', options.jwtSecret).update('slide:operations:case-cursor:v1').digest());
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
      const filter = operationsContentHash(['workspace-attention-v2', q.limit]);
      const authority = operationsContentHash([cursorAuthority(caller), cursorAuthority(current)]);
      const position = q.cursor ? cursors.decode(q.cursor, filter, authority, +now) : null;
      const afterUpdatedAt = position?.afterUpdatedAt ? new Date(position.afterUpdatedAt) : null;
      const candidates = afterUpdatedAt && position
        ? await queryRows(
          c,
          `SELECT * FROM investigations WHERE created_at<=? AND lifecycle IN ('open','waiting') AND (updated_at < ? OR (updated_at = ? AND id < ?)) ORDER BY updated_at DESC, id DESC LIMIT 301 FOR SHARE`,
          [new Date(position.asOf), afterUpdatedAt, afterUpdatedAt, position.after],
        )
        : await queryRows(
          c,
          `SELECT * FROM investigations WHERE created_at<=? AND lifecycle IN ('open','waiting') ORDER BY updated_at DESC, id DESC LIMIT 301 FOR SHARE`,
          [new Date(position?.asOf ?? now)],
        );
      const items = [];
      let after = '', afterTime = '', consumed = 0;
      for (const row of candidates.slice(0, 300)) {
        after = row.id; afterTime = new Date(row.updated_at).toISOString(); consumed++;
        try {
          const inv = await investigations.load(c as never, row.id);
          await investigations.authorize(c as never, caller, inv, 'content');
          if ((caller.principalKind ?? 'user') !== 'user' || row.active_request_id || row.problem_status === 'resolved') continue;
          const [result] = await queryRows(c, 'SELECT * FROM investigation_results WHERE investigation_id=? ORDER BY version DESC LIMIT 1 FOR SHARE', [inv.id]);
          const parsedResult = result ? decodeJson(result.result_json) : null;
          const evidenceIds = parsedResult ? resultEvidenceIds(parsedResult) : [];
          if (result) await new InvestigationResultStore(undefined, investigations).authorizedBindings(c as never, caller, inv, { investigationId: inv.id, requestId: result.request_id, runId: result.run_id }, evidenceIds);
          const [creation] = await queryRows(c, 'SELECT command_snapshot FROM investigation_create_keys WHERE investigation_id=? LIMIT 1 FOR SHARE', [inv.id]);
          const context = creation ? decodeJson(creation.command_snapshot)?.context : null;
          await investigations.authorize(c as never, caller, inv, 'patch');
          const [evCountRow] = await queryRows(c, 'SELECT COUNT(*) AS n FROM investigation_evidence WHERE investigation_id=? FOR SHARE', [inv.id]);
          const [latestRun] = await queryRows(
            c,
            `SELECT ar.state, JSON_EXTRACT(ar.result_json, '$.resolution') AS resolution_json
             FROM investigation_requests ir
             JOIN agent_runs ar ON ar.session_id = ? AND ar.message_id = ir.message_id AND ar.actor_id = ir.actor_id
               AND ar.idempotency_key = CONCAT('investigation:', ir.id)
             WHERE ir.investigation_id = ?
             ORDER BY ir.accepted_version DESC, ar.created_at DESC, ar.id DESC LIMIT 1 FOR SHARE`,
            [inv.sessionId, inv.id],
          );
          const runRes = latestRun?.resolution_json ? decodeJson(latestRun.resolution_json) : null;
          const runUnknown = latestRun?.state === 'partial' && (/UNKNOWN/.test(runRes?.reasonCode ?? '') || runRes?.kind === 'outcome_unknown');
          const derivedRunState = latestRun?.state
            ? (runUnknown ? 'unknown' : String(latestRun.state))
            : (typeof parsedResult?.execution?.state === 'string' ? parsedResult.execution.state : null);
          const primaryRef = inv.resources.find(r => r.role === 'primary') ?? inv.resources[0];
          const primaryResource = await resolvePrimaryResourceMeta(c, primaryRef);
          const rawGaps: unknown[] = Array.isArray(parsedResult?.unresolvedQuestions) ? parsedResult.unresolvedQuestions : [];
          const gapCount = rawGaps.filter((g): g is string => typeof g === 'string' && Boolean(g.trim()) && !LEGACY_ATTENTION_GAPS.has(g.trim())).length;
          const evidenceCount = Math.max(Number(evCountRow?.n ?? 0), evidenceIds.length);
          const resultVersion = result ? Number(result.version) : null;
          items.push({
            context, investigationId: inv.id, investigationVersion: inv.version, scopeVersion: inv.scopeVersion,
            resultId: result?.id ?? null, resultVersion, title: row.title, updatedAt: new Date(row.updated_at).toISOString(),
            lifecycle: row.lifecycle, problemStatus: row.problem_status, derivedRunState, evidenceCount, gapCount, primaryResource,
            decisionSummary: decisionSummary({
              result: parsedResult, resultId: result?.id ?? null, resultVersion, evidenceIds,
              asOf: result?.created_at ? new Date(result.created_at).toISOString() : null,
              displayName: primaryResource?.name ?? null,
            }),
            planUpdatedAt: null, expiresAt: null, kind: 'continue' as const, planId: null, planVersion: null, planHash: null, approvalId: null, executionId: null,
          });
          if (items.length === q.limit) break;
        } catch (error) {
          if ((error instanceof InvestigationStoreError || error instanceof OperationsError) && [403, 404].includes(error.statusCode)) continue;
          throw error;
        }
      }
      await c.commit();
      return {
        items, unavailable: false, countScope: 'page' as const,
        nextCursor: consumed < candidates.length && after && afterTime
          ? cursors.encode({ after, afterUpdatedAt: afterTime, asOf: position?.asOf ?? now.toISOString(), filter, authority, expires: +now + 300000 })
          : null,
      };
    } catch (error) { await c.rollback().catch(() => undefined); throw error; } finally { c.release(); }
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
    flags, knowledge, workspaceAttention, registerWorkspaceAttentionRoute,
    async register(app: FastifyInstance) {
      await app.register(async scope => {
        scope.addHook('onRequest', async (_req, reply) => { reply.header('Cache-Control', 'private, no-store'); });
        const verify = createVerifyToken(options.jwtSecret, contexts);
        await registerKnowledgeRoutes(scope, verify, knowledge);
        await registerWorkspaceAttentionRoute(scope, verify);
      });
    },
  };
}
