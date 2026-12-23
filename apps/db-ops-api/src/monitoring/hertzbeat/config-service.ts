import { isIP } from 'node:net';
import { dbConnection, decryptData, encryptData } from '../../db-connection.js';
import {
  HertzBeatOriginPolicyError,
  createHertzBeatPinnedFetch,
  findHertzBeatOriginPolicyError,
  isDeniedMetadataHost,
  isLocalhostHost,
  parseHertzBeatOrigin,
  resolveAndValidateHertzBeatHost,
  unbracketHostname,
  type HertzBeatPinnedFetchHandle,
  type OriginDnsLookup,
} from './pinned-fetch.js';
import { readOrigin } from './transport.js';

export type { OriginDnsLookup } from './pinned-fetch.js';

export const HERTZBEAT_CONFIG_KEY = 'hertzbeat.integration';
export const DEFAULT_HERTZBEAT_SOURCE_ID = 'default';

const CONFIG_DESCRIPTION = 'HertzBeat 监控集成配置（地址、认证模式与加密凭据）';
const SOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u;
const ALLOWED_HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const MAX_ALLOWED_MONITOR_HOSTS = 32;
const TEST_REQUEST_TIMEOUT_MS = 8_500;
const MAX_TEST_RESPONSE_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 5_000;

const NUMERIC_OR_HEX_LABEL = /^(?:\d+|0x[0-9a-f]+)$/u;

// All 6 source_id tables from migrations 177-181 (hertzbeat_managed_monitors dropped in migration 190).
export const HISTORICAL_SOURCE_ID_TABLES = [
  'hertzbeat_alert_sync',
  'hertzbeat_alert_occurrences',
  'hertzbeat_alert_groups',
  'hertzbeat_alert_investigations',
  'hertzbeat_delivery_receipts',
  'hertzbeat_delivery_receipt_members',
] as const;

const ALLOWED_INPUT_KEYS = new Set([
  'enabled',
  'sourceId',
  'apiOrigin',
  'uiOrigin',
  'authMode',
  'username',
  'password',
  'token',
  'allowedMonitorHosts',
]);

export type HertzBeatAuthMode = 'password' | 'token';

export type HertzBeatConfigErrorCode =
  | 'HERTZBEAT_CONFIG_INVALID'
  | 'HERTZBEAT_ORIGIN_INVALID'
  | 'HERTZBEAT_ORIGIN_DENIED'
  | 'HERTZBEAT_ORIGIN_DNS_FAILED'
  | 'HERTZBEAT_UI_ORIGIN_INVALID'
  | 'HERTZBEAT_SOURCE_ID_INVALID'
  | 'HERTZBEAT_ALLOWED_HOSTS_INVALID'
  | 'HERTZBEAT_AUTH_INVALID'
  | 'CREDENTIAL_REENTRY_REQUIRED'
  | 'HERTZBEAT_ENCRYPTION_UNAVAILABLE'
  | 'HERTZBEAT_CONFIG_UNAVAILABLE';

export class HertzBeatConfigError extends Error {
  constructor(readonly code: HertzBeatConfigErrorCode, readonly status = 400) {
    super(code);
    this.name = 'HertzBeatConfigError';
  }
}

export interface StoredHertzBeatConfig {
  enabled: boolean;
  sourceId: string;
  apiOrigin: string;
  uiOrigin: string | null;
  authMode: HertzBeatAuthMode;
  username: string;
  passwordEncrypted: string | null;
  tokenEncrypted: string | null;
  allowedMonitorHosts: string[];
}

export interface PublicHertzBeatConfig {
  enabled: boolean;
  sourceId: string;
  apiOrigin: string;
  uiOrigin: string | null;
  authMode: HertzBeatAuthMode;
  username: string;
  hasPassword: boolean;
  hasToken: boolean;
  passwordUnusable: boolean;
  tokenUnusable: boolean;
  allowedMonitorHosts: string[];
  hasHistoricalEvents: boolean;
}

export interface HertzBeatConfigUpdateInput {
  enabled?: boolean;
  sourceId?: string;
  apiOrigin?: string;
  uiOrigin?: string | null;
  authMode?: HertzBeatAuthMode;
  username?: string;
  password?: string;
  token?: string;
  allowedMonitorHosts?: string[];
}

export interface HertzBeatTestResult {
  ok: boolean;
  totalMonitors?: number;
  appsCount?: number;
  warehouseAvailable?: boolean | null;
  latencyMs: number;
  errorCode?: 'HERTZBEAT_AUTH_FAILED' | 'HERTZBEAT_UPSTREAM_UNAVAILABLE';
}

export interface HertzBeatConfigExecutor {
  execute(sql: string, values?: unknown[]): Promise<[any, unknown?]>;
}

export interface AuthorizeOriginOptions {
  env?: NodeJS.ProcessEnv;
  lookup?: OriginDnsLookup;
  selfPorts?: readonly number[];
}

function isAllowedMonitorHost(host: string): boolean {
  if (!ALLOWED_HOST_PATTERN.test(host) || isIP(host) !== 0) return false;
  if (isLocalhostHost(host) || isDeniedMetadataHost(host)) return false;
  const lastLabel = host.slice(host.lastIndexOf('.') + 1);
  if (NUMERIC_OR_HEX_LABEL.test(lastLabel)) return false;
  try {
    const parsed = new URL(`http://${host}`);
    if (isIP(unbracketHostname(parsed.hostname)) !== 0) return false;
  } catch {
    return false;
  }
  return true;
}

/**
 * Validates a HertzBeat API origin for intranet deployment:
 * - bare http: or https: origin (no path, query, hash, userinfo, or whitespace)
 * - 5s-bounded DNS lookup with BlockList denying metadata, special CIDRs, and IPv4-mapped IPv6
 * - permits RFC1918 and loopback (except Slide's own API & Agent WS ports)
 * Connection-time DNS rebinding is mitigated by enforcing the exact same policy inside
 * `pinned-fetch.ts` via an `undici` Agent custom connector/lookup on every TCP/TLS dial.
 */
export async function authorizeHertzBeatOrigin(
  raw: unknown,
  options: AuthorizeOriginOptions = {},
): Promise<string> {
  try {
    const parsed = parseHertzBeatOrigin(raw);
    await resolveAndValidateHertzBeatHost(parsed.hostname, {
      port: parsed.port,
      env: options.env,
      selfPorts: options.selfPorts,
      lookup: options.lookup,
    });
    return parsed.origin;
  } catch (error) {
    if (error instanceof HertzBeatOriginPolicyError) {
      throw new HertzBeatConfigError(error.code);
    }
    throw error;
  }
}

export function normalizeHertzBeatUiOrigin(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new HertzBeatConfigError('HERTZBEAT_UI_ORIGIN_INVALID');
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/[\s@]/u.test(trimmed)) throw new HertzBeatConfigError('HERTZBEAT_UI_ORIGIN_INVALID');
  const origin = readOrigin(trimmed, false);
  if (!origin) throw new HertzBeatConfigError('HERTZBEAT_UI_ORIGIN_INVALID');
  const parsed = new URL(origin);
  if (parsed.username || parsed.password) throw new HertzBeatConfigError('HERTZBEAT_UI_ORIGIN_INVALID');
  return origin;
}

export function validateAllowedMonitorHosts(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HertzBeatConfigError('HERTZBEAT_ALLOWED_HOSTS_INVALID');
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new HertzBeatConfigError('HERTZBEAT_ALLOWED_HOSTS_INVALID');
    const host = item.trim().toLowerCase();
    if (!host) continue;
    if (!isAllowedMonitorHost(host)) {
      throw new HertzBeatConfigError('HERTZBEAT_ALLOWED_HOSTS_INVALID');
    }
    if (!seen.has(host)) {
      seen.add(host);
      result.push(host);
    }
  }
  if (result.length > MAX_ALLOWED_MONITOR_HOSTS) {
    throw new HertzBeatConfigError('HERTZBEAT_ALLOWED_HOSTS_INVALID');
  }
  return result;
}

function validateSourceId(raw: unknown): string {
  if (typeof raw !== 'string') throw new HertzBeatConfigError('HERTZBEAT_SOURCE_ID_INVALID');
  const trimmed = raw.trim();
  if (!trimmed || !SOURCE_ID_PATTERN.test(trimmed)) {
    throw new HertzBeatConfigError('HERTZBEAT_SOURCE_ID_INVALID');
  }
  return trimmed;
}

function validatePasswordInput(raw: unknown): string {
  if (raw === undefined) return '';
  if (typeof raw !== 'string') throw new HertzBeatConfigError('HERTZBEAT_AUTH_INVALID');
  if (raw.length > 512 || CONTROL_CHAR_PATTERN.test(raw)) {
    throw new HertzBeatConfigError('HERTZBEAT_AUTH_INVALID');
  }
  return raw;
}

function validateTokenInput(raw: unknown): string {
  if (raw === undefined) return '';
  if (typeof raw !== 'string') throw new HertzBeatConfigError('HERTZBEAT_AUTH_INVALID');
  const trimmed = raw.trim();
  if (trimmed.length > 8192 || /\s/u.test(trimmed) || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new HertzBeatConfigError('HERTZBEAT_AUTH_INVALID');
  }
  return trimmed;
}

function inspectSecret(ciphertext: string | null): { present: boolean; usable: boolean; value?: string } {
  if (typeof ciphertext !== 'string' || ciphertext.length === 0) {
    return { present: false, usable: false };
  }
  try {
    const value = decryptData(ciphertext);
    return value.length > 0 ? { present: true, usable: true, value } : { present: true, usable: false };
  } catch {
    return { present: true, usable: false };
  }
}

function encryptSecret(plaintext: string): string {
  try {
    return encryptData(plaintext);
  } catch {
    throw new HertzBeatConfigError('HERTZBEAT_ENCRYPTION_UNAVAILABLE', 503);
  }
}

function parseStored(raw: unknown): StoredHertzBeatConfig | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const authMode: HertzBeatAuthMode = obj.authMode === 'token' ? 'token' : 'password';
  const sourceId = typeof obj.sourceId === 'string' && SOURCE_ID_PATTERN.test(obj.sourceId)
    ? obj.sourceId
    : DEFAULT_HERTZBEAT_SOURCE_ID;
  const apiOrigin = typeof obj.apiOrigin === 'string' ? (readOrigin(obj.apiOrigin, false) ?? '') : '';
  const uiOrigin = typeof obj.uiOrigin === 'string' ? (readOrigin(obj.uiOrigin, false) ?? null) : null;
  const allowedMonitorHosts = Array.isArray(obj.allowedMonitorHosts)
    ? obj.allowedMonitorHosts
      .filter((v): v is string => typeof v === 'string' && isAllowedMonitorHost(v))
      .slice(0, MAX_ALLOWED_MONITOR_HOSTS)
    : [];
  return {
    enabled: obj.enabled === true,
    sourceId,
    apiOrigin,
    uiOrigin,
    authMode,
    username: typeof obj.username === 'string' ? obj.username : '',
    passwordEncrypted: typeof obj.passwordEncrypted === 'string' && obj.passwordEncrypted ? obj.passwordEncrypted : null,
    tokenEncrypted: typeof obj.tokenEncrypted === 'string' && obj.tokenEncrypted ? obj.tokenEncrypted : null,
    allowedMonitorHosts,
  };
}

function assertValidInputObject(body: unknown): asserts body is HertzBeatConfigUpdateInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HertzBeatConfigError('HERTZBEAT_CONFIG_INVALID');
  }
  for (const key of Object.keys(body as Record<string, unknown>)) {
    if (!ALLOWED_INPUT_KEYS.has(key)) throw new HertzBeatConfigError('HERTZBEAT_CONFIG_INVALID');
  }
}

async function readJsonBounded(response: Response): Promise<Record<string, unknown> | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        text += decoder.decode();
        break;
      }
      size += value.byteLength;
      if (size > MAX_TEST_RESPONSE_BYTES) return null;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function safeCancel(response: Response): Promise<void> {
  return response.body ? response.body.cancel().catch(() => undefined) : Promise.resolve();
}

export interface ResolvedStoredHertzBeatConfig {
  stored: StoredHertzBeatConfig | null;
  password?: string;
  token?: string;
}

export class HertzBeatConfigService {
  private cache: { value: StoredHertzBeatConfig | null; expiresAt: number } | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly executorProvider: () => HertzBeatConfigExecutor | null = () =>
      dbConnection.getPool() as HertzBeatConfigExecutor | null,
    private readonly envProvider: () => NodeJS.ProcessEnv = () => process.env,
    private readonly now: () => number = Date.now,
    private readonly originOptions: Omit<AuthorizeOriginOptions, 'env'> = {},
  ) {}

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  invalidate(): void {
    this.cache = null;
    for (const listener of this.listeners) {
      try { listener(); } catch { /* Listener errors stay isolated. */ }
    }
  }

  async loadStored(): Promise<StoredHertzBeatConfig | null> {
    if (this.cache && this.cache.expiresAt > this.now()) {
      return this.cache.value;
    }
    const executor = this.executorProvider();
    if (!executor) throw new HertzBeatConfigError('HERTZBEAT_CONFIG_UNAVAILABLE', 503);
    try {
      const [rows] = await executor.execute(
        'SELECT config_value FROM system_config WHERE config_key = ? LIMIT 1',
        [HERTZBEAT_CONFIG_KEY],
      );
      const row = Array.isArray(rows) ? rows[0] as { config_value?: unknown } | undefined : undefined;
      const value = row ? parseStored(row.config_value) : null;
      this.cache = { value, expiresAt: this.now() + CACHE_TTL_MS };
      return value;
    } catch (error) {
      if (error instanceof HertzBeatConfigError) throw error;
      throw new HertzBeatConfigError('HERTZBEAT_CONFIG_UNAVAILABLE', 503);
    }
  }

  private async hasHistoricalEvents(executor: HertzBeatConfigExecutor): Promise<boolean> {
    const clauses = HISTORICAL_SOURCE_ID_TABLES.map((table) => `EXISTS(SELECT 1 FROM ${table} LIMIT 1)`).join('\n          OR ');
    try {
      const [rows] = await executor.execute(`SELECT (\n          ${clauses}\n        ) AS has_rows`);
      const row = Array.isArray(rows) ? rows[0] as { has_rows?: unknown } | undefined : undefined;
      return Number(row?.has_rows) === 1;
    } catch {
      throw new HertzBeatConfigError('HERTZBEAT_CONFIG_UNAVAILABLE', 503);
    }
  }

  private toPublic(stored: StoredHertzBeatConfig | null, hasHistoricalEvents: boolean): PublicHertzBeatConfig {
    if (!stored) {
      return {
        enabled: false,
        sourceId: DEFAULT_HERTZBEAT_SOURCE_ID,
        apiOrigin: '',
        uiOrigin: null,
        authMode: 'password',
        username: '',
        hasPassword: false,
        hasToken: false,
        passwordUnusable: false,
        tokenUnusable: false,
        allowedMonitorHosts: [],
        hasHistoricalEvents,
      };
    }
    const pw = inspectSecret(stored.passwordEncrypted);
    const tok = inspectSecret(stored.tokenEncrypted);
    return {
      enabled: stored.enabled,
      sourceId: stored.sourceId,
      apiOrigin: stored.apiOrigin,
      uiOrigin: stored.uiOrigin,
      authMode: stored.authMode,
      username: stored.username,
      hasPassword: pw.present,
      hasToken: tok.present,
      passwordUnusable: pw.present && !pw.usable,
      tokenUnusable: tok.present && !tok.usable,
      allowedMonitorHosts: [...stored.allowedMonitorHosts],
      hasHistoricalEvents,
    };
  }

  async resolveStoredWithSecrets(): Promise<ResolvedStoredHertzBeatConfig> {
    const stored = await this.loadStored();
    if (!stored || !stored.enabled || !stored.apiOrigin) {
      return { stored };
    }
    const pw = inspectSecret(stored.passwordEncrypted);
    const tok = inspectSecret(stored.tokenEncrypted);
    return {
      stored,
      ...(pw.usable && pw.value ? { password: pw.value } : {}),
      ...(tok.usable && tok.value ? { token: tok.value } : {}),
    };
  }

  /** Fast non-blocking hint used by sync callers when cache is already warm and fresh. */
  isCachedDbEnabled(): boolean {
    if (!this.cache || this.cache.expiresAt <= this.now()) return false;
    const stored = this.cache.value;
    if (!stored || !stored.enabled || !stored.apiOrigin) return false;
    const activeSecret = stored.authMode === 'password'
      ? inspectSecret(stored.passwordEncrypted)
      : inspectSecret(stored.tokenEncrypted);
    return activeSecret.usable;
  }

  async getPublic(): Promise<PublicHertzBeatConfig> {
    const executor = this.executorProvider();
    if (!executor) throw new HertzBeatConfigError('HERTZBEAT_CONFIG_UNAVAILABLE', 503);
    const stored = await this.loadStored();
    const historical = await this.hasHistoricalEvents(executor);
    return this.toPublic(stored, historical);
  }

  async save(
    body: unknown,
    actorId: number,
  ): Promise<{ config: PublicHertzBeatConfig; changedFields: string[] }> {
    assertValidInputObject(body);
    if (!Number.isSafeInteger(actorId) || actorId <= 0) {
      throw new HertzBeatConfigError('HERTZBEAT_CONFIG_INVALID');
    }
    const executor = this.executorProvider();
    if (!executor) throw new HertzBeatConfigError('HERTZBEAT_CONFIG_UNAVAILABLE', 503);

    this.cache = null;
    const saved = await this.loadStored();
    const env = this.envProvider();

    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      throw new HertzBeatConfigError('HERTZBEAT_CONFIG_INVALID');
    }
    const enabled = body.enabled ?? saved?.enabled ?? false;

    const sourceId = body.sourceId !== undefined
      ? validateSourceId(body.sourceId)
      : (saved?.sourceId ?? DEFAULT_HERTZBEAT_SOURCE_ID);

    const rawApiOrigin = body.apiOrigin !== undefined ? body.apiOrigin : (saved?.apiOrigin ?? '');
    if (typeof rawApiOrigin !== 'string') throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_INVALID');
    const apiOrigin = rawApiOrigin.trim()
      ? await authorizeHertzBeatOrigin(rawApiOrigin, { ...this.originOptions, env })
      : '';
    if (enabled && !apiOrigin) {
      throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_INVALID');
    }

    const uiOrigin = body.uiOrigin !== undefined
      ? normalizeHertzBeatUiOrigin(body.uiOrigin)
      : (saved?.uiOrigin ?? null);

    const authModeRaw = body.authMode !== undefined ? body.authMode : (saved?.authMode ?? 'password');
    if (authModeRaw !== 'password' && authModeRaw !== 'token') {
      throw new HertzBeatConfigError('HERTZBEAT_AUTH_INVALID');
    }
    const authMode: HertzBeatAuthMode = authModeRaw;

    if (body.username !== undefined && typeof body.username !== 'string') {
      throw new HertzBeatConfigError('HERTZBEAT_AUTH_INVALID');
    }
    const username = (body.username !== undefined ? body.username : (saved?.username ?? '')).trim();
    if (username.length > 128 || CONTROL_CHAR_PATTERN.test(username)) {
      throw new HertzBeatConfigError('HERTZBEAT_AUTH_INVALID');
    }

    const newPassword = validatePasswordInput(body.password);
    const newToken = validateTokenInput(body.token);

    const allowedMonitorHosts = body.allowedMonitorHosts !== undefined
      ? validateAllowedMonitorHosts(body.allowedMonitorHosts)
      : (saved?.allowedMonitorHosts ?? []);

    // Stored credentials are strictly bound to the saved normalized apiOrigin.
    // Changing apiOrigin never carries over previous ciphertext.
    const sameOrigin = Boolean(saved?.apiOrigin && apiOrigin === saved.apiOrigin);
    const savedPw = sameOrigin ? inspectSecret(saved?.passwordEncrypted ?? null) : { present: false, usable: false };
    const savedTok = sameOrigin ? inspectSecret(saved?.tokenEncrypted ?? null) : { present: false, usable: false };

    let passwordEncrypted: string | null = sameOrigin ? (saved?.passwordEncrypted ?? null) : null;
    let tokenEncrypted: string | null = sameOrigin ? (saved?.tokenEncrypted ?? null) : null;

    if (newPassword.length > 0) {
      passwordEncrypted = encryptSecret(newPassword);
    }
    if (newToken.length > 0) {
      tokenEncrypted = encryptSecret(newToken);
    }

    if (enabled) {
      if (authMode === 'password') {
        if (!username) throw new HertzBeatConfigError('HERTZBEAT_AUTH_INVALID');
        if (newPassword.length === 0 && !savedPw.usable) {
          throw new HertzBeatConfigError('CREDENTIAL_REENTRY_REQUIRED');
        }
      } else if (newToken.length === 0 && !savedTok.usable) {
        throw new HertzBeatConfigError('CREDENTIAL_REENTRY_REQUIRED');
      }
    }

    const next: StoredHertzBeatConfig = {
      enabled,
      sourceId,
      apiOrigin,
      uiOrigin,
      authMode,
      username,
      passwordEncrypted,
      tokenEncrypted,
      allowedMonitorHosts,
    };

    const changedFields: string[] = [];
    if ((saved?.enabled ?? false) !== next.enabled) changedFields.push('enabled');
    if ((saved?.sourceId ?? '') !== next.sourceId) changedFields.push('sourceId');
    if ((saved?.apiOrigin ?? '') !== next.apiOrigin) changedFields.push('apiOrigin');
    if ((saved?.uiOrigin ?? null) !== next.uiOrigin) changedFields.push('uiOrigin');
    if ((saved?.authMode ?? 'password') !== next.authMode) changedFields.push('authMode');
    if ((saved?.username ?? '') !== next.username) changedFields.push('username');
    if (newPassword.length > 0 || (Boolean(saved?.passwordEncrypted) && next.passwordEncrypted === null)) {
      changedFields.push('password');
    }
    if (newToken.length > 0 || (Boolean(saved?.tokenEncrypted) && next.tokenEncrypted === null)) {
      changedFields.push('token');
    }
    if (JSON.stringify(saved?.allowedMonitorHosts ?? []) !== JSON.stringify(next.allowedMonitorHosts)) {
      changedFields.push('allowedMonitorHosts');
    }

    try {
      await executor.execute(
        `INSERT INTO system_config (config_key, config_value, value_type, description, updated_by)
         VALUES (?, ?, 'json', ?, ?)
         ON DUPLICATE KEY UPDATE
           config_value = VALUES(config_value),
           value_type = VALUES(value_type),
           description = VALUES(description),
           updated_by = VALUES(updated_by)`,
        [HERTZBEAT_CONFIG_KEY, JSON.stringify(next), CONFIG_DESCRIPTION, actorId],
      );
    } catch {
      throw new HertzBeatConfigError('HERTZBEAT_CONFIG_UNAVAILABLE', 503);
    }

    this.invalidate();
    // Write already committed: fail closed to locked (true) if the post-write probe fails.
    const historical = await this.hasHistoricalEvents(executor).catch(() => true);
    return { config: this.toPublic(next, historical), changedFields };
  }

  async testConnection(
    body: unknown,
    request?: typeof fetch,
  ): Promise<HertzBeatTestResult> {
    assertValidInputObject(body);
    const saved = await this.loadStored();
    const env = this.envProvider();

    const rawApiOrigin = body.apiOrigin !== undefined ? body.apiOrigin : (saved?.apiOrigin ?? '');
    if (typeof rawApiOrigin !== 'string' || !rawApiOrigin.trim()) {
      throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_INVALID');
    }
    const apiOrigin = await authorizeHertzBeatOrigin(rawApiOrigin, { ...this.originOptions, env });

    const authModeRaw = body.authMode !== undefined ? body.authMode : (saved?.authMode ?? 'password');
    if (authModeRaw !== 'password' && authModeRaw !== 'token') {
      throw new HertzBeatConfigError('HERTZBEAT_AUTH_INVALID');
    }
    const authMode: HertzBeatAuthMode = authModeRaw;

    const sameOrigin = Boolean(saved?.apiOrigin && apiOrigin === saved.apiOrigin);
    let username = '';
    let resolvedSecret = '';
    let bearerToken = '';

    if (authMode === 'password') {
      if (body.username !== undefined && typeof body.username !== 'string') {
        throw new HertzBeatConfigError('HERTZBEAT_AUTH_INVALID');
      }
      username = (body.username !== undefined ? body.username : (saved?.username ?? '')).trim();
      if (!username || username.length > 128 || CONTROL_CHAR_PATTERN.test(username)) {
        throw new HertzBeatConfigError('HERTZBEAT_AUTH_INVALID');
      }
      resolvedSecret = validatePasswordInput(body.password);
      if (!resolvedSecret) {
        const savedPw = sameOrigin ? inspectSecret(saved?.passwordEncrypted ?? null) : { present: false, usable: false };
        if (!savedPw.usable || !savedPw.value) {
          throw new HertzBeatConfigError('CREDENTIAL_REENTRY_REQUIRED');
        }
        resolvedSecret = savedPw.value;
      }
    } else {
      bearerToken = validateTokenInput(body.token);
      if (!bearerToken) {
        const savedTok = sameOrigin ? inspectSecret(saved?.tokenEncrypted ?? null) : { present: false, usable: false };
        if (!savedTok.usable || !savedTok.value) {
          throw new HertzBeatConfigError('CREDENTIAL_REENTRY_REQUIRED');
        }
        bearerToken = savedTok.value;
      }
    }

    const started = this.now();
    const pinned: HertzBeatPinnedFetchHandle | null = request
      ? null
      : createHertzBeatPinnedFetch({
          origin: apiOrigin,
          env,
          lookup: this.originOptions.lookup,
          selfPorts: this.originOptions.selfPorts,
        });
    const activeRequest = request ?? pinned!.fetch;

    try {
      if (authMode === 'password') {
        try {
          const loginRes = await activeRequest(new URL('/api/account/auth/form', apiOrigin), {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(TEST_REQUEST_TIMEOUT_MS),
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ type: 0, identifier: username, credential: resolvedSecret }),
          });
          if (loginRes.status === 401 || loginRes.status === 403) {
            await safeCancel(loginRes);
            return { ok: false, latencyMs: this.now() - started, errorCode: 'HERTZBEAT_AUTH_FAILED' };
          }
          if (!loginRes.ok) {
            await safeCancel(loginRes);
            return { ok: false, latencyMs: this.now() - started, errorCode: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' };
          }
          const loginJson = await readJsonBounded(loginRes);
          const data = loginJson?.data as Record<string, unknown> | undefined;
          if (loginJson?.code !== 0 || typeof data?.token !== 'string' || !data.token) {
            return {
              ok: false,
              latencyMs: this.now() - started,
              errorCode: typeof loginJson?.code === 'number' && loginJson.code !== 0
                ? 'HERTZBEAT_AUTH_FAILED'
                : 'HERTZBEAT_UPSTREAM_UNAVAILABLE',
            };
          }
          bearerToken = data.token;
        } catch (error) {
          const policyError = findHertzBeatOriginPolicyError(error);
          if (policyError) throw new HertzBeatConfigError(policyError.code);
          return { ok: false, latencyMs: this.now() - started, errorCode: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' };
        }
      }

      const authHeaders = { authorization: `Bearer ${bearerToken}`, accept: 'application/json' };
      try {
        const summaryRes = await activeRequest(new URL('/api/summary', apiOrigin), {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(TEST_REQUEST_TIMEOUT_MS),
          headers: authHeaders,
        });
        if (summaryRes.status === 401 || summaryRes.status === 403) {
          await safeCancel(summaryRes);
          return { ok: false, latencyMs: this.now() - started, errorCode: 'HERTZBEAT_AUTH_FAILED' };
        }
        if (!summaryRes.ok) {
          await safeCancel(summaryRes);
          return { ok: false, latencyMs: this.now() - started, errorCode: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' };
        }
        const summaryJson = await readJsonBounded(summaryRes);
        const summaryData = summaryJson?.data && typeof summaryJson.data === 'object' && !Array.isArray(summaryJson.data)
          ? summaryJson.data as { apps?: unknown }
          : null;
        const rawApps = summaryData?.apps;
        // Apache HertzBeat 1.9.1 returns { apps: null } when the instance has 0 monitors.
        const apps = Array.isArray(rawApps) ? rawApps : (rawApps === null ? [] : null);
        if (summaryJson?.code !== 0 || apps === null) {
          return { ok: false, latencyMs: this.now() - started, errorCode: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' };
        }
        const totalMonitors = apps.reduce((sum: number, entry: unknown) => {
          const size = (entry as { size?: unknown } | null)?.size;
          return sum + (typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : 0);
        }, 0);

        let warehouseAvailable: boolean | null = null;
        try {
          const whRes = await activeRequest(new URL('/api/warehouse/storage/status', apiOrigin), {
            method: 'GET',
            redirect: 'error',
            signal: AbortSignal.timeout(3_000),
            headers: authHeaders,
          });
          if (whRes.ok) {
            const whJson = await readJsonBounded(whRes);
            const avail = (whJson?.data as { available?: unknown } | undefined)?.available;
            if (whJson?.code === 0 && typeof avail === 'boolean') warehouseAvailable = avail;
          } else {
            await safeCancel(whRes);
          }
        } catch (error) {
          const policyError = findHertzBeatOriginPolicyError(error);
          if (policyError) throw new HertzBeatConfigError(policyError.code);
          warehouseAvailable = null;
        }

        return {
          ok: true,
          totalMonitors,
          appsCount: apps.length,
          warehouseAvailable,
          latencyMs: this.now() - started,
        };
      } catch (error) {
        if (error instanceof HertzBeatConfigError) throw error;
        const policyError = findHertzBeatOriginPolicyError(error);
        if (policyError) throw new HertzBeatConfigError(policyError.code);
        return { ok: false, latencyMs: this.now() - started, errorCode: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' };
      }
    } finally {
      if (pinned) {
        await pinned.close().catch(() => undefined);
      }
    }
  }
}

export const hertzBeatConfigService = new HertzBeatConfigService();
