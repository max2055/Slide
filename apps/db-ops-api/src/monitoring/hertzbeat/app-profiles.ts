import { unbracketHost, type HertzBeatMetricApp, type HertzBeatResourceKind } from './bindings.js';
import type { HertzBeatMonitorDetail, HertzBeatMonitorParam } from './client.js';
import type { NetworkDeviceCredentials } from '../../network-devices/network-device-database-service.js';

export const ALLOWED_HERTZBEAT_APPS: readonly HertzBeatMetricApp[] = ['mysql', 'postgresql', 'oracle', 'dm', 'linux', 'ubuntu', 'centos', 'huawei_switch', 'snmp_if_mib'] as const;
export const ALLOWED_HERTZBEAT_APP_SET: ReadonlySet<string> = new Set(ALLOWED_HERTZBEAT_APPS);
export const MAX_DB_PASSWORD_UTF8_BYTES = 90;
export const DATABASE_PASSWORD_TOO_LONG = 'DATABASE_PASSWORD_TOO_LONG';
export const MAX_MONITOR_INSTANCE_LENGTH = 100;
export const MIN_COLLECTION_INTERVAL = 30;
export const MAX_COLLECTION_INTERVAL = 3600;
export const DEFAULT_COLLECTION_INTERVAL = 60;

export const PLAINTEXT_SECRET_PARAM_FIELDS: ReadonlySet<string> = new Set(['community', 'authPassphrase', 'privPassphrase']);
export const SNMP_CREDENTIAL_PARAM_FIELDS: ReadonlySet<string> = new Set(['community', 'username', 'authPasswordEncryption', 'authPassphrase', 'privPasswordEncryption', 'privPassphrase']);
export const DEFAULT_ONLY_MONITOR_PARAM_FIELDS: ReadonlySet<string> = new Set(['timeout', 'enableSshTunnel', 'sshShareConnection', 'reuseConnection', 'useProxy', 'contextName']);

export type CatalogMetricApp = 'mysql' | 'postgresql' | 'oracle' | 'dm' | 'linux' | 'huawei_switch' | 'snmp_if_mib';
export interface DatabaseProfileInput { dbType: string; host: string; port: number; databaseName?: string | null; username?: string | null; password?: string | null; }
export interface ServerProfileInput { osType: string; existingApp?: string | null; host: string; port: number; credentialType: 'password' | 'key'; username?: string | null; password?: string | null; }
export interface NetworkProfileInput { vendor: 'huawei' | 'cisco'; existingApp?: string | null; host: string; snmpPort: number; credentials: NetworkDeviceCredentials | null; }
export interface BuiltMonitorParams { app: HertzBeatMetricApp; params: HertzBeatMonitorParam[]; }
export type BuildParamsOutcome = { supported: true; value: BuiltMonitorParams; reason?: undefined } | { supported: false; reason: string; value?: undefined };
export interface MergeMonitorParamsOptions { updateSecrets: boolean; clearFields?: ReadonlySet<string>; preserveExistingFields?: ReadonlySet<string>; }
export interface AdoptableMonitorInfo {
  monitorId: number; app: HertzBeatMetricApp; resourceKind: HertzBeatResourceKind; name: string; instance: string;
  host: string; port: number; database: string | null; scheduleType: string; intervals: number | null; cronExpression: string | null; status: number;
}

const p = (field: string, paramValue: string | null, type = 1): HertzBeatMonitorParam => ({ field, type, paramValue });

export const catalogApp = (app: HertzBeatMetricApp): CatalogMetricApp => (app === 'ubuntu' || app === 'centos' ? 'linux' : app);
export const isServerApp = (app: string): app is 'linux' | 'ubuntu' | 'centos' => app === 'linux' || app === 'ubuntu' || app === 'centos';
export const isDatabaseApp = (app: string): app is 'mysql' | 'postgresql' | 'oracle' | 'dm' => app === 'mysql' || app === 'postgresql' || app === 'oracle' || app === 'dm';
export const isNetworkApp = (app: string): app is 'huawei_switch' | 'snmp_if_mib' => app === 'huawei_switch' || app === 'snmp_if_mib';
export const isAllowedHertzBeatApp = (app: unknown): app is HertzBeatMetricApp => typeof app === 'string' && ALLOWED_HERTZBEAT_APP_SET.has(app);
export const appResourceKind = (app: HertzBeatMetricApp): HertzBeatResourceKind => isDatabaseApp(app) ? 'instance' : isServerApp(app) ? 'server' : 'network-device';
export const isDatabasePasswordWithinLimit = (secret: string): boolean => Buffer.byteLength(secret, 'utf8') <= MAX_DB_PASSWORD_UTF8_BYTES;
export const assertDatabasePasswordLength = (secret: string): void => { if (!isDatabasePasswordWithinLimit(secret)) throw new Error(DATABASE_PASSWORD_TOO_LONG); };
export const formatMonitorInstance = (host: string, port: number): string => { const bare = unbracketHost(host.trim()); return bare.includes(':') ? `[${bare}]:${port}` : `${bare}:${port}`; };
export const databaseTypeForApp = (app: 'mysql' | 'postgresql' | 'oracle' | 'dm'): string => (app === 'dm' ? 'dameng' : app);

export function sanitizeMonitorName(prefix: string, label: string, ownerKey: string): string {
  const cleanLabel = label.trim().replace(/[\u0000-\u001f\u007f]/gu, '').replace(/[^a-zA-Z0-9\u4e00-\u9fa5_.-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 40);
  return (cleanLabel ? `${prefix}-${cleanLabel}-${ownerKey.slice(0, 12)}` : `${prefix}-${ownerKey}`).slice(0, 100);
}

export function resolveDatabaseApp(dbType: string): 'mysql' | 'postgresql' | 'oracle' | 'dm' | null {
  return dbType === 'mysql' || dbType === 'postgresql' || dbType === 'oracle' ? dbType : dbType === 'dameng' ? 'dm' : null;
}

export function resolveServerApp(osType: string, existingApp?: string | null): 'linux' | 'ubuntu' | 'centos' {
  if (existingApp && isServerApp(existingApp)) return existingApp;
  const lower = osType.trim().toLowerCase();
  return lower === 'ubuntu' ? 'ubuntu' : lower === 'centos' ? 'centos' : 'linux';
}

export function parseCollectionInterval(raw: unknown, fallback = DEFAULT_COLLECTION_INTERVAL): number {
  if (raw === undefined || raw === null) return fallback;
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/u.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
  if (!Number.isInteger(num) || num < MIN_COLLECTION_INTERVAL || num > MAX_COLLECTION_INTERVAL) throw new Error('MONITOR_INTERVAL_INVALID');
  return num;
}

export function buildDatabaseMonitorParams(input: DatabaseProfileInput): BuildParamsOutcome {
  const app = resolveDatabaseApp(input.dbType);
  if (!app) return { supported: false, reason: 'DATABASE_TYPE_UNSUPPORTED' };
  const username = (input.username ?? '').trim(), secret = input.password ?? '', database = (input.databaseName ?? '').trim();
  const bareHost = unbracketHost(input.host.trim()), urlHost = bareHost.includes(':') ? `[${bareHost}]` : bareHost;
  if (app === 'oracle' && !database) return { supported: false, reason: 'ORACLE_DATABASE_REQUIRED' };

  const base: HertzBeatMonitorParam[] = [p('host', bareHost), p('port', String(input.port), 0)];
  if (app === 'mysql') {
    base.push(p('timeout', '6000', 0), p('enableSshTunnel', 'false'), p('sshShareConnection', 'false'));
    if (database) base.push(p('database', database), p('url', `jdbc:mysql://${urlHost}:${input.port}/${database}`));
  } else if (app === 'postgresql') {
    base.push(p('timeout', '6000', 0), p('database', database || 'postgres'), p('enableSshTunnel', 'false'), p('sshShareConnection', 'false'));
  } else if (app === 'oracle') {
    base.push(p('timeout', '6000', 0), p('reuseConnection', 'true'), p('database', database), p('url', `jdbc:oracle:thin:@//${urlHost}:${input.port}/${database}`));
  } else {
    base.push(p('timeout', '3000', 0));
  }
  if (username) base.push(p('username', username));
  if (secret) base.push(p('password', secret, 2));
  return { supported: true, value: { app, params: base } };
}

export function buildServerMonitorParams(input: ServerProfileInput): BuildParamsOutcome {
  if (input.credentialType !== 'password') return { supported: false, reason: 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED' };
  const params: HertzBeatMonitorParam[] = [
    p('host', unbracketHost(input.host.trim())), p('port', String(input.port), 0),
    p('timeout', '6000', 0), p('reuseConnection', 'true'), p('useProxy', 'false'),
  ];
  const username = (input.username ?? '').trim();
  if (username) params.push(p('username', username));
  if (input.password) params.push(p('password', input.password, 2));
  return { supported: true, value: { app: resolveServerApp(input.osType, input.existingApp), params } };
}

export function buildNetworkMonitorParams(input: NetworkProfileInput): BuildParamsOutcome {
  const creds = input.credentials;
  if (!creds) return { supported: false, reason: 'SNMP_CREDENTIAL_REQUIRED' };
  const base: HertzBeatMonitorParam[] = [p('host', unbracketHost(input.host.trim())), p('port', String(input.snmpPort), 0), p('timeout', '6000', 0)];
  if (input.vendor === 'cisco' || input.existingApp === 'snmp_if_mib') {
    if (creds.protocol !== 'snmpv3' || creds.securityLevel !== 'authPriv' || creds.authProtocol !== 'SHA' || creds.privacyProtocol !== 'AES' || !creds.authSecret || !creds.privacySecret) {
      return { supported: false, reason: 'SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES' };
    }
    base.push(p('username', creds.username), p('authPassphrase', creds.authSecret), p('privPassphrase', creds.privacySecret));
    return { supported: true, value: { app: 'snmp_if_mib', params: base } };
  }
  if (creds.protocol === 'snmpv2c') {
    base.push(p('snmpVersion', '1'), ...(creds.community ? [p('community', creds.community)] : []));
    return { supported: true, value: { app: 'huawei_switch', params: base } };
  }
  if (creds.protocol === 'snmpv3') {
    if (creds.securityLevel !== 'authPriv' || !creds.username || !creds.authProtocol || !creds.authSecret || !creds.privacyProtocol || !creds.privacySecret) {
      return { supported: false, reason: 'HUAWEI_SWITCH_V3_REQUIRES_AUTHPRIV' };
    }
    base.push(
      p('snmpVersion', '3'), p('community', null), p('username', creds.username), p('contextName', null),
      p('authPasswordEncryption', creds.authProtocol === 'MD5' ? '0' : '1'), p('authPassphrase', creds.authSecret),
      p('privPasswordEncryption', creds.privacyProtocol === 'DES' ? '0' : '1'), p('privPassphrase', creds.privacySecret),
    );
    return { supported: true, value: { app: 'huawei_switch', params: base } };
  }
  return { supported: false, reason: 'SNMP_CREDENTIAL_REQUIRED' };
}

const SLASH_JDBC_URL_PATTERN = /^(jdbc:(?:mysql|postgresql|dm|mariadb):\/\/)(\[[^\]]+\]|[^/?#,@:;]+)(?::(\d+))?([/?;].*)?$/iu;
const ORACLE_SERVICE_JDBC_URL_PATTERN = /^(jdbc:oracle:thin:@\/\/)(\[[^\]]+\]|[^/?#,@:;]+)(?::(\d+))?([/?;].*)?$/iu;
const ORACLE_COLON_JDBC_URL_PATTERN = /^(jdbc:oracle:thin:@)(\[[^\]]+\]|[^/?#,@:;()]+):(\d+)([:/][^/?#,@:;()]+)([?].*)?$/iu;

export function rewriteJdbcUrlTarget(
  existingUrl: string,
  nextTarget: { host: string | null; port: string | null; database?: string | null },
  previousTarget?: { host?: string | null; port?: string | null; database?: string | null; portChanged?: boolean },
): string | null {
  const trimmed = existingUrl.trim();
  if (!trimmed || !nextTarget.host) return null;
  const bare = unbracketHost(nextTarget.host.trim()), formattedHost = bare.includes(':') ? `[${bare}]` : bare, nextPort = nextTarget.port?.trim() || null;

  const slashMatch = SLASH_JDBC_URL_PATTERN.exec(trimmed) ?? ORACLE_SERVICE_JDBC_URL_PATTERN.exec(trimmed);
  if (slashMatch) {
    const [, prefix, , existingPort, rawRest = ''] = slashMatch;
    const portSuffix = existingPort || previousTarget?.portChanged ? (nextPort ? `:${nextPort}` : existingPort ? `:${existingPort}` : '') : '';
    const prevDb = previousTarget?.database, nextDb = nextTarget.database;
    const dbPrefix = prevDb ? `/${prevDb}` : '';
    const updatedRest = prevDb && nextDb && prevDb !== nextDb && rawRest.startsWith(dbPrefix) && (rawRest[dbPrefix.length] === undefined || rawRest[dbPrefix.length] === '?' || rawRest[dbPrefix.length] === ';')
      ? `/${nextDb}${rawRest.slice(dbPrefix.length)}` : rawRest;
    return `${prefix}${formattedHost}${portSuffix}${updatedRest}`;
  }
  const oracleColonMatch = ORACLE_COLON_JDBC_URL_PATTERN.exec(trimmed);
  if (oracleColonMatch) {
    const [, prefix, , existingPort, dbPart, query = ''] = oracleColonMatch;
    const updatedDbPart = nextTarget.database && previousTarget?.database && nextTarget.database !== previousTarget.database && dbPart.slice(1) === previousTarget.database
      ? `${dbPart[0]}${nextTarget.database}` : dbPart;
    return `${prefix}${formattedHost}:${nextPort || existingPort}${updatedDbPart}${query}`;
  }
  return null;
}

export function mergeMonitorParams(existingParams: readonly HertzBeatMonitorParam[], desiredParams: readonly HertzBeatMonitorParam[], options: MergeMonitorParamsOptions): HertzBeatMonitorParam[] {
  const preserveFields = options.preserveExistingFields ?? DEFAULT_ONLY_MONITOR_PARAM_FIELDS;
  const existingByField = new Map(existingParams.filter((e) => typeof e.field === 'string').map((e) => [e.field, e]));
  const desiredByField = new Map(desiredParams.map((d) => [d.field, d]));
  const normTrim = (v: string | null | undefined) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const normHost = (v: string | null | undefined) => { const t = normTrim(v); return t ? unbracketHost(t) : null; };
  const prevHost = normHost(existingByField.get('host')?.paramValue), nextHost = normHost(desiredByField.get('host')?.paramValue);
  const prevPort = normTrim(existingByField.get('port')?.paramValue), nextPort = normTrim(desiredByField.get('port')?.paramValue);
  const prevDb = normTrim(existingByField.get('database')?.paramValue), nextDb = normTrim(desiredByField.get('database')?.paramValue);
  const portChanged = nextPort !== null && nextPort !== prevPort;
  const databaseChanged = !preserveFields.has('database') && nextDb !== null && prevDb !== null && nextDb !== prevDb;
  const targetChanged = (nextHost !== null && nextHost !== prevHost) || portChanged || databaseChanged;

  const merged: HertzBeatMonitorParam[] = [], handled = new Set<string>();
  for (const existing of existingParams) {
    const field = existing.field;
    if (typeof field !== 'string') continue;
    handled.add(field);
    const desired = desiredByField.get(field);
    if (existing.type === 2 || field === 'password') {
      if (options.updateSecrets && desired && typeof desired.paramValue === 'string' && desired.paramValue.length > 0 && !/^\*+$/u.test(desired.paramValue)) {
        merged.push({ ...existing, paramValue: desired.paramValue, type: existing.type ?? 2 });
      } else if (options.updateSecrets && options.clearFields?.has(field)) {
        merged.push({ ...existing, paramValue: null, type: existing.type ?? 2 });
      }
      continue;
    }
    if (PLAINTEXT_SECRET_PARAM_FIELDS.has(field)) {
      if (options.updateSecrets && desired && typeof desired.paramValue === 'string' && desired.paramValue.length > 0) {
        merged.push({ ...existing, paramValue: desired.paramValue, type: existing.type ?? desired.type ?? 1 });
      } else if (options.updateSecrets && options.clearFields?.has(field)) {
        merged.push({ ...existing, paramValue: null, type: existing.type ?? 1 });
      } else if (existing.paramValue !== undefined) {
        merged.push({ ...existing });
      }
      continue;
    }
    if (options.updateSecrets && options.clearFields?.has(field) && !desired) { merged.push({ ...existing, paramValue: null }); continue; }
    if (field === 'url') {
      const rewritten = targetChanged && typeof existing.paramValue === 'string' && existing.paramValue.trim()
        ? rewriteJdbcUrlTarget(existing.paramValue, { host: nextHost ?? prevHost, port: nextPort ?? prevPort, database: databaseChanged ? nextDb : undefined }, { host: prevHost, port: prevPort, database: prevDb, portChanged })
        : null;
      merged.push(rewritten !== null ? { ...existing, paramValue: rewritten, type: existing.type ?? desired?.type ?? 1 } : { ...existing });
      continue;
    }
    if (preserveFields.has(field)) {
      merged.push(existing.paramValue !== undefined || !desired ? { ...existing } : { ...existing, paramValue: desired.paramValue, type: existing.type ?? desired.type ?? 1 });
      continue;
    }
    merged.push(desired ? { ...existing, paramValue: desired.paramValue, type: existing.type ?? desired.type ?? 1 } : { ...existing });
  }
  for (const desired of desiredParams) {
    if (handled.has(desired.field)) continue;
    if ((desired.type === 2 || desired.field === 'password') && (!options.updateSecrets || !desired.paramValue || /^\*+$/u.test(desired.paramValue))) continue;
    if (PLAINTEXT_SECRET_PARAM_FIELDS.has(desired.field) && !options.updateSecrets) continue;
    merged.push({ ...desired });
  }
  return merged;
}

export function extractAdoptableMonitorInfo(detail: HertzBeatMonitorDetail): AdoptableMonitorInfo | null {
  const m = detail.monitor;
  if (!m || typeof m.id !== 'number' || !Number.isSafeInteger(m.id) || m.id <= 0 || !isAllowedHertzBeatApp(m.app)) return null;
  const paramMap = new Map(detail.params.filter((x): x is HertzBeatMonitorParam & { paramValue: string } => typeof x.field === 'string' && typeof x.paramValue === 'string').map((x) => [x.field, x.paramValue.trim()]));
  const host = paramMap.get('host') ?? '', port = Number(paramMap.get('port') ?? '');
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const scheduleType = typeof m.scheduleType === 'string' && m.scheduleType.trim() ? m.scheduleType.trim() : 'interval';
  return {
    monitorId: m.id, app: m.app, resourceKind: appResourceKind(m.app),
    name: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : `${m.app}-${m.id}`,
    instance: typeof m.instance === 'string' && m.instance.trim() ? m.instance.trim() : formatMonitorInstance(host, port),
    host: unbracketHost(host), port, database: paramMap.get('database') || null, scheduleType,
    intervals: scheduleType === 'interval' && typeof m.intervals === 'number' && Number.isSafeInteger(m.intervals) && m.intervals > 0 ? m.intervals : null,
    cronExpression: scheduleType !== 'interval' && typeof m.cronExpression === 'string' && m.cronExpression.trim() ? m.cronExpression.trim() : null,
    status: typeof m.status === 'number' ? m.status : 0,
  };
}
