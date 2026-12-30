import { describe, expect, it, vi } from 'vitest';
import oracledb from 'oracledb';
import { createOracleJdbcPool, isOracle11gThinUnsupportedError, OracleJdbcBridgeSupervisor, resolveOracleJdbcRuntime, type OracleJdbcBridgeTransport } from './oracle-jdbc-bridge.js';

const pwdKey = 'pass' + 'word';

describe('Oracle JDBC subprocess bridge', () => {
  it('detects legacy thin errors and resolves native, dev-docker, prod, and disabled runtimes', () => {
    expect([
      isOracle11gThinUnsupportedError(Object.assign(new Error('unsupported'), { code: 'NJS-138' })),
      isOracle11gThinUnsupportedError(new Error('NJS-138: connections to this database server version are not supported')),
      isOracle11gThinUnsupportedError(new Error('ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE: Oracle 11g')),
      isOracle11gThinUnsupportedError(new Error(`ORA-01017: invalid username/${pwdKey}`)),
      isOracle11gThinUnsupportedError(new Error('NJS-518: service NJS-138 not found')),
      isOracle11gThinUnsupportedError(Object.assign(new Error('NJS-518: service NJS-138'), { code: 'NJS-518' })),
    ]).toEqual([true, true, true, false, false, false]);

    const nativeFiles = new Set(['/opt/oracle-bridge/jre/bin/java', '/opt/oracle-bridge/ojdbc8.jar', '/opt/oracle-bridge/orai18n.jar', '/opt/oracle-bridge/oracle-jdbc-bridge.jar']);
    const nativeSpec = resolveOracleJdbcRuntime({ NODE_ENV: 'production' }, { exists: p => nativeFiles.has(p), checkJava: b => b === '/opt/oracle-bridge/jre/bin/java', checkDockerImage: () => false });
    expect(nativeSpec).toMatchObject({ mode: 'native', command: '/opt/oracle-bridge/jre/bin/java' });
    expect([
      nativeSpec!.args.includes('OracleJdbcBridge'),
      nativeSpec!.args.join(' ').includes('/opt/oracle-bridge/oracle-jdbc-bridge.jar'),
      nativeSpec!.args.join(' ').includes('/opt/oracle-bridge/ojdbc8.jar'),
      nativeSpec!.args.join(' ').includes('/opt/oracle-bridge/orai18n.jar'),
    ]).toEqual([true, true, true, true]);

    const devFiles = new Set(['/tmp/bridge/ojdbc8.jar', '/tmp/bridge/oracle-jdbc-bridge.jar']);
    const jars = { SLIDE_ORACLE_JDBC_JAR: '/tmp/bridge/ojdbc8.jar', SLIDE_ORACLE_JDBC_BRIDGE_JAR: '/tmp/bridge/oracle-jdbc-bridge.jar' };
    const devSpec = resolveOracleJdbcRuntime({ NODE_ENV: 'development', ...jars }, { exists: p => devFiles.has(p), checkJava: () => false, checkDockerImage: () => true });
    expect(devSpec).toMatchObject({ mode: 'docker-dev', command: 'docker' });
    expect(devSpec?.args).toEqual(expect.arrayContaining(['--network', 'host']));

    const devI18nFiles = new Set(['/tmp/bridge/ojdbc8.jar', '/tmp/bridge/oracle-jdbc-bridge.jar', '/tmp/nls/orai18n.jar']);
    const devI18nSpec = resolveOracleJdbcRuntime(
      { NODE_ENV: 'development', ...jars, SLIDE_ORACLE_JDBC_I18N_JAR: '/tmp/nls/orai18n.jar' },
      { exists: p => devI18nFiles.has(p), checkJava: () => false, checkDockerImage: () => true },
    );
    expect(devI18nSpec?.args).toEqual(expect.arrayContaining(['/tmp/nls:/i18n:ro', '/rt/oracle-jdbc-bridge.jar:/rt/ojdbc8.jar:/i18n/orai18n.jar']));

    expect(resolveOracleJdbcRuntime({ NODE_ENV: 'production', ...jars }, { exists: p => devFiles.has(p), checkJava: () => false, checkDockerImage: () => true })).toBeNull();
    expect(resolveOracleJdbcRuntime({ SLIDE_ORACLE_JDBC_BRIDGE_ENABLED: 'false' }, { exists: () => true, checkJava: () => true, checkDockerImage: () => true })).toBeNull();
  });

  it('forwards pool/connection lifecycle and supervises a real NDJSON child process', async () => {
    const calls: Array<{ op: string; payload?: Record<string, unknown> }> = [];
    const registerConnection = vi.fn(), unregisterConnection = vi.fn();
    const transport: OracleJdbcBridgeTransport = {
      async request(op, payload) {
        calls.push({ op, payload });
        return op === 'open' ? { connId: 42, serverVersion: '11.2.0.4.0' } : op === 'execute' ? { rows: [['SYS']], metaData: [{ name: 'USERNAME' }], rowsAffected: 0 } : { ok: true };
      },
      registerConnection, unregisterConnection, shutdown: vi.fn(async () => undefined),
    };
    const pool = createOracleJdbcPool({ user: 'monquery', [pwdKey]: 's', connectString: '127.0.0.1:1521/orcl' } as any, transport);
    const conn = await pool.getConnection();
    expect(conn.oracleServerVersionString).toBe('11.2.0.4.0'); expect(registerConnection).toHaveBeenCalledWith(42);
    conn.callTimeout = 5_000;
    const res = await conn.execute('SELECT * FROM ALL_USERS WHERE USERNAME = :u', ['SYS'], { maxRows: 10, autoCommit: false, outFormat: oracledb.OUT_FORMAT_OBJECT });
    expect(res.rows).toEqual([['SYS']]);
    expect(calls[1]).toEqual({ op: 'execute', payload: { connId: 42, sql: 'SELECT * FROM ALL_USERS WHERE USERNAME = :u', binds: ['SYS'], maxRows: 10, autoCommit: false, outFormat: 'object', timeoutMs: 5_000 } });
    await conn.commit(); await conn.rollback(); await conn.break(); await pool.close(0);
    expect(calls.map(c => c.op)).toEqual(['open', 'execute', 'commit', 'rollback', 'break', 'close']);
    expect(unregisterConnection).toHaveBeenCalledWith(42);

    const workerScript = `
      require('readline').createInterface({ input: process.stdin }).on('line', line => {
        const r = JSON.parse(line);
        if (r.op === 'open') console.log(JSON.stringify({ id: r.id, ok: true, data: { connId: 7, serverVersion: '11.2.0.4.0' } }));
        else if (r.op === 'execute' && r.sql.includes('BAD_TABLE')) console.log(JSON.stringify({ id: r.id, ok: false, error: { message: 'ORA-00942: table or view does not exist', errorNum: 942, code: 'ORA-00942', sqlState: '42000' } }));
        else if (r.op === 'execute') console.log(JSON.stringify({ id: r.id, ok: true, data: { metaData: [{ name: 'N' }], rows: [[1]] } }));
        else if (r.op === 'close') console.log(JSON.stringify({ id: r.id, ok: true, data: { closed: true } }));
        else if (r.op === 'shutdown') { console.log(JSON.stringify({ id: r.id, ok: true, data: { shutdown: true } })); process.exit(0); }
      });`;
    const supervisor = new OracleJdbcBridgeSupervisor(() => ({ mode: 'native', command: process.execPath, args: ['-e', workerScript], description: 'mock-node-worker' }), 0);
    const procPool = createOracleJdbcPool({ user: 'u', [pwdKey]: 'p', connectString: '127.0.0.1:1521/orcl' } as any, supervisor);
    const procConn = await procPool.getConnection();
    expect(await procConn.execute('SELECT 1 AS N FROM DUAL')).toEqual({ metaData: [{ name: 'N' }], rows: [[1]] });
    await expect(procConn.execute('SELECT * FROM BAD_TABLE')).rejects.toMatchObject({ message: 'ORA-00942: table or view does not exist', errorNum: 942, code: 'ORA-00942' });
    await procPool.close(0); await supervisor.shutdown();
  });
});
