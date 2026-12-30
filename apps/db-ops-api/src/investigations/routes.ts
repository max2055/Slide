import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply, preHandlerHookHandler } from 'fastify';
import { Value } from '@sinclair/typebox/value';
import type { ActorContext } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { dbConnection } from '../db-connection.js';
import { purgeExpiredHertzBeatSnapshotSamples, readHertzBeatInvestigationSource } from '../monitoring/hertzbeat/events-investigations.js';
import { automaticSourceEventIds } from './automatic-source-events.js';
import { registerInvestigationEntryRoutes } from './entry-routes.js';
import { InvestigationCreateRequestSchema, InvestigationRequestSchema, InvestigationPatchRequestSchema } from './http-contracts.js';
import { resolveInvestigationProfile } from './profiles.js';
import { InvestigationSessionBridge } from './session-bridge.js';
import { InvestigationStoreError, type InvestigationAcceptance, type InvestigationList } from './store.js';

const invalid = () => new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
const actorOf = (r: FastifyRequest) => (r as FastifyRequest & { user: ActorContext }).user;
const principal = (a: ActorContext) => ({ kind: a.principalKind ?? 'user', id: a.userId });
const accepted = (v: InvestigationAcceptance) => ({ id: v.investigationId, ...v });
const key = (r: FastifyRequest): string => {
  const v = r.headers['idempotency-key'];
  if (typeof v !== 'string' || !v.trim() || Buffer.byteLength(v) > 255) throw invalid();
  return v;
};
const uuid = (v: string): string => { if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v)) throw invalid(); return v; };
const uint = (v: string | undefined, fallback: number) => v === undefined ? fallback : /^\d+$/.test(v) ? Number(v) : NaN;

function listInput(request: FastifyRequest): { options: InvestigationList; fingerprint: string; limit: number; offset: number } {
  const q = request.query as Record<string, string>;
  if (Object.keys(q).some(k => !['state', 'profile', 'resource', 'query', 'limit', 'cursor'].includes(k))) throw invalid();
  const limit = uint(q.limit, 20);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw invalid();
  let ref: InvestigationList['resource'];
  if (q.resource !== undefined) {
    const m = /^(instance|server|network_device):([1-9]\d*)$/.exec(q.resource);
    if (!m) throw invalid();
    ref = { type: m[1] as NonNullable<typeof ref>['type'], id: Number(m[2]) };
  }
  const fingerprint = createHash('sha256').update(JSON.stringify([q.state ?? null, q.profile ?? null, q.resource ?? null, q.query ?? null])).digest('hex');
  let offset = 0;
  if (q.cursor !== undefined) {
    try {
      if (q.cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(q.cursor)) throw invalid();
      const c = JSON.parse(Buffer.from(q.cursor, 'base64url').toString('utf8'));
      if (c.filter !== fingerprint || !Number.isSafeInteger(c.offset) || c.offset < 0) throw invalid();
      offset = c.offset;
    } catch { throw invalid(); }
  }
  return { options: { lifecycle: q.state as InvestigationList['lifecycle'], profileId: q.profile as InvestigationList['profileId'], resource: ref, query: q.query, offset, limit }, fingerprint, limit, offset };
}

export interface LastRequestReconciliation {
  requestId: string; runId: string | null; state: string; resolution: string | null; pendingOperationId: string | null;
  usageStatus: 'available' | 'partial' | 'unavailable';
  knownUsage: { inputTokens: number; cachedInputTokens: number; outputTokens: number } | null;
  reasonCode: string | null;
}

export function buildLastRequestReconciliation(requestId: string, ar: { id: unknown; state: unknown; result_json: unknown }, options: { activeRequestId?: string | null } = {}): LastRequestReconciliation {
  const decoded = typeof ar.result_json === 'string' ? JSON.parse(ar.result_json) : ar.result_json, exec = decoded?.investigationExecution, usage = exec?.usage;
  const hasSubtotal = Boolean(usage && (Number(usage.inputTokens ?? 0) + Number(usage.outputTokens ?? 0)) > 0);
  const pending = Boolean(exec?.provider) || Object.values(exec?.tools ?? {}).some((t: any) => t?.status === 'running');
  const state = String(ar.state), isActiveRun = Boolean(options.activeRequestId && requestId && options.activeRequestId === requestId) && (state === 'running' || state === 'queued');
  const explicitRes = typeof decoded?.resolution?.kind === 'string' ? decoded.resolution.kind : null;
  const reasonCode = decoded?.resolution?.reasonCode ?? exec?.terminal?.reasonCode ?? null;
  const unknownTerm = state === 'partial' && typeof reasonCode === 'string' && /UNKNOWN/.test(reasonCode);
  return {
    requestId, runId: String(ar.id), state,
    resolution: explicitRes === 'outcome_unknown' ? 'outcome_unknown' : isActiveRun ? explicitRes : (pending || state === 'unknown' || unknownTerm) ? 'outcome_unknown' : explicitRes,
    pendingOperationId: exec?.provider?.sourceRequestId ?? exec?.provider?.id ?? null,
    usageStatus: exec && !exec.usageUnknown && !pending ? 'available' : hasSubtotal ? 'partial' : 'unavailable',
    knownUsage: usage ? { inputTokens: Number(usage.inputTokens ?? 0), cachedInputTokens: Number(usage.cachedInputTokens ?? 0), outputTokens: Number(usage.outputTokens ?? 0) } : null,
    reasonCode,
  };
}

export async function registerInvestigationRoutes(app: FastifyInstance, verifyToken: preHandlerHookHandler,
  bridge = new InvestigationSessionBridge(() => dbConnection.getPool()), observation = bridge.observationServices()): Promise<void> {
  await registerInvestigationEntryRoutes(app, verifyToken, bridge);
  let purge: Promise<unknown> | undefined;
  const retention = setInterval(() => {
    if (purge) return;
    purge = Promise.all([observation.evidence.purgeExpired(), purgeExpiredHertzBeatSnapshotSamples(dbConnection.getPool())])
      .catch(() => app.log.error({ code: 'EVIDENCE_RETENTION_UNAVAILABLE' }, 'Evidence retention failed')).finally(() => { purge = undefined; });
  }, 60_000);
  retention.unref();
  app.addHook('onClose', async () => { clearInterval(retention); await purge; });

  const route = (method: 'GET' | 'POST' | 'PATCH', url: string, handler: (req: FastifyRequest, reply: FastifyReply, actor: ActorContext) => Promise<unknown>) =>
    app.route({
      method, url, preHandler: verifyToken,
      onRequest: async (_req, reply) => { reply.header('Cache-Control', 'private, no-store'); },
      handler: async (req, reply) => {
        try { return await handler(req, reply, actorOf(req)); }
        catch (err) {
          if (err instanceof InvestigationStoreError) return reply.code(err.statusCode).send({ error: err.code });
          req.log.error({ code: 'INVESTIGATION_QUEUE_UNAVAILABLE', requestId: req.id }, 'Investigation HTTP failed');
          return reply.code(503).send({ error: 'INVESTIGATION_QUEUE_UNAVAILABLE' });
        }
      },
    });

  const workflow = bridge.workflowService();
  route('GET', '/api/investigations/:id/workflow', async (req, _reply, actor) => {
    const q = req.query as Record<string, string>;
    if (Object.keys(q).some(k => k !== 'before') || (q.before !== undefined && !/^[1-9]\d*$/.test(q.before))) throw invalid();
    return workflow.read(actor, uuid((req.params as { id: string }).id), q.before ? Number(q.before) : undefined);
  });
  route('POST', '/api/investigations/:id/scope', async (req, _reply, actor) => workflow.changeScope(actor, uuid((req.params as { id: string }).id), key(req), req.body));
  route('POST', '/api/investigations/:id/retest', async (req, _reply, actor) => workflow.retest(actor, uuid((req.params as { id: string }).id), key(req), req.body));

  route('POST', '/api/investigations', async (req, reply, actor) => {
    const idempotencyKey = key(req);
    if (!Value.Check(InvestigationCreateRequestSchema, req.body)) throw invalid();
    const body = req.body;
    const profile = resolveInvestigationProfile(body.profileId, body.profileVersion === undefined && body.profileId === 'ops' ? await bridge.defaultOpsProfileVersion(body.resourceRefs) : (body.profileVersion ?? 1));
    if (!profile.supportedSubjectKinds.includes(body.subject.kind as never)) throw new InvestigationStoreError('PROFILE_SUBJECT_UNSUPPORTED');
    if (body.subject.kind === 'resource') {
      const target = body.subject.resource;
      if (!body.resourceRefs.some(r => r.type === target.type && r.id === target.id)) throw invalid();
    }
    if ((body.from === undefined) !== (body.to === undefined)) throw invalid();
    if (body.from !== undefined && body.to !== undefined) {
      const from = Date.parse(body.from), to = Date.parse(body.to), re = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
      const canon = (v: string) => v.includes('.') ? v : v.replace('Z', '.000Z');
      if (!re.test(body.from) || !re.test(body.to) || !Number.isFinite(from) || !Number.isFinite(to)
        || new Date(from).toISOString() !== canon(body.from) || new Date(to).toISOString() !== canon(body.to) || from >= to || to - from > profile.budget.maxWindowMs) throw invalid();
    }
    const subject = body.subject.kind === 'resource'
      ? { kind: 'resource' as const, resource: { type: body.subject.resource.type, id: body.subject.resource.id } }
      : { kind: 'platform' as const, component: body.subject.component, ...(body.subject.releaseId ? { releaseId: body.subject.releaseId } : {}) };
    const res = await bridge.create(actor, {
      title: body.title, goal: body.goal, profileId: body.profileId, profileVersion: profile.version,
      resources: body.resourceRefs, sessionId: body.sessionId, idempotencyKey, context: { subject, ...(body.from ? { from: body.from, to: body.to } : {}) },
    }, { message: body.goal, idempotencyKey });
    if (!res.acceptance) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
    return reply.code(202).send(accepted(res.acceptance));
  });

  route('GET', '/api/investigations', async (req, _reply, actor) => {
    const { options, fingerprint, limit, offset } = listInput(req);
    const result = await bridge.storeFor(actor).list(principal(actor), options), items = [];
    if (result.items.length && typeof observation.results.latestPageSummaries === 'function') {
      const summaries = await observation.results.latestPageSummaries(actor, result.items.map(i => i.id));
      for (const item of result.items) { const e = summaries.get(item.id); if (e) items.push({ ...item, canOperate: e.canOperate, latestOutcome: e.latestOutcome, derivedRunState: e.derivedRunState, evidenceCount: e.evidenceCount }); }
    } else {
      for (const item of result.items) {
        try {
          const [latest, snap] = await Promise.all([observation.results.list(actor, item.id, undefined, 1), observation.stream.snapshot(actor, item.id)]);
          const run = item.activeRequestId ? snap.runs.find(r => r.requestId === item.activeRequestId) : snap.runs.at(-1);
          const derivedRunState = run ? (run.resolution === 'outcome_unknown' ? 'unknown' : run.state) : item.activeRequestId ? 'queued' : null;
          items.push({ ...item, canOperate: await workflow.canOperate(actor, item.id), derivedRunState, evidenceCount: snap.evidenceIds.length, latestOutcome: latest.items[0] ? { resultId: latest.items[0].id, resultVersion: latest.items[0].version, summary: latest.items[0].result.summary, gaps: latest.items[0].result.unresolvedQuestions } : null });
        } catch (err) { if (err instanceof InvestigationStoreError && [403, 404].includes(err.statusCode)) continue; throw err; }
      }
    }
    return { items, authorizedCounts: { total: result.total }, nextCursor: offset + limit < result.total ? Buffer.from(JSON.stringify({ offset: offset + limit, filter: fingerprint })).toString('base64url') : null };
  });

  route('GET', '/api/investigations/:id', async (req, _reply, actor) => {
    const id = uuid((req.params as { id: string }).id);
    const record = await bridge.storeFor(actor).detail(principal(actor), id);
    const snapshot = await observation.stream.snapshot(actor, id), results = await observation.results.list(actor, id, undefined, 1);
    const run = record.activeRequestId ? snapshot.runs.find(r => r.requestId === record.activeRequestId) : snapshot.runs.at(-1);
    const canOperate = await workflow.canOperate(actor, id), sourceEventIds = await automaticSourceEventIds(actor, record);
    const pool = dbConnection.getPool(), targetRequestId = record.activeRequestId ?? run?.requestId ?? null, perms = new Set(actor.permissions);
    let lastRequestReconciliation: LastRequestReconciliation | null = null;
    if (targetRequestId && hasPermission(perms, 'ai:view') && hasPermission(perms, 'config:manage') && pool) {
      const [runRows] = await pool.execute<any[]>(`SELECT id, state, result_json FROM agent_runs WHERE CAST(idempotency_key AS BINARY) = CAST(? AS BINARY) LIMIT 1`, [`investigation:${targetRequestId}`]);
      if (runRows[0]) lastRequestReconciliation = buildLastRequestReconciliation(targetRequestId, runRows[0], { activeRequestId: record.activeRequestId });
    }
    const hertzBeatSource = record.context?.externalSource === 'hertzbeat' && pool ? await readHertzBeatInvestigationSource(pool, actor, id) : null;
    const latestRetest = typeof workflow.latestRetest === 'function' ? await workflow.latestRetest(actor, id, record.scopeVersion) : null;
    return {
      ...record, canOperate, ...(sourceEventIds.length ? { sourceEventIds } : {}),
      ...(hertzBeatSource ? { hertzBeatSource } : {}), ...(latestRetest ? { latestRetest } : {}), ...(lastRequestReconciliation ? { lastRequestReconciliation } : {}),
      derivedRunState: run ? (run.resolution === 'outcome_unknown' ? 'unknown' : run.state) : record.activeRequestId ? 'queued' : null,
      latestResult: results.items[0] ?? null, watermark: snapshot.watermark,
    };
  });

  route('GET', '/api/investigations/:id/events', async (req, _reply, actor) => {
    const q = req.query as Record<string, string>;
    if (Object.keys(q).some(k => !['after', 'limit'].includes(k))) throw invalid();
    const res = await observation.stream.replay(actor, uuid((req.params as { id: string }).id), uint(q.after, 0), uint(q.limit, 200));
    return { ...res, ...(res.replayRequired ? { code: 'replay_required' } : {}) };
  });
  route('GET', '/api/investigations/:id/evidence/:eid', async (req, reply, actor) => {
    const { id, eid } = req.params as { id: string; eid: string }, q = req.query as Record<string, string>;
    if (Object.keys(q).some(k => k !== 'raw') || (q.raw !== undefined && q.raw !== 'true')) throw invalid();
    const val = await observation.evidence.get(actor, uuid(id), uuid(eid), q.raw === 'true');
    return q.raw === 'true' && val.status === 'expired' ? reply.code(410).send({ error: 'EVIDENCE_EXPIRED', evidence: val }) : val;
  });
  route('GET', '/api/investigations/:id/results', async (req, _reply, actor) => {
    const q = req.query as Record<string, string>;
    if (Object.keys(q).some(k => !['before', 'limit'].includes(k)) || Object.values(q).some(v => !/^\d+$/.test(v))) throw invalid();
    return observation.results.list(actor, uuid((req.params as { id: string }).id), q.before === undefined ? undefined : Number(q.before), q.limit === undefined ? 20 : Number(q.limit));
  });
  route('PATCH', '/api/investigations/:id', async (req, _reply, actor) => {
    if (!Value.Check(InvestigationPatchRequestSchema, req.body)) throw invalid();
    return bridge.storeFor(actor).patch(principal(actor), uuid((req.params as { id: string }).id), req.body);
  });
  route('POST', '/api/investigations/:id/runs', async (req, reply, actor) => {
    const idempotencyKey = key(req);
    if (!Value.Check(InvestigationRequestSchema, req.body)) throw invalid();
    return reply.code(202).send(accepted(await bridge.admit(actor, { ...req.body, idempotencyKey, investigationId: uuid((req.params as { id: string }).id) })));
  });
  route('GET', '/api/investigations/:id/messages', async (req, _reply, actor) => {
    const q = req.query as Record<string, string>;
    if (Object.keys(q).some(k => k !== 'limit')) throw invalid();
    return { messages: await bridge.messages(actor, uuid((req.params as { id: string }).id), uint(q.limit, 200)) };
  });
  route('GET', '/api/investigations/:id/facts', async (req, _reply, actor) => {
    const q = req.query as Record<string, string>, limit = uint(q.limit, 200);
    if (Object.keys(q).some(k => !['limit', 'before'].includes(k)) || !Number.isSafeInteger(limit) || limit < 1 || limit > 200
      || (q.before !== undefined && (!/^\d+:\d+:\d+$/.test(q.before) || q.before.split(':').some(n => !Number.isSafeInteger(Number(n)))))) throw invalid();
    return bridge.facts(actor, uuid((req.params as { id: string }).id), limit, q.before);
  });
  route('POST', '/api/investigations/:id/requests/:requestId/cancel', async (req, reply, actor) => {
    if (req.body !== undefined && (typeof req.body !== 'object' || req.body === null || Object.keys(req.body).length)) throw invalid();
    const { id, requestId } = req.params as { id: string; requestId: string };
    return reply.code(202).send(await bridge.storeFor(actor).cancel(principal(actor), uuid(id), uuid(requestId)));
  });
}
