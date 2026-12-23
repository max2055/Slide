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
