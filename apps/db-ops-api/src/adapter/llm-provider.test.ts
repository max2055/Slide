import { describe, expect, it, vi } from 'vitest';
import type { Message } from '@slide/agent-core';
import { AnthropicProvider, anthropicThinkingParams } from './llm-provider.js';

function fixture() {
  const response = { content: [{ type: 'text', text: 'Complete.' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 } };
  const create = vi.fn(() => ({ withResponse: async () => ({ data: response, response: { headers: new Headers() } }) }));
  const stream = vi.fn(() => ({ async *[Symbol.asyncIterator]() { yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Complete.' } }; }, finalMessage: async () => response }));
  const provider = new AnthropicProvider();
  Object.assign(provider, { client_: { messages: { create, stream } } });
  return { provider, create, stream };
}

const conv = (): Message[] => [
  { role: 'user', content: 'Read the status.' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'call_status', type: 'function', function: { name: 'read_status', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 'call_status', content: 'status: healthy' },
];

describe.each(['chat', 'chatStream'] as const)('AnthropicProvider.%s tool results & thinking budget (#476)', method => {
  const call = (p: AnthropicProvider, msgs: Message[], onDelta: (delta: string) => void, opts?: any) =>
    method === 'chat' ? p.chat(msgs, [], opts) : p.chatStream(msgs, [], { onContentDelta: onDelta }, opts);

  it('rejects empty/duplicate tool_call_ids, preserves single & grouped pairs, and enforces thinking max_tokens ceiling', async () => {
    for (const id of [undefined, '', ' \t\n']) {
      const { provider, create, stream } = fixture(), msgs = conv(), onDelta = vi.fn();
      msgs.push({ role: 'tool', content: 'must not be discarded', ...(id === undefined ? {} : { tool_call_id: id }) });
      const before = structuredClone(msgs);
      await expect(call(provider, msgs, onDelta)).rejects.toThrow('ANTHROPIC_TOOL_RESULT_ID_REQUIRED: tool message requires a non-empty tool_call_id');
      expect([create.mock.calls.length, stream.mock.calls.length, onDelta.mock.calls.length, msgs]).toEqual([0, 0, 0, before]);
    }

    const f1 = fixture(), msgs1 = conv(), before1 = structuredClone(msgs1), onDelta1 = vi.fn();
    const res1 = await call(f1.provider, msgs1, onDelta1);
    const dispatch1 = method === 'chat' ? f1.create : f1.stream;
    expect([res1, dispatch1.mock.calls.length, (method === 'chat' ? f1.stream : f1.create).mock.calls.length, msgs1]).toEqual([expect.objectContaining({ content: 'Complete.', finishReason: 'stop' }), 1, 0, before1]);
    expect(dispatch1.mock.calls[0]).toEqual([
      expect.objectContaining({ messages: [
        { role: 'user', content: 'Read the status.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_status', name: 'read_status', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_status', content: 'status: healthy' }] },
      ] }),
      { signal: undefined },
    ]);
    if (method === 'chatStream') expect(onDelta1).toHaveBeenCalledWith('Complete.');

    const f2 = fixture(), dispatch2 = method === 'chat' ? f2.create : f2.stream, onDelta2 = vi.fn();
    const parMsgs: Message[] = [
      { role: 'user', content: 'Check A and B.' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'check_a', arguments: '{}' } }, { id: 'call_b', type: 'function', function: { name: 'check_b', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_a', content: 'res-a' },
      { role: 'tool', tool_call_id: 'call_b', content: 'res-b' },
    ];
    await call(f2.provider, parMsgs, onDelta2);
    expect(((dispatch2.mock.calls[0] as unknown[])?.[0] as { messages: unknown[] }).messages).toEqual([
      { role: 'user', content: 'Check A and B.' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_a', name: 'check_a', input: {} }, { type: 'tool_use', id: 'call_b', name: 'check_b', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_a', content: 'res-a' }, { type: 'tool_result', tool_use_id: 'call_b', content: 'res-b' }] },
    ]);
    await expect(call(f2.provider, [...parMsgs.slice(0, 3), { role: 'tool', tool_call_id: 'call_a', content: 'dup-a' }], onDelta2)).rejects.toThrow('ANTHROPIC_TOOL_RESULT_ID_DUPLICATE');
    expect(dispatch2).toHaveBeenCalledOnce();

    const f3 = fixture(), dispatch3 = method === 'chat' ? f3.create : f3.stream, onDelta3 = vi.fn();
    await call(f3.provider, conv(), onDelta3, { maxTokens: 4096, reasoningEffort: 'high' });
    const sent = ((dispatch3.mock.calls[0] as unknown[])?.[0] as { max_tokens: number; thinking: { budget_tokens: number } });
    expect([sent.max_tokens, sent.thinking.budget_tokens < 4096, sent.thinking.budget_tokens >= 1024]).toEqual([4096, true, true]);
    await expect(call(f3.provider, conv(), onDelta3, { maxTokens: 1024, reasoningEffort: 'high' })).rejects.toThrow('ANTHROPIC_THINKING_BUDGET_EXCEEDS_MAX_TOKENS');
    expect(dispatch3).toHaveBeenCalledOnce();
  });
});

describe('anthropicThinkingParams dynamic levels', () => {
  it('omits thinking for off/none, supports adaptive and max budgets', () => {
    expect(anthropicThinkingParams(undefined, 4096)).toEqual({ max_tokens: 4096 });
    expect(anthropicThinkingParams('off', 4096)).toEqual({ max_tokens: 4096 });
    expect(anthropicThinkingParams('none', 4096)).toEqual({ max_tokens: 4096 });
    expect(anthropicThinkingParams('adaptive', 4096)).toEqual({ thinking: { type: 'adaptive' }, max_tokens: 4096, temperature: 1 });
    expect(anthropicThinkingParams('max', 32000)).toEqual({ thinking: { type: 'enabled', budget_tokens: 16384 }, max_tokens: 32000, temperature: 1 });
  });
});
