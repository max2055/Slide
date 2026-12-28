import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

export const CHAT_PROTOCOL_VERSION = 2;
export const ChatAttachmentRefV2 = Type.Object({
  attachmentId: Type.String({ minLength: 8, maxLength: 128, pattern: '^att_[A-Za-z0-9_-]+$' }),
  mimeType: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  filename: Type.Optional(Type.String({ maxLength: 255 })),
}, { additionalProperties: false });
export type ChatAttachmentRefV2 = Static<typeof ChatAttachmentRefV2>;

export const ChatSendV2 = Type.Object({
  type: Type.Literal('chat.send'),
  protocolVersion: Type.Literal(CHAT_PROTOCOL_VERSION),
  messageId: Type.String({ minLength: 1, maxLength: 128 }),
  idempotencyKey: Type.String({ minLength: 16, maxLength: 128 }),
  sessionKey: Type.Optional(Type.String({ maxLength: 512 })),
  thinkingLevel: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  message: Type.String({ minLength: 0, maxLength: 32_000 }),
  attachments: Type.Optional(Type.Array(ChatAttachmentRefV2, { maxItems: 4 })),
});
export type ChatSendV2 = Static<typeof ChatSendV2>;

export function validateChatSendV2(value: unknown): { ok: true; value: ChatSendV2 } | { ok: false; error: string } {
  if (!Value.Check(ChatSendV2, value)) return { ok: false, error: 'PROTOCOL_V2_INVALID' };
  const parsed = value as ChatSendV2;
  if (!parsed.message.trim() && (!parsed.attachments || parsed.attachments.length === 0)) {
    return { ok: false, error: 'PROTOCOL_V2_INVALID' };
  }
  return { ok: true, value: parsed };
}
