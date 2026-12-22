import { unbracketHost, type HertzBeatMetricApp, type HertzBeatResourceKind } from './bindings.js';
import type { HertzBeatMonitorDetail, HertzBeatMonitorParam } from './client.js';
import type { NetworkDeviceCredentials } from '../../network-devices/network-device-database-service.js';

export const ALLOWED_HERTZBEAT_APPS: readonly HertzBeatMetricApp[] = [
  'mysql',
  'postgresql',
  'oracle',
  'dm',
  'linux',
  'ubuntu',
  'centos',
  'huawei_switch',
  'snmp_if_mib',
] as const;

export const ALLOWED_HERTZBEAT_APP_SET: ReadonlySet<string> = new Set(ALLOWED_HERTZBEAT_APPS);

// database_instances.password_encrypted is VARCHAR(255) NOT NULL; v2 AES-256-GCM ciphertext is 74 + 2*utf8Bytes.
export const MAX_DB_PASSWORD_UTF8_BYTES = 90;
export const DATABASE_PASSWORD_TOO_LONG = 'DATABASE_PASSWORD_TOO_LONG';
export const MAX_MONITOR_INSTANCE_LENGTH = 100;
export const MIN_COLLECTION_INTERVAL = 30;
export const MAX_COLLECTION_INTERVAL = 3600;
export const DEFAULT_COLLECTION_INTERVAL = 60;

// Fields that carry secrets even when HertzBeat defines them as type=1 (plaintext on GET /api/monitor/:id).
export const PLAINTEXT_SECRET_PARAM_FIELDS: ReadonlySet<string> = new Set([
  'community',
  'authPassphrase',
  'privPassphrase',
]);

// Fields cleared when absent during a full SNMP credential replacement (protocol/level downgrade).
export const SNMP_CREDENTIAL_PARAM_FIELDS: ReadonlySet<string> = new Set([
  'community',
  'username',
  'authPasswordEncryption',
  'authPassphrase',
  'privPasswordEncryption',
  'privPassphrase',
]);

// Collector tuning defaults populated on create but not editable in Slide UI.
// On update of an existing monitor, preserve any remote row verbatim and only backfill when missing.
export const DEFAULT_ONLY_MONITOR_PARAM_FIELDS: ReadonlySet<string> = new Set([
  'timeout',
  'enableSshTunnel',
  'sshShareConnection',
  'reuseConnection',
  'useProxy',
  'contextName',
]);

export type CatalogMetricApp = 'mysql' | 'postgresql' | 'oracle' | 'dm' | 'linux' | 'huawei_switch' | 'snmp_if_mib';

export function catalogApp(app: HertzBeatMetricApp): CatalogMetricApp {
  return app === 'ubuntu' || app === 'centos' ? 'linux' : app;
}

export function isServerApp(app: string): app is 'linux' | 'ubuntu' | 'centos' {
  return app === 'linux' || app === 'ubuntu' || app === 'centos';
}

export function isDatabaseApp(app: string): app is 'mysql' | 'postgresql' | 'oracle' | 'dm' {
  return app === 'mysql' || app === 'postgresql' || app === 'oracle' || app === 'dm';
}

export function isNetworkApp(app: string): app is 'huawei_switch' | 'snmp_if_mib' {
  return app === 'huawei_switch' || app === 'snmp_if_mib';
}

export function isAllowedHertzBeatApp(app: unknown): app is HertzBeatMetricApp {
  return typeof app === 'string' && ALLOWED_HERTZBEAT_APP_SET.has(app);
}

export function appResourceKind(app: HertzBeatMetricApp): HertzBeatResourceKind {
  if (isDatabaseApp(app)) return 'instance';
  if (isServerApp(app)) return 'server';
  return 'network-device';
}

export function isDatabasePasswordWithinLimit(password: string): boolean {
  return Buffer.byteLength(password, 'utf8') <= MAX_DB_PASSWORD_UTF8_BYTES;
}

export function assertDatabasePasswordLength(password: string): void {
  if (!isDatabasePasswordWithinLimit(password)) {
    throw new Error(DATABASE_PASSWORD_TOO_LONG);
  }
}

export function formatMonitorInstance(host: string, port: number): string {
  const bare = unbracketHost(host.trim());
  return bare.includes(':') ? `[${bare}]:${port}` : `${bare}:${port}`;
}

export function sanitizeMonitorName(prefix: string, label: string, ownerKey: string): string {
  const cleanLabel = label
    .trim()
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_.-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40);
  const suffix = ownerKey.slice(0, 12);
  const base = cleanLabel ? `${prefix}-${cleanLabel}-${suffix}` : `${prefix}-${ownerKey}`;
  return base.slice(0, 100);
}

export function resolveDatabaseApp(dbType: string): 'mysql' | 'postgresql' | 'oracle' | 'dm' | null {
  switch (dbType) {
    case 'mysql': return 'mysql';
    case 'postgresql': return 'postgresql';
    case 'oracle': return 'oracle';
    case 'dameng': return 'dm';
    default: return null;
  }
}

export function databaseTypeForApp(app: 'mysql' | 'postgresql' | 'oracle' | 'dm'): string {
  return app === 'dm' ? 'dameng' : app;
}

export function resolveServerApp(osType: string, existingApp?: string | null): 'linux' | 'ubuntu' | 'centos' {
  if (existingApp && isServerApp(existingApp)) return existingApp;
  const lower = osType.trim().toLowerCase();
  if (lower === 'ubuntu') return 'ubuntu';
  if (lower === 'centos') return 'centos';
  return 'linux';
}

export function parseCollectionInterval(raw: unknown, fallback = DEFAULT_COLLECTION_INTERVAL): number {
  if (raw === undefined || raw === null) return fallback;
  const num = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && /^\d+$/u.test(raw.trim())
      ? Number(raw.trim())
      : Number.NaN;
  if (!Number.isInteger(num) || num < MIN_COLLECTION_INTERVAL || num > MAX_COLLECTION_INTERVAL) {
    throw new Error('MONITOR_INTERVAL_INVALID');
  }
  return num;
}

export interface DatabaseProfileInput {
  dbType: string;
  host: string;
  port: number;
  databaseName?: string | null;
  username?: string | null;
  password?: string | null;
}

export interface BuiltMonitorParams {
  app: HertzBeatMetricApp;
  params: HertzBeatMonitorParam[];
}

export type BuildParamsOutcome =
  | { supported: true; value: BuiltMonitorParams; reason?: undefined }
  | { supported: false; reason: string; value?: undefined };

export function buildDatabaseMonitorParams(input: DatabaseProfileInput): BuildParamsOutcome {
  const app = resolveDatabaseApp(input.dbType);
  if (!app) return { supported: false, reason: 'DATABASE_TYPE_UNSUPPORTED' };
  const username = (input.username ?? '').trim();
  const password = input.password ?? '';
  const database = (input.databaseName ?? '').trim();
  const bareHost = unbracketHost(input.host.trim());
  const urlHost = bareHost.includes(':') ? `[${bareHost}]` : bareHost;

  if (app === 'oracle' && !database) {
    return { supported: false, reason: 'ORACLE_DATABASE_REQUIRED' };
  }

  const base: HertzBeatMonitorParam[] = [
    { field: 'host', type: 1, paramValue: bareHost },
    { field: 'port', type: 0, paramValue: String(input.port) },
  ];

  if (app === 'mysql') {
    base.push(
      { field: 'timeout', type: 0, paramValue: '6000' },
      { field: 'enableSshTunnel', type: 1, paramValue: 'false' },
      { field: 'sshShareConnection', type: 1, paramValue: 'false' },
    );
    if (database) {
      base.push(
        { field: 'database', type: 1, paramValue: database },
        { field: 'url', type: 1, paramValue: `jdbc:mysql://${urlHost}:${input.port}/${database}` },
      );
    }
  } else if (app === 'postgresql') {
    base.push(
      { field: 'timeout', type: 0, paramValue: '6000' },
      { field: 'database', type: 1, paramValue: database || 'postgres' },
      { field: 'enableSshTunnel', type: 1, paramValue: 'false' },
      { field: 'sshShareConnection', type: 1, paramValue: 'false' },
    );
  } else if (app === 'oracle') {
    base.push(
      { field: 'timeout', type: 0, paramValue: '6000' },
      { field: 'reuseConnection', type: 1, paramValue: 'true' },
      { field: 'database', type: 1, paramValue: database },
      { field: 'url', type: 1, paramValue: `jdbc:oracle:thin:@//${urlHost}:${input.port}/${database}` },
    );
  } else {
    // dm: 5 verified fields only (no database, no url).
    base.push({ field: 'timeout', type: 0, paramValue: '3000' });
  }

  if (username) base.push({ field: 'username', type: 1, paramValue: username });
  if (password) base.push({ field: 'password', type: 2, paramValue: password });

  return { supported: true, value: { app, params: base } };
}

export interface ServerProfileInput {
  osType: string;
  existingApp?: string | null;
  host: string;
  port: number;
  credentialType: 'password' | 'key';
  username?: string | null;
  password?: string | null;
}

export function buildServerMonitorParams(input: ServerProfileInput): BuildParamsOutcome {
  if (input.credentialType !== 'password') {
    return { supported: false, reason: 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED' };
  }
  const app = resolveServerApp(input.osType, input.existingApp);
  const bareHost = unbracketHost(input.host.trim());
  const params: HertzBeatMonitorParam[] = [
    { field: 'host', type: 1, paramValue: bareHost },
    { field: 'port', type: 0, paramValue: String(input.port) },
    { field: 'timeout', type: 0, paramValue: '6000' },
    { field: 'reuseConnection', type: 1, paramValue: 'true' },
    { field: 'useProxy', type: 1, paramValue: 'false' },
  ];
  const username = (input.username ?? '').trim();
  if (username) params.push({ field: 'username', type: 1, paramValue: username });
  if (input.password) params.push({ field: 'password', type: 2, paramValue: input.password });
  return { supported: true, value: { app, params } };
}

export interface NetworkProfileInput {
  vendor: 'huawei' | 'cisco';
  existingApp?: string | null;
  host: string;
  snmpPort: number;
  credentials: NetworkDeviceCredentials | null;
}

export function buildNetworkMonitorParams(input: NetworkProfileInput): BuildParamsOutcome {
  const creds = input.credentials;
  if (!creds) return { supported: false, reason: 'SNMP_CREDENTIAL_REQUIRED' };
  const bareHost = unbracketHost(input.host.trim());
  const useIfMib = input.vendor === 'cisco' || input.existingApp === 'snmp_if_mib';

  if (useIfMib) {
    // Verified HertzBeat v2.0 snmp_if_mib: fixed SNMPv3 authPriv (SHA1/AES128), 6 fields only.
    if (
      creds.protocol !== 'snmpv3'
      || creds.securityLevel !== 'authPriv'
      || creds.authProtocol !== 'SHA'
      || creds.privacyProtocol !== 'AES'
      || !creds.authSecret
      || !creds.privacySecret
    ) {
      return { supported: false, reason: 'SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES' };
    }
    const params: HertzBeatMonitorParam[] = [
      { field: 'host', type: 1, paramValue: bareHost },
      { field: 'port', type: 0, paramValue: String(input.snmpPort) },
      { field: 'timeout', type: 0, paramValue: '6000' },
      { field: 'username', type: 1, paramValue: creds.username },
    ];
    if (creds.authSecret) params.push({ field: 'authPassphrase', type: 1, paramValue: creds.authSecret });
    if (creds.privacySecret) params.push({ field: 'privPassphrase', type: 1, paramValue: creds.privacySecret });
    return { supported: true, value: { app: 'snmp_if_mib', params } };
  }

  // huawei_switch: snmpVersion '1' = v2c (Slide uses 2), '3' = v3; auth '0'=MD5/'1'=SHA; priv '0'=DES/'1'=AES.
  const params: HertzBeatMonitorParam[] = [
    { field: 'host', type: 1, paramValue: bareHost },
    { field: 'port', type: 0, paramValue: String(input.snmpPort) },
    { field: 'timeout', type: 0, paramValue: '6000' },
  ];
  if (creds.protocol === 'snmpv2c') {
    params.push({ field: 'snmpVersion', type: 1, paramValue: '1' });
    if (creds.community) params.push({ field: 'community', type: 1, paramValue: creds.community });
    return { supported: true, value: { app: 'huawei_switch', params } };
  }
  if (creds.protocol === 'snmpv3') {
    // Verified on Apache HertzBeat 2.0-SNAPSHOT SnmpCollectImpl:
    // 1. SNMPv3 unconditionally constructs USM authPriv (omitting priv leaves literal
    //    ^_^privPassphrase^_^ causing timeout; null throws NPE in OctetString; '' throws / by zero).
    // 2. Omitting contextName leaves literal ^_^contextName^_^ in ScopedPDU, causing all SNMPv3
    //    polls to fail/timeout; sending paramValue: null clears the placeholder cleanly.
    if (
      creds.securityLevel !== 'authPriv'
      || !creds.username
      || !creds.authProtocol
      || !creds.authSecret
      || !creds.privacyProtocol
      || !creds.privacySecret
    ) {
      return { supported: false, reason: 'HUAWEI_SWITCH_V3_REQUIRES_AUTHPRIV' };
    }
    params.push(
      { field: 'snmpVersion', type: 1, paramValue: '3' },
      { field: 'community', type: 1, paramValue: null },
      { field: 'username', type: 1, paramValue: creds.username },
      { field: 'contextName', type: 1, paramValue: null },
      { field: 'authPasswordEncryption', type: 1, paramValue: creds.authProtocol === 'MD5' ? '0' : '1' },
      { field: 'authPassphrase', type: 1, paramValue: creds.authSecret },
      { field: 'privPasswordEncryption', type: 1, paramValue: creds.privacyProtocol === 'DES' ? '0' : '1' },
      { field: 'privPassphrase', type: 1, paramValue: creds.privacySecret },
    );
    return { supported: true, value: { app: 'huawei_switch', params } };
  }
  return { supported: false, reason: 'SNMP_CREDENTIAL_REQUIRED' };
}

const SLASH_JDBC_URL_PATTERN = /^(jdbc:(?:mysql|postgresql|dm|mariadb):\/\/)(\[[^\]]+\]|[^/?#,@:;]+)(?::(\d+))?([/?;].*)?$/iu;
const ORACLE_SERVICE_JDBC_URL_PATTERN = /^(jdbc:oracle:thin:@\/\/)(\[[^\]]+\]|[^/?#,@:;]+)(?::(\d+))?([/?;].*)?$/iu;
const ORACLE_COLON_JDBC_URL_PATTERN = /^(jdbc:oracle:thin:@)(\[[^\]]+\]|[^/?#,@:;()]+):(\d+)([:/][^/?#,@:;()]+)([?].*)?$/iu;

function formatJdbcUrlHost(host: string): string {
  const bare = unbracketHost(host.trim());
  return bare.includes(':') ? `[${bare}]` : bare;
}

function replaceSlashJdbcDatabase(
  rest: string,
  previousDatabase: string | null | undefined,
  nextDatabase: string | null | undefined,
): string {
  if (!previousDatabase || !nextDatabase || previousDatabase === nextDatabase) return rest;
  const prefix = `/${previousDatabase}`;
  if (!rest.startsWith(prefix)) return rest;
  const boundary = rest[prefix.length];
  if (boundary !== undefined && boundary !== '?' && boundary !== ';') return rest;
  return `/${nextDatabase}${rest.slice(prefix.length)}`;
}

/**
 * Rewrites ONLY the host (and port / database when changed) of a single-host JDBC URL while
 * preserving custom query parameters (SSL/TLS, timezone, timeouts, etc.) and Oracle SID vs
 * Service Name format. Returns null for exotic URLs (embedded credentials, multi-host, TNS
 * descriptors) so callers preserve the remote value rather than corrupting it.
 */
export function rewriteJdbcUrlTarget(
  existingUrl: string,
  nextTarget: { host: string | null; port: string | null; database?: string | null },
  previousTarget?: { host?: string | null; port?: string | null; database?: string | null; portChanged?: boolean },
): string | null {
  const trimmed = existingUrl.trim();
  if (!trimmed || !nextTarget.host) return null;
  const formattedHost = formatJdbcUrlHost(nextTarget.host);
  const nextPort = nextTarget.port?.trim() || null;

  const slashMatch = SLASH_JDBC_URL_PATTERN.exec(trimmed) ?? ORACLE_SERVICE_JDBC_URL_PATTERN.exec(trimmed);
  if (slashMatch) {
    const [, prefix, , existingPort, rawRest = ''] = slashMatch;
    const portSuffix = existingPort || previousTarget?.portChanged
      ? (nextPort ? `:${nextPort}` : existingPort ? `:${existingPort}` : '')
      : '';
    const updatedRest = replaceSlashJdbcDatabase(rawRest, previousTarget?.database, nextTarget.database);
    return `${prefix}${formattedHost}${portSuffix}${updatedRest}`;
  }

  const oracleColonMatch = ORACLE_COLON_JDBC_URL_PATTERN.exec(trimmed);
  if (oracleColonMatch) {
    const [, prefix, , existingPort, dbPart, query = ''] = oracleColonMatch;
    const effectivePort = nextPort || existingPort;
    let updatedDbPart = dbPart;
    if (
      nextTarget.database
      && previousTarget?.database
      && nextTarget.database !== previousTarget.database
      && dbPart.slice(1) === previousTarget.database
    ) {
      updatedDbPart = `${dbPart[0]}${nextTarget.database}`;
    }
    return `${prefix}${formattedHost}:${effectivePort}${updatedDbPart}${query}`;
  }

  return null;
}

export interface MergeMonitorParamsOptions {
  updateSecrets: boolean;
  clearFields?: ReadonlySet<string>;
  preserveExistingFields?: ReadonlySet<string>;
}

/**
 * Merges desired monitor params onto existing GET /api/monitor/:id params while:
 * 1. Preserving existing param.id / monitorId / type metadata (omitting id hits UK_HZB_PARAM_MONITOR_FIELD_INDEX_1).
 * 2. Omitting untouched type=2 secrets (password) so we never send '' or '******'.
 * 3. Preserving untouched type=1 plaintext secrets (community, authPassphrase, privPassphrase),
 *    including already-null rows so active PUT jobs substitute null instead of raw ^_^field^_^ placeholders.
 * 4. Preserving HertzBeat-side collector tuning params (timeout, enableSshTunnel, sshShareConnection,
 *    reuseConnection, useProxy, contextName) when already present remotely, only backfilling defaults when missing.
 * 5. Preserving custom JDBC `url` verbatim when target host/port/database did not change, and updating
 *    only host/port (preserving SSL/TLS query params & Oracle SID format) when the collection target changes.
 */
export function mergeMonitorParams(
  existingParams: readonly HertzBeatMonitorParam[],
  desiredParams: readonly HertzBeatMonitorParam[],
  options: MergeMonitorParamsOptions,
): HertzBeatMonitorParam[] {
  const preserveFields = options.preserveExistingFields ?? DEFAULT_ONLY_MONITOR_PARAM_FIELDS;
  const existingByField = new Map<string, HertzBeatMonitorParam>();
  for (const param of existingParams) {
    if (typeof param.field === 'string') existingByField.set(param.field, param);
  }
  const desiredByField = new Map<string, HertzBeatMonitorParam>();
  for (const param of desiredParams) {
    desiredByField.set(param.field, param);
  }

  const normHost = (v: string | null | undefined) => (typeof v === 'string' && v.trim() ? unbracketHost(v.trim()) : null);
  const normTrim = (v: string | null | undefined) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const prevHost = normHost(existingByField.get('host')?.paramValue);
  const nextHost = normHost(desiredByField.get('host')?.paramValue);
  const prevPort = normTrim(existingByField.get('port')?.paramValue);
  const nextPort = normTrim(desiredByField.get('port')?.paramValue);
  const prevDb = normTrim(existingByField.get('database')?.paramValue);
  const nextDb = normTrim(desiredByField.get('database')?.paramValue);
  const hostChanged = nextHost !== null && nextHost !== prevHost;
  const portChanged = nextPort !== null && nextPort !== prevPort;
  const databaseChanged = !preserveFields.has('database') && nextDb !== null && prevDb !== null && nextDb !== prevDb;
  const targetChanged = hostChanged || portChanged || databaseChanged;

  const merged: HertzBeatMonitorParam[] = [];
  const handled = new Set<string>();

  for (const existing of existingParams) {
    const field = existing.field;
    if (typeof field !== 'string') continue;
    handled.add(field);
    const desired = desiredByField.get(field);
    const isPasswordType = existing.type === 2 || field === 'password';
    const isPlainSecret = PLAINTEXT_SECRET_PARAM_FIELDS.has(field);

    if (isPasswordType) {
      if (options.updateSecrets && desired && typeof desired.paramValue === 'string' && desired.paramValue.length > 0 && !/^\*+$/u.test(desired.paramValue)) {
        merged.push({ ...existing, paramValue: desired.paramValue, type: existing.type ?? 2 });
      } else if (options.updateSecrets && options.clearFields?.has(field)) {
        merged.push({ ...existing, paramValue: null, type: existing.type ?? 2 });
      }
      // Otherwise omit untouched type=2 password completely (verified preserved on HertzBeat v2.0 PUT).
      continue;
    }

    if (isPlainSecret) {
      if (options.updateSecrets) {
        if (desired && typeof desired.paramValue === 'string' && desired.paramValue.length > 0) {
          merged.push({ ...existing, paramValue: desired.paramValue, type: existing.type ?? desired.type ?? 1 });
        } else if (options.clearFields?.has(field)) {
          // HertzBeat v2.0 PUT /api/monitor retains omitted hzb_param rows (ParamDao.saveAll);
          // send paramValue: null with the existing row id (not '', which snmp4j treats as non-null).
          merged.push({ ...existing, paramValue: null, type: existing.type ?? 1 });
        } else if (existing.paramValue !== undefined) {
          merged.push({ ...existing });
        }
      } else if (existing.paramValue !== undefined) {
        merged.push({ ...existing });
      }
      continue;
    }

    if (options.updateSecrets && options.clearFields?.has(field) && !desired) {
      merged.push({ ...existing, paramValue: null });
      continue;
    }

    if (field === 'url') {
      if (!targetChanged || typeof existing.paramValue !== 'string' || !existing.paramValue.trim()) {
        merged.push({ ...existing });
      } else {
        const rewritten = rewriteJdbcUrlTarget(
          existing.paramValue,
          {
            host: nextHost ?? prevHost,
            port: nextPort ?? prevPort,
            database: databaseChanged ? nextDb : undefined,
          },
          { host: prevHost, port: prevPort, database: prevDb, portChanged },
        );
        if (rewritten !== null) {
          merged.push({ ...existing, paramValue: rewritten, type: existing.type ?? desired?.type ?? 1 });
        } else {
          merged.push({ ...existing });
        }
      }
      continue;
    }

    if (preserveFields.has(field)) {
      if (existing.paramValue !== undefined) {
        merged.push({ ...existing });
      } else if (desired) {
        merged.push({
          ...existing,
          paramValue: desired.paramValue,
          type: existing.type ?? desired.type ?? 1,
        });
      } else {
        merged.push({ ...existing });
      }
      continue;
    }

    if (desired) {
      merged.push({
        ...existing,
        paramValue: desired.paramValue,
        type: existing.type ?? desired.type ?? 1,
      });
    } else {
      merged.push({ ...existing });
    }
  }

  for (const desired of desiredParams) {
    if (handled.has(desired.field)) continue;
    const isPasswordType = desired.type === 2 || desired.field === 'password';
    if (isPasswordType && (!options.updateSecrets || !desired.paramValue || /^\*+$/u.test(desired.paramValue))) {
      continue;
    }
    if (PLAINTEXT_SECRET_PARAM_FIELDS.has(desired.field) && !options.updateSecrets) {
      continue;
    }
    merged.push({ ...desired });
  }

  return merged;
}

export interface AdoptableMonitorInfo {
  monitorId: number;
  app: HertzBeatMetricApp;
  resourceKind: HertzBeatResourceKind;
  name: string;
  instance: string;
  host: string;
  port: number;
  database: string | null;
  scheduleType: string;
  intervals: number | null;
  cronExpression: string | null;
  status: number;
}

export function extractAdoptableMonitorInfo(detail: HertzBeatMonitorDetail): AdoptableMonitorInfo | null {
  const monitor = detail.monitor;
  if (!monitor || typeof monitor.id !== 'number' || !Number.isSafeInteger(monitor.id) || monitor.id <= 0) return null;
  if (!isAllowedHertzBeatApp(monitor.app)) return null;
  const paramMap = new Map<string, string>();
  for (const p of detail.params) {
    if (typeof p.field === 'string' && typeof p.paramValue === 'string') {
      paramMap.set(p.field, p.paramValue.trim());
    }
  }
  const host = paramMap.get('host') ?? '';
  const portRaw = paramMap.get('port') ?? '';
  const port = Number(portRaw);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const database = paramMap.get('database') || null;
  const scheduleType = typeof monitor.scheduleType === 'string' && monitor.scheduleType.trim()
    ? monitor.scheduleType.trim()
    : 'interval';
  const intervals = scheduleType === 'interval'
    && typeof monitor.intervals === 'number'
    && Number.isSafeInteger(monitor.intervals)
    && monitor.intervals > 0
    ? monitor.intervals
    : null;
  const cronExpression = scheduleType !== 'interval'
    && typeof monitor.cronExpression === 'string'
    && monitor.cronExpression.trim()
    ? monitor.cronExpression.trim()
    : null;
  const instance = typeof monitor.instance === 'string' && monitor.instance.trim()
    ? monitor.instance.trim()
    : formatMonitorInstance(host, port);
  return {
    monitorId: monitor.id,
    app: monitor.app,
    resourceKind: appResourceKind(monitor.app),
    name: typeof monitor.name === 'string' && monitor.name.trim() ? monitor.name.trim() : `${monitor.app}-${monitor.id}`,
    instance,
    host: unbracketHost(host),
    port,
    database,
    scheduleType,
    intervals,
    cronExpression,
    status: typeof monitor.status === 'number' ? monitor.status : 0,
  };
}
