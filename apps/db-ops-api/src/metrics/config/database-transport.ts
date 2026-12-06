import { instanceAccessLifecycle } from '../../resources/instance-access-lifecycle.js';
import { Client as PgClient } from 'pg';
import mysql from 'mysql2/promise';
import { createConnection } from 'node:net';
import dmdb from 'dmdb';
import type { DatabaseConnection } from '../../database-service.js';
import { getDamengServerVersion } from '../../dameng-server-version.js';
import { authorizeDatabaseTarget } from '../../security/database-target-policy.js';
import { AdapterError, type Transport } from '../packages/adapters.js';
import { bindDatabaseDriver } from '../database/collector.js';
import { postgresCounterTransport } from './postgres-counter.js';
import { mysqlCounterTransport, type MysqlCounterDiscovery } from './mysql-counter.js';
import { vendorCounterTransport, type VendorCounterState } from './vendor-counter.js';

const vendorCounters = new WeakMap<DatabaseConnection, VendorCounterState>();

/** Fixed package reads only. Dedicated sessions prevent trial timeouts changing a shared session. */
export function trialDatabaseTransport(
  connection: DatabaseConnection, mysqlCounters?: MysqlCounterDiscovery,
  damengTarget?: { address: string; version: string; isConnected(): boolean },
): Transport {
  const execute = (sql: string, timeout: number) => instanceAccessLifecycle.track(connection.id, async () => {
    await instanceAccessLifecycle.assertAvailable(connection.id);
    if (connection.db_type === 'oracle' && connection.oraclePool) {
      const client = await connection.oraclePool.getConnection();
      const close = instanceAccessLifecycle.ownTemporary(connection.id, () => client.close());
      try {
        await instanceAccessLifecycle.assertAvailable(connection.id); client.callTimeout = timeout;
        await client.execute('SET TRANSACTION READ ONLY');
        return await client.execute(sql);
      }
      finally { await close(); }
    }
    const config = connection.config;
    const target = await authorizeDatabaseTarget({ host: config.host, port: config.port, dbType: connection.db_type },
      { allowManagedLoopback: true, allowManagedPort: true });
    await instanceAccessLifecycle.assertAvailable(connection.id);
    if (connection.db_type === 'mysql') {
      const socket = createConnection({ host: target.address, port: target.port });
      const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
      const close = instanceAccessLifecycle.ownTemporary(connection.id, async () => { socket.destroy(); await closed; });
      try {
        const client = await mysql.createConnection({ stream: socket, user: config.user, password: config.password,
          database: config.database || undefined, connectTimeout: timeout, supportBigNumbers: true, bigNumberStrings: true });
        await instanceAccessLifecycle.assertAvailable(connection.id);
        const [rows] = await client.query({ sql, timeout });
        return { rows };
      } finally {
        // mysql2's query timeout fires before the command drains. Close our private socket
        // and await close before letting the caller release the shared resource reservation.
        await close();
      }
    }
    if (connection.db_type === 'postgresql') {
      const client = new PgClient({ host: target.address, port: target.port, user: config.user, password: config.password,
        database: config.database || 'postgres', connectionTimeoutMillis: timeout, statement_timeout: timeout });
      const close = instanceAccessLifecycle.ownTemporary(connection.id, () => client.end());
      try { await client.connect(); await instanceAccessLifecycle.assertAvailable(connection.id); return await client.query(sql); }
      finally { await close(); }
    }
    if (connection.db_type === 'dameng') {
      // Use the authorized literal address for the socket and reject an address
      // or version change before running any SQL based on the prior handshake.
      if (damengTarget && (target.address !== damengTarget.address || !damengTarget.isConnected())) {
        throw new AdapterError('connection_error');
      }
      const client = await dmdb.getConnection({ user: config.user, password: config.password,
        connectString: `${target.address}:${target.port}`, schema: config.database || undefined,
        connectTimeout: timeout, socketTimeout: timeout, sessionTimeout: Math.ceil(timeout / 1000), loginEncrypt: false });
      const close = instanceAccessLifecycle.ownTemporary(connection.id, () => client.close());
      try {
        await instanceAccessLifecycle.assertAvailable(connection.id);
        if (damengTarget && (!damengTarget.isConnected() || getDamengServerVersion(client)?.trim() !== damengTarget.version)) {
          throw new AdapterError('connection_error');
        }
        await client.execute('SET TRANSACTION READ ONLY');
        return await client.execute(sql);
      }
      finally { await close(); }
    }
    throw new AdapterError('connection_error');
  });
  if (connection.db_type === 'postgresql') return postgresCounterTransport(execute);
  if (connection.db_type === 'mysql' && mysqlCounters) return mysqlCounterTransport(execute, mysqlCounters);
  if (connection.db_type === 'oracle' || connection.db_type === 'dameng') {
    let state = vendorCounters.get(connection);
    if (!state) { state = {}; vendorCounters.set(connection, state); }
    const isOracle112 = connection.db_type === 'oracle' && /^11\.2(?:\.\d+)*$/.test(connection.oracleConnection?.oracleServerVersionString ?? '');
    return vendorCounterTransport(isOracle112 ? 'oracle-11.2' : connection.db_type, execute, state);
  }
  return bindDatabaseDriver(execute);
}
