import {
  createHertzBeatPinnedFetch,
  findHertzBeatOriginPolicyError,
  type CreateHertzBeatPinnedFetchOptions,
  type HertzBeatPinnedFetchHandle,
} from './pinned-fetch.js';
import { maxHertzBeatResponseBytes, object } from './transport.js';

export type HertzBeatClientAuth =
  | { mode: 'password'; username: string; password: string }
  | { mode: 'token'; token: string };

export interface HertzBeatClientOptions {
  origin: string;
  auth: HertzBeatClientAuth;
  request?: typeof fetch;
  pinnedFetchOptions?: Omit<CreateHertzBeatPinnedFetchOptions, 'origin'>;
  now?: () => number;
  timeoutMs?: number;
}

export type HertzBeatResult<T> =
  | { kind: 'found'; data: T }
  | { kind: 'not_found' }
  | { kind: 'auth_failed' }
  | { kind: 'upstream_unavailable'; reason: string };

export interface HertzBeatSsoSession {
  token: string;
  refreshToken?: string;
  user: {
    name: string;
    avatar: string;
    email: string;
    role: unknown;
  };
}

export interface HertzBeatSummaryEntry {
  app: string;
  category?: string;
  size?: number;
  availableSize?: number;
  unAvailableSize?: number;
  unManageSize?: number;
}

export interface HertzBeatMonitorPage {
  content: HertzBeatMonitorRecord[];
  totalElements: number;
  totalPages: number;
  number: number;
  size: number;
  last: boolean;
}

export interface HertzBeatMonitorRecord {
  id: number;
  app: string;
  name: string;
  instance?: string;
  intervals?: number;
  scheduleType?: string;
  cronExpression?: string | null;
  status?: number;
  type?: number;
  scrape?: string | null;
  jobId?: number | null;
  description?: string | null;
  labels?: Record<string, string> | null;
  annotations?: Record<string, string> | null;
  gmtCreate?: string | null;
  gmtUpdate?: string | null;
  [key: string]: unknown;
}

export interface HertzBeatMonitorParam {
  id?: number;
  monitorId?: number;
  field: string;
  paramValue: string | null;
  type?: number;
  [key: string]: unknown;
}

export interface HertzBeatMonitorDetail {
  monitor: HertzBeatMonitorRecord;
  params: HertzBeatMonitorParam[];
  metrics?: unknown[];
  collector?: string | null;
  detected?: boolean;
  [key: string]: unknown;
}

const DEFAULT_TIMEOUT_MS = 8_500;
const DEFAULT_WRITE_TIMEOUT_MS = 25_000;
const TOKEN_REFRESH_LEAD_MS = 60_000;
const DEFAULT_TOKEN_TTL_MS = 10 * 60_000;
const MAX_LIST_PAGES = 100;
const DELETE_CHUNK_SIZE = 50;

function decodeJwtExpiryMs(jwt: string): number | null {
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 0
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

async function cancelBody(response: Response): Promise<void> {
  if (response.body) {
    await response.body.cancel().catch(() => undefined);
  }
}

async function readBoundedText(response: Response, maxBytes: number = maxHertzBeatResponseBytes): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let body = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      size += value.byteLength;
      if (size > maxBytes) return null;
      body += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function combinedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function isPositiveSafeId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function hasOwnerLabel(labels: unknown, ownerKey: string): boolean {
  if (!labels) return false;
  if (Array.isArray(labels)) {
    return labels.some((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const rec = entry as { name?: unknown; key?: unknown; value?: unknown };
      return (rec.name === 'slide_owner' || rec.key === 'slide_owner') && rec.value === ownerKey;
    });
  }
  if (typeof labels === 'object') {
    return (labels as Record<string, unknown>).slide_owner === ownerKey;
  }
  return false;
}

/**
 * Direct in-process HertzBeat REST client.
 * - Never logs params or credentials (huawei_switch passphrases are type=1 plaintext on GET).
 * - Checks HTTP status BEFORE reading response bodies and cancels non-OK bodies.
 * - Uses single-concurrency refreshIfMatches() for password-mode JWT auth.
 */
const SSO_BRIDGE_MARKER = '<!-- slide-hb-sso -->';
const SSO_BRIDGE_CACHE_TTL_MS = 60_000;
const SSO_BRIDGE_MAX_BYTES = 65_536;
export const APP_DEFINE_MAX_BYTES = 2 * 1024 * 1024;
export const SAFE_HERTZBEAT_APP_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/u;

export function isSafeHertzBeatAppName(app: unknown): app is string {
  return typeof app === 'string' && SAFE_HERTZBEAT_APP_PATTERN.test(app) && !app.includes('..');
}

export class HertzBeatClient {
  readonly origin: string;
  private readonly auth: HertzBeatClientAuth;
  private readonly customRequest?: typeof fetch;
  private readonly pinnedFetchOptions?: Omit<CreateHertzBeatPinnedFetchOptions, 'origin'>;
  private ownedPinnedFetch: HertzBeatPinnedFetchHandle | null = null;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly writeTimeoutMs: number;
  private cachedToken: string | null = null;
  private cachedExpiresAt = 0;
  private refreshPromise: Promise<HertzBeatResult<string>> | null = null;
  private ssoBridgeVerifiedUntil = 0;

  constructor(options: HertzBeatClientOptions) {
    this.origin = options.origin;
    this.auth = options.auth;
    this.customRequest = options.request;
    this.pinnedFetchOptions = options.pinnedFetchOptions;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.writeTimeoutMs = options.timeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
  }

  private getRequest(): typeof fetch {
    if (this.customRequest) return this.customRequest;
    if (!this.ownedPinnedFetch) {
      this.ownedPinnedFetch = createHertzBeatPinnedFetch({
        origin: this.origin,
        ...this.pinnedFetchOptions,
      });
    }
    return this.ownedPinnedFetch.fetch;
  }

  get authMode(): 'password' | 'token' {
    return this.auth.mode;
  }

  clearToken(): void {
    this.cachedToken = null;
    this.cachedExpiresAt = 0;
  }

  async close(): Promise<void> {
    this.clearToken();
    const owned = this.ownedPinnedFetch;
    this.ownedPinnedFetch = null;
    if (owned) {
      await owned.close().catch(() => undefined);
    }
  }

  /**
   * Check whether deploy/hertzbeat/slide-sso.html is mounted on this HertzBeat origin.
   * Only positive detections are cached so dropping the file into dist/ works immediately.
   */
  async hasSsoBridge(signal?: AbortSignal): Promise<boolean> {
    if (this.ssoBridgeVerifiedUntil > this.now()) return true;
    try {
      const response = await this.getRequest()(new URL('/slide-sso.html', this.origin), {
        method: 'GET',
        redirect: 'error',
        signal: combinedSignal(this.timeoutMs, signal),
        headers: { accept: 'text/html' },
      });
      const mediaType = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
      if (!response.ok || mediaType !== 'text/html') {
        await cancelBody(response);
        return false;
      }
      const text = await readBoundedText(response, SSO_BRIDGE_MAX_BYTES);
      if (text && text.includes(SSO_BRIDGE_MARKER)) {
        this.ssoBridgeVerifiedUntil = this.now() + SSO_BRIDGE_CACHE_TTL_MS;
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Authenticate via password mode and return a fresh session payload for the browser
   * SSO bridge without overwriting this client's own cached API token.
   */
  async createSsoSession(signal?: AbortSignal): Promise<HertzBeatResult<HertzBeatSsoSession>> {
    if (this.auth.mode !== 'password') return { kind: 'not_found' };
    try {
      const response = await this.getRequest()(new URL('/api/account/auth/form', this.origin), {
        method: 'POST',
        redirect: 'error',
        signal: combinedSignal(this.timeoutMs, signal),
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ type: 0, identifier: this.auth.username, credential: this.auth.password }),
      });
      if (response.status === 401 || response.status === 403) {
        await cancelBody(response);
        return { kind: 'auth_failed' };
      }
      if (!response.ok) {
        await cancelBody(response);
        return { kind: 'upstream_unavailable', reason: `HTTP_${response.status}` };
      }
      const text = await readBoundedText(response);
      if (text === null) return { kind: 'upstream_unavailable', reason: 'BODY_UNREADABLE' };
      const envelope = object(JSON.parse(text));
      const data = envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
        ? envelope.data as Record<string, unknown>
        : undefined;
      if (envelope.code !== 0 || typeof data?.token !== 'string' || !data.token) {
        return typeof envelope.code === 'number' && envelope.code !== 0
          ? { kind: 'auth_failed' }
          : { kind: 'upstream_unavailable', reason: 'LOGIN_PAYLOAD_INVALID' };
      }
      return {
        kind: 'found',
        data: {
          token: data.token,
          ...(typeof data.refreshToken === 'string' && data.refreshToken ? { refreshToken: data.refreshToken } : {}),
          user: {
            name: this.auth.username,
            avatar: './assets/img/avatar.svg',
            email: 'administrator',
            // Preserve HertzBeat's role payload verbatim (e.g. JSON-encoded string '["admin"]').
            role: data.role ?? null,
          },
        },
      };
    } catch (error) {
      const policyError = findHertzBeatOriginPolicyError(error);
      return { kind: 'upstream_unavailable', reason: policyError?.code ?? 'LOGIN_REQUEST_FAILED' };
    }
  }

  private async login(signal?: AbortSignal): Promise<HertzBeatResult<string>> {
    if (this.auth.mode === 'token') return { kind: 'found', data: this.auth.token };
    const session = await this.createSsoSession(signal);
    if (session.kind !== 'found') return session;
    const expMs = decodeJwtExpiryMs(session.data.token);
    this.cachedToken = session.data.token;
    this.cachedExpiresAt = expMs !== null
      ? Math.max(this.now() + 1_000, expMs - TOKEN_REFRESH_LEAD_MS)
      : this.now() + DEFAULT_TOKEN_TTL_MS;
    return { kind: 'found', data: session.data.token };
  }

  private async refreshIfMatches(usedToken: string | null): Promise<HertzBeatResult<string>> {
    if (this.auth.mode === 'token') return { kind: 'found', data: this.auth.token };
    if (this.cachedToken && this.cachedToken !== usedToken && this.cachedExpiresAt > this.now()) {
      return { kind: 'found', data: this.cachedToken };
    }
    if (!this.refreshPromise) {
      // Do not bind a single caller's AbortSignal to the shared login flight.
      const pending = this.login().finally(() => {
        if (this.refreshPromise === pending) this.refreshPromise = null;
      });
      this.refreshPromise = pending;
    }
    return this.refreshPromise;
  }

  private async getToken(): Promise<HertzBeatResult<string>> {
    if (this.auth.mode === 'token') return { kind: 'found', data: this.auth.token };
    if (this.cachedToken && this.cachedExpiresAt > this.now()) {
      return { kind: 'found', data: this.cachedToken };
    }
    return this.refreshIfMatches(this.cachedToken);
  }

  async requestEnvelope<T = unknown>(
    path: string,
    options: {
      method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
      query?: Record<string, string>;
      body?: unknown;
      signal?: AbortSignal;
      timeoutMs?: number;
      headers?: Record<string, string>;
      maxResponseBytes?: number;
    } = {},
  ): Promise<HertzBeatResult<T>> {
    const method = options.method ?? 'GET';
    const url = new URL(path, this.origin);
    if (options.query) url.search = new URLSearchParams(options.query).toString();
    const timeout = options.timeoutMs ?? this.timeoutMs;

    for (let attempt = 0; attempt < 2; attempt++) {
      const tokenRes = await this.getToken();
      if (tokenRes.kind !== 'found') return tokenRes;
      const usedToken = tokenRes.data;
      try {
        const headers: Record<string, string> = {};
        if (options.headers) {
          for (const [key, value] of Object.entries(options.headers)) {
            const lower = key.toLowerCase();
            if (lower !== 'authorization' && lower !== 'accept' && lower !== 'content-type') {
              headers[lower] = value;
            }
          }
        }
        headers.authorization = `Bearer ${usedToken}`;
        headers.accept = 'application/json';
        const init: RequestInit = {
          method,
          redirect: 'error',
          signal: combinedSignal(timeout, options.signal),
          headers,
        };
        if (options.body !== undefined) {
          headers['content-type'] = 'application/json';
          init.body = JSON.stringify(options.body);
        }
        const response = await this.getRequest()(url, init);
        if (response.status === 401) {
          await cancelBody(response);
          if (attempt === 0 && this.auth.mode === 'password') {
            const refreshed = await this.refreshIfMatches(usedToken);
            if (refreshed.kind !== 'found') return refreshed;
            continue;
          }
          return { kind: 'auth_failed' };
        }
        if (response.status === 403) {
          await cancelBody(response);
          return { kind: 'auth_failed' };
        }
        if (response.status === 404) {
          await cancelBody(response);
          return { kind: 'not_found' };
        }
        if (!response.ok) {
          await cancelBody(response);
          return { kind: 'upstream_unavailable', reason: `HTTP_${response.status}` };
        }
        const text = await readBoundedText(response, options.maxResponseBytes ?? maxHertzBeatResponseBytes);
        if (text === null) return { kind: 'upstream_unavailable', reason: 'BODY_UNREADABLE' };
        const parsed = object(JSON.parse(text));
        if (parsed.code === 3) return { kind: 'not_found' };
        if (parsed.code !== 0) {
          const codeText = typeof parsed.code === 'number' && Number.isFinite(parsed.code)
            ? String(parsed.code)
            : 'INVALID';
          return { kind: 'upstream_unavailable', reason: `UPSTREAM_CODE_${codeText}` };
        }
        return { kind: 'found', data: parsed.data as T };
      } catch (error) {
        const policyError = findHertzBeatOriginPolicyError(error);
        return { kind: 'upstream_unavailable', reason: policyError?.code ?? 'REQUEST_FAILED' };
      }
    }
    return { kind: 'auth_failed' };
  }

  async summary(signal?: AbortSignal): Promise<HertzBeatResult<{ apps: HertzBeatSummaryEntry[] }>> {
    const res = await this.requestEnvelope<{ apps?: unknown }>('/api/summary', { signal });
    if (res.kind !== 'found') return res;
    const data = res.data && typeof res.data === 'object' && !Array.isArray(res.data)
      ? res.data
      : null;
    const rawApps = data?.apps;
    // Apache HertzBeat 1.9.1 returns { apps: null } when the instance has 0 monitors.
    const apps = Array.isArray(rawApps)
      ? rawApps as HertzBeatSummaryEntry[]
      : (rawApps === null ? [] : null);
    if (!apps) return { kind: 'upstream_unavailable', reason: 'SUMMARY_INVALID' };
    return { kind: 'found', data: { apps } };
  }

  async warehouseStatus(signal?: AbortSignal): Promise<HertzBeatResult<{ available: boolean }>> {
    const res = await this.requestEnvelope<{ available?: unknown }>('/api/warehouse/storage/status', {
      signal,
      timeoutMs: Math.min(3_000, this.timeoutMs),
    });
    if (res.kind !== 'found') return res;
    if (!res.data || typeof res.data !== 'object' || typeof res.data.available !== 'boolean') {
      return { kind: 'upstream_unavailable', reason: 'WAREHOUSE_INVALID' };
    }
    return { kind: 'found', data: { available: res.data.available } };
  }

  async getMonitor(id: number, signal?: AbortSignal): Promise<HertzBeatResult<HertzBeatMonitorDetail>> {
    const res = await this.requestEnvelope<unknown>(`/api/monitor/${id}`, { signal });
    if (res.kind !== 'found') return res;
    if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
      return { kind: 'not_found' };
    }
    const detail = res.data as HertzBeatMonitorDetail;
    if (!detail.monitor || typeof detail.monitor !== 'object') {
      return { kind: 'not_found' };
    }
    return {
      kind: 'found',
      data: {
        ...detail,
        params: Array.isArray(detail.params) ? detail.params : [],
      },
    };
  }

  /**
   * Reads a single page from `GET /api/monitors` without accepting an upstream `search` parameter
   * (prevents side-channel oracle queries against unredacted upstream `instance` fields).
   */
  async listMonitorsPage(
    options: {
      app?: string;
      status?: number;
      pageIndex?: number;
      pageSize?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<HertzBeatResult<HertzBeatMonitorPage>> {
    const pageIndex = typeof options.pageIndex === 'number' && Number.isInteger(options.pageIndex) && options.pageIndex >= 0
      ? options.pageIndex
      : 0;
    const pageSize = typeof options.pageSize === 'number' && Number.isInteger(options.pageSize) && options.pageSize >= 1
      ? Math.min(100, options.pageSize)
      : 20;
    const query: Record<string, string> = {
      pageIndex: String(pageIndex),
      pageSize: String(pageSize),
      sort: 'id',
      order: 'desc',
    };
    if (options.app !== undefined) query.app = options.app;
    if (options.status !== undefined && Number.isInteger(options.status)) {
      query.status = String(options.status);
    }
    const res = await this.requestEnvelope<unknown>('/api/monitors', { query, signal });
    if (res.kind !== 'found') return res;
    if (Array.isArray(res.data)) {
      if (res.data.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
        return { kind: 'upstream_unavailable', reason: 'MONITORS_PAGE_INVALID' };
      }
      const content = res.data as HertzBeatMonitorRecord[];
      return {
        kind: 'found',
        data: {
          content,
          totalElements: content.length,
          totalPages: content.length > 0 ? 1 : 0,
          number: pageIndex,
          size: pageSize,
          last: true,
        },
      };
    }
    const page = res.data && typeof res.data === 'object' ? res.data as Record<string, unknown> : null;
    if (!page || !Array.isArray(page.content)) {
      return { kind: 'upstream_unavailable', reason: 'MONITORS_PAGE_INVALID' };
    }
    if (page.content.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
      return { kind: 'upstream_unavailable', reason: 'MONITORS_PAGE_INVALID' };
    }
    const content = page.content as HertzBeatMonitorRecord[];
    const totalElements = typeof page.totalElements === 'number' && Number.isSafeInteger(page.totalElements) && page.totalElements >= 0
      ? page.totalElements
      : content.length;
    const size = typeof page.size === 'number' && Number.isInteger(page.size) && page.size > 0 ? page.size : pageSize;
    const number = typeof page.number === 'number' && Number.isInteger(page.number) && page.number >= 0 ? page.number : pageIndex;
    const totalPages = typeof page.totalPages === 'number' && Number.isInteger(page.totalPages) && page.totalPages >= 0
      ? page.totalPages
      : (totalElements === 0 ? 0 : Math.ceil(totalElements / size));
    const last = typeof page.last === 'boolean'
      ? page.last
      : (totalPages > 0 ? number + 1 >= totalPages : content.length < size);
    return {
      kind: 'found',
      data: {
        content,
        totalElements,
        totalPages,
        number,
        size,
        last,
      },
    };
  }

  async listMonitorsByApp(app: string, signal?: AbortSignal): Promise<HertzBeatResult<HertzBeatMonitorRecord[]>> {
    const items: HertzBeatMonitorRecord[] = [];
    for (let pageIndex = 0; pageIndex < MAX_LIST_PAGES; pageIndex++) {
      const res = await this.requestEnvelope<unknown>('/api/monitors', {
        query: { app, pageIndex: String(pageIndex), pageSize: '100' },
        signal,
      });
      if (res.kind !== 'found') return res;
      if (Array.isArray(res.data)) {
        return { kind: 'found', data: res.data as HertzBeatMonitorRecord[] };
      }
      const page = res.data && typeof res.data === 'object' ? res.data as Record<string, unknown> : null;
      if (!page || !Array.isArray(page.content)) {
        return { kind: 'upstream_unavailable', reason: 'MONITORS_PAGE_INVALID' };
      }
      for (const entry of page.content) {
        if (entry && typeof entry === 'object') items.push(entry as HertzBeatMonitorRecord);
      }
      if (page.last === true || page.content.length < 100) break;
    }
    return { kind: 'found', data: items };
  }

  async findMonitorByOwnerKey(
    app: string,
    ownerKey: string,
    _expectedName?: string,
    signal?: AbortSignal,
  ): Promise<HertzBeatResult<HertzBeatMonitorRecord | null>> {
    const listed = await this.listMonitorsByApp(app, signal);
    if (listed.kind !== 'found') return listed;
    // Match solely on unique UUIDv4 slide_owner label so renames never break idempotent dedup.
    const matches = listed.data.filter((item) => hasOwnerLabel(item.labels, ownerKey));
    if (matches.length === 0) return { kind: 'found', data: null };
    if (matches.length > 1 || !isPositiveSafeId(matches[0].id)) {
      return { kind: 'upstream_unavailable', reason: 'OWNER_LOOKUP_AMBIGUOUS' };
    }
    return { kind: 'found', data: matches[0] };
  }

  async detectMonitor(payload: unknown, signal?: AbortSignal): Promise<HertzBeatResult<true>> {
    const res = await this.requestEnvelope('/api/monitor/detect', { method: 'POST', body: payload, signal });
    if (res.kind !== 'found') return res;
    return { kind: 'found', data: true };
  }

  async createMonitor(
    app: string,
    payload: unknown,
    ownerKey: string,
    expectedName?: string,
    signal?: AbortSignal,
  ): Promise<HertzBeatResult<number>> {
    const res = await this.requestEnvelope<unknown>('/api/monitor', {
      method: 'POST',
      body: payload,
      signal,
      timeoutMs: this.writeTimeoutMs,
    });
    if (res.kind !== 'found') return res;
    if (isPositiveSafeId(res.data)) return { kind: 'found', data: res.data };
    if (res.data && typeof res.data === 'object' && isPositiveSafeId((res.data as { id?: unknown }).id)) {
      return { kind: 'found', data: Number((res.data as { id: number }).id) };
    }
    // HertzBeat v2.0-SNAPSHOT returns { code: 0, data: null } on POST /api/monitor.
    const found = await this.findMonitorByOwnerKey(app, ownerKey, expectedName, signal);
    if (found.kind !== 'found') return found;
    if (!found.data) return { kind: 'upstream_unavailable', reason: 'CREATED_MONITOR_NOT_FOUND' };
    return { kind: 'found', data: found.data.id };
  }

  async updateMonitor(payload: unknown, signal?: AbortSignal): Promise<HertzBeatResult<true>> {
    const res = await this.requestEnvelope('/api/monitor', {
      method: 'PUT',
      body: payload,
      signal,
      timeoutMs: this.writeTimeoutMs,
    });
    if (res.kind !== 'found') return res;
    return { kind: 'found', data: true };
  }

  /**
   * CRITICAL: HertzBeat v2.0-SNAPSHOT silently ignores JSON body `[id]` on DELETE /api/monitors
   * and returns code: 0 without deleting. Must pass query param `ids=id1,id2`.
   */
  async deleteMonitors(ids: readonly number[], signal?: AbortSignal): Promise<HertzBeatResult<true>> {
    const unique = [...new Set(ids)].filter(isPositiveSafeId);
    if (unique.length === 0) return { kind: 'found', data: true };
    for (let i = 0; i < unique.length; i += DELETE_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + DELETE_CHUNK_SIZE);
      const res = await this.requestEnvelope('/api/monitors', {
        method: 'DELETE',
        query: { ids: chunk.join(',') },
        signal,
      });
      if (res.kind !== 'found' && res.kind !== 'not_found') return res;
    }
    return { kind: 'found', data: true };
  }

  getLatestMetrics(id: number, group: string, signal?: AbortSignal): Promise<HertzBeatResult<unknown>> {
    return this.requestEnvelope(`/api/monitor/${id}/metrics/${encodeURIComponent(group)}`, { signal });
  }

  getHistoryMetrics(
    instance: string,
    metricPath: string,
    query: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<HertzBeatResult<unknown>> {
    return this.requestEnvelope(`/api/monitor/${encodeURIComponent(instance)}/metric/${encodeURIComponent(metricPath)}`, {
      query,
      signal,
    });
  }

  getAlertRule(id: number, signal?: AbortSignal): Promise<HertzBeatResult<unknown>> {
    return this.requestEnvelope(`/api/alert/define/${id}`, { signal });
  }

  /**
   * Read an app template definition. Enforces strict identifier safety (no path traversal),
   * while leaving Tier 1 ALLOWED_HERTZBEAT_APPS allowlisting to callers so Tier 2 can reuse it.
   */
  getAppDefine(app: string, signal?: AbortSignal): Promise<HertzBeatResult<unknown>> {
    if (!isSafeHertzBeatAppName(app)) {
      return Promise.resolve({ kind: 'upstream_unavailable', reason: 'INVALID_APP_NAME' });
    }
    return this.requestEnvelope(`/api/apps/${encodeURIComponent(app)}/define`, {
      signal,
      headers: { 'accept-language': 'zh-CN' },
      maxResponseBytes: APP_DEFINE_MAX_BYTES,
    });
  }

  listAlerts(query: Record<string, string>, signal?: AbortSignal): Promise<HertzBeatResult<unknown>> {
    return this.requestEnvelope('/api/alerts', { query, signal });
  }

  listAlertGroups(query: Record<string, string>, signal?: AbortSignal): Promise<HertzBeatResult<unknown>> {
    return this.requestEnvelope('/api/alerts/group', { query, signal });
  }
}
