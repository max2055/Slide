import { reportServiceUnavailable } from './service-recovery.js';

const BASE_URL = '/api';
export const SESSION_EXPIRED_EVENT = 'slide-session-expired';
export const ACCESS_TOKEN_REFRESHED_EVENT = 'slide-access-token-refreshed';

let sessionExpiryInProgress = false;
export const isSessionExpiryInProgress = (): boolean => sessionExpiryInProgress;

const REFRESH_UNCERTAIN_KEY = 'slide-refresh-uncertain';
const REFRESH_LOCK_NAME = 'slide-auth-token-refresh';
const LOGIN_SESSION_STORAGE_KEY = 'slide_login_session_id';
const LOGIN_SESSION_TOKEN_FP_KEY = 'slide_login_token_fp';
const LOGIN_SESSION_CLOCK_GUARD_FP_KEY = 'slide_login_clock_guard_fp';
const SENSITIVE_STORAGE_KEYS = [
  'token', 'refreshToken', 'permissions', 'user', 'event_rca_result', 'sql-console-tabs',
  REFRESH_UNCERTAIN_KEY, LOGIN_SESSION_STORAGE_KEY, LOGIN_SESSION_TOKEN_FP_KEY, LOGIN_SESSION_CLOCK_GUARD_FP_KEY,
] as const;

function tokenFingerprint(token: string): string {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < token.length; i++) {
    const c = token.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16)}:${h2.toString(16)}:${token.length}`;
}

function parseJwtExpSeconds(token: string | null): number | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
    const decoded = typeof atob === 'function' ? atob(padded) : Buffer.from(padded, 'base64').toString('utf8');
    const payload = JSON.parse(decoded) as { exp?: unknown };
    return typeof payload?.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp : null;
  } catch {
    return null;
  }
}

function isJwtExpired(token: string | null, skewSeconds = 5): boolean {
  const exp = parseJwtExpSeconds(token);
  return exp !== null && Date.now() >= (exp - skewSeconds) * 1000;
}

function isRefreshUncertainFor(refreshToken: string | null): boolean {
  if (!refreshToken) return false;
  const marker = localStorage.getItem(REFRESH_UNCERTAIN_KEY);
  return marker === tokenFingerprint(refreshToken) || marker === 'true';
}

const markRefreshUncertainFor = (refreshToken: string) => localStorage.setItem(REFRESH_UNCERTAIN_KEY, tokenFingerprint(refreshToken));
const clearRefreshUncertain = () => { localStorage.removeItem(REFRESH_UNCERTAIN_KEY); sessionStorage.removeItem(REFRESH_UNCERTAIN_KEY); };

function withCrossTabRefreshLock<T>(work: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: { request<R>(name: string, cb: () => Promise<R>): Promise<R> } } }).navigator?.locks;
  return locks && typeof locks.request === 'function' ? locks.request(REFRESH_LOCK_NAME, work) : work();
}

export function notifySessionExpired(): void {
  if (sessionExpiryInProgress) return;
  sessionExpiryInProgress = true;
  for (const key of SENSITIVE_STORAGE_KEYS) localStorage.removeItem(key);
  sessionStorage.removeItem(REFRESH_UNCERTAIN_KEY);
  window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT));
}

interface RequestConfig extends RequestInit { params?: Record<string, string | number | boolean | undefined>; }
type AuthFetchOptions = RequestInit & { refreshAccess?: boolean };
interface ApiResponse<T> { code: number; data: T; message?: string; }
type SessionOrigin = { loginSessionId: string | null; generation: number };

const createLoginSessionId = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID() : `sess_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;

class ApiClient {
  private sessionGeneration = 0;
  private sessionToken: string | null | undefined;
  private loginSessionId: string | null | undefined;
  private refreshPromise: Promise<string | null> | null = null;

  constructor(private baseURL: string = BASE_URL) {}

  getLoginSessionId(): string | null { return localStorage.getItem(LOGIN_SESSION_STORAGE_KEY); }
  getToken(): string | null { return localStorage.getItem('token'); }
  getRefreshToken(): string | null { return localStorage.getItem('refreshToken'); }

  getSessionContext(): number {
    const loginId = this.getLoginSessionId();
    if (loginId !== this.loginSessionId) { this.loginSessionId = loginId; this.sessionGeneration++; }
    const token = this.getToken(), knownRotationFp = localStorage.getItem(LOGIN_SESSION_TOKEN_FP_KEY);
    const matchesPeerRotation = Boolean(loginId !== null && token !== null && knownRotationFp !== null && knownRotationFp === tokenFingerprint(token));
    if (token !== this.sessionToken) {
      this.sessionToken = token;
      if (!matchesPeerRotation) this.sessionGeneration++;
    }
    return this.sessionGeneration;
  }

  private captureOrigin(): SessionOrigin {
    return { loginSessionId: this.getLoginSessionId(), generation: this.getSessionContext() };
  }

  private isSameLoginSession(origin: SessionOrigin): boolean {
    if (this.sessionGeneration !== origin.generation) return false;
    const currentLoginId = this.getLoginSessionId();
    return origin.loginSessionId !== null ? currentLoginId === origin.loginSessionId : currentLoginId === null;
  }

  setToken(token: string | null) {
    this.sessionGeneration++;
    this.refreshPromise = null;
    localStorage.removeItem(LOGIN_SESSION_CLOCK_GUARD_FP_KEY);
    if (token) {
      const id = createLoginSessionId();
      this.loginSessionId = id;
      localStorage.setItem(LOGIN_SESSION_STORAGE_KEY, id);
    } else {
      this.loginSessionId = null;
      localStorage.removeItem(LOGIN_SESSION_STORAGE_KEY);
    }
    this.storeToken(token);
  }

  private shouldProactivelyRefresh(token: string | null): boolean {
    if (!token || !isJwtExpired(token)) return false;
    return localStorage.getItem(LOGIN_SESSION_CLOCK_GUARD_FP_KEY) !== tokenFingerprint(token);
  }

  private recordFreshTokenClockGuard(token: string | null): void {
    if (token && isJwtExpired(token)) localStorage.setItem(LOGIN_SESSION_CLOCK_GUARD_FP_KEY, tokenFingerprint(token));
    else localStorage.removeItem(LOGIN_SESSION_CLOCK_GUARD_FP_KEY);
  }

  private storeToken(token: string | null) {
    this.sessionToken = token || null;
    if (token) {
      sessionExpiryInProgress = false;
      localStorage.setItem('token', token);
      localStorage.setItem(LOGIN_SESSION_TOKEN_FP_KEY, tokenFingerprint(token));
    } else {
      localStorage.removeItem(LOGIN_SESSION_CLOCK_GUARD_FP_KEY);
      localStorage.removeItem('token');
      localStorage.removeItem(LOGIN_SESSION_TOKEN_FP_KEY);
    }
  }

  setRefreshToken(token: string | null) {
    clearRefreshUncertain();
    if (token) localStorage.setItem('refreshToken', token); else localStorage.removeItem('refreshToken');
  }

  async directLogin(username: string, password: string): Promise<string | null> {
    sessionExpiryInProgress = false;
    try {
      const data = await new Promise<any>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/auth/login');
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.onload = () => {
          if (xhr.status >= 500) { reject(new Error('server-error')); return; }
          try { resolve(JSON.parse(xhr.responseText)); } catch { reject(new Error('parse error')); }
        };
        xhr.onerror = () => reject(new Error('network error'));
        xhr.send(JSON.stringify({ username, password }));
      });
      if (data.token) {
        this.setToken(data.token);
        this.recordFreshTokenClockGuard(data.token);
        if (data.refreshToken) this.setRefreshToken(data.refreshToken);
        return data.token;
      }
      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'network error' || msg === 'server-error' || msg === 'parse error') throw err;
      return null;
    }
  }

  private buildURL(endpoint: string, params?: Record<string, string | number | boolean | undefined>): string {
    const path = endpoint.startsWith('/') ? endpoint.slice(1) : endpoint;
    let base = this.baseURL.startsWith('http') ? this.baseURL : window.location.origin + this.baseURL;
    if (!base.endsWith('/')) base += '/';
    const url = new URL(path, base);
    if (params) {
      for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.append(k, String(v));
    }
    return url.toString();
  }

  private async parseResponse<T>(response: Response): Promise<T> {
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    const result: ApiResponse<T> | T = await response.json();
    if (typeof result === 'object' && result !== null && 'code' in result && typeof (result as ApiResponse<T>).code === 'number') {
      const env = result as ApiResponse<T>;
      if (env.code !== 200 && env.code !== 0) throw new Error(env.message || 'Request failed');
      return env.data;
    }
    return result as T;
  }

  private async attemptTokenRefresh(expectedCurrentToken?: string | null, origin?: SessionOrigin): Promise<string | null> {
    const pinned = origin ?? this.captureOrigin();
    if (!this.isSameLoginSession(pinned)) return null;
    return withCrossTabRefreshLock(async () => {
      if (!this.isSameLoginSession(pinned)) return null;
      const latestAccessToken = this.getToken();
      if (expectedCurrentToken !== undefined && latestAccessToken && latestAccessToken !== expectedCurrentToken) {
        this.sessionToken = latestAccessToken;
        return latestAccessToken;
      }
      const refreshToken = this.getRefreshToken();
      if (!refreshToken || isRefreshUncertainFor(refreshToken)) return null;
      try {
        const path = this.baseURL.startsWith('http') ? `${this.baseURL}/auth/refresh` : '/api/auth/refresh';
        const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken }) });
        if (!this.isSameLoginSession(pinned)) return null;
        if (!response.ok) {
          if (response.status === 401 || response.status === 403) notifySessionExpired();
          else { markRefreshUncertainFor(refreshToken); reportServiceUnavailable(); }
          return null;
        }
        const data = await response.json();
        if (!this.isSameLoginSession(pinned)) return null;
        this.storeToken(data.token);
        this.recordFreshTokenClockGuard(data.token);
        this.setRefreshToken(data.refreshToken);
        window.dispatchEvent(new Event(ACCESS_TOKEN_REFRESHED_EVENT));
        return data.token;
      } catch {
        if (!this.isSameLoginSession(pinned)) return null;
        markRefreshUncertainFor(refreshToken);
        reportServiceUnavailable();
        return null;
      }
    });
  }

  private startRefresh(expectedCurrentToken: string | null, origin: SessionOrigin): Promise<string | null> {
    if (!this.refreshPromise) {
      const pending = this.attemptTokenRefresh(expectedCurrentToken, origin).finally(() => {
        if (this.refreshPromise === pending) this.refreshPromise = null;
      });
      this.refreshPromise = pending;
    }
    return this.refreshPromise;
  }

  async refreshAccessToken(expectedCurrentToken?: string | null): Promise<string | null> {
    const origin = this.captureOrigin(), currentToken = this.getToken();
    if (expectedCurrentToken !== undefined && currentToken && currentToken !== expectedCurrentToken) return currentToken;
    const refreshToken = this.getRefreshToken();
    if (!refreshToken || isRefreshUncertainFor(refreshToken)) return null;
    return this.startRefresh(expectedCurrentToken ?? currentToken, origin);
  }

  async fetchResponseWithAuth(url: string, { refreshAccess = true, ...options }: AuthFetchOptions = {}): Promise<Response> {
    const executeFetch = (token: string | null) => {
      const headers = new Headers(options.headers || {}), method = (options.method || 'GET').toUpperCase();
      if (!headers.has('Content-Type') && ['POST', 'PUT', 'PATCH'].includes(method) && options.body != null) headers.set('Content-Type', 'application/json');
      if (token) headers.set('Authorization', `Bearer ${token}`);
      return fetch(url, { ...options, headers, method });
    };
    const origin = this.captureOrigin();
    let requestToken = this.getToken();
    const hadAccessToken = Boolean(requestToken), hadRefreshToken = Boolean(this.getRefreshToken());
    let proactivelyRefreshed = false;

    if (refreshAccess && !options.signal?.aborted && hadRefreshToken && this.shouldProactivelyRefresh(requestToken)) {
      if (isRefreshUncertainFor(this.getRefreshToken())) return this.uncertainRefreshResponse();
      const newToken = await this.startRefresh(requestToken, origin);
      if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      if (!this.isSameLoginSession(origin)) {
        return new Response(JSON.stringify({ error: '无效的认证令牌' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      }
      if (newToken) {
        requestToken = newToken;
        proactivelyRefreshed = true;
      } else if (isRefreshUncertainFor(this.getRefreshToken())) {
        return this.uncertainRefreshResponse();
      } else {
        return new Response(JSON.stringify({ error: '无效的认证令牌' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
      }
    }

    let response: Response;
    try { response = await executeFetch(requestToken); }
    catch (error) { if (!options.signal?.aborted) reportServiceUnavailable(); throw error; }
    if (options.signal?.aborted) return response;
    if (response.status >= 500) reportServiceUnavailable();

    if (response.status === 401 && refreshAccess) {
      if (!this.isSameLoginSession(origin)) return response;
      if (proactivelyRefreshed) {
        notifySessionExpired();
        return response;
      }
      if (isRefreshUncertainFor(this.getRefreshToken())) return this.uncertainRefreshResponse();
      const newToken = await this.startRefresh(requestToken, origin);
      if (!this.isSameLoginSession(origin)) return response;
      if (newToken) {
        response = await executeFetch(newToken);
        if (response.status === 401 && this.isSameLoginSession(origin)) notifySessionExpired();
      } else if (!hadRefreshToken && hadAccessToken) notifySessionExpired();
      else if (isRefreshUncertainFor(this.getRefreshToken())) return this.uncertainRefreshResponse();
    }
    return response;
  }

  private uncertainRefreshResponse(): Response {
    return new Response(JSON.stringify({ error: 'SESSION_REFRESH_UNCONFIRMED', message: '会话刷新结果未确认，请重新认证以继续；当前草稿已保留。' }),
      { status: 503, headers: { 'Content-Type': 'application/json' } });
  }

  private async fetchWithAuth<T>(url: string, options: RequestInit): Promise<T> {
    return this.parseResponse<T>(await this.fetchResponseWithAuth(url, options));
  }

  get<T>(endpoint: string, config?: RequestConfig): Promise<T> { return this.fetchWithAuth<T>(this.buildURL(endpoint, config?.params), { method: 'GET', ...config }); }
  post<T>(endpoint: string, data?: unknown, config?: RequestConfig): Promise<T> { return this.fetchWithAuth<T>(this.buildURL(endpoint), { method: 'POST', body: data ? JSON.stringify(data) : undefined, ...config }); }
  put<T>(endpoint: string, data?: unknown, config?: RequestConfig): Promise<T> { return this.fetchWithAuth<T>(this.buildURL(endpoint), { method: 'PUT', body: data ? JSON.stringify(data) : undefined, ...config }); }
  delete<T>(endpoint: string, config?: RequestConfig): Promise<T> { return this.fetchWithAuth<T>(this.buildURL(endpoint, config?.params), { method: 'DELETE', ...config }); }
  async fetchPermissions(): Promise<string[]> { try { return await this.get<string[]>('/auth/permissions'); } catch { return []; } }
}

export function authFetch(url: string, options: AuthFetchOptions = {}): Promise<Response> {
  return apiClient.fetchResponseWithAuth(url, options);
}

export const apiClient = new ApiClient();
if (typeof window !== 'undefined') (window as any).__apiClient = apiClient;
export default apiClient;
