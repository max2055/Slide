import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { Resource } from '../../contracts/metrics/index.js';
import { normalizeServerOs } from '../../server-os-profile.js';
import { dbConnection, decryptData } from '../../db-connection.js';
import { assertCredentialUsable } from '../../credential-rotation.js';
import { authorizeDatabaseTarget } from '../../security/database-target-policy.js';
import { MysqlMetricStorage } from '../storage.js';
import { type Ref, rule } from '../policy/model.js';
import { damengTargetIdentity } from '../bindings/target-identity.js';

interface DamengTarget {
  address: string;
  version: string;
  identity: string;
  isConnected(): boolean;
  isCurrent(): Promise<boolean>;
}

// Request-local evidence. The Resource contract and its serialized attributes
// never carry the internal target address or its connection identity.
const damengTargets = new WeakMap<Resource, DamengTarget>();

export function getDamengTarget(resource: Resource): DamengTarget | undefined {
  return damengTargets.get(resource);
}

async function readDamengTarget(ref: Ref, row: RowDataPacket): Promise<DamengTarget | undefined> {
  // The connection registry also depends on metric policy. Load it only on the
  // Dameng path so standalone policy processes can initialize first.
  if (row.lifecycle_state !== 'available') return undefined;
  const { databaseService } = await import('../../database-service.js');
  const connection = databaseService.getConnection(ref.id);
  const address = connection?.damengHandshakeAddress;
  const version = connection?.damengServerVersion?.trim();
  if (connection?.db_type !== 'dameng' || !connection.connected || !address || !version
    || version.length > 64 || !/^\d+(?:\.\d+)+$/.test(version)) return undefined;

  const config = connection.config;
  if (row.host !== config.host || row.port !== config.port || row.username !== config.user
    || (row.database_name || undefined) !== (config.database || undefined)) return undefined;
  try {
    const password = decryptData(row.password_encrypted);
    assertCredentialUsable(password);
    if (password !== config.password) return undefined;
  } catch { return undefined; }

  const isConnected = () => databaseService.getConnection(ref.id) === connection && connection.connected;
  const isCurrent = async () => {
    if (!isConnected()) return false;
    try {
      const authorized = await authorizeDatabaseTarget({ host: row.host, port: row.port, dbType: 'dameng' },
        { allowManagedLoopback: true, allowManagedPort: true });
      return authorized.address === address && isConnected();
    } catch { return false; }
  };
  if (await isCurrent()) return { address, version, identity: damengTargetIdentity(ref, row, { address, version }), isConnected, isCurrent };
}

/** Known resource metadata only; this is not proof of remote permissions or lifecycle. */
export async function configurationInventory(
  ref: Ref, executor?: Pool | PoolConnection, damengVersion: 'handshake' | 'configured' = 'handshake',
): Promise<Resource> {
  const pool = executor ?? dbConnection.getPool(); rule(pool, 'POLICY_STORE_UNAVAILABLE', 503);
  const inventory = await new MysqlMetricStorage(pool as Pool).inventory(ref.type, String(ref.id));
  const resource: Resource = { type: ref.type, id: String(ref.id), attributes: {...inventory?.attributes} };
  const add = (key: string, value: unknown, source = 'resource_configuration') => {
    if (typeof value === 'string' && value) resource.attributes[key] = { value, observed_at: new Date().toISOString(), source };
  };
  if (ref.type === 'instance') {
    const [rows] = await pool.execute<RowDataPacket[]>(
      `SELECT db_type, db_version, lifecycle_state, host, port, username, database_name,
              CASE WHEN db_type = 'dameng' THEN password_encrypted END AS password_encrypted
         FROM database_instances WHERE id = ?`, [ref.id]);
    delete resource.attributes['db.engine'];delete resource.attributes['db.version'];
    const instance = rows[0];
    add('db.engine', instance?.db_type);
    if (instance?.db_type === 'dameng' && damengVersion === 'handshake') {
      // Both applicability and execution depend on the version verified for
      // this endpoint and credential. Saved metadata can outlive either.
      const target = await readDamengTarget(ref, instance);
      if (target) {
        damengTargets.set(resource, target);
        add('db.version', target.version, 'connection_handshake');
      }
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
