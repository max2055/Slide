import { describe, expect, it } from 'vitest';
import { CHAT_PROTOCOL_VERSION, validateChatSendV2 } from '../protocol-v2.js';
import { normalizeThinkingLevel } from '../direct-adapter.js';

describe('WS protocol v2', () => {
  const valid = { type: 'chat.send', protocolVersion: CHAT_PROTOCOL_VERSION, messageId: 'message-1', idempotencyKey: '1234567890abcdef', sessionKey: 'session-1', message: 'hello' };
  it('accepts a bounded v2 chat send frame including verified image attachment refs', () => {
    expect(validateChatSendV2(valid).ok).toBe(true);
    expect(validateChatSendV2({ ...valid, sessionKey: undefined, thinkingLevel: 'none', model: 'deepseek/deepseek-flash' }).ok).toBe(true);
    expect(validateChatSendV2({
      ...valid,
      message: '',
      attachments: [{ attachmentId: 'att_1234567890abcdef', mimeType: 'image/png', filename: 'shot.png' }],
    }).ok).toBe(true);
  });
  it('rejects unknown versions, oversized content, empty message without attachments, and malformed/excessive attachments', () => {
    expect(validateChatSendV2({ ...valid, protocolVersion: 3 }).ok).toBe(false);
    expect(validateChatSendV2({ ...valid, message: '   ' }).ok).toBe(false);
    expect(validateChatSendV2({ ...valid, message: 'x'.repeat(32_001) }).ok).toBe(false);
    expect(validateChatSendV2({ ...valid, thinkingLevel: 'x'.repeat(65) }).ok).toBe(false);
    expect(validateChatSendV2({ ...valid, model: 'x'.repeat(257) }).ok).toBe(false);
    expect(validateChatSendV2({ ...valid, attachments: [{ name: 'x' }] }).ok).toBe(false);
    expect(validateChatSendV2({ ...valid, attachments: [{ attachmentId: 'bad-id' }] }).ok).toBe(false);
    expect(validateChatSendV2({
      ...valid,
      attachments: Array.from({ length: 5 }, (_, i) => ({ attachmentId: `att_123456789${i}` })),
    }).ok).toBe(false);
  });
});

describe('dynamic thinking level normalization', () => {
  const deepseek = { protocol: 'deepseek_thinking' as const, levels: ['none', 'low', 'high', 'max'], defaultLevel: 'high' };
  it('preserves explicit disable/max levels, maps legacy off->none, and rejects disabled or invalid levels', () => {
    expect(normalizeThinkingLevel(undefined, deepseek)).toBeUndefined();
    expect(normalizeThinkingLevel('', deepseek)).toBeUndefined();
    expect(normalizeThinkingLevel('none', deepseek)).toBe('none');
    expect(normalizeThinkingLevel('off', deepseek)).toBe('none');
    expect(normalizeThinkingLevel('MAX', deepseek)).toBe('max');
    expect(normalizeThinkingLevel('medium', deepseek)).toBeUndefined();
    expect(normalizeThinkingLevel('high', { protocol: 'none' })).toBeUndefined();
    expect(normalizeThinkingLevel('ultra', { protocol: 'openai_effort', levels: ['low', 'ultra'] })).toBe('ultra');
    expect(normalizeThinkingLevel('bad level!', deepseek)).toBeUndefined();
  });
});
