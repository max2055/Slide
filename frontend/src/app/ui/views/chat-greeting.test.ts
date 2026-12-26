import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { renderChat, clearChatViewCaches } from './chat.ts';
import * as api from '../../../api/index.ts';
import { deferred, flushMicrotasks, jsonResponse, stubBrowserApis } from '../../../testing/test-harness.ts';

const noop = () => {};
const props: any = {
  sessionKey: 'one', thinkingLevel: null, messages: [], toolMessages: [], streamSegments: [], stream: null,
  draft: '', queue: [], connected: true, canSend: true, sessions: null, assistantName: 'Slide', assistantAvatar: null,
  onSessionKeyChange: noop, onRefresh: noop, onToggleFocusMode: noop, onDraftChange: noop, onSend: noop,
  onQueueRemove: noop, onNewSession: noop, onAgentChange: noop, currentAgentId: 'main', onRequestUpdate: noop,
};

afterEach(() => { clearChatViewCaches(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
beforeEach(() => {
  clearChatViewCaches();
  stubBrowserApis();
  vi.spyOn(api.apiClient, 'getToken').mockReturnValue('one');
});

it.each([
  ['HTTP failure', () => Promise.resolve(jsonResponse({}, 503))],
  ['network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['empty greeting', () => Promise.resolve(jsonResponse({ greeting: '' }))],
  ['missing greeting', () => Promise.resolve(jsonResponse({}))],
  ['empty body', () => Promise.resolve(new Response(null, { status: 204 }))],
  ['invalid JSON', () => Promise.resolve(new Response('{'))],
])('stops after %s and keeps welcome actions usable', async (_label, respond) => {
  const fetchSpy = vi.spyOn(api, 'authFetch').mockImplementation(respond);
  const updated = vi.fn(), onDraftChange = vi.fn(), onSend = vi.fn(), root = document.createElement('div');
  const update = () => render(renderChat({ ...props, onRequestUpdate: updated, onDraftChange, onSend }), root);
  update();
  await vi.waitFor(() => expect(updated).toHaveBeenCalledOnce());
  for (let i = 0; i < 5; i++) update();
  expect(fetchSpy).toHaveBeenCalledOnce();
  expect(root.textContent).toContain('可以开始对话');
  root.querySelector<HTMLButtonElement>('.agent-chat__suggestions button')!.click();
  expect(onDraftChange).toHaveBeenCalledWith('数据库连接数有异常吗？');
  expect(onSend).not.toHaveBeenCalled();
  const input = root.querySelector<HTMLTextAreaElement>('textarea')!;
  input.value = '继续提问'; input.dispatchEvent(new Event('input', { bubbles: true }));
  expect(onDraftChange).toHaveBeenLastCalledWith('继续提问');
  vi.mocked(api.apiClient.getToken).mockReturnValue('two');
  update();
  await vi.waitFor(() => expect(updated).toHaveBeenCalledTimes(2));
  update();
  expect(fetchSpy).toHaveBeenCalledTimes(2);
});

it('deduplicates pending and successful requests across renders and sessions', async () => {
  let gate = deferred<Response>();
  const fetchSpy = vi.spyOn(api, 'authFetch').mockImplementation(() => gate.promise);
  const updated = vi.fn(), root = document.createElement('div');
  const update = (sessionKey = 'one') => render(renderChat({ ...props, sessionKey, onRequestUpdate: updated }), root);
  update(); update(); update('another');
  expect(fetchSpy).toHaveBeenCalledOnce();
  gate.resolve(jsonResponse({ greeting: '欢迎回来' }));
  await vi.waitFor(() => expect(updated).toHaveBeenCalledOnce());
  update(); update('another');
  expect(root.textContent).toContain('欢迎回来');
  expect(fetchSpy).toHaveBeenCalledOnce();
  clearChatViewCaches();
  gate = deferred<Response>();
  update();
  expect(fetchSpy).toHaveBeenCalledTimes(2);
  gate.resolve(jsonResponse({}));
  await vi.waitFor(() => expect(updated).toHaveBeenCalledTimes(2));
});

it('an old completion cannot unlock a pending request for the next identity', async () => {
  const gates: Array<ReturnType<typeof deferred<Response>>> = [];
  const fetchSpy = vi.spyOn(api, 'authFetch').mockImplementation(() => { const g = deferred<Response>(); gates.push(g); return g.promise; });
  const updated = vi.fn(), root = document.createElement('div');
  const update = () => render(renderChat({ ...props, onRequestUpdate: updated }), root);
  update();
  vi.mocked(api.apiClient.getToken).mockReturnValue('two');
  update();
  gates[0].resolve(jsonResponse({ greeting: 'private previous greeting' }));
  await vi.waitFor(() => expect(updated).toHaveBeenCalledOnce());
  update(); update();
  expect(fetchSpy).toHaveBeenCalledTimes(2);
  expect(root.textContent).not.toContain('private previous greeting');
  gates[1].resolve(jsonResponse({}, 503));
  await vi.waitFor(() => expect(updated).toHaveBeenCalledTimes(2));
  update(); update();
  expect(fetchSpy).toHaveBeenCalledTimes(2);
});

it('a late greeting from the prior identity cannot become the current greeting', async () => {
  let tok = 'one';
  vi.spyOn(api.apiClient, 'getToken').mockImplementation(() => tok);
  const gates: Array<ReturnType<typeof deferred<Response>>> = [];
  vi.spyOn(api, 'authFetch').mockImplementation(() => { const g = deferred<Response>(); gates.push(g); return g.promise; });
  const root = document.createElement('div');
  render(renderChat(props), root);
  tok = 'two'; render(renderChat(props), root);
  expect(gates).toHaveLength(2);
  gates[1].resolve(jsonResponse({ greeting: 'current greeting' }));
  await vi.waitFor(() => { render(renderChat(props), root); expect(root.textContent).toContain('current greeting'); });
  gates[0].resolve(jsonResponse({ greeting: 'private previous greeting' }));
  await flushMicrotasks(); render(renderChat(props), root);
  expect(root.textContent).toContain('current greeting');
  expect(root.textContent).not.toContain('private previous greeting');
  clearChatViewCaches(); tok = 'three'; render(renderChat(props), root);
  expect(root.textContent).not.toContain('current greeting');
  gates[2].resolve(jsonResponse({}));
});
