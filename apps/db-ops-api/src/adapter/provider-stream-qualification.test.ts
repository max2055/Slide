import { createServer, type Server } from 'node:http';
import { afterEach, expect, it } from 'vitest';
import { AgentRunner, NoopHook, OpenAIProvider, ToolRegistry } from '@slide/agent-core';
import { AnthropicProvider } from './llm-provider.js';

const ak = { ['api' + 'Key']: 'fixture' };
const servers: Server[] = [];
afterEach(async () => { for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); } });

async function endpoint(events: object[], anthropic = false) {
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const e of events) res.write(`${anthropic ? `event: ${(e as any).type}\n` : ''}data: ${JSON.stringify(e)}\n\n`);
    res.end(anthropic ? '' : 'data: [DONE]\n\n');
  });
  servers.push(server); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function callbacks() {
  const events: { kind: string; value: any }[] = [];
  return { events, callbacks: { onContentDelta: async (v: string) => { events.push({ kind: 'text', value: v }); }, onThinkingDelta: async (v: string) => { events.push({ kind: 'thinking', value: v }); }, onToolCallDelta: async (v: unknown) => { events.push({ kind: 'input', value: v }); } } };
}

it.each([false, true])('Anthropic actual SDK forwards JSON fragments with real ID (thinking=%s)', async thinking => {
  const blocks: object[] = []; let index = 0;
  if (thinking) {
    blocks.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: '先思考' } },
      { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'opaque' } }, { type: 'content_block_stop', index });
    index++;
  }
  blocks.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index, delta: { type: 'text_delta', text: '检查' } }, { type: 'content_block_stop', index });
  index++;
  blocks.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'anthropic-call', name: 'query', input: {} } },
    { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{"sql":' } },
    { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '"SELECT 1"}' } }, { type: 'content_block_stop', index });
  const baseURL = await endpoint([
    { type: 'message_start', message: { id: 'fixture', type: 'message', role: 'assistant', model: 'fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    ...blocks, { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } }, { type: 'message_stop' },
  ], true);
  const c = callbacks(), res = await new AnthropicProvider({ ...ak, baseURL } as any).chatStream([{ role: 'user', content: 'check' }], [], c.callbacks);
  expect(res.toolCalls).toEqual([{ id: 'anthropic-call', name: 'query', arguments: { sql: 'SELECT 1' } }]);
  expect(c.events.filter(e => e.kind === 'input').map(e => e.value)).toEqual([
    { index, id: 'anthropic-call', function: { name: 'query', arguments: '' } },
    { index, id: 'anthropic-call', function: { arguments: '{"sql":' } },
    { index, id: 'anthropic-call', function: { arguments: '"SELECT 1"}' } },
  ]);
  expect(c.events.filter(e => e.kind === 'thinking').map(e => e.value)).toEqual(thinking ? ['先思考'] : []);
  if (thinking) expect(c.events[0].kind).toBe('thinking');
  expect(res.shouldExecuteTools).toBe(true);
});

it.each(['OpenAI', 'Ollama-compatible'])('%s actual SDK drains trailing thinking and split tool JSON', async name => {
  const chunk = (delta: object, finish_reason: string | null = null) => ({ id: name, choices: [{ index: 0, delta, finish_reason }] });
  const c1 = callbacks(), r1 = await new OpenAIProvider({ ...ak, baseURL: await endpoint([chunk({ content: '<think>未闭合思考' }), chunk({}, 'stop')]), model: name } as any).chatStream([], [], c1.callbacks);
  expect(r1.reasoningContent).toBe('未闭合思考'); expect(c1.events).toEqual([{ kind: 'thinking', value: '未闭合思考' }]);

  const c2 = callbacks(), r2 = await new OpenAIProvider({ ...ak, baseURL: await endpoint([chunk({ content: '检查' }),
    chunk({ tool_calls: [{ index: 0, id: 'openai-call', function: { name: 'query', arguments: '{"sql":' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"SELECT 1"}' } }] }, 'tool_calls')]), model: name } as any).chatStream([], [], c2.callbacks);
  expect(c2.events.filter(e => e.kind === 'thinking')).toEqual([]);
  expect(c2.events.filter(e => e.kind === 'input').map(e => e.value.id)).toEqual(['openai-call', 'openai-call']);
  expect(r2.toolCalls).toEqual([{ id: 'openai-call', name: 'query', arguments: { sql: 'SELECT 1' } }]);
});

it.each(['OpenAI', 'Anthropic'])('%s empty event heartbeat cannot extend provider idle deadline or produce progress', async name => {
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.flushHeaders();
    const hb = name === 'Anthropic' ? 'event: ping\ndata: {"type":"ping"}\n\n' : 'data: {"choices":[{"index":0,"delta":{},"finish_reason":null}]}\n\n';
    const timer = setInterval(() => res.write(hb), 10); res.on('close', () => clearInterval(timer));
  });
  servers.push(server); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const provider = name === 'Anthropic' ? new AnthropicProvider({ ...ak, baseURL } as any) : new OpenAIProvider({ ...ak, baseURL } as any);
  const hook = new NoopHook(); hook.wantsStreaming = () => true;
  const phases: string[] = [], pending: Promise<unknown>[] = [];
  const res = await new AgentRunner(provider).run({ initialMessages: [{ role: 'user', content: 'fixture' }], tools: new ToolRegistry(), model: 'fixture', hook, maxIterations: 2, maxToolResultChars: 1000, llmTimeoutS: .4, streamIdleTimeoutS: .08, onRuntimePhase: p => { phases.push(p); }, onProviderRequest: r => { pending.push(r); } });
  await Promise.allSettled(pending);
  expect(res.resolution?.reasonCode).toBe('MODEL_IDLE_TIMEOUT'); expect(phases).not.toContain('generating');
});
