import { createHertzBeatPinnedFetch, findHertzBeatOriginPolicyError, type CreateHertzBeatPinnedFetchOptions, type HertzBeatPinnedFetchHandle } from './pinned-fetch.js';
import { cancelResponseBody, maxHertzBeatResponseBytes, object, readBoundedText } from './transport.js';

export type HertzBeatClientAuth = { mode: 'password'; username: string; password: string } | { mode: 'token'; token: string };
export interface HertzBeatClientOptions {
  origin: string; auth: HertzBeatClientAuth; request?: typeof fetch;
  pinnedFetchOptions?: Omit<CreateHertzBeatPinnedFetchOptions, 'origin'>; now?: () => number; timeoutMs?: number;
}
export type HertzBeatResult<T> = { kind: 'found'; data: T } | { kind: 'not_found' } | { kind: 'auth_failed' } | { kind: 'upstream_unavailable'; reason: string };
export interface HertzBeatSsoSession { token: string; refreshToken?: string; user: { name: string; avatar: string; email: string; role: unknown }; }
export interface HertzBeatSummaryEntry { app: string; category?: string; size?: number; availableSize?: number; unAvailableSize?: number; unManageSize?: number; }
export interface HertzBeatMonitorPage { content: HertzBeatMonitorRecord[]; totalElements: number; totalPages: number; number: number; size: number; last: boolean; }
export interface HertzBeatMonitorRecord {
  id: number; app: string; name: string; instance?: string; intervals?: number; scheduleType?: string; cronExpression?: string | null;
  status?: number; type?: number; scrape?: string | null; jobId?: number | null; description?: string | null;
  labels?: Record<string, string> | null; annotations?: Record<string, string> | null; gmtCreate?: string | null; gmtUpdate?: string | null; [key: string]: unknown;
}
export interface HertzBeatMonitorParam { id?: number; monitorId?: number; field: string; paramValue: string | null; type?: number; [key: string]: unknown; }
export interface HertzBeatMonitorDetail { monitor: HertzBeatMonitorRecord; params: HertzBeatMonitorParam[]; metrics?: unknown[]; collector?: string | null; detected?: boolean; [key: string]: unknown; }

const DEFAULT_TIMEOUT_MS = 8_500, DEFAULT_WRITE_TIMEOUT_MS = 25_000, TOKEN_REFRESH_LEAD_MS = 60_000, DEFAULT_TOKEN_TTL_MS = 10 * 60_000;
const MAX_LIST_PAGES = 100, DELETE_CHUNK_SIZE = 50, SSO_BRIDGE_MARKER = '<!-- slide-hb-sso -->', SSO_BRIDGE_CACHE_TTL_MS = 60_000, SSO_BRIDGE_MAX_BYTES = 65_536;
export const APP_DEFINE_MAX_BYTES = 2 * 1024 * 1024;
export const SAFE_HERTZBEAT_APP_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/u;
export const isSafeHertzBeatAppName = (app: unknown): app is string => typeof app === 'string' && SAFE_HERTZBEAT_APP_PATTERN.test(app) && !app.includes('..');

const combinedSignal = (timeoutMs: number, signal?: AbortSignal): AbortSignal => signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
const isPositiveSafeId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

function decodeJwtExpiryMs(jwt: string): number | null {
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  try {
    const exp = (JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown }).exp;
    return typeof exp === 'number' && Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
  } catch { return null; }
}

function hasOwnerLabel(labels: unknown, ownerKey: string): boolean {
  if (!labels) return false;
  if (Array.isArray(labels)) {
    return labels.some((e) => e && typeof e === 'object' && (((e as { name?: unknown; key?: unknown }).name === 'slide_owner' || (e as { key?: unknown }).key === 'slide_owner') && (e as { value?: unknown }).value === ownerKey));
  }
  return typeof labels === 'object' && (labels as Record<string, unknown>).slide_owner === ownerKey;
}

/** Direct in-process HertzBeat REST client (never logs params/credentials; cancels non-OK bodies; single-flight JWT refresh). */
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
    this.origin = options.origin; this.auth = options.auth; this.customRequest = options.request;
    this.pinnedFetchOptions = options.pinnedFetchOptions; this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS; this.writeTimeoutMs = options.timeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
  }

  private getRequest(): typeof fetch {
    if (this.customRequest) return this.customRequest;
    if (!this.ownedPinnedFetch) this.ownedPinnedFetch = createHertzBeatPinnedFetch({ origin: this.origin, ...this.pinnedFetchOptions });
    return this.ownedPinnedFetch.fetch;
  }

  get authMode(): 'password' | 'token' { return this.auth.mode; }
  clearToken(): void { this.cachedToken = null; this.cachedExpiresAt = 0; }

  async close(): Promise<void> {
    this.clearToken();
    const owned = this.ownedPinnedFetch;
    this.ownedPinnedFetch = null;
    if (owned) await owned.close().catch(() => undefined);
  }

  async hasSsoBridge(signal?: AbortSignal): Promise<boolean> {
    if (this.ssoBridgeVerifiedUntil > this.now()) return true;
    try {
      const res = await this.getRequest()(new URL('/slide-sso.html', this.origin), { method: 'GET', redirect: 'error', signal: combinedSignal(this.timeoutMs, signal), headers: { accept: 'text/html' } });
      const mediaType = (res.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
      if (!res.ok || mediaType !== 'text/html') { await cancelResponseBody(res); return false; }
      const text = await readBoundedText(res, SSO_BRIDGE_MAX_BYTES);
      if (text?.includes(SSO_BRIDGE_MARKER)) { this.ssoBridgeVerifiedUntil = this.now() + SSO_BRIDGE_CACHE_TTL_MS; return true; }
      return false;
    } catch { return false; }
  }

  async createSsoSession(signal?: AbortSignal): Promise<HertzBeatResult<HertzBeatSsoSession>> {
    if (this.auth.mode !== 'password') return { kind: 'not_found' };
    try {
      const res = await this.getRequest()(new URL('/api/account/auth/form', this.origin), {
        method: 'POST', redirect: 'error', signal: combinedSignal(this.timeoutMs, signal),
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ type: 0, identifier: this.auth.username, credential: this.auth.password }),
      });
      if (res.status === 401 || res.status === 403) { await cancelResponseBody(res); return { kind: 'auth_failed' }; }
      if (!res.ok) { await cancelResponseBody(res); return { kind: 'upstream_unavailable', reason: `HTTP_${res.status}` }; }
      const text = await readBoundedText(res);
      if (text === null) return { kind: 'upstream_unavailable', reason: 'BODY_UNREADABLE' };
      const envelope = object(JSON.parse(text));
      const data = envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data) ? envelope.data as Record<string, unknown> : undefined;
      if (envelope.code !== 0 || typeof data?.token !== 'string' || !data.token) {
        return typeof envelope.code === 'number' && envelope.code !== 0 ? { kind: 'auth_failed' } : { kind: 'upstream_unavailable', reason: 'LOGIN_PAYLOAD_INVALID' };
      }
      return {
        kind: 'found',
        data: {
          token: data.token,
          ...(typeof data.refreshToken === 'string' && data.refreshToken ? { refreshToken: data.refreshToken } : {}),
          user: { name: this.auth.username, avatar: './assets/img/avatar.svg', email: 'administrator', role: data.role ?? null },
        },
      };
    } catch (error) {
      return { kind: 'upstream_unavailable', reason: findHertzBeatOriginPolicyError(error)?.code ?? 'LOGIN_REQUEST_FAILED' };
    }
  }

  private async login(signal?: AbortSignal): Promise<HertzBeatResult<string>> {
    if (this.auth.mode === 'token') return { kind: 'found', data: this.auth.token };
    const session = await this.createSsoSession(signal);
    if (session.kind !== 'found') return session;
    const expMs = decodeJwtExpiryMs(session.data.token);
    this.cachedToken = session.data.token;
    this.cachedExpiresAt = expMs !== null ? Math.max(this.now() + 1_000, expMs - TOKEN_REFRESH_LEAD_MS) : this.now() + DEFAULT_TOKEN_TTL_MS;
    return { kind: 'found', data: session.data.token };
  }

  private async refreshIfMatches(usedToken: string | null): Promise<HertzBeatResult<string>> {
    if (this.auth.mode === 'token') return { kind: 'found', data: this.auth.token };
    if (this.cachedToken && this.cachedToken !== usedToken && this.cachedExpiresAt > this.now()) return { kind: 'found', data: this.cachedToken };
    if (!this.refreshPromise) {
      const pending = this.login().finally(() => { if (this.refreshPromise === pending) this.refreshPromise = null; });
      this.refreshPromise = pending;
    }
    return this.refreshPromise;
  }

  private getToken(): Promise<HertzBeatResult<string>> {
    if (this.auth.mode === 'token') return Promise.resolve({ kind: 'found', data: this.auth.token });
    if (this.cachedToken && this.cachedExpiresAt > this.now()) return Promise.resolve({ kind: 'found', data: this.cachedToken });
    return this.refreshIfMatches(this.cachedToken);
  }

  async requestEnvelope<T = unknown>(path: string, options: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; query?: Record<string, string>; body?: unknown;
    signal?: AbortSignal; timeoutMs?: number; headers?: Record<string, string>; maxResponseBytes?: number;
  } = {}): Promise<HertzBeatResult<T>> {
    const method = options.method ?? 'GET', url = new URL(path, this.origin);
    if (options.query) url.search = new URLSearchParams(options.query).toString();
    const timeout = options.timeoutMs ?? this.timeoutMs;
    for (let attempt = 0; attempt < 2; attempt++) {
      const tokenRes = await this.getToken();
      if (tokenRes.kind !== 'found') return tokenRes;
      try {
        const headers: Record<string, string> = {};
        if (options.headers) {
          for (const [k, v] of Object.entries(options.headers)) {
            const lower = k.toLowerCase();
            if (lower !== 'authorization' && lower !== 'accept' && lower !== 'content-type') headers[lower] = v;
          }
        }
        headers.authorization = `Bearer ${tokenRes.data}`;
        headers.accept = 'application/json';
        const init: RequestInit = { method, redirect: 'error', signal: combinedSignal(timeout, options.signal), headers };
        if (options.body !== undefined) { headers['content-type'] = 'application/json'; init.body = JSON.stringify(options.body); }
        const res = await this.getRequest()(url, init);
        if (res.status === 401) {
          await cancelResponseBody(res);
          if (attempt === 0 && this.auth.mode === 'password') { const refreshed = await this.refreshIfMatches(tokenRes.data); if (refreshed.kind !== 'found') return refreshed; continue; }
          return { kind: 'auth_failed' };
        }
        if (res.status === 403) { await cancelResponseBody(res); return { kind: 'auth_failed' }; }
        if (res.status === 404) { await cancelResponseBody(res); return { kind: 'not_found' }; }
        if (!res.ok) { await cancelResponseBody(res); return { kind: 'upstream_unavailable', reason: `HTTP_${res.status}` }; }
        const text = await readBoundedText(res, options.maxResponseBytes ?? maxHertzBeatResponseBytes);
        if (text === null) return { kind: 'upstream_unavailable', reason: 'BODY_UNREADABLE' };
        const parsed = object(JSON.parse(text));
        if (parsed.code === 3) return { kind: 'not_found' };
        if (parsed.code !== 0) return { kind: 'upstream_unavailable', reason: `UPSTREAM_CODE_${typeof parsed.code === 'number' && Number.isFinite(parsed.code) ? parsed.code : 'INVALID'}` };
        return { kind: 'found', data: parsed.data as T };
      } catch (error) {
        return { kind: 'upstream_unavailable', reason: findHertzBeatOriginPolicyError(error)?.code ?? 'REQUEST_FAILED' };
      }
    }
    return { kind: 'auth_failed' };
  }

  async summary(signal?: AbortSignal): Promise<HertzBeatResult<{ apps: HertzBeatSummaryEntry[] }>> {
    const res = await this.requestEnvelope<{ apps?: unknown }>('/api/summary', { signal });
    if (res.kind !== 'found') return res;
    const rawApps = res.data && typeof res.data === 'object' && !Array.isArray(res.data) ? res.data.apps : undefined;
    const apps = Array.isArray(rawApps) ? rawApps as HertzBeatSummaryEntry[] : rawApps === null ? [] : null;
    return apps ? { kind: 'found', data: { apps } } : { kind: 'upstream_unavailable', reason: 'SUMMARY_INVALID' };
  }

  async warehouseStatus(signal?: AbortSignal): Promise<HertzBeatResult<{ available: boolean }>> {
    const res = await this.requestEnvelope<{ available?: unknown }>('/api/warehouse/storage/status', { signal, timeoutMs: Math.min(3_000, this.timeoutMs) });
    if (res.kind !== 'found') return res;
    return res.data && typeof res.data === 'object' && typeof res.data.available === 'boolean' ? { kind: 'found', data: { available: res.data.available } } : { kind: 'upstream_unavailable', reason: 'WAREHOUSE_INVALID' };
  }

  async getMonitor(id: number, signal?: AbortSignal): Promise<HertzBeatResult<HertzBeatMonitorDetail>> {
    const res = await this.requestEnvelope<unknown>(`/api/monitor/${id}`, { signal });
    if (res.kind !== 'found') return res;
    if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) return { kind: 'not_found' };
    const detail = res.data as HertzBeatMonitorDetail;
    return !detail.monitor || typeof detail.monitor !== 'object' ? { kind: 'not_found' } : { kind: 'found', data: { ...detail, params: Array.isArray(detail.params) ? detail.params : [] } };
  }

  async listMonitorsPage(options: { app?: string; status?: number; pageIndex?: number; pageSize?: number } = {}, signal?: AbortSignal): Promise<HertzBeatResult<HertzBeatMonitorPage>> {
    const pageIndex = typeof options.pageIndex === 'number' && Number.isInteger(options.pageIndex) && options.pageIndex >= 0 ? options.pageIndex : 0;
    const pageSize = typeof options.pageSize === 'number' && Number.isInteger(options.pageSize) && options.pageSize >= 1 ? Math.min(100, options.pageSize) : 20;
    const query: Record<string, string> = {
      pageIndex: String(pageIndex), pageSize: String(pageSize), sort: 'id', order: 'desc',
      ...(options.app !== undefined ? { app: options.app } : {}),
      ...(options.status !== undefined && Number.isInteger(options.status) ? { status: String(options.status) } : {}),
    };
    const res = await this.requestEnvelope<unknown>('/api/monitors', { query, signal });
    if (res.kind !== 'found') return res;
    const hasBadEntry = (arr: unknown[]) => arr.some((e) => !e || typeof e !== 'object' || Array.isArray(e));
    if (Array.isArray(res.data)) {
      if (hasBadEntry(res.data)) return { kind: 'upstream_unavailable', reason: 'MONITORS_PAGE_INVALID' };
      const content = res.data as HertzBeatMonitorRecord[];
      return { kind: 'found', data: { content, totalElements: content.length, totalPages: content.length > 0 ? 1 : 0, number: pageIndex, size: pageSize, last: true } };
    }
    const page = res.data && typeof res.data === 'object' ? res.data as Record<string, unknown> : null;
    if (!page || !Array.isArray(page.content) || hasBadEntry(page.content)) return { kind: 'upstream_unavailable', reason: 'MONITORS_PAGE_INVALID' };
    const content = page.content as HertzBeatMonitorRecord[];
    const totalElements = typeof page.totalElements === 'number' && Number.isSafeInteger(page.totalElements) && page.totalElements >= 0 ? page.totalElements : content.length;
    const size = typeof page.size === 'number' && Number.isInteger(page.size) && page.size > 0 ? page.size : pageSize;
    const number = typeof page.number === 'number' && Number.isInteger(page.number) && page.number >= 0 ? page.number : pageIndex;
    const totalPages = typeof page.totalPages === 'number' && Number.isInteger(page.totalPages) && page.totalPages >= 0 ? page.totalPages : (totalElements === 0 ? 0 : Math.ceil(totalElements / size));
    const last = typeof page.last === 'boolean' ? page.last : (totalPages > 0 ? number + 1 >= totalPages : content.length < size);
    return { kind: 'found', data: { content, totalElements, totalPages, number, size, last } };
  }

  async listMonitorsByApp(app: string, signal?: AbortSignal): Promise<HertzBeatResult<HertzBeatMonitorRecord[]>> {
    const items: HertzBeatMonitorRecord[] = [];
    for (let pageIndex = 0; pageIndex < MAX_LIST_PAGES; pageIndex++) {
      const res = await this.requestEnvelope<unknown>('/api/monitors', { query: { app, pageIndex: String(pageIndex), pageSize: '100' }, signal });
      if (res.kind !== 'found') return res;
      if (Array.isArray(res.data)) return { kind: 'found', data: res.data as HertzBeatMonitorRecord[] };
      const page = res.data && typeof res.data === 'object' ? res.data as Record<string, unknown> : null;
      if (!page || !Array.isArray(page.content)) return { kind: 'upstream_unavailable', reason: 'MONITORS_PAGE_INVALID' };
      for (const entry of page.content) if (entry && typeof entry === 'object') items.push(entry as HertzBeatMonitorRecord);
      if (page.last === true || page.content.length < 100) break;
    }
    return { kind: 'found', data: items };
  }

  async findMonitorByOwnerKey(app: string, ownerKey: string, _expectedName?: string, signal?: AbortSignal): Promise<HertzBeatResult<HertzBeatMonitorRecord | null>> {
    const listed = await this.listMonitorsByApp(app, signal);
    if (listed.kind !== 'found') return listed;
    const matches = listed.data.filter((item) => hasOwnerLabel(item.labels, ownerKey));
    if (!matches.length) return { kind: 'found', data: null };
    return matches.length > 1 || !isPositiveSafeId(matches[0].id) ? { kind: 'upstream_unavailable', reason: 'OWNER_LOOKUP_AMBIGUOUS' } : { kind: 'found', data: matches[0] };
  }

  async detectMonitor(payload: unknown, signal?: AbortSignal): Promise<HertzBeatResult<true>> {
    const res = await this.requestEnvelope('/api/monitor/detect', { method: 'POST', body: payload, signal });
    return res.kind === 'found' ? { kind: 'found', data: true } : res;
  }

  async createMonitor(app: string, payload: unknown, ownerKey: string, expectedName?: string, signal?: AbortSignal): Promise<HertzBeatResult<number>> {
    const res = await this.requestEnvelope<unknown>('/api/monitor', { method: 'POST', body: payload, signal, timeoutMs: this.writeTimeoutMs });
    if (res.kind !== 'found') return res;
    if (isPositiveSafeId(res.data)) return { kind: 'found', data: res.data };
    if (res.data && typeof res.data === 'object' && isPositiveSafeId((res.data as { id?: unknown }).id)) return { kind: 'found', data: Number((res.data as { id: number }).id) };
    const found = await this.findMonitorByOwnerKey(app, ownerKey, expectedName, signal);
    if (found.kind !== 'found') return found;
    return found.data ? { kind: 'found', data: found.data.id } : { kind: 'upstream_unavailable', reason: 'CREATED_MONITOR_NOT_FOUND' };
  }

  async updateMonitor(payload: unknown, signal?: AbortSignal): Promise<HertzBeatResult<true>> {
    const res = await this.requestEnvelope('/api/monitor', { method: 'PUT', body: payload, signal, timeoutMs: this.writeTimeoutMs });
    return res.kind === 'found' ? { kind: 'found', data: true } : res;
  }

  /** HertzBeat v2.0-SNAPSHOT ignores JSON body on DELETE /api/monitors; must pass query param `ids=id1,id2`. */
  async deleteMonitors(ids: readonly number[], signal?: AbortSignal): Promise<HertzBeatResult<true>> {
    const unique = [...new Set(ids)].filter(isPositiveSafeId);
    for (let i = 0; i < unique.length; i += DELETE_CHUNK_SIZE) {
      const res = await this.requestEnvelope('/api/monitors', { method: 'DELETE', query: { ids: unique.slice(i, i + DELETE_CHUNK_SIZE).join(',') }, signal });
      if (res.kind !== 'found' && res.kind !== 'not_found') return res;
    }
    return { kind: 'found', data: true };
  }

  getLatestMetrics(id: number, group: string, signal?: AbortSignal): Promise<HertzBeatResult<unknown>> {
    return this.requestEnvelope(`/api/monitor/${id}/metrics/${encodeURIComponent(group)}`, { signal });
  }
  getHistoryMetrics(instance: string, metricPath: string, query: Record<string, string>, signal?: AbortSignal): Promise<HertzBeatResult<unknown>> {
    return this.requestEnvelope(`/api/monitor/${encodeURIComponent(instance)}/metric/${encodeURIComponent(metricPath)}`, { query, signal });
  }
  getAlertRule(id: number, signal?: AbortSignal): Promise<HertzBeatResult<unknown>> {
    return this.requestEnvelope(`/api/alert/define/${id}`, { signal });
  }
  getAppDefine(app: string, signal?: AbortSignal): Promise<HertzBeatResult<unknown>> {
    if (!isSafeHertzBeatAppName(app)) return Promise.resolve({ kind: 'upstream_unavailable', reason: 'INVALID_APP_NAME' });
    return this.requestEnvelope(`/api/apps/${encodeURIComponent(app)}/define`, { signal, headers: { 'accept-language': 'zh-CN' }, maxResponseBytes: APP_DEFINE_MAX_BYTES });
  }
  async getAppDefineYml(app: string, signal?: AbortSignal): Promise<HertzBeatResult<string>> {
    if (!isSafeHertzBeatAppName(app)) return { kind: 'upstream_unavailable', reason: 'INVALID_APP_NAME' };
    const res = await this.requestEnvelope<unknown>(`/api/apps/${encodeURIComponent(app)}/define/yml`, { signal, headers: { 'accept-language': 'zh-CN' }, maxResponseBytes: APP_DEFINE_MAX_BYTES });
    if (res.kind !== 'found') return res;
    if (typeof res.data !== 'string' || !res.data.trim()) return { kind: 'upstream_unavailable', reason: 'APP_DEFINE_YML_INVALID' };
    return { kind: 'found', data: res.data };
  }
  async applyAppDefineYml(defineYaml: string, signal?: AbortSignal): Promise<HertzBeatResult<true>> {
    if (typeof defineYaml !== 'string' || !defineYaml.trim() || Buffer.byteLength(defineYaml, 'utf8') > APP_DEFINE_MAX_BYTES) {
      return { kind: 'upstream_unavailable', reason: 'APP_DEFINE_YML_INVALID' };
    }
    const res = await this.requestEnvelope<unknown>('/api/apps/define/yml', { method: 'PUT', body: { define: defineYaml }, signal, timeoutMs: this.writeTimeoutMs });
    return res.kind !== 'found' ? res : { kind: 'found', data: true };
  }
  listAlerts(query: Record<string, string>, signal?: AbortSignal): Promise<HertzBeatResult<unknown>> {
    return this.requestEnvelope('/api/alerts', { query, signal });
  }
  listAlertGroups(query: Record<string, string>, signal?: AbortSignal): Promise<HertzBeatResult<unknown>> {
    return this.requestEnvelope('/api/alerts/group', { query, signal });
  }
}
