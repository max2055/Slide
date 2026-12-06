import oracledb from 'oracledb';

// Calibrated to locked node-oracledb@6.10.0 lib/errors.js:
// - DPI-1047 / DPI-1072: Instant Client missing, incompatible arch, or unsupported version
// - NJS-045 / NJS-067: Thick mode native binary cannot be loaded / missing
// - NJS-118: Thick mode cannot be enabled because a Thin mode connection was already created
const ORACLE_CLIENT_LOAD_ERROR_PATTERN = /\b(?:DPI-1047|DPI-1072|NJS-045|NJS-067|NJS-118|ORACLE_THICK_MODE_UNAVAILABLE)\b/;
const ORACLE_LEGACY_THIN_ERROR_PATTERN = /\b(?:NJS-138|ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE)\b/;
const ORACLE_DRIVER_MODE_INVALID_PATTERN = /\bORACLE_DRIVER_MODE_INVALID\b/;

/**
 * node-oracledb supports connection.callTimeout natively in Thin mode and in
 * Thick mode when Oracle Client library is 18.1 or later (1801000000).
 * Older Thick clients (e.g. 12.2, which can connect to Oracle 11.2) throw
 * DPI-1050 if callTimeout is assigned.
 */
export const ORACLE_CALL_TIMEOUT_MIN_CLIENT_VERSION = 1801000000;

export function supportsOracleCallTimeout(
  driver: Pick<typeof oracledb, 'thin' | 'oracleClientVersion'> = oracledb,
): boolean {
  if (driver.thin) return true;
  return typeof driver.oracleClientVersion === 'number'
    && driver.oracleClientVersion >= ORACLE_CALL_TIMEOUT_MIN_CLIENT_VERSION;
}

export interface OracleClientStatus {
  mode: 'thick' | 'thin';
  requestedMode: string | null;
  libDirConfigured: boolean;
  clientVersion: number | null;
  clientVersionString: string | null;
  initializationError: string | null;
  configurationError: string | null;
}

let thickInitAttempted = false;
let initializationError: Error | undefined;
let configurationError: Error | undefined;

function parseOracleDriverEnv(env: NodeJS.ProcessEnv): {
  rawMode?: string;
  requestedMode?: string;
  libDir?: string;
} {
  const rawMode = env.NODE_ORACLEDB_DRIVER_MODE?.trim() || undefined;
  const requestedMode = rawMode?.toLowerCase();
  const libDir = env.NODE_ORACLEDB_CLIENT_LIB_DIR?.trim() || undefined;
  return { rawMode, requestedMode, libDir };
}

/**
 * node-oracledb 6 defaults to Thin mode, which cannot connect to Oracle 11g.
 * Thick mode is opt-in in source deployments because Oracle Instant Client is
 * separately licensed; the production API image bundles a validated ARM64
 * client and enables Thick mode through its image/Compose defaults.
 */
export function initializeOracleClient(env: NodeJS.ProcessEnv = process.env): void {
  const { rawMode, requestedMode, libDir } = parseOracleDriverEnv(env);
  if (requestedMode !== undefined && requestedMode !== 'thick' && requestedMode !== 'thin') {
    configurationError = new Error(
      `ORACLE_DRIVER_MODE_INVALID: Unsupported NODE_ORACLEDB_DRIVER_MODE="${rawMode}". Expected "thick" or "thin".`,
    );
    return;
  }
  configurationError = undefined;

  if (!oracledb.thin || thickInitAttempted) return;

  const shouldUseThick = requestedMode === 'thick' || (requestedMode === undefined && Boolean(libDir));
  if (!shouldUseThick) {
    // Do not latch Thin mode here so dotenv/runtime config loaded after module
    // import can still initialize Thick mode before the first Oracle connection.
    return;
  }

  thickInitAttempted = true;
  try {
    oracledb.initOracleClient(libDir ? { libDir } : {});
    initializationError = undefined;
    console.log(`[Oracle] Thick mode enabled${libDir ? ` (libDir=${libDir})` : ''}`);
  } catch (error) {
    initializationError = error instanceof Error ? error : new Error(String(error));
    console.error('[Oracle] Thick mode initialization failed:', initializationError.message);
  }
}

export function ensureOracleClientReady(env: NodeJS.ProcessEnv = process.env): void {
  initializeOracleClient(env);
  if (configurationError) {
    throw configurationError;
  }
  if (initializationError) {
    throw new Error(`ORACLE_THICK_MODE_UNAVAILABLE: ${initializationError.message}`);
  }
}

export function getOracleClientStatus(env: NodeJS.ProcessEnv = process.env): OracleClientStatus {
  const { requestedMode, libDir } = parseOracleDriverEnv(env);
  const clientVersion = typeof oracledb.oracleClientVersion === 'number' && oracledb.oracleClientVersion > 0
    ? oracledb.oracleClientVersion
    : null;
  const clientVersionString = typeof oracledb.oracleClientVersionString === 'string' && oracledb.oracleClientVersionString.trim().length > 0
    ? oracledb.oracleClientVersionString
    : null;
  return {
    mode: oracledb.thin ? 'thin' : 'thick',
    requestedMode: requestedMode ?? null,
    libDirConfigured: Boolean(libDir),
    clientVersion,
    clientVersionString,
    initializationError: initializationError?.message ?? null,
    configurationError: configurationError?.message ?? null,
  };
}

export function isOracleClientError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return ORACLE_LEGACY_THIN_ERROR_PATTERN.test(message)
    || ORACLE_CLIENT_LOAD_ERROR_PATTERN.test(message)
    || ORACLE_DRIVER_MODE_INVALID_PATTERN.test(message);
}

export function formatOracleConnectionError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (ORACLE_DRIVER_MODE_INVALID_PATTERN.test(message)) {
    return message;
  }
  if (message.includes('ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE')) {
    return message;
  }
  if (message.includes('NJS-138')) {
    return 'ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE: Oracle 11g requires Thick mode. Configure NODE_ORACLEDB_DRIVER_MODE=thick, install Oracle Instant Client 19c or compatible, and set NODE_ORACLEDB_CLIENT_LIB_DIR (or LD_LIBRARY_PATH/DYLD_LIBRARY_PATH).';
  }
  if (ORACLE_CLIENT_LOAD_ERROR_PATTERN.test(message)) {
    if (message.startsWith('ORACLE_THICK_MODE_UNAVAILABLE: Oracle Instant Client is not available.')) {
      return message;
    }
    const detail = message.replace(/^ORACLE_THICK_MODE_UNAVAILABLE:\s*/i, '').trim();
    return `ORACLE_THICK_MODE_UNAVAILABLE: Oracle Instant Client is not available. Install a compatible client matching the Node.js architecture and configure NODE_ORACLEDB_CLIENT_LIB_DIR (or LD_LIBRARY_PATH/DYLD_LIBRARY_PATH). Details: ${detail}`;
  }
  return message;
}
