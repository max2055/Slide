import { test, expect } from '@playwright/test';

test('MAX-127 snapshot replaces full projection and hidden-page reset/terminal close logically without rAF', async ({ page }) => {
  await page.goto('/e2e/fixtures/chat-history.html');
  await page.waitForFunction(() => Boolean((window as any).historyFixture));
  const state = await page.evaluate(async () => {
    const { DirectGatewayClient, handleDirectAdapterEvent } = await import('/src/app/ui/direct-gateway.ts');
    const { getChatProjection } = await import('/src/app/ui/chat/message-projection.ts');
    window.requestAnimationFrame = () => 0;
    const f = (window as any).historyFixture;
    const host: any = { chatRunId: 'run', sessionKey: f.props.sessionKey, chatStream: '', chatMessages: [], chatSending: true, chatQueue: [], chatThinkingText: '', chatMessageProjection: null, settings: {}, applySettings() {}, client: null };
    const sends: any[] = [], gateway: any = new DirectGatewayClient({ onEvent: (e: any) => handleDirectAdapterEvent(host, e), onStateChange() {} });
    gateway.ws = { readyState: WebSocket.OPEN, send: (s: string) => sends.push(JSON.parse(s)) };
    gateway.streamSubscriptions.set(host.sessionKey, 'sub');
    const durable = { kind: 'mysql', reference: 'saved' };
    const snapshot = { version: 1, runId: 'run', attempt: 2, sequence: 4, phase: 'tools', runState: 'running', anchorId: 'anchor', parts: [
      { messageId: 'model', part: { id: 'text', type: 'text', text: '确认正文', source: 'fact', status: 'completed', durable, generation: 'ended' } },
      { messageId: 'model', part: { id: 'tool', type: 'tool_call', source: 'fact', status: 'completed', durable, generation: 'ended', call: { id: 'call', type: 'function', function: { name: 'mysql_query', arguments: '{}' } },
        tool: { toolCallId: 'call', name: 'mysql_query', phase: 'persisted', outcome: 'ok', occurredAt: 5, startedAt: 1, settledAt: 4, persistedAt: 5, preview: { kind: 'text', text: '1 row', truncated: false } } } },
    ] };
    const stream = { version: 1, streamEpoch: 'epoch', runId: 'run', turnId: 'turn', subscriptionId: 'sub', fromSeq: 5, toSeq: 5 };
    gateway.dispatchEvent({ type: 'stream.snapshot', sessionKey: host.sessionKey, stream, snapshot });
    const restored = structuredClone(getChatProjection(host));
    const send = (operations: any[], sequence: number, cursor: number) => gateway.dispatchEvent({ type: 'stream.delta', sessionKey: host.sessionKey, stream: { ...stream, fromSeq: cursor, toSeq: cursor }, projection: { version: 1, runId: 'run', attempt: 3, sequence, operations } });
    send([{ type: 'part.start', messageId: 'next', part: { id: 'invalid', type: 'text', text: '撤回尾部', source: 'fact', status: 'partial' } }], 5, 6);
    send([{ type: 'stream.reset', anchor: { id: 'anchor', parts: snapshot.parts } }], 6, 7);
    send([{ type: 'part.start', messageId: 'next', part: { id: 'duplicate', type: 'text', text: '污染', source: 'fact', status: 'partial' } }], 6, 7);
    gateway.dispatchEvent({ type: 'stream.snapshot', sessionKey: host.sessionKey, stream: { ...stream, subscriptionId: 'old' }, snapshot: { ...snapshot, parts: [] } });
    send([{ type: 'run.status', phase: 'saving' }, { type: 'run.terminal', outcome: 'failed', error: '保存未确认' }], 7, 8);
    const terminal = structuredClone(getChatProjection(host, 'run'));
    Object.assign(f.props, { messages: [], sending: true, stream: host.chatStream, messageProjection: host.chatMessageProjection }); f.update();
    const tools = (terminal?.parts ?? []).filter((p: any) => p.part.type === 'tool_call').map((p: any) => p.part.call.id);
    return { restored, terminal, sends, tools };
  });
  expect(state.restored).toMatchObject({ phase: 'tools', runState: 'running', attempt: 2, anchorId: 'anchor' });
  expect(state.restored.parts[1].part.tool).toMatchObject({ phase: 'persisted', startedAt: 1, settledAt: 4, persistedAt: 5 });
  expect(state.terminal).toMatchObject({ terminal: 'failed', runState: 'failed', phase: 'saving', attempt: 3, anchorId: 'anchor' });
  expect(state.terminal.parts.map((p: any) => p.part.id)).toEqual(['text', 'tool']);
  expect(state.tools).toEqual(['call']); expect(state.sends).toEqual([]);
  await expect(page.getByText('撤回尾部', { exact: true })).toHaveCount(0); await expect(page.getByText('污染', { exact: true })).toHaveCount(0);
});

test('MAX-125 tool lifecycle and explicit text boundaries render in actual chat order', async ({ page }, testInfo) => {
  await page.goto('/e2e/fixtures/chat-history.html');
  await page.waitForFunction(() => Boolean((window as any).historyFixture));
  await page.evaluate(async () => {
    const { handleDirectAdapterEvent } = await import('/src/app/ui/direct-gateway.ts');
    const f = (window as any).historyFixture;
    const host: any = { chatRunId: 'run', sessionKey: f.props.sessionKey, chatStream: '', chatStreamStartedAt: null, chatMessages: [], chatSending: true, chatQueue: [], chatThinkingText: '', chatMessageProjection: null, settings: {}, applySettings() {} };
    let seq = 0;
    const meta = (s: number) => ({ version: 1, streamEpoch: 'epoch', runId: 'run', turnId: 'turn', subscriptionId: 'sub', fromSeq: s, toSeq: s });
    handleDirectAdapterEvent(host, {
      type: 'stream.snapshot', sessionKey: host.sessionKey, stream: meta(0),
      snapshot: { version: 1, runId: 'run', attempt: 1, sequence: 0, phase: 'generating', parts: [] },
    } as any);
    const delta = (operations: object[]) => handleDirectAdapterEvent(host, {
      type: 'stream.delta', sessionKey: host.sessionKey, stream: meta(++seq),
      projection: { version: 1, runId: 'run', attempt: 1, sequence: seq, operations },
    } as any);
    for (const ops of [
      [{ type: 'part.start', messageId: 'm1', part: { id: 'p1', type: 'text', text: '正文甲', source: 'fact', status: 'partial' } }],
      [{ type: 'tool.state', messageId: 'm1', partId: 'tool:a', event: { toolCallId: 'a', name: 'mysql_query', phase: 'planned', occurredAt: 1, args: { sql: 'SELECT 1' } } }],
      [{ type: 'tool.state', messageId: 'm1', partId: 'tool:a', event: { toolCallId: 'a', name: 'mysql_query', phase: 'running', occurredAt: 2, startedAt: 2, args: {} } }],
      [{ type: 'tool.state', messageId: 'm1', partId: 'tool:b', event: { toolCallId: 'b', name: 'mysql_query', phase: 'running', occurredAt: 3, startedAt: 3, args: {} } }],
      [{ type: 'tool.state', messageId: 'm1', partId: 'tool:a', event: { toolCallId: 'a', name: 'mysql_query', phase: 'settled', outcome: 'unknown', occurredAt: 12, preview: { kind: 'text', text: '结算尚未确认', truncated: false } } }],
      [{ type: 'tool.state', messageId: 'm1', partId: 'tool:b', event: { toolCallId: 'b', name: 'mysql_query', phase: 'settled', outcome: 'ok', occurredAt: 13, preview: { kind: 'text', text: '1 row', truncated: false } } }],
      [{ type: 'tool.state', messageId: 'm1', partId: 'tool:b', event: { toolCallId: 'b', name: 'mysql_query', phase: 'persisted', occurredAt: 14 }, durable: { kind: 'checkpoint', reference: 'cp-1' } }],
      [{ type: 'part.start', messageId: 'm2', part: { id: 'p2', type: 'text', text: '正文乙', source: 'fact', status: 'partial' } }],
      [{ type: 'tool.state', messageId: 'm2', partId: 'tool:c', event: { toolCallId: 'c', name: 'mysql_query', phase: 'planned', occurredAt: 15, args: {} } }],
      [{ type: 'tool.state', messageId: 'm2', partId: 'tool:c', event: { toolCallId: 'c', name: 'mysql_query', phase: 'queued', occurredAt: 16 } }],
      [{ type: 'tool.state', messageId: 'm2', partId: 'tool:d', event: { toolCallId: 'd', name: 'mysql_query', phase: 'running', occurredAt: 17, startedAt: 17, args: {} } }],
      [{ type: 'tool.state', messageId: 'm2', partId: 'tool:d', event: { toolCallId: 'd', name: 'mysql_query', phase: 'settled', outcome: 'cancelled', occurredAt: 18, preview: { kind: 'text', text: '已取消', truncated: false } } }],
      [{ type: 'part.start', messageId: 'm3', part: { id: 'p3', type: 'text', text: '正文丙', source: 'fact', status: 'partial' } }],
    ]) delta(ops);
    Object.assign(f.props, { messages: [], sending: true, stream: host.chatStream, messageProjection: host.chatMessageProjection }); f.update();
  });
  await expect(page.locator('.chat-tool-msg-collapse')).toHaveCount(4);
  const order = await page.locator('#fixture').evaluate(root => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT), entries: string[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const el = node as Element;
      if (el.matches('.chat-tool-msg-collapse')) entries.push('tool');
      else if (el.matches('p') && /^正文[甲乙丙]$/.test(el.textContent ?? '')) entries.push(el.textContent!);
    }
    return entries;
  });
  expect(order).toEqual(['正文甲', 'tool', 'tool', '正文乙', 'tool', 'tool', '正文丙']);
  for (const label of ['结算未知（待确认） · 10 ms', '已保存 · 10 ms', '排队中', '已取消 · 1 ms']) await expect(page.getByText(label, { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('MAX-125-tool-stream.png'), fullPage: true, animations: 'disabled' });
});

test('MAX-126 native parts reset atomically and hydrate the same durable history', async ({ page }, testInfo) => {
  await page.goto('/e2e/fixtures/chat-history.html');
  await page.waitForFunction(() => Boolean((window as any).historyFixture));
  const before = await page.evaluate(async () => {
    const { handleDirectAdapterEvent } = await import('/src/app/ui/direct-gateway.ts');
    const { getChatProjection } = await import('/src/app/ui/chat/message-projection.ts');
    const f = (window as any).historyFixture;
    const host: any = { chatRunId: 'native-run', sessionKey: f.props.sessionKey, chatStream: '', chatStreamStartedAt: 1, chatMessages: [], chatSending: true, chatQueue: [], chatThinkingText: '', chatMessageProjection: null, settings: {}, applySettings() {} };
    let sequence = 0;
    const meta = (s: number) => ({ version: 1, streamEpoch: 'epoch', runId: 'native-run', turnId: 'turn', subscriptionId: 'sub', fromSeq: s, toSeq: s });
    handleDirectAdapterEvent(host, {
      type: 'stream.snapshot', sessionKey: host.sessionKey, stream: meta(0),
      snapshot: { version: 1, runId: 'native-run', attempt: 1, sequence: 0, phase: 'generating', parts: [] },
    } as any);
    const send = (operations: object[], attempt = 1) => handleDirectAdapterEvent(host, {
      type: 'stream.delta', sessionKey: host.sessionKey, stream: meta(++sequence),
      projection: { version: 1, runId: 'native-run', attempt, sequence, operations },
    } as any);
    const part = (id: string, type: string, text: string) => ({ id, type, text, source: 'fact', status: 'partial', ...(type === 'reasoning' ? { format: 'reasoning_content' } : {}), ...(type === 'tool_input' ? { toolCallId: 'partial-call', name: 'mysql_query' } : {}) });
    const update = () => { Object.assign(f.props, { messages: [], sending: true, showThinking: true, stream: host.chatStream, messageProjection: host.chatMessageProjection }); f.update(); };
    send([{ type: 'part.start', messageId: 'model-1', part: part('first', 'text', '已确认前文') }, { type: 'part.end', partId: 'first' }]);
    const durable = { kind: 'mysql', reference: 'saved-prefix' };
    const prefix = { version: 1, id: 'saved-prefix', projectionMessageId: 'model-1', role: 'assistant', runId: 'native-run', source: 'fact', status: 'completed', durable, parts: [{ ...part('first', 'text', '已确认前文'), status: 'completed', durable, generation: 'ended' }], legacy: { id: 'saved-prefix', role: 'assistant', content: '已确认前文' } };
    send([{ type: 'parts.persisted', documents: [prefix] }, { type: 'tool.state', messageId: 'model-1', partId: 'tool-part', event: { toolCallId: 'committed-call', name: 'mysql_query', phase: 'settled', outcome: 'ok', occurredAt: 2, preview: { kind: 'text', text: '1 row', truncated: false } } }]);
    const anchor = { id: 'saved-anchor', parts: structuredClone(getChatProjection(host).parts) };
    send([{ type: 'part.start', messageId: 'model-2', part: part('invalid-text', 'text', '待撤回正文') }, { type: 'part.start', messageId: 'model-2', part: part('invalid-thinking', 'reasoning', '待撤回思考') }, { type: 'part.start', messageId: 'model-2', part: part('invalid-input', 'tool_input', '{"sql":') }]);
    update(); (window as any).nativeFixture = { host, send, update, part, anchor, prefix };
    return { types: getChatProjection(host).parts.map((p: any) => p.part.type) };
  });
  expect(before.types).toEqual(['text', 'tool_call', 'text', 'reasoning', 'tool_input']);
  await expect(page.getByText('待撤回正文', { exact: true })).toBeVisible();
  const reset = await page.evaluate(async () => {
    const { getChatProjection } = await import('/src/app/ui/chat/message-projection.ts');
    const f = (window as any).nativeFixture;
    f.send([{ type: 'stream.reset', anchor: f.anchor }], 2); f.send([{ type: 'stream.reset', anchor: f.anchor }], 2); f.update();
    return { thinking: f.host.chatThinkingText, parts: getChatProjection(f.host).parts.map((p: any) => p.part.id) };
  });
  expect(reset).toEqual({ thinking: '', parts: ['first', 'tool-part'] });
  await expect(page.getByText('待撤回正文', { exact: true })).toHaveCount(0); await expect(page.getByText('正在生成参数', { exact: false })).toHaveCount(0);
  await expect(page.locator('.chat-tool-msg-collapse')).toHaveCount(1); await expect(page.getByText('已确认前文', { exact: true })).toBeVisible();
  const eq = await page.evaluate(async () => {
    const { getChatProjection, hydrateChatProjections } = await import('/src/app/ui/chat/message-projection.ts');
    const f = (window as any).nativeFixture, durable = { kind: 'mysql', reference: 'saved-final' };
    f.send([{ type: 'part.start', messageId: 'model-3', part: f.part('last', 'text', '最终答复') }, { type: 'part.end', partId: 'last' }], 3);
    const doc = { version: 1, id: 'saved-final', projectionMessageId: 'model-3', role: 'assistant', runId: 'native-run', source: 'fact', status: 'completed', durable, runTerminal: 'completed',
      parts: getChatProjection(f.host).parts.filter((p: any) => p.part.id !== 'first').map((p: any) => ({ ...p.part, sourceMessageId: p.messageId, status: 'completed', durable, ...(p.part.tool ? { tool: { ...p.part.tool, phase: 'persisted' } } : {}) })),
      legacy: { id: 'saved-final', role: 'assistant', content: '最终答复' } };
    f.send([{ type: 'parts.persisted', documents: [doc] }, { type: 'run.terminal', outcome: 'completed', durable }], 3);
    const live = structuredClone(getChatProjection(f.host, 'native-run').parts);
    const messages = [{ id: 'saved-prefix', role: 'assistant', messageParts: f.prefix }, { id: 'saved-final', role: 'assistant', messageParts: doc }];
    hydrateChatProjections(f.host, messages);
    const history = structuredClone(getChatProjection(f.host, 'native-run').parts);
    f.send([{ type: 'part.start', messageId: 'late', part: f.part('late', 'text', '迟到污染') }], 3);
    Object.assign((window as any).historyFixture.props, { messages, sending: false, stream: null, messageProjection: null }); (window as any).historyFixture.update();
    return { live, history, afterLate: getChatProjection(f.host, 'native-run').parts };
  });
  expect(eq.history).toEqual(eq.live); expect(eq.afterLate).toEqual(eq.live);
  await expect(page.getByText('已确认前文', { exact: true })).toBeVisible(); await expect(page.getByText('最终答复', { exact: true })).toBeVisible();
  await expect(page.locator('.chat-tool-msg-collapse')).toHaveCount(1); await expect(page.getByText('迟到污染', { exact: true })).toHaveCount(0);
  const historyOrder = await page.locator('#fixture').evaluate(root => [...root.querySelectorAll('p, .chat-tool-msg-collapse')].flatMap(el =>
    el.matches('.chat-tool-msg-collapse') ? ['tool'] : ['已确认前文', '最终答复'].includes(el.textContent ?? '') ? [el.textContent!] : []));
  expect(historyOrder).toEqual(['已确认前文', 'tool', '最终答复']);
  await page.screenshot({ path: testInfo.outputPath('MAX-126-message-parts-history.png'), fullPage: true, animations: 'disabled' });
});
