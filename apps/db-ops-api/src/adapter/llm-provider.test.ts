import { describe, expect, it, vi } from 'vitest';
import type { Message } from '@slide/agent-core';
import { AnthropicProvider } from './llm-provider.js';

function fixture() {
  const response = {
    content: [{ type: 'text', text: 'Complete.' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 2 },
  };
  const create = vi.fn(() => ({
    withResponse: async () => ({ data: response, response: { headers: new Headers() } }),
  }));
  const stream = vi.fn(() => ({
    async *[Symbol.asyncIterator]() {
      yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Complete.' } };
    },
    finalMessage: async () => response,
  }));
  const provider = new AnthropicProvider();
  Object.assign(provider, { client_: { messages: { create, stream } } });
  return { provider, create, stream };
}

function conversation(): Message[] {
  return [
    { role: 'user', content: 'Read the status.' },
    { role: 'assistant', content: null, tool_calls: [
      { id: 'call_status', type: 'function', function: { name: 'read_status', arguments: '{}' } },
    ] },
    { role: 'tool', tool_call_id: 'call_status', content: 'status: healthy' },
  ];
}

describe.each(['chat', 'chatStream'] as const)('AnthropicProvider.%s tool results (#476)', method => {
  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['whitespace', ' \t\n'],
  ])('rejects a %s tool_call_id locally with zero SDK requests', async (_label, id) => {
    const { provider, create, stream } = fixture();
    const messages = conversation();
    messages.push({ role: 'tool', content: 'must not be discarded', ...(id === undefined ? {} : { tool_call_id: id }) });
    const before = structuredClone(messages);
    const onContentDelta = vi.fn();
    const result = method === 'chat'
      ? provider.chat(messages, [])
      : provider.chatStream(messages, [], { onContentDelta });

    await expect(result).rejects.toThrow('ANTHROPIC_TOOL_RESULT_ID_REQUIRED: tool message requires a non-empty tool_call_id');
    expect(create).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    expect(onContentDelta).not.toHaveBeenCalled();
    expect(messages).toEqual(before);
  });

  it('preserves a valid tool call/result pair and its content', async () => {
    const { provider, create, stream } = fixture();
    const messages = conversation();
    const before = structuredClone(messages);
    const onContentDelta = vi.fn();
    const result = method === 'chat'
      ? await provider.chat(messages, [])
      : await provider.chatStream(messages, [], { onContentDelta });

    expect(result).toMatchObject({ content: 'Complete.', finishReason: 'stop' });
    const dispatch = method === 'chat' ? create : stream;
    expect(dispatch).toHaveBeenCalledOnce();
    expect(method === 'chat' ? stream : create).not.toHaveBeenCalled();
    expect(dispatch.mock.calls[0]).toEqual([
      expect.objectContaining({ messages: [
        { role: 'user', content: 'Read the status.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_status', name: 'read_status', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_status', content: 'status: healthy' }] },
      ] }),
      { signal: undefined },
    ]);
    if (method === 'chatStream') expect(onContentDelta).toHaveBeenCalledWith('Complete.');
    expect(messages).toEqual(before);
  });

  it('groups parallel same-turn tool results into a single Anthropic user message and rejects duplicate IDs', async () => {
    const { provider, create, stream } = fixture();
    const messages: Message[] = [
      { role: 'user', content: 'Check A and B.' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'check_a', arguments: '{}' } },
        { id: 'call_b', type: 'function', function: { name: 'check_b', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'call_a', content: 'res-a' },
      { role: 'tool', tool_call_id: 'call_b', content: 'res-b' },
    ];
    const dispatch = method === 'chat' ? create : stream;
    const onContentDelta = vi.fn();
    await (method === 'chat'
      ? provider.chat(messages, [])
      : provider.chatStream(messages, [], { onContentDelta }));

    expect(dispatch).toHaveBeenCalledOnce();
    const firstPayload = (dispatch.mock.calls[0] as unknown[] | undefined)?.[0] as { messages: unknown[] };
    expect(firstPayload.messages).toEqual([
      { role: 'user', content: 'Check A and B.' },
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'call_a', name: 'check_a', input: {} },
        { type: 'tool_use', id: 'call_b', name: 'check_b', input: {} },
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'call_a', content: 'res-a' },
        { type: 'tool_result', tool_use_id: 'call_b', content: 'res-b' },
      ] },
    ]);

    // Duplicate tool_call_id in same batch must reject before any SDK request
    const dupMessages: Message[] = [
      ...messages.slice(0, 3),
      { role: 'tool', tool_call_id: 'call_a', content: 'dup-a' },
    ];
    const callCountBefore = dispatch.mock.calls.length;
    const dupPromise = method === 'chat'
      ? provider.chat(dupMessages, [])
      : provider.chatStream(dupMessages, [], { onContentDelta });
    await expect(dupPromise).rejects.toThrow('ANTHROPIC_TOOL_RESULT_ID_DUPLICATE');
    expect(dispatch.mock.calls.length).toBe(callCountBefore);
  });

  it('never inflates max_tokens past caller/model ceiling when thinking is enabled, and rejects impossible ceilings before dispatch', async () => {
    const { provider, create, stream } = fixture();
    const dispatch = method === 'chat' ? create : stream;
    const onContentDelta = vi.fn();
    const messages = conversation();

    await (method === 'chat'
      ? provider.chat(messages, [], { maxTokens: 4096, reasoningEffort: 'high' })
      : provider.chatStream(messages, [], { onContentDelta }, { maxTokens: 4096, reasoningEffort: 'high' }));

    expect(dispatch).toHaveBeenCalledOnce();
    const sent = (dispatch.mock.calls[0] as unknown[] | undefined)?.[0] as { max_tokens: number; thinking: { budget_tokens: number } };
    expect(sent.max_tokens).toBe(4096);
    expect(sent.thinking.budget_tokens).toBeLessThan(4096);
    expect(sent.thinking.budget_tokens).toBeGreaterThanOrEqual(1024);

    // Impossible ceiling (maxTokens <= 1024) must reject with zero SDK calls
    const beforeCalls = dispatch.mock.calls.length;
    const impossible = method === 'chat'
      ? provider.chat(messages, [], { maxTokens: 1024, reasoningEffort: 'high' })
      : provider.chatStream(messages, [], { onContentDelta }, { maxTokens: 1024, reasoningEffort: 'high' });
    await expect(impossible).rejects.toThrow('ANTHROPIC_THINKING_BUDGET_EXCEEDS_MAX_TOKENS');
    expect(dispatch.mock.calls.length).toBe(beforeCalls);
  });
});
