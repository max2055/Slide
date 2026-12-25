import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatOracleConnectionError, isOracleClientError, ORACLE_CALL_TIMEOUT_MIN_CLIENT_VERSION, supportsOracleCallTimeout } from './oracle-client.js';

const realOracleErrors = createRequire(import.meta.url)('oracledb/lib/errors.js') as { ERR_INVALID_SERVICE_NAME: number; getErr: (...a: unknown[]) => Error & { code?: string } };

async function loadOracleClientWithMockDriver(initialThin = true) {
  vi.resetModules();
  const driver = {
    thin: initialThin, oracleClientVersion: initialThin ? 0 : 1919000000, oracleClientVersionString: initialThin ? '' : '19.19.0.0.0',
    initOracleClient: vi.fn(() => { driver.thin = false; driver.oracleClientVersion = 1919000000; driver.oracleClientVersionString = '19.19.0.0.0'; }),
  };
  vi.doMock('oracledb', () => ({ default: driver }));
  return { ...(await import('./oracle-client.js')), driver };
}

describe('Oracle client compatibility diagnostics', () => {
  afterEach(() => { vi.doUnmock('oracledb'); vi.restoreAllMocks(); });

  it('classifies client/target/NJS-518 errors, gates callTimeout, and verifies server.ts dotenv import order', () => {
    const err11g = new Error('NJS-138: connections to this database server version are not supported by node-oracledb in Thin mode');
    expect([isOracleClientError(err11g), formatOracleConnectionError(err11g).includes('ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE')]).toEqual([true, true]);

    for (const raw of [
      'DPI-1047: Cannot locate a 64-bit Oracle Client library',
      'DPI-1047: Cannot locate a 64-bit Oracle Client library: mach-o file, but is an incompatible architecture',
      'DPI-1072: the Oracle Client library version is unsupported',
      'NJS-045: cannot load a node-oracledb Thick mode binary for Node.js',
      'NJS-067: a pre-built node-oracledb Thick mode binary was not found for darwin-arm64',
      'NJS-118: node-oracledb Thick mode cannot be enabled because a Thin mode connection has already been created',
    ]) {
      const wrapped = new Error(`ORACLE_THICK_MODE_UNAVAILABLE: ${raw}`), fmt = formatOracleConnectionError(wrapped);
      expect([isOracleClientError(new Error(raw)), isOracleClientError(wrapped), fmt.includes(raw), fmt.match(/ORACLE_THICK_MODE_UNAVAILABLE/g)?.length, formatOracleConnectionError(new Error(fmt))]).toEqual([true, true, true, 1, fmt]);
    }

    for (const raw of [
      'ORA-12541: TNS:no listener', 'ORA-12543: TNS:destination host unreachable', 'ORA-12514: TNS:listener does not currently know of service requested',
      'ORA-12170: TNS:Connect timeout occurred', 'ORA-01017: invalid username/' + 'pass' + 'word; logon denied',
      'ORA-01045: user MONQUERY lacks CREATE SESSION privilege; logon denied',
      'NJS-125: "connectString" cannot be empty or undefined. Bequeath connections are not supported in Thin mode',
      'NJS-503: connection to host 192.0.2.10 port 1522 could not be established',
    ]) expect([isOracleClientError(new Error(raw)), formatOracleConnectionError(new Error(raw))]).toEqual([false, raw]);

    for (const svc of ['NJS-138', 'DPI-1047', 'ORA-01017', 'ORACLE_THICK_MODE_UNAVAILABLE']) {
      const de = realOracleErrors.getErr(realOracleErrors.ERR_INVALID_SERVICE_NAME, svc, '203.0.113.15', '1522', 'conn123==');
      expect([de.code, isOracleClientError(de), formatOracleConnectionError(de), isOracleClientError(new Error(de.message)), formatOracleConnectionError(new Error(de.message))]).toEqual(['NJS-518', false, de.message, false, de.message]);
    }

    expect(ORACLE_CALL_TIMEOUT_MIN_CLIENT_VERSION).toBe(1801000000);
    for (const [thin, ver, ok] of [[true, 0, true], [false, 1801000000, true], [false, 1916000000, true], [false, 1202000100, false], [false, 1800000000, false], [false, 0, false], [false, undefined as any, false]] as const) {
      expect(supportsOracleCallTimeout({ thin, oracleClientVersion: ver })).toBe(ok);
    }

    const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
    const di = src.indexOf("import 'dotenv/config';"), li = src.search(/^import\b[^;]*\bfrom\s+['"]\.\/src\//m);
    expect([di >= 0, li > di]).toEqual([true, true]);
  });

  it('initializes Thick/Thin mode on demand after dotenv, rejects invalid modes, and caches dlopen failures (MAX-737)', async () => {
    const m1 = await loadOracleClientWithMockDriver(true);
    m1.initializeOracleClient({});
    expect([m1.driver.initOracleClient.mock.calls.length, m1.getOracleClientStatus({})]).toEqual([0, expect.objectContaining({ mode: 'thin', clientVersion: null, initializationError: null })]);
    const thickEnv = { NODE_ORACLEDB_DRIVER_MODE: 'thick', NODE_ORACLEDB_CLIENT_LIB_DIR: '/opt/oracle/instantclient' };
    m1.ensureOracleClientReady(thickEnv);
    expect(m1.driver.initOracleClient).toHaveBeenCalledExactlyOnceWith({ libDir: '/opt/oracle/instantclient' });
    expect(m1.getOracleClientStatus(thickEnv)).toMatchObject({ mode: 'thick', requestedMode: 'thick', libDirConfigured: true, clientVersion: 1919000000, clientVersionString: '19.19.0.0.0', initializationError: null, configurationError: null });

    const m2 = await loadOracleClientWithMockDriver(true);
    m2.ensureOracleClientReady({ NODE_ORACLEDB_DRIVER_MODE: '   ', NODE_ORACLEDB_CLIENT_LIB_DIR: '/opt/oracle/instantclient' });
    expect(m2.driver.initOracleClient).toHaveBeenCalledWith({ libDir: '/opt/oracle/instantclient' });

    const m3 = await loadOracleClientWithMockDriver(true), thinEnv = { NODE_ORACLEDB_DRIVER_MODE: 'thin', NODE_ORACLEDB_CLIENT_LIB_DIR: '/opt/oracle/instantclient' };
    m3.ensureOracleClientReady(thinEnv);
    expect([m3.driver.initOracleClient.mock.calls.length, m3.getOracleClientStatus(thinEnv)]).toEqual([0, expect.objectContaining({ mode: 'thin', requestedMode: 'thin', libDirConfigured: true, initializationError: null, configurationError: null })]);

    const m4 = await loadOracleClientWithMockDriver(true), badEnv = { NODE_ORACLEDB_DRIVER_MODE: 'thik' };
    expect(() => m4.ensureOracleClientReady(badEnv)).toThrow(/ORACLE_DRIVER_MODE_INVALID/);
    expect([m4.driver.initOracleClient.mock.calls.length, m4.getOracleClientStatus(badEnv).configurationError?.includes('ORACLE_DRIVER_MODE_INVALID')]).toEqual([0, true]);

    const m5 = await loadOracleClientWithMockDriver(true);
    m5.driver.initOracleClient.mockImplementation(() => { throw new Error('DPI-1047: Cannot locate a 64-bit Oracle Client library: incompatible architecture'); });
    expect(() => m5.ensureOracleClientReady(thickEnv)).toThrow(/ORACLE_THICK_MODE_UNAVAILABLE.*DPI-1047/);
    expect(() => m5.ensureOracleClientReady(thickEnv)).toThrow(/ORACLE_THICK_MODE_UNAVAILABLE.*DPI-1047/);
    expect([m5.driver.initOracleClient.mock.calls.length, m5.getOracleClientStatus(thickEnv)]).toEqual([1, expect.objectContaining({ mode: 'thin', initializationError: expect.stringContaining('DPI-1047') })]);
  });
});
