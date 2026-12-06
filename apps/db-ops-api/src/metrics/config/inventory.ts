import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { Resource } from '../../contracts/metrics/index.js';
import { normalizeServerOs } from '../../server-os-profile.js';
import { dbConnection, decryptData } from '../../db-connection.js';
import { assertCredentialUsable } from '../../credential-rotation.js';
import { authorizeDatabaseTarget } from '../../security/database-target-policy.js';
import { MysqlMetricStorage } from '../storage.js';
import { type Ref, rule } from '../policy/model.js';

async function readConnectedDamengVersion(pool: Pool | PoolConnection, id: number): Promise<string | undefined> {
  // The connection registry also depends on metric policy. Load it only on the
  // missing-version path so standalone policy processes can initialize first.
  const { databaseService } = await import('../../database-service.js');
  const connection = databaseService.getConnection(id);
  const version = connection?.damengServerVersion?.trim();
  if (connection?.db_type !== 'dameng' || !connection.connected || !connection.damengHandshakeAddress || !version
    || version.length > 64 || !/^\d+(?:\.\d+)+$/.test(version)) return undefined;

  // A cached handshake belongs to one target and credential. An asset edit or
  // credential rotation must leave applicability unknown until its own handshake.
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT host, port, username, database_name, password_encrypted
       FROM database_instances WHERE id = ? AND db_type = 'dameng' AND lifecycle_state = 'available'`, [id]);
  const target = rows[0];
  const config = connection.config;
  if (!target || target.host !== config.host || target.port !== config.port || target.username !== config.user
    || (target.database_name || undefined) !== (config.database || undefined)) return undefined;
  try {
    const password = decryptData(target.password_encrypted);
    assertCredentialUsable(password);
    if (password !== config.password) return undefined;
    const authorized = await authorizeDatabaseTarget({ host: config.host, port: config.port, dbType: 'dameng' },
      { allowManagedLoopback: true, allowManagedPort: true });
    if (authorized.address === connection.damengHandshakeAddress
      && databaseService.getConnection(id) === connection && connection.connected) {
      return version;
    }
  } catch { /* No usable credential or authorized target means no trusted version. */ }
}

/** Known resource metadata only; this is not proof of remote permissions or lifecycle. */
export async function configurationInventory(ref: Ref, executor?: Pool | PoolConnection): Promise<Resource> {
  const pool = executor ?? dbConnection.getPool(); rule(pool, 'POLICY_STORE_UNAVAILABLE', 503);
  const inventory = await new MysqlMetricStorage(pool as Pool).inventory(ref.type, String(ref.id));
  const resource: Resource = { type: ref.type, id: String(ref.id), attributes: {...inventory?.attributes} };
  const add = (key: string, value: unknown, source = 'resource_configuration') => {
    if (typeof value === 'string' && value) resource.attributes[key] = { value, observed_at: new Date().toISOString(), source };
  };
  if (ref.type === 'instance') {
    const [rows] = await pool.execute<RowDataPacket[]>('SELECT db_type, db_version FROM database_instances WHERE id = ?', [ref.id]);
    delete resource.attributes['db.engine'];delete resource.attributes['db.version'];
    const instance = rows[0];
    add('db.engine', instance?.db_type);
    if (instance?.db_type === 'dameng' && !instance.db_version) {
      add('db.version', await readConnectedDamengVersion(pool, ref.id), 'connection_handshake');
    } else {
      add('db.version', instance?.db_version);
    }
  } else if (ref.type === 'server') {
    const [rows] = await pool.execute<RowDataPacket[]>('SELECT os_type FROM servers WHERE id = ?', [ref.id]);
    const os = rows[0]?.os_type;
    delete resource.attributes['os.family'];
    if (normalizeServerOs(os)) add('os.family', 'linux');
  } else if (ref.type === 'network_device') {
    // Match the collector's credential precedence, without reading secret columns.
    // A stale observation must not supply today's configured protocol version.
    const [rows] = await pool.execute<RowDataPacket[]>(
      'SELECT protocol FROM network_device_credentials WHERE device_id = ? ORDER BY protocol LIMIT 1', [ref.id]);
    delete resource.attributes['snmp.version'];
    const protocol = rows[0]?.protocol;
    if (protocol === 'snmpv2c' || protocol === 'snmpv3') add('snmp.version', protocol === 'snmpv2c' ? '2' : '3');
  }
  return resource;
}
