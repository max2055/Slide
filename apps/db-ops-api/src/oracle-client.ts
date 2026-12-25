import oracledb from 'oracledb';
import { isOracleJdbcBridgeAvailable } from './oracle-jdbc-bridge.js';

const ORACLE_CLIENT_LOAD_CODES = new Set(['DPI-1047', 'DPI-1072', 'NJS-045', 'NJS-067', 'NJS-118', 'ORACLE_THICK_MODE_UNAVAILABLE']);
const ORACLE_LEGACY_THIN_CODES = new Set(['NJS-138', 'ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE']);
const ORACLE_DRIVER_MODE_INVALID_CODES = new Set(['ORACLE_DRIVER_MODE_INVALID']);
const PRIMARY_CODE_RE = /^(?:ORACLE_(?:LEGACY_SERVER_REQUIRES_THICK_MODE|THICK_MODE_UNAVAILABLE|DRIVER_MODE_INVALID)|NJS-\d{3}|DPI-\d{4}|ORA-\d{5})$/i;
const LEADING_CODE_RE = /^(?:连接失败[：:]\s*)?(ORACLE_(?:LEGACY_SERVER_REQUIRES_THICK_MODE|THICK_MODE_UNAVAILABLE|DRIVER_MODE_INVALID)|NJS-\d{3}|DPI-\d{4}|ORA-\d{5})(?=$|[\s:：,.)\]])/i;

export const ORACLE_CALL_TIMEOUT_MIN_CLIENT_VERSION = 1801000000;

export interface OracleClientStatus {
  mode: 'thick' | 'thin' | 'jdbc'; requestedMode: string | null; libDirConfigured: boolean; jdbcBridgeAvailable: boolean;
  clientVersion: number | null; clientVersionString: string | null; initializationError: string | null; configurationError: string | null;
}

let thickInitAttempted = false;
let initializationError: Error | undefined;
let configurationError: Error | undefined;

function extractPrimaryOracleErrorCode(error: unknown): string | null {
  if (error && typeof error === 'object') {
    const r = error as { code?: unknown; errorNum?: unknown };
    if (typeof r.code === 'string' && PRIMARY_CODE_RE.test(r.code.trim())) return r.code.trim().toUpperCase();
    if (typeof r.errorNum === 'number' && Number.isInteger(r.errorNum) && r.errorNum > 0) return `ORA-${String(r.errorNum).padStart(5, '0')}`;
  }
  const m = (error instanceof Error ? error.message : String(error ?? '')).trim().match(LEADING_CODE_RE);
  return m ? m[1].toUpperCase() : null;
}

export function supportsOracleCallTimeout(driver: Pick<typeof oracledb, 'thin' | 'oracleClientVersion'> = oracledb): boolean {
  return driver.thin || (typeof driver.oracleClientVersion === 'number' && driver.oracleClientVersion >= ORACLE_CALL_TIMEOUT_MIN_CLIENT_VERSION);
}

function parseOracleDriverEnv(env: NodeJS.ProcessEnv) {
  const rawMode = env.NODE_ORACLEDB_DRIVER_MODE?.trim() || undefined;
  return { rawMode, requestedMode: rawMode?.toLowerCase(), libDir: env.NODE_ORACLEDB_CLIENT_LIB_DIR?.trim() || undefined };
}

export const shouldUseOracleJdbcBridge = (env: NodeJS.ProcessEnv = process.env): boolean => parseOracleDriverEnv(env).requestedMode === 'jdbc';
export function canFallbackToOracleJdbcBridge(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = parseOracleDriverEnv(env).requestedMode;
  return mode !== 'thick' && mode !== 'thin' && isOracleJdbcBridgeAvailable(env);
}

export function initializeOracleClient(env: NodeJS.ProcessEnv = process.env): void {
  const { rawMode, requestedMode, libDir } = parseOracleDriverEnv(env);
  if (requestedMode !== undefined && requestedMode !== 'thick' && requestedMode !== 'thin' && requestedMode !== 'jdbc') {
    configurationError = new Error(`ORACLE_DRIVER_MODE_INVALID: Unsupported NODE_ORACLEDB_DRIVER_MODE="${rawMode}". Expected "thick", "thin", or "jdbc".`);
    return;
  }
  configurationError = undefined;
  if (requestedMode === 'jdbc' || !oracledb.thin || thickInitAttempted) return;
  if (!(requestedMode === 'thick' || (requestedMode === undefined && Boolean(libDir)))) return;

  thickInitAttempted = true;
  try {
    oracledb.initOracleClient(libDir ? { libDir } : {});
    initializationError = undefined;
    console.log(`[Oracle] Thick mode enabled${libDir ? ` (libDir=${libDir})` : ''}`);
  } catch (err) {
    initializationError = err instanceof Error ? err : new Error(String(err));
    console.error('[Oracle] Thick mode initialization failed:', initializationError.message);
  }
}

export function ensureOracleClientReady(env: NodeJS.ProcessEnv = process.env): void {
  initializeOracleClient(env);
  if (configurationError) throw configurationError;
  if (initializationError) throw new Error(`ORACLE_THICK_MODE_UNAVAILABLE: ${initializationError.message}`);
}

export function getOracleClientStatus(env: NodeJS.ProcessEnv = process.env): OracleClientStatus {
  const { requestedMode, libDir } = parseOracleDriverEnv(env);
  return {
    mode: requestedMode === 'jdbc' ? 'jdbc' : (oracledb.thin ? 'thin' : 'thick'),
    requestedMode: requestedMode ?? null, libDirConfigured: Boolean(libDir), jdbcBridgeAvailable: isOracleJdbcBridgeAvailable(env),
    clientVersion: typeof oracledb.oracleClientVersion === 'number' && oracledb.oracleClientVersion > 0 ? oracledb.oracleClientVersion : null,
    clientVersionString: typeof oracledb.oracleClientVersionString === 'string' && oracledb.oracleClientVersionString.trim() ? oracledb.oracleClientVersionString : null,
    initializationError: initializationError?.message ?? null, configurationError: configurationError?.message ?? null,
  };
}

export function isOracleClientError(error: unknown): boolean {
  const code = extractPrimaryOracleErrorCode(error);
  return Boolean(code && (ORACLE_LEGACY_THIN_CODES.has(code) || ORACLE_CLIENT_LOAD_CODES.has(code) || ORACLE_DRIVER_MODE_INVALID_CODES.has(code)));
}

export function formatOracleConnectionError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = extractPrimaryOracleErrorCode(error);
  if (!code || ORACLE_DRIVER_MODE_INVALID_CODES.has(code) || code === 'ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE') return message;
  if (code === 'NJS-138') {
    return 'ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE: Oracle 11g requires Thick mode. Configure NODE_ORACLEDB_DRIVER_MODE=thick, install Oracle Instant Client 19c or compatible, and set NODE_ORACLEDB_CLIENT_LIB_DIR (or LD_LIBRARY_PATH/DYLD_LIBRARY_PATH).';
  }
  if (ORACLE_CLIENT_LOAD_CODES.has(code)) {
    if (message.startsWith('ORACLE_THICK_MODE_UNAVAILABLE: Oracle Instant Client is not available.')) return message;
    return `ORACLE_THICK_MODE_UNAVAILABLE: Oracle Instant Client is not available. Install a compatible client matching the Node.js architecture and configure NODE_ORACLEDB_CLIENT_LIB_DIR (or LD_LIBRARY_PATH/DYLD_LIBRARY_PATH). Details: ${message.replace(/^ORACLE_THICK_MODE_UNAVAILABLE:\s*/i, '').trim()}`;
  }
  return message;
}
