import { describe, expect, it, vi } from 'vitest';
import oracledb from 'oracledb';
import {
  createOracleJdbcPool,
  isOracle11gThinUnsupportedError,
  OracleJdbcBridgeSupervisor,
  resolveOracleJdbcRuntime,
  type OracleJdbcBridgeTransport,
} from './oracle-jdbc-bridge.js';

describe('Oracle JDBC subprocess bridge', () => {
  it('detects NJS-138 and ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE reliably', () => {
    expect(isOracle11gThinUnsupportedError(Object.assign(new Error('unsupported'), { code: 'NJS-138' }))).toBe(true);
    expect(isOracle11gThinUnsupportedError(new Error('NJS-138: connections to this database server version are not supported'))).toBe(true);
    expect(isOracle11gThinUnsupportedError(new Error('ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE: Oracle 11g'))).toBe(true);
    expect(isOracle11gThinUnsupportedError(new Error('ORA-01017: invalid username/password'))).toBe(false);
    expect(isOracle11gThinUnsupportedError(new Error('NJS-518: service NJS-138 not found'))).toBe(false);
    expect(isOracle11gThinUnsupportedError(Object.assign(new Error('NJS-518: service NJS-138'), { code: 'NJS-518' }))).toBe(false);
  });

  it('prefers native jlink JRE and compiled bridge JAR when present', () => {
    const existing = new Set([
      '/opt/oracle-bridge/jre/bin/java',
      '/opt/oracle-bridge/ojdbc8.jar',
      '/opt/oracle-bridge/oracle-jdbc-bridge.jar',
    ]);
    const spec = resolveOracleJdbcRuntime(
      { NODE_ENV: 'production' },
      {
        exists: (p) => existing.has(p),
        checkJava: (bin) => bin === '/opt/oracle-bridge/jre/bin/java',
        checkDockerImage: () => false,
      },
    );
    expect(spec).not.toBeNull();
    expect(spec!.mode).toBe('native');
    expect(spec!.command).toBe('/opt/oracle-bridge/jre/bin/java');
    expect(spec!.args).toContain('OracleJdbcBridge');
    expect(spec!.args.join(' ')).toContain('/opt/oracle-bridge/oracle-jdbc-bridge.jar');
    expect(spec!.args.join(' ')).toContain('/opt/oracle-bridge/ojdbc8.jar');
  });

  it('falls back to local dev Docker Java runtime only outside production when host JRE is absent', () => {
    const existing = new Set([
      '/tmp/bridge/ojdbc8.jar',
      '/tmp/bridge/oracle-jdbc-bridge.jar',
    ]);
    const devSpec = resolveOracleJdbcRuntime(
      {
        NODE_ENV: 'development',
        SLIDE_ORACLE_JDBC_JAR: '/tmp/bridge/ojdbc8.jar',
        SLIDE_ORACLE_JDBC_BRIDGE_JAR: '/tmp/bridge/oracle-jdbc-bridge.jar',
      },
      {
        exists: (p) => existing.has(p),
        checkJava: () => false,
        checkDockerImage: () => true,
      },
    );
    expect(devSpec?.mode).toBe('docker-dev');
    expect(devSpec?.command).toBe('docker');
    expect(devSpec?.args).toContain('--network');
    expect(devSpec?.args).toContain('host');

    const prodSpec = resolveOracleJdbcRuntime(
      {
        NODE_ENV: 'production',
        SLIDE_ORACLE_JDBC_JAR: '/tmp/bridge/ojdbc8.jar',
        SLIDE_ORACLE_JDBC_BRIDGE_JAR: '/tmp/bridge/oracle-jdbc-bridge.jar',
      },
      {
        exists: (p) => existing.has(p),
        checkJava: () => false,
        checkDockerImage: () => true,
      },
    );
    expect(prodSpec).toBeNull();
  });

  it('returns null when explicitly disabled via SLIDE_ORACLE_JDBC_BRIDGE_ENABLED=false', () => {
    const spec = resolveOracleJdbcRuntime(
      { SLIDE_ORACLE_JDBC_BRIDGE_ENABLED: 'false' },
      { exists: () => true, checkJava: () => true, checkDockerImage: () => true },
    );
    expect(spec).toBeNull();
  });

  it('forwards pool/connection lifecycle, binds, outFormat, callTimeout, break, commit, rollback, and close', async () => {
    const calls: Array<{ op: string; payload?: Record<string, unknown> }> = [];
    const registerConnection = vi.fn();
    const unregisterConnection = vi.fn();
    const transport: OracleJdbcBridgeTransport = {
      async request(op, payload) {
        calls.push({ op, payload });
        if (op === 'open') return { connId: 42, serverVersion: '11.2.0.4.0' };
        if (op === 'execute') return { rows: [['SYS']], metaData: [{ name: 'USERNAME' }], rowsAffected: 0 };
        return { ok: true };
      },
      registerConnection,
      unregisterConnection,
      shutdown: vi.fn(async () => undefined),
    };

    const pool = createOracleJdbcPool(
      { user: 'monquery', password: 'secret', connectString: '127.0.0.1:1521/orcl' },
      transport,
    );
    const conn = await pool.getConnection();
    expect(conn.oracleServerVersionString).toBe('11.2.0.4.0');
    expect(registerConnection).toHaveBeenCalledWith(42);

    conn.callTimeout = 5_000;
    const res = await conn.execute('SELECT * FROM ALL_USERS WHERE USERNAME = :u', ['SYS'], {
      maxRows: 10,
      autoCommit: false,
      outFormat: oracledb.OUT_FORMAT_OBJECT,
    });
    expect(res.rows).toEqual([['SYS']]);
    expect(calls[1]).toEqual({
      op: 'execute',
      payload: {
        connId: 42,
        sql: 'SELECT * FROM ALL_USERS WHERE USERNAME = :u',
        binds: ['SYS'],
        maxRows: 10,
        autoCommit: false,
        outFormat: 'object',
        timeoutMs: 5_000,
      },
    });

    await conn.commit();
    await conn.rollback();
    await conn.break();
    await pool.close(0);

    expect(calls.map(c => c.op)).toEqual(['open', 'execute', 'commit', 'rollback', 'break', 'close']);
    expect(unregisterConnection).toHaveBeenCalledWith(42);
  });

  it('supervises a real NDJSON child process, preserves ORA errorNum/code, and auto-reclaims on shutdown', async () => {
    // Use Node itself as a lightweight mock NDJSON worker to verify framing, error codes, and shutdown.
    const workerScript = `
      const rl = require('readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const req = JSON.parse(line);
        if (req.op === 'open') {
          console.log(JSON.stringify({ id: req.id, ok: true, data: { connId: 7, serverVersion: '11.2.0.4.0' } }));
        } else if (req.op === 'execute' && req.sql.includes('BAD_TABLE')) {
          console.log(JSON.stringify({ id: req.id, ok: false, error: { message: 'ORA-00942: table or view does not exist', errorNum: 942, code: 'ORA-00942', sqlState: '42000' } }));
        } else if (req.op === 'execute') {
          console.log(JSON.stringify({ id: req.id, ok: true, data: { metaData: [{ name: 'N' }], rows: [[1]] } }));
        } else if (req.op === 'close') {
          console.log(JSON.stringify({ id: req.id, ok: true, data: { closed: true } }));
        } else if (req.op === 'shutdown') {
          console.log(JSON.stringify({ id: req.id, ok: true, data: { shutdown: true } }));
          process.exit(0);
        }
      });
    `;

    const supervisor = new OracleJdbcBridgeSupervisor(
      () => ({
        mode: 'native',
        command: process.execPath,
        args: ['-e', workerScript],
        description: 'mock-node-worker',
      }),
      0,
    );

    const pool = createOracleJdbcPool(
      { user: 'u', password: 'p', connectString: '127.0.0.1:1521/orcl' },
      supervisor,
    );
    const conn = await pool.getConnection();
    const okRes = await conn.execute('SELECT 1 AS N FROM DUAL');
    expect(okRes).toEqual({ metaData: [{ name: 'N' }], rows: [[1]] });

    await expect(conn.execute('SELECT * FROM BAD_TABLE')).rejects.toMatchObject({
      message: 'ORA-00942: table or view does not exist',
      errorNum: 942,
      code: 'ORA-00942',
    });

    await pool.close(0);
    await supervisor.shutdown();
  });
});
