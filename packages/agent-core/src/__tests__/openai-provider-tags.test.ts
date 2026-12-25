import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { OpenAIProvider } from '../openai-provider.js';
import { FIXTURE_OPENAI_AUTH } from './test-helpers.js';

async function collect(chunks: string[], finishReason: string | null = 'stop') {
  const provider = new OpenAIProvider(FIXTURE_OPENAI_AUTH);
  (provider as any).client.chat.completions.create = async () => (async function* () {
    for (const content of chunks) yield { choices: [{ delta: { content } }] };
    if (finishReason) yield { choices: [{ delta: {}, finish_reason: finishReason }] };
  })();
  let content = '', thinking = '';
  const response = await provider.chatStream([], [], { onContentDelta: d => { content += d; }, onThinkingDelta: d => { thinking += d; } });
  return { content, thinking, response };
}

describe('#452 embedded reasoning stream boundaries', () => {
  it('separates SSE blocks over HTTP, streams <think> incrementally, and strips inline <think> in non-streaming chat()', async () => {
    const server = createServer(async (req, res) => {
      for await (const _ of req) {}
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const content of ['hello <thi', 'nk>private', '</thi', 'nk><think>second</think> answer']) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
      }
      res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
      const provider = new OpenAIProvider({ ...FIXTURE_OPENAI_AUTH, baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` });
      let content = '', thinking = '';
      const res = await provider.chatStream([], [], { onContentDelta: d => { content += d; }, onThinkingDelta: d => { thinking += d; } });
      expect([content, thinking, res]).toEqual(['hello  answer', 'privatesecond', expect.objectContaining({ content, reasoningContent: thinking, finishReason: 'stop' })]);
    } finally { server.closeAllConnections(); await new Promise<void>((res, rej) => server.close(e => e ? rej(e) : res())); }

    const incProv = new OpenAIProvider(FIXTURE_OPENAI_AUTH), tChunks: string[] = [];
    let observedBeforeClose = 0, incContent = '';
    (incProv as any).client.chat.completions.create = async () => (async function* () {
      yield { choices: [{ delta: { content: '<think>step one ' } }] };
      yield { choices: [{ delta: { content: 'step two ' } }] };
      observedBeforeClose = tChunks.length;
      yield { choices: [{ delta: { content: '</think>final answer' } }] };
      yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
    })();
    const incRes = await incProv.chatStream([], [], { onContentDelta: d => { incContent += d; }, onThinkingDelta: d => { tChunks.push(d); } });
    expect([observedBeforeClose > 0, tChunks.join(''), incContent, incRes]).toEqual([true, 'step one step two ', 'final answer', expect.objectContaining({ content: 'final answer', reasoningContent: 'step one step two ', finishReason: 'stop' })]);

    const nonProv = new OpenAIProvider(FIXTURE_OPENAI_AUTH);
    (nonProv as any).client.chat.completions.create = async () => ({ choices: [{ message: { content: '<think>internal reasoning</think>visible answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 }, _request_id: 'req-nonstream-1' });
    expect(await nonProv.chat([{ role: 'user', content: 'hi' }], [])).toMatchObject({ content: 'visible answer', reasoningContent: 'internal reasoning', requestId: 'req-nonstream-1' });
  });

  it.each([['<think>', '</think>'], ['<thinking>', '</thinking>'], ['< ThInK \t>', '< / ThInK \n>'], ['< thinking >', '</ thinking >']])(
    'separates %s at every chunk split boundary', async (open, close) => {
      const text = `hello ${open}private reasoning${close} answer`;
      const check = async (chunks: string[]) => {
        const r = await collect(chunks);
        expect([r.content, r.thinking]).toEqual(['hello  answer', 'private reasoning']);
        expect(r.response).toMatchObject({ content: r.content, reasoningContent: r.thinking, finishReason: 'stop' });
      };
      await check([text]); await check([...text]);
      for (let i = 1; i < text.length; i++) for (let j = i + 1; j < text.length; j++) await check([text.slice(0, i), text.slice(i, j), text.slice(j)]);
    });

  it.each([
    ['<think>a</think><think>b</think> answer', ' answer', 'ab'], ['hello<think>a</think> <thinking>b</thinking> end', 'hello  end', 'ab'],
    ['<think></think> <think> </think> ', '  ', ' '], ['a < b <<threshold> c', 'a < b <<threshold> c', ''],
    ['answer <thi', 'answer <thi', ''], ['answer < think ', 'answer < think ', ''],
    ['<think>unfinished </thi', '', 'unfinished </thi'], ['<think>  ', '', '  '],
  ])('preserves text and stream tails: %s', async (text, content, thinking) => {
    for (const chunks of [[text], [...text]]) {
      for (const finish of ['stop', 'length', null]) {
        const r = await collect(chunks, finish);
        expect([r.content, r.thinking]).toEqual([content, thinking]);
        expect(r.response).toMatchObject({ content: content || null, reasoningContent: thinking || null, finishReason: finish ?? 'error', ...(finish ? {} : { errorCode: 'INCOMPLETE_STREAM' }) });
      }
    }
  });
});
