import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { chatAuthorization, ChatForbiddenError, assertChatCredential } from './auth/chat-authorization.js';
import { ActorAuthenticationError, type ActorContext } from './auth/actor-context.js';
import { PlatformUnavailableError, platformUnavailableResponse } from './lifecycle/platform-unavailable.js';
import { ChatSessionNotFoundError, parseSessionMetadata, type ChatDatabaseService } from './chat-database-service.js';
import type { ChatResult } from './adapter/types.js';
import { strictBody } from './utils/strict-body.js';

type ChatRouteService = Pick<ChatDatabaseService, 'getMessages' | 'getMessagePage' | 'getSessions' | 'updateSessionSettings' | 'deleteSession' | 'enforceMessageCap' | 'getSessionMetadata'> & Partial<Pick<ChatDatabaseService, 'getSession'>>;
type ChatSendHandler = (actor: ActorContext, params: { sessionKey?: string; message: string }) => Promise<ChatResult & { sessionKey: string }>;
type ChatModelDefaults = { model?: string; modelProvider?: string; reasoningProtocol?: string; thinkingLevels?: string[]; thinkingDefault?: string };

export interface ChatRouteDependencies {
  verifyToken: preHandlerHookHandler; service: ChatRouteService; handleChatSend: ChatSendHandler;
  authorizeChat?: typeof chatAuthorization.require; getGreeting?: () => string; getModelDefaults?: () => Promise<ChatModelDefaults>;
}

const MAX_HISTORY_LIMIT = 500, MAX_SESSION_MESSAGES = 10_000, MAX_ACTIVE_MINUTES = 365 * 24 * 60;
const GUARDED_URLS = new Set(['/api/chat/send', '/api/chat/history', '/api/chat/greeting', '/api/sessions', '/api/sessions/:key', '/api/sessions/:key/cap']);

function authenticatedActor(req: { user?: ActorContext }): ActorContext {
  if (!req.user) throw new Error('Authenticated actor is unavailable');
  return req.user;
}

function parseBoundedPositiveInteger(value: unknown, max: number): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  if (!/^[1-9]\d*$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed <= max ? parsed : null;
}

function mapChatAuthError(error: unknown): { code: number; body: unknown } | null {
  if (error instanceof ChatForbiddenError) return { code: 403, body: { error: '权限不足', code: 'CHAT_FORBIDDEN' } };
  if (error instanceof ActorAuthenticationError) return { code: 401, body: { error: '无效的认证令牌' } };
  if (error instanceof PlatformUnavailableError) return { code: 503, body: platformUnavailableResponse };
  if (error instanceof ChatSessionNotFoundError) return { code: 404, body: { error: 'Session not found', code: 'CHAT_SESSION_NOT_FOUND' } };
  return null;
}

function formatMessageContent(raw: string): { content: unknown } {
  const m = /<think>([\s\S]*?)<\/think>/.exec(raw);
  return !m ? { content: raw } : { content: [{ type: 'thinking', thinking: m[1].trim() }, { type: 'text', text: raw.replace(/<think>[\s\S]*?<\/think>\s*/g, '').trim() }] };
}

export async function registerChatRoutes(fastify: FastifyInstance, deps: ChatRouteDependencies): Promise<void> {
  const requireChat = deps.authorizeChat ?? (async (actor: ActorContext) => { assertChatCredential(actor, true); return chatAuthorization.require(actor); });
  const reject = (error: unknown, reply: any): boolean => {
    const mapped = mapChatAuthError(error);
    if (!mapped) return false;
    reply.code(mapped.code).send(mapped.body);
    return true;
  };
  const preHandler = [deps.verifyToken, async (req: any, reply: any) => {
    try { await requireChat(authenticatedActor(req)); }
    catch (err) { if (!reject(err, reply)) throw err; await reply; }
  }];

  fastify.addHook('preSerialization', async (req, reply, payload) => {
    if (!GUARDED_URLS.has(req.routeOptions.url ?? '') || reply.statusCode >= 400) return payload;
    try {
      const actor = authenticatedActor(req as any);
      await requireChat(actor);
      const hasCheck = typeof deps.service.getSession === 'function' || typeof deps.service.getSessionMetadata === 'function';
      const verifyReadable = (sid: string) => (typeof deps.service.getSession === 'function' ? deps.service.getSession(actor, sid) : deps.service.getSessionMetadata(actor, sid));
      const key = (req.query as any)?.sessionKey;
      if (key && hasCheck) await verifyReadable(key);
      const sessions = (payload as { sessions?: Array<{ key: string }> })?.sessions;
      if (sessions && hasCheck) {
        const visible = [];
        for (const s of sessions) {
          try { await verifyReadable(s.key); visible.push(s); }
          catch (err) { if (!(err instanceof ChatSessionNotFoundError)) throw err; }
        }
        return { ...(payload as object), sessions: visible };
      }
      return payload;
    } catch (err) {
      const mapped = mapChatAuthError(err);
      if (mapped) { reply.code(mapped.code); return mapped.body; }
      throw err;
    }
  });

  if (deps.getGreeting) fastify.get('/api/chat/greeting', { preHandler }, async () => ({ greeting: deps.getGreeting!() }));

  fastify.post('/api/chat/send', { preHandler }, async (req, reply) => {
    try {
      const check = strictBody(req.body as Record<string, unknown>, ['message', 'sessionKey'], 'POST /api/chat/send');
      if (check.error) return reply.code(400).send(check.error);
      const { message, sessionKey } = check.body;
      if (!message) return reply.code(400).send({ error: 'message is required' });
      const res = await deps.handleChatSend(authenticatedActor(req as any), { message: String(message), sessionKey: typeof sessionKey === 'string' ? sessionKey : undefined });
      return reply.send({ reply: res.finalContent, usage: res.usage, sessionKey: res.sessionKey });
    } catch (err) {
      return reject(err, reply) ? reply : reply.code(500).send({ error: `Chat send failed: ${String((err as Error).message)}` });
    }
  });

  fastify.get('/api/chat/history', { preHandler }, async (req, reply) => {
    try {
      const { sessionKey, limit: limitText, paged, before: beforeText } = req.query as { sessionKey?: string; limit?: string; paged?: string; before?: string };
      if (!sessionKey) return reply.code(400).send({ error: 'sessionKey parameter is required' });
      const limit = limitText === undefined ? 200 : parseBoundedPositiveInteger(limitText, MAX_HISTORY_LIMIT);
      if (limit === null) return reply.code(400).send({ error: `limit must be a positive integer up to ${MAX_HISTORY_LIMIT}` });
      const before = beforeText === undefined ? undefined : parseBoundedPositiveInteger(beforeText, Number.MAX_SAFE_INTEGER);
      if (before === null || (beforeText !== undefined && paged !== 'true')) return reply.code(400).send({ error: 'before requires paged=true and a positive integer cursor' });
      const actor = authenticatedActor(req as any);
      const page = paged === 'true' ? await deps.service.getMessagePage(actor, sessionKey, limit, before) : null;
      const messages = page?.messages ?? (await deps.service.getMessages(actor, sessionKey, limit));
      const rawMeta = typeof deps.service.getSessionMetadata === 'function' ? await deps.service.getSessionMetadata(actor, sessionKey, 'read', req.log) : null;
      const metadata = parseSessionMetadata(rawMeta, sessionKey, req.log);
      const formatted = messages.map(m => {
        const msgMeta = typeof m.metadata === 'string' ? (() => { try { return JSON.parse(m.metadata) as Record<string, unknown>; } catch { return null; } })() : (m.metadata as Record<string, unknown> | null);
        return {
          id: m.message_id, sequence: m.sequence, role: m.role, ...formatMessageContent(m.content || ''),
          ...(m.messageParts ? { messageParts: m.messageParts } : {}),
          ...(typeof msgMeta?.durationMs === 'number' && Number.isFinite(msgMeta.durationMs) ? { durationMs: msgMeta.durationMs } : {}),
          ...(typeof msgMeta?.stopReason === 'string' ? { stopReason: msgMeta.stopReason } : {}),
          timestamp: m.created_at ? new Date(m.created_at).getTime() : Date.now(),
        };
      });
      return reply.send({
        messages: formatted, ...(page ? { nextBefore: page.nextBefore } : {}),
        model: typeof metadata?.model === 'string' ? metadata.model : null,
        thinkingLevel: typeof metadata?.thinkingLevel === 'string' ? metadata.thinkingLevel : null,
      });
    } catch (err) {
      return reject(err, reply) ? reply : reply.code(500).send({ error: `获取聊天历史失败：${String((err as Error).message)}` });
    }
  });

  fastify.get('/api/sessions', { preHandler }, async (req, reply) => {
    try {
      const { activeMinutes: amText } = req.query as { activeMinutes?: string };
      const activeMinutes = amText === undefined ? undefined : parseBoundedPositiveInteger(amText, MAX_ACTIVE_MINUTES);
      if (activeMinutes === null) return reply.code(400).send({ error: `activeMinutes must be a positive integer up to ${MAX_ACTIVE_MINUTES}` });
      const sessions = await deps.service.getSessions(authenticatedActor(req as any));
      const now = Date.now();
      const filtered = activeMinutes !== undefined ? sessions.filter(s => now - (s.last_message_at ? new Date(s.last_message_at).getTime() : 0) < activeMinutes * 60_000) : sessions;
      let defaults: ChatModelDefaults = {};
      try { defaults = (await deps.getModelDefaults?.()) ?? {}; } catch { req.log.warn({ code: 'CHAT_MODEL_DEFAULTS_UNAVAILABLE' }, 'Chat model defaults unavailable'); }
      return reply.send({
        ok: true, defaults,
        sessions: filtered.map(s => {
          const m = parseSessionMetadata(s.metadata, s.session_id, req.log);
          return {
            key: s.session_id, kind: 'direct', label: s.title || s.session_id,
            updatedAt: s.last_message_at ? new Date(s.last_message_at).getTime() : null,
            message_count: s.message_count ?? 0, status: m?.status || 'active', instance_id: s.instance_id ?? null,
            model: typeof m?.model === 'string' ? m.model : null,
            thinkingLevel: typeof m?.thinkingLevel === 'string' ? m.thinkingLevel : null,
            thinkingDefault: typeof m?.thinkingDefault === 'string' ? m.thinkingDefault : null,
            thinkingLevels: Array.isArray(m?.thinkingLevels) ? m.thinkingLevels : undefined,
          };
        }),
      });
    } catch (err) {
      return reject(err, reply) ? reply : reply.code(500).send({ error: `获取会话列表失败：${String((err as Error).message)}` });
    }
  });

  fastify.patch('/api/sessions/:key', { preHandler }, async (req, reply) => {
    try {
      const body = req.body as { model?: string | null; thinkingLevel?: string | null };
      await deps.service.updateSessionSettings(authenticatedActor(req as any), (req.params as { key: string }).key, { model: body.model, thinkingLevel: body.thinkingLevel });
      return reply.send({ ok: true });
    } catch (err) { return reject(err, reply) ? reply : reply.code(500).send({ error: `更新会话设置失败：${String((err as Error).message)}` }); }
  });

  fastify.delete('/api/sessions/:key', { preHandler }, async (req, reply) => {
    try { return reply.send({ ok: await deps.service.deleteSession(authenticatedActor(req as any), (req.params as { key: string }).key) }); }
    catch (err) { return reject(err, reply) ? reply : reply.code(500).send({ error: `删除会话失败：${String((err as Error).message)}` }); }
  });

  fastify.post('/api/sessions/:key/cap', { preHandler }, async (req, reply) => {
    try {
      const max = parseBoundedPositiveInteger((req.body as { maxMessages?: unknown }).maxMessages, MAX_SESSION_MESSAGES);
      if (max === null) return reply.code(400).send({ ok: false, error: `maxMessages must be a positive integer up to ${MAX_SESSION_MESSAGES}` });
      return reply.send({ ok: true, deleted: await deps.service.enforceMessageCap(authenticatedActor(req as any), (req.params as { key: string }).key, max) });
    } catch (err) { return reject(err, reply) ? reply : reply.code(500).send({ error: `限制消息数量失败：${String((err as Error).message)}` }); }
  });
}
