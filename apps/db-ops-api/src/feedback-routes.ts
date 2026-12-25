import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type { ActorContext } from './auth/actor-context.js';
import { feedbackService, type FeedbackItem, type FeedbackService, type FeedbackStatus } from './feedback-service.js';

type FeedbackRouteService = Pick<FeedbackService, 'list' | 'create' | 'update' | 'delete'>;

const actorFrom = (req: { user?: ActorContext }): ActorContext => { if (!req.user) throw new Error('AUTHENTICATION_REQUIRED'); return req.user; };
const parseId = (v: unknown): number | null => (typeof v === 'string' && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : null);
const serialize = (item: FeedbackItem) => ({ ...item, createdAt: item.createdAt.toISOString(), updatedAt: item.updatedAt.toISOString() });

function parseBody(body: unknown, allowStatus = false): { title: string; description: string; status?: FeedbackStatus } | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const r = body as Record<string, unknown>, allowed = allowStatus ? ['title', 'description', 'status'] : ['title', 'description'];
  if (Object.keys(r).some(k => !allowed.includes(k)) || typeof r.title !== 'string' || typeof r.description !== 'string') return null;
  const title = r.title.trim(), description = r.description.trim();
  if (!title || title.length > 160 || !description || description.length > 5000) return null;
  if (r.status !== undefined && !['pending', 'accepted', 'resolved'].includes(String(r.status))) return null;
  return { title, description, ...(r.status === undefined ? {} : { status: r.status as FeedbackStatus }) };
}

function sendError(reply: any, error: unknown) {
  const reason = error instanceof Error ? error.message : '';
  return reply.code(reason === 'FEEDBACK_NOT_FOUND' ? 404 : reason === 'FEEDBACK_PAYLOAD_INVALID' ? 400 : 500).send({ error: reason === 'FEEDBACK_NOT_FOUND' || reason === 'FEEDBACK_PAYLOAD_INVALID' ? reason : 'FEEDBACK_OPERATION_FAILED' });
}

export async function registerFeedbackRoutes(fastify: FastifyInstance, verifyToken: preHandlerHookHandler, service: FeedbackRouteService = feedbackService): Promise<void> {
  fastify.get('/api/feedback', { preHandler: [verifyToken] }, async (req, reply) => {
    try { return reply.send({ feedback: (await service.list(actorFrom(req as any))).map(serialize) }); }
    catch (err) { return sendError(reply, err); }
  });

  fastify.post('/api/feedback', { preHandler: [verifyToken] }, async (req, reply) => {
    const body = parseBody(req.body);
    if (!body) return reply.code(400).send({ error: 'FEEDBACK_PAYLOAD_INVALID' });
    try { return reply.code(201).send({ feedback: serialize(await service.create(actorFrom(req as any), { ...body, source: 'manual' })) }); }
    catch (err) { return sendError(reply, err); }
  });

  fastify.put('/api/feedback/:id', { preHandler: [verifyToken] }, async (req, reply) => {
    const id = parseId((req.params as { id?: string }).id), body = parseBody(req.body, true);
    if (id === null || !body) return reply.code(400).send({ error: 'FEEDBACK_PAYLOAD_INVALID' });
    try { return reply.send({ feedback: serialize(await service.update(actorFrom(req as any), id, body)) }); }
    catch (err) { return sendError(reply, err); }
  });

  fastify.delete('/api/feedback/:id', { preHandler: [verifyToken] }, async (req, reply) => {
    const id = parseId((req.params as { id?: string }).id);
    if (id === null) return reply.code(400).send({ error: 'FEEDBACK_PAYLOAD_INVALID' });
    try { await service.delete(actorFrom(req as any), id); return reply.send({ success: true }); }
    catch (err) { return sendError(reply, err); }
  });
}
