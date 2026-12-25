import { chatAuthorization, ChatForbiddenError } from './auth/chat-authorization.js';
import { ActorAuthenticationError, type ActorContext } from './auth/actor-context.js';
import { chatDatabaseService } from './chat-database-service.js';
import { ChatResponse } from './adapter/chat-response.js';
import { getAgentEngine } from './adapter/get-agent-engine.js';
import type { ChatEvent, ChatResult } from './adapter/types.js';

const generateMessageId = () => `msg_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;

export async function handleChatSend(
  actor: ActorContext,
  params: { sessionKey?: string; message: string },
  onEvent?: (event: ChatEvent) => void,
): Promise<ChatResult & { sessionKey: string }> {
  if (!params.message || !params.message.trim()) throw new Error('message is required');
  if (params.message.length > 50000) throw new Error('message too large (max 50KB)');

  const { message } = params, requestedKey = params.sessionKey?.trim();
  const sessionKey = requestedKey || (await chatDatabaseService.createSession(actor, { title: '新会话' })).session_id;
  if (requestedKey) await chatDatabaseService.authorizeSession(actor, sessionKey, 'append');
  const userMessageId = generateMessageId(), assistantMessageId = generateMessageId();
  await chatDatabaseService.addMessage(actor, sessionKey, {
    messageId: userMessageId, role: 'user', content: message,
    metadata: { canonicalRunId: userMessageId, canonicalTurnId: userMessageId },
  });

  const engine = await getAgentEngine(), response = new ChatResponse();
  let result: ChatResult | undefined, chatFailed = false, chatError: unknown;
  try {
    result = await (engine.chat as any)(sessionKey, message, (ev: ChatEvent) => { response.observe(ev); onEvent?.(ev); }, actor, undefined, undefined, undefined, userMessageId) as ChatResult;
  } catch (err) { chatFailed = true; chatError = err; throw err; }
  finally {
    const assistant = response.message(result);
    if (assistant) {
      try {
        await chatDatabaseService.addMessage(actor, sessionKey, {
          messageId: assistantMessageId, role: 'assistant', ...assistant,
          metadata: { ...assistant.metadata, canonicalRunId: userMessageId, canonicalTurnId: userMessageId }, parentId: userMessageId,
        });
      } catch (persistErr) {
        if (chatFailed) {
          if (chatError instanceof ActorAuthenticationError || chatError instanceof ChatForbiddenError) throw chatError;
          if (persistErr instanceof ActorAuthenticationError || persistErr instanceof ChatForbiddenError) throw persistErr;
          throw new AggregateError([chatError, persistErr], 'Chat failed and assistant message could not be saved', { cause: chatError });
        }
        throw persistErr;
      }
    }
  }
  await chatAuthorization.require(actor);
  return { ...result, sessionKey };
}

export async function handleChatHistory(actor: ActorContext, params: { sessionKey: string; limit?: number }): Promise<{ messages: unknown[] }> {
  const { sessionKey, limit = 100 } = params;
  if (!sessionKey || !sessionKey.trim()) throw new Error('sessionKey is required');
  const messages = await chatDatabaseService.getMessages(actor, sessionKey, limit);
  return { messages: messages.map(m => ({ id: m.message_id, role: m.role, content: m.content, timestamp: m.created_at.toISOString() })) };
}
