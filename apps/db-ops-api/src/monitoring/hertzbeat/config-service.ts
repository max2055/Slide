import { promises as dns } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { readApiProbe } from '../../config/api-listen.js';
import { dbConnection, decryptData, encryptData } from '../../db-connection.js';
import { withTimeout } from '../../promise-timeout.js';
import { readHertzBeatConnection, readOrigin } from './transport.js';

export const HERTZBEAT_CONFIG_KEY = 'hertzbeat.integration';
export const DEFAULT_HERTZBEAT_SOURCE_ID = 'default';

const CONFIG_DESCRIPTION = 'HertzBeat 监控集成配置（地址、认证模式与加密凭据）';
const SOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u;
const ALLOWED_HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const MAX_ALLOWED_MONITOR_HOSTS = 32;
const DNS_TIMEOUT_MS = 5_000;
const TEST_REQUEST_TIMEOUT_MS = 8_500;
const MAX_TEST_RESPONSE_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 5_000;

const DENIED_METADATA_EXACT = new Set([
  'metadata',
  'metadata.goog',
  'metadata.google.internal',
  'instance-data',
  'instance-data.ec2.internal',
]);

const DENIED_METADATA_SUFFIXES = [
  '.metadata.goog',
  '.metadata.google.internal',
  '.instance-data',
  '.instance-data.ec2.internal',
] as const;

const NUMERIC_OR_HEX_LABEL = /^(?:\d+|0x[0-9a-f]+)$/u;

// All 6 source_id tables from migrations 177-181 plus 182 managed monitors (removed with 182 in PR C).
export const HISTORICAL_SOURCE_ID_TABLES = [
  'hertzbeat_alert_sync',
  'hertzbeat_alert_occurrences',
  'hertzbeat_alert_groups',
  'hertzbeat_alert_investigations',
  'hertzbeat_delivery_receipts',
  'hertzbeat_delivery_receipt_members',
  'hertzbeat_managed_monitors',
] as const;

const ALWAYS_DENIED_CIDRS = [
  '64:ff9b::/96', '2002::/16',
  '0.0.0.0/8', '100.100.100.200/32', '168.63.129.16/32', '169.254.0.0/16',
  '192.0.0.192/32', '224.0.0.0/4', '240.0.0.0/4',
  '::/128', 'fe80::/10', 'ff00::/8', 'fd00:ec2::254/128',
] as const;

const LOOPBACK_CIDRS = ['127.0.0.0/8', '::1/128'] as const;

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
  legacyEnvActive: boolean;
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

export type OriginDnsLookup = (hostname: string) => Promise<Array<{ address: string }>>;

export interface AuthorizeOriginOptions {
  env?: NodeJS.ProcessEnv;
  lookup?: OriginDnsLookup;
  selfPorts?: readonly number[];
}

function addCidr(list: BlockList, cidr: string): void {
  const slash = cidr.lastIndexOf('/');
  const address = cidr.slice(0, slash);
  const prefix = Number(cidr.slice(slash + 1));
  list.addSubnet(address, prefix, isIP(address) === 4 ? 'ipv4' : 'ipv6');
}

const deniedBlockList = new BlockList();
for (const cidr of ALWAYS_DENIED_CIDRS) addCidr(deniedBlockList, cidr);
const loopbackBlockList = new BlockList();
for (const cidr of LOOPBACK_CIDRS) addCidr(loopbackBlockList, cidr);

function isIpv4MappedAddress(address: string): boolean {
  if (!address.includes(':')) return false;
  const lower = address.toLowerCase();
  if (lower.startsWith('::ffff:')) return true;
  const parts = lower.split('::');
  if (parts.length > 2) return false;
  const left = parts[0] ? parts[0].split(':').filter(Boolean) : [];
  const right = parts[1] ? parts[1].split(':').filter(Boolean) : [];
  const expanded: number[] = [];
  for (const group of [...left, ...right]) {
    if (group.includes('.')) {
      const octets = group.split('.').map(Number);
      if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
      expanded.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(group)) return false;
    expanded.push(Number.parseInt(group, 16));
  }
  const missing = 8 - expanded.length;
  if (missing < 0 || (parts.length === 1 && missing !== 0)) return false;
  const normalized = parts.length === 2
    ? [...expanded.slice(0, left.length), ...Array<number>(missing).fill(0), ...expanded.slice(left.length)]
    : expanded;
  return normalized.length === 8 && normalized.slice(0, 5).every((g) => g === 0) && normalized[5] === 0xffff;
}

function unbracket(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function collectSelfPorts(env: NodeJS.ProcessEnv, override?: readonly number[]): Set<number> {
  const ports = new Set<number>();
  if (override) {
    for (const port of override) {
      if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port);
    }
    return ports;
  }
  const apiPort = readApiProbe(env).port;
  if (apiPort && apiPort > 0) ports.add(apiPort);
  const wsPort = Number(env.AGENT_WS_PORT || '28888');
  if (Number.isInteger(wsPort) && wsPort > 0 && wsPort <= 65535) ports.add(wsPort);
  return ports;
}

/**
 * Validates a HertzBeat API origin for intranet deployment:
 * - bare http: or https: origin (no path, query, hash, or whitespace)
 * - 5s-bounded DNS lookup with BlockList denying metadata & special CIDRs
 * - permits RFC1918 and loopback (except Slide's own API & Agent WS ports)
 * Note: for 2-5 trusted internal admins, residual DNS rebinding on apiOrigin is
 * an accepted intranet risk unless Undici IP pinning is explicitly added later.
 */
function isDeniedMetadataHost(canonicalHost: string): boolean {
  if (DENIED_METADATA_EXACT.has(canonicalHost)) return true;
  return DENIED_METADATA_SUFFIXES.some((suffix) => canonicalHost.endsWith(suffix));
}

function isLocalhostHost(canonicalHost: string): boolean {
  return canonicalHost === 'localhost' || canonicalHost.endsWith('.localhost');
}

function isAllowedMonitorHost(host: string): boolean {
  if (!ALLOWED_HOST_PATTERN.test(host) || isIP(host) !== 0) return false;
  if (isLocalhostHost(host) || isDeniedMetadataHost(host)) return false;
  const lastLabel = host.slice(host.lastIndexOf('.') + 1);
  if (NUMERIC_OR_HEX_LABEL.test(lastLabel)) return false;
  try {
    const parsed = new URL(`http://${host}`);
    if (isIP(unbracket(parsed.hostname)) !== 0) return false;
  } catch {
    return false;
  }
  return true;
}

export async function authorizeHertzBeatOrigin(
  raw: unknown,
  options: AuthorizeOriginOptions = {},
): Promise<string> {
  if (typeof raw !== 'string') throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_INVALID');
  const trimmed = raw.trim();
  if (!trimmed || /[\s@]/u.test(trimmed)) throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_INVALID');
  const origin = readOrigin(trimmed, false);
  if (!origin) throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_INVALID');
  const parsed = new URL(origin);
  if (parsed.username || parsed.password) throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_INVALID');
  const hostname = unbracket(parsed.hostname.toLowerCase());
  const canonicalHost = hostname.replace(/\.+$/u, '');
  if (!canonicalHost || hostname.length > 253) throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_INVALID');
  if (isDeniedMetadataHost(canonicalHost)) {
    throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_DENIED');
  }
  const localhostName = isLocalhostHost(canonicalHost);
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_INVALID');
  }

  const lookup = options.lookup ?? ((host) => dns.lookup(host, { all: true, verbatim: true }));
  const addresses = isIP(hostname)
    ? [{ address: hostname }]
    : await withTimeout(lookup(hostname), DNS_TIMEOUT_MS, 'HERTZBEAT_ORIGIN_DNS_FAILED')
      .catch(() => { throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_DNS_FAILED'); });
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_DNS_FAILED');
  }

  const selfPorts = collectSelfPorts(options.env ?? process.env, options.selfPorts);
  for (const entry of addresses) {
    const address = entry?.address;
    if (typeof address !== 'string' || isIpv4MappedAddress(address)) {
      throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_DENIED');
    }
    const version = isIP(address);
    if (!version) throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_DENIED');
    const family = version === 4 ? 'ipv4' : 'ipv6';
    if (deniedBlockList.check(address, family)) {
      throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_DENIED');
    }
    if ((localhostName || loopbackBlockList.check(address, family)) && selfPorts.has(port)) {
      throw new HertzBeatConfigError('HERTZBEAT_ORIGIN_DENIED');
    }
  }
  return origin;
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
    const env = this.envProvider();
    const legacy = readHertzBeatConnection(env);
    if (!stored) {
      const envSourceId = env.SLIDE_HERTZBEAT_SOURCE_ID?.trim();
      const sourceId = envSourceId && SOURCE_ID_PATTERN.test(envSourceId)
        ? envSourceId
        : DEFAULT_HERTZBEAT_SOURCE_ID;
      return {
        enabled: false,
        sourceId,
        apiOrigin: '',
        uiOrigin: null,
        authMode: 'password',
        username: '',
        hasPassword: false,
        hasToken: false,
        passwordUnusable: false,
        tokenUnusable: false,
        allowedMonitorHosts: [],
        legacyEnvActive: Boolean(legacy),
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
      legacyEnvActive: Boolean(legacy),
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

    const envSourceId = env.SLIDE_HERTZBEAT_SOURCE_ID?.trim();
    const defaultSourceId = envSourceId && SOURCE_ID_PATTERN.test(envSourceId)
      ? envSourceId
      : DEFAULT_HERTZBEAT_SOURCE_ID;
    const sourceId = body.sourceId !== undefined
      ? validateSourceId(body.sourceId)
      : (saved?.sourceId ?? defaultSourceId);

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
    request: typeof fetch = fetch,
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
    let bearerToken = '';
    const started = this.now();

    if (authMode === 'password') {
      if (body.username !== undefined && typeof body.username !== 'string') {
        throw new HertzBeatConfigError('HERTZBEAT_AUTH_INVALID');
      }
      const username = (body.username !== undefined ? body.username : (saved?.username ?? '')).trim();
      if (!username || username.length > 128 || CONTROL_CHAR_PATTERN.test(username)) {
        throw new HertzBeatConfigError('HERTZBEAT_AUTH_INVALID');
      }
      let resolvedSecret = validatePasswordInput(body.password);
      if (!resolvedSecret) {
        const savedPw = sameOrigin ? inspectSecret(saved?.passwordEncrypted ?? null) : { present: false, usable: false };
        if (!savedPw.usable || !savedPw.value) {
          throw new HertzBeatConfigError('CREDENTIAL_REENTRY_REQUIRED');
        }
        resolvedSecret = savedPw.value;
      }

      try {
        const loginRes = await request(new URL('/api/account/auth/form', apiOrigin), {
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
      } catch {
        return { ok: false, latencyMs: this.now() - started, errorCode: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' };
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

    const authHeaders = { authorization: `Bearer ${bearerToken}`, accept: 'application/json' };
    try {
      const summaryRes = await request(new URL('/api/summary', apiOrigin), {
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
      const apps = (summaryJson?.data as { apps?: unknown } | undefined)?.apps;
      if (summaryJson?.code !== 0 || !Array.isArray(apps)) {
        return { ok: false, latencyMs: this.now() - started, errorCode: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' };
      }
      const totalMonitors = apps.reduce((sum: number, entry: unknown) => {
        const size = (entry as { size?: unknown } | null)?.size;
        return sum + (typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : 0);
      }, 0);

      let warehouseAvailable: boolean | null = null;
      try {
        const whRes = await request(new URL('/api/warehouse/storage/status', apiOrigin), {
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
      } catch {
        warehouseAvailable = null;
      }

      return {
        ok: true,
        totalMonitors,
        appsCount: apps.length,
        warehouseAvailable,
        latencyMs: this.now() - started,
      };
    } catch {
      return { ok: false, latencyMs: this.now() - started, errorCode: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' };
    }
  }
}

export const hertzBeatConfigService = new HertzBeatConfigService();
