import { readFileSync } from 'node:fs';
import type { HertzBeatMetricRange } from './contract.js';

export interface HertzBeatConnection {
  sourceId: string;
  viewerOrigin?: string;
  origin: string;
  token: () => string;
}

interface MetricRoute {
  app: string;
  instance: string;
  group: string;
  field: string;
}

export interface HertzBeatReadArguments {
  monitor: { monitorId: number };
  monitorsByApp: { app: string };
  latest: { monitorId: number; group: string };
  displayCatalog: { monitorId: number };
  latestGroup: { monitorId: number; group: string; catalogRevision?: string; approvedOnly?: true };
  history: MetricRoute & { range: HertzBeatMetricRange };
  historyColumn: { monitorId: number; metricId: string; range: HertzBeatMetricRange; catalogRevision?: string; approvedOnly?: true };
  historyWindow: MetricRoute & { monitorId: number; startMs: number; endMs: number };
  alertRule: { ruleId: number };
  platformProbe: { probe: 'liveness' | 'readiness' };
  alerts: { page: number; pageSize: number; status?: 'firing' | 'resolved'; sort?: 'recent' };
  groups: HertzBeatReadArguments['alerts'];
}

export type HertzBeatOperation = keyof HertzBeatReadArguments;
export const maxHertzBeatResponseBytes = 8 * 1024 * 1024;

export function readOrigin(value?: string, requireHttps = false): string | undefined {
  if (!value || value !== value.trim()) return;
  try {
    const url = new URL(value);
    if (url.href === url.origin + '/' && (url.protocol === 'https:' || (!requireHttps && url.protocol === 'http:'))) {
      return url.origin;
    }
  } catch { /* Invalid optional configuration. */ }
}

export function credential(env: NodeJS.ProcessEnv, name: string): () => string {
  const location = env[name + '_FILE'];
  return () => {
    const token = (location ? readFileSync(location, 'utf8') : env[name])?.trim();
    if (!token || !/^[A-Za-z0-9_.~+\/=\-]+$/u.test(token)) throw new Error('HERTZBEAT_CREDENTIAL_UNAVAILABLE');
    return token;
  };
}

export function readHertzBeatConnection(env: NodeJS.ProcessEnv = process.env): HertzBeatConnection | undefined {
  const sourceId = env.SLIDE_HERTZBEAT_SOURCE_ID;
  const origin = readOrigin(env.SLIDE_HERTZBEAT_READ_ORIGIN);
  const viewerOrigin = readOrigin(env.SLIDE_HERTZBEAT_VIEWER_ORIGIN, true);
  if (!sourceId || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(sourceId) || !origin || origin === viewerOrigin
    || !(env.SLIDE_HERTZBEAT_READ_TOKEN_FILE || env.SLIDE_HERTZBEAT_READ_TOKEN)) return;
  return { sourceId, viewerOrigin, origin, token: credential(env, 'SLIDE_HERTZBEAT_READ_TOKEN') };
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('HERTZBEAT_RESPONSE_INVALID');
  return value as Record<string, unknown>;
}

export async function readBoundedBody(response: Response): Promise<string> {
  if (!response.ok || !response.body) throw new Error('HERTZBEAT_READ_UNAVAILABLE');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let body = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      size += value.byteLength;
      if (size > maxHertzBeatResponseBytes) throw new Error('HERTZBEAT_RESPONSE_TOO_LARGE');
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export function createHertzBeatReader(connection: HertzBeatConnection, request: typeof fetch = fetch, signal?: AbortSignal) {
  return {
    async read<K extends HertzBeatOperation>(operation: K, args: HertzBeatReadArguments[K]): Promise<unknown> {
      try {
        const timeout = AbortSignal.timeout(8500);
        const response = await request(new URL('/v1/read', connection.origin), {
          method: 'POST',
          redirect: 'error',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: { authorization: `Bearer ${connection.token()}`, 'content-type': 'application/json' },
          body: JSON.stringify({ sourceId: connection.sourceId, operation, args }),
        });
        const result = object(JSON.parse(await readBoundedBody(response)));
        if (!Object.hasOwn(result, 'data')) throw new Error('HERTZBEAT_RESPONSE_INVALID');
        return result.data;
      } catch {
        throw new Error('HERTZBEAT_READ_UNAVAILABLE');
      }
    },
  };
}

export type HertzBeatReader = ReturnType<typeof createHertzBeatReader>;
