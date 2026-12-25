import { render, type TemplateResult } from 'lit';
import { vi, type MockInstance } from 'vitest';

const mountedContainers = new Set<HTMLElement>();

export async function flushMicrotasks(ticks = 2): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

export async function settle(el?: { updateComplete?: Promise<unknown> } | null, ticks = 2): Promise<void> {
  if (el?.updateComplete) {
    await el.updateComplete;
  }
  await flushMicrotasks(ticks);
  if (el?.updateComplete) {
    await el.updateComplete;
  }
}

export interface MountedHandle<T extends HTMLElement> {
  el: T;
  container: HTMLDivElement;
  cleanup(): void;
}

export async function mountLit<T extends HTMLElement = HTMLElement>(
  content: TemplateResult | string,
): Promise<MountedHandle<T>> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  mountedContainers.add(container);

  let el: T;
  if (typeof content === 'string') {
    el = document.createElement(content) as T;
    container.appendChild(el);
  } else {
    render(content, container);
    el = (container.firstElementChild ?? container) as T;
  }

  await settle(el as T & { updateComplete?: Promise<unknown> });

  return {
    el,
    container,
    cleanup() {
      container.remove();
      mountedContainers.delete(container);
    },
  };
}

export function cleanupMounted(): void {
  for (const container of mountedContainers) {
    container.remove();
  }
  mountedContainers.clear();
}

export function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export interface RecordedFetchCall {
  method: string;
  url: string;
  pathname: string;
  headers: Headers;
  body: BodyInit | null | undefined;
}

export type FetchRouteMatcher =
  | string
  | RegExp
  | ((call: RecordedFetchCall) => boolean);

export type FetchRouteResponder =
  | Response
  | { status?: number; body?: unknown; headers?: Record<string, string> }
  | ((call: RecordedFetchCall) => Response | Promise<Response>);

export interface FetchRouteSpec {
  method?: string;
  match: FetchRouteMatcher;
  reply: FetchRouteResponder;
}

export interface MockFetchHandle {
  spy: MockInstance<typeof fetch>;
  calls: RecordedFetchCall[];
  restore(): void;
}

function normalizeUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

export function mockFetchRoutes(
  routes: readonly FetchRouteSpec[],
  fallback?: FetchRouteResponder,
): MockFetchHandle {
  const calls: RecordedFetchCall[] = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const rawUrl = normalizeUrl(input);
    const parsed = new URL(rawUrl, 'http://localhost');
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const call: RecordedFetchCall = {
      method,
      url: rawUrl,
      pathname: parsed.pathname,
      headers,
      body: init?.body,
    };
    calls.push(call);

    const matched = routes.find((route) => {
      if (route.method && route.method.toUpperCase() !== method) return false;
      if (typeof route.match === 'string') return rawUrl === route.match || parsed.pathname === route.match;
      if (route.match instanceof RegExp) return route.match.test(rawUrl) || route.match.test(parsed.pathname);
      return route.match(call);
    });

    const responder = matched?.reply ?? fallback;
    if (!responder) {
      return jsonResponse({ error: `Unmatched fetch: ${method} ${parsed.pathname}` }, 404);
    }
    if (responder instanceof Response) return responder.clone();
    if (typeof responder === 'function') return responder(call);
    return jsonResponse(responder.body ?? null, responder.status ?? 200, responder.headers);
  });

  return {
    spy,
    calls,
    restore() {
      spy.mockRestore();
    },
  };
}

export function renderTpl(tpl: TemplateResult, existing?: HTMLDivElement): HTMLDivElement {
  const container = existing ?? document.createElement('div');
  if (!container.isConnected) {
    document.body.appendChild(container);
    mountedContainers.add(container);
  }
  render(tpl, container);
  return container;
}

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function fakeJwt(payload: Record<string, unknown>): string {
  const body = btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `eyJhbGciOiJIUzI1NiJ9.${body}.sig`;
}

export function stubBrowserApis(): void {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  if (typeof HTMLDialogElement !== 'undefined') {
    HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
    HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  }
}

export class MockWebSocket {
  static readonly OPEN = 1;
  static instances: MockWebSocket[] = [];
  readyState = MockWebSocket.OPEN;
  readonly frames: Array<Record<string, unknown>> = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor() {
    MockWebSocket.instances.push(this);
  }
  send(raw: string): void {
    this.frames.push(JSON.parse(raw));
  }
  close(): void {
    this.readyState = 3;
  }
  receive(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent<string>);
  }
  closeWith(code: number, reason = '', wasClean = code !== 1006): void {
    this.readyState = 3;
    this.onclose?.({ code, reason, wasClean } as CloseEvent);
  }
}

export function installMockWebSocket(opts: { autoOpen?: boolean } = {}): MockWebSocket {
  MockWebSocket.instances = [];
  let latest: MockWebSocket | undefined;
  class InstalledWebSocket extends MockWebSocket {
    constructor() {
      super();
      latest = this;
    }
  }
  vi.stubGlobal('WebSocket', InstalledWebSocket);
  if (opts.autoOpen !== false) {
    queueMicrotask(() => latest?.onopen?.(new Event('open')));
  }
  return new Proxy({} as MockWebSocket, {
    get(_target, prop) {
      return Reflect.get(latest as object, prop, latest);
    },
  });
}

export function makeChatHost(overrides: Record<string, unknown> = {}) {
  return {
    client: null as unknown,
    connected: true,
    sessionKey: 'session-1',
    basePath: '',
    hello: null,
    chatAvatarUrl: null,
    chatMessages: [] as unknown[],
    chatMessage: '',
    chatAttachments: [] as unknown[],
    chatQueue: [] as unknown[],
    chatLoading: false,
    chatSending: false,
    chatThinkingLevel: null,
    chatRunId: null as string | null,
    chatStream: null as string | null,
    chatStreamStartedAt: null as number | null,
    chatThinkingText: '',
    chatThinkingComplete: false,
    chatToolMessages: [] as unknown[],
    chatStreamSegments: [] as unknown[],
    toolStreamById: new Map<string, unknown>(),
    toolStreamOrder: [] as string[],
    toolStreamSyncTimer: null as unknown,
    chatMessageProjection: null as unknown,
    chatSideResult: null as unknown,
    sidebarOpen: false,
    sidebarContent: null as string | null,
    lastError: null as string | null,
    connectionError: null as string | null,
    refreshSessionsAfterChat: new Set<string>(),
    settings: { lastActiveSessionKey: '' } as Record<string, unknown>,
    applySettings(next: Record<string, unknown>) {
      this.settings = next;
    },
    ...overrides,
  };
}
