import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatOracleConnectionError,
  isOracleClientError,
  ORACLE_CALL_TIMEOUT_MIN_CLIENT_VERSION,
  supportsOracleCallTimeout,
} from './oracle-client.js';

const requireFromHere = createRequire(import.meta.url);
const realOracleErrors = requireFromHere('oracledb/lib/errors.js') as {
  ERR_INVALID_SERVICE_NAME: number;
  getErr: (...args: unknown[]) => Error & { code?: string };
};

async function loadOracleClientWithMockDriver(initialThin = true) {
  vi.resetModules();
  const driver = {
    thin: initialThin,
    oracleClientVersion: initialThin ? 0 : 1919000000,
    oracleClientVersionString: initialThin ? '' : '19.19.0.0.0',
    initOracleClient: vi.fn(() => {
      driver.thin = false;
      driver.oracleClientVersion = 1919000000;
      driver.oracleClientVersionString = '19.19.0.0.0';
    }),
  };
  vi.doMock('oracledb', () => ({ default: driver }));
  const mod = await import('./oracle-client.js');
  return { ...mod, driver };
}

describe('Oracle client compatibility diagnostics', () => {
  afterEach(() => {
    vi.doUnmock('oracledb');
    vi.restoreAllMocks();
  });

  it('explains that Oracle 11g requires Thick mode when running in Thin mode', () => {
    const error = new Error('NJS-138: connections to this database server version are not supported by node-oracledb in Thin mode');
    expect(isOracleClientError(error)).toBe(true);
    expect(formatOracleConnectionError(error)).toContain('ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE');
  });

  it.each([
    'DPI-1047: Cannot locate a 64-bit Oracle Client library',
    'DPI-1047: Cannot locate a 64-bit Oracle Client library: mach-o file, but is an incompatible architecture',
    'DPI-1072: the Oracle Client library version is unsupported',
    'NJS-045: cannot load a node-oracledb Thick mode binary for Node.js',
    'NJS-067: a pre-built node-oracledb Thick mode binary was not found for darwin-arm64',
    'NJS-118: node-oracledb Thick mode cannot be enabled because a Thin mode connection has already been created',
  ])('classifies Instant Client load failure (%s) as ORACLE_THICK_MODE_UNAVAILABLE without double prefixing', (rawMessage) => {
    const wrapped = new Error(`ORACLE_THICK_MODE_UNAVAILABLE: ${rawMessage}`);
    expect(isOracleClientError(new Error(rawMessage))).toBe(true);
    expect(isOracleClientError(wrapped)).toBe(true);

    const formatted = formatOracleConnectionError(wrapped);
    expect(formatted).toContain('ORACLE_THICK_MODE_UNAVAILABLE');
    expect(formatted).toContain(rawMessage);
    expect(formatted.match(/ORACLE_THICK_MODE_UNAVAILABLE/g)).toHaveLength(1);
    // Formatting an already-formatted error stays idempotent.
    expect(formatOracleConnectionError(new Error(formatted))).toBe(formatted);
  });

  it('leaves target connection and authentication errors unlabelled by client diagnostics', () => {
    for (const raw of [
      'ORA-12541: TNS:no listener',
      'ORA-12543: TNS:destination host unreachable',
      'ORA-12514: TNS:listener does not currently know of service requested',
      'ORA-12170: TNS:Connect timeout occurred',
      'ORA-01017: invalid username/password; logon denied',
      'ORA-01045: user MONQUERY lacks CREATE SESSION privilege; logon denied',
      'NJS-125: "connectString" cannot be empty or undefined. Bequeath connections are not supported in Thin mode',
      'NJS-503: connection to host 192.0.2.10 port 1522 could not be established',
    ]) {
      expect(isOracleClientError(new Error(raw))).toBe(false);
      expect(formatOracleConnectionError(new Error(raw))).toBe(raw);
    }
  });

  it('preserves primary NJS-518 errors even when the invalid service name contains NJS-138, DPI-1047, or ORA-01017 (MAX-737 review)', () => {
    for (const serviceName of ['NJS-138', 'DPI-1047', 'ORA-01017', 'ORACLE_THICK_MODE_UNAVAILABLE']) {
      const driverError = realOracleErrors.getErr(
        realOracleErrors.ERR_INVALID_SERVICE_NAME,
        serviceName,
        '203.0.113.15',
        '1522',
        'conn123==',
      );
      expect(driverError.code).toBe('NJS-518');
      expect(isOracleClientError(driverError)).toBe(false);
      expect(formatOracleConnectionError(driverError)).toBe(driverError.message);

      // Plain message-only errors without a structured .code must also keep primary NJS-518 intact.
      const plainMessageError = new Error(driverError.message);
      expect(isOracleClientError(plainMessageError)).toBe(false);
      expect(formatOracleConnectionError(plainMessageError)).toBe(driverError.message);
    }
  });

  it('gates connection.callTimeout support on Thin mode or Oracle Client 18.1+ (MAX-737 review)', () => {
    expect(ORACLE_CALL_TIMEOUT_MIN_CLIENT_VERSION).toBe(1801000000);
    expect(supportsOracleCallTimeout({ thin: true, oracleClientVersion: 0 })).toBe(true);
    expect(supportsOracleCallTimeout({ thin: false, oracleClientVersion: 1801000000 })).toBe(true);
    expect(supportsOracleCallTimeout({ thin: false, oracleClientVersion: 1916000000 })).toBe(true);
    expect(supportsOracleCallTimeout({ thin: false, oracleClientVersion: 1202000100 })).toBe(false);
    expect(supportsOracleCallTimeout({ thin: false, oracleClientVersion: 1800000000 })).toBe(false);
    expect(supportsOracleCallTimeout({ thin: false, oracleClientVersion: 0 })).toBe(false);
    expect(supportsOracleCallTimeout({ thin: false, oracleClientVersion: undefined as unknown as number })).toBe(false);
  });

  it('does not latch Thin mode before dotenv/runtime config loads Thick mode settings (MAX-737)', async () => {
    const { initializeOracleClient, ensureOracleClientReady, getOracleClientStatus, driver } =
      await loadOracleClientWithMockDriver(true);

    // Module-load call before .env is loaded sees empty env and stays in Thin mode without latching.
    initializeOracleClient({});
    expect(driver.initOracleClient).not.toHaveBeenCalled();
    expect(getOracleClientStatus({})).toMatchObject({ mode: 'thin', clientVersion: null, initializationError: null });

    // Once .env/runtime config populates Thick settings, readiness initializes Thick mode on demand.
    const postDotenvEnv = {
      NODE_ORACLEDB_DRIVER_MODE: 'thick',
      NODE_ORACLEDB_CLIENT_LIB_DIR: '/opt/oracle/instantclient',
    };
    ensureOracleClientReady(postDotenvEnv);

    expect(driver.initOracleClient).toHaveBeenCalledTimes(1);
    expect(driver.initOracleClient).toHaveBeenCalledWith({ libDir: '/opt/oracle/instantclient' });
    expect(getOracleClientStatus(postDotenvEnv)).toMatchObject({
      mode: 'thick',
      requestedMode: 'thick',
      libDirConfigured: true,
      clientVersion: 1919000000,
      clientVersionString: '19.19.0.0.0',
      initializationError: null,
      configurationError: null,
    });
  });

  it('enables Thick mode when NODE_ORACLEDB_DRIVER_MODE is blank and libDir is set', async () => {
    const { ensureOracleClientReady, driver } = await loadOracleClientWithMockDriver(true);

    ensureOracleClientReady({
      NODE_ORACLEDB_DRIVER_MODE: '   ',
      NODE_ORACLEDB_CLIENT_LIB_DIR: '/opt/oracle/instantclient',
    });

    expect(driver.initOracleClient).toHaveBeenCalledWith({ libDir: '/opt/oracle/instantclient' });
  });

  it('keeps Thin mode when NODE_ORACLEDB_DRIVER_MODE=thin even if libDir is set', async () => {
    const { ensureOracleClientReady, getOracleClientStatus, driver } = await loadOracleClientWithMockDriver(true);
    const env = {
      NODE_ORACLEDB_DRIVER_MODE: 'thin',
      NODE_ORACLEDB_CLIENT_LIB_DIR: '/opt/oracle/instantclient',
    };

    ensureOracleClientReady(env);

    expect(driver.initOracleClient).not.toHaveBeenCalled();
    expect(getOracleClientStatus(env)).toMatchObject({
      mode: 'thin',
      requestedMode: 'thin',
      libDirConfigured: true,
      initializationError: null,
      configurationError: null,
    });
  });

  it('fails closed with ORACLE_DRIVER_MODE_INVALID for an unsupported driver mode value', async () => {
    const { ensureOracleClientReady, getOracleClientStatus, driver } = await loadOracleClientWithMockDriver(true);
    const env = { NODE_ORACLEDB_DRIVER_MODE: 'thik' };

    expect(() => ensureOracleClientReady(env)).toThrow(/ORACLE_DRIVER_MODE_INVALID/);
    expect(driver.initOracleClient).not.toHaveBeenCalled();
    expect(getOracleClientStatus(env).configurationError).toContain('ORACLE_DRIVER_MODE_INVALID');
  });

  it('surfaces Instant Client load failure as ORACLE_THICK_MODE_UNAVAILABLE on readiness checks', async () => {
    const { ensureOracleClientReady, getOracleClientStatus, driver } = await loadOracleClientWithMockDriver(true);
    driver.initOracleClient.mockImplementation(() => {
      throw new Error('DPI-1047: Cannot locate a 64-bit Oracle Client library: incompatible architecture');
    });
    const env = {
      NODE_ORACLEDB_DRIVER_MODE: 'thick',
      NODE_ORACLEDB_CLIENT_LIB_DIR: '/opt/oracle/instantclient',
    };

    expect(() => ensureOracleClientReady(env)).toThrow(/ORACLE_THICK_MODE_UNAVAILABLE.*DPI-1047/);
    // Repeated checks keep failing fast without retrying dlopen.
    expect(() => ensureOracleClientReady(env)).toThrow(/ORACLE_THICK_MODE_UNAVAILABLE.*DPI-1047/);
    expect(driver.initOracleClient).toHaveBeenCalledTimes(1);
    expect(getOracleClientStatus(env)).toMatchObject({
      mode: 'thin',
      initializationError: expect.stringContaining('DPI-1047'),
    });
  });

  it('loads dotenv/config before local API imports in server.ts so .env Thick settings apply at startup', () => {
    const serverSource = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
    const dotenvIndex = serverSource.indexOf("import 'dotenv/config';");
    const firstLocalImportIndex = serverSource.search(/^import\b[^;]*\bfrom\s+['"]\.\/src\//m);
    expect(dotenvIndex).toBeGreaterThanOrEqual(0);
    expect(firstLocalImportIndex).toBeGreaterThan(dotenvIndex);
  });
});
