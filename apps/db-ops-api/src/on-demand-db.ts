/** Shared on-demand database connection factory and version probe across MySQL, PostgreSQL, Oracle, and Dameng. */
import { databaseService, type DatabaseConfig, type DatabaseConnection } from './database-service.js';
import { instanceDatabaseService } from './instance-database-service.js';
import { assertCredentialUsable } from './credential-rotation.js';

export interface OnDemandInstanceLoaderResult { name: string; config: DatabaseConfig; }

export function createRegisteredInstanceLoader(): (id: number) => Promise<OnDemandInstanceLoaderResult | null> {
  return async (id: number) => {
    const instance = await instanceDatabaseService.getInstanceById(id);
    if (!instance || (instance.lifecycle_state && instance.lifecycle_state !== 'available')) return null;
    const password = await instanceDatabaseService.getInstancePassword(id);
    if (!password) return null;
    assertCredentialUsable(password);
    return {
      name: instance.name,
      config: {
        host: instance.host, port: instance.port, user: instance.username, password,
        database: instance.database_name || (instance.db_type === 'postgresql' ? 'postgres' : undefined),
        db_type: instance.db_type,
      },
    };
  };
}

export async function withOnDemandDatabaseConnection<T>(
  instanceId: number,
  fn: (conn: DatabaseConnection) => Promise<T>,
  options?: { signal?: AbortSignal; destroyOnError?: boolean },
): Promise<T | null> {
  if (typeof databaseService.withConnection === 'function' && databaseService.isOnDemandMode?.()) {
    return databaseService.withConnection(instanceId, fn, options);
  }
  const conn = databaseService.getConnection(instanceId);
  return conn ? fn(conn) : null;
}

export const listDatabasesOnDemand = (instanceId: number): Promise<string[] | null> =>
  databaseService.listDatabases(instanceId);

export async function probeInstanceOnDemand(instanceId: number): Promise<{ connected: boolean; version: string | null; dbType?: string }> {
  const instance = await instanceDatabaseService.getInstanceById(instanceId);
  if (!instance) return { connected: false, version: null };
  if (instance.lifecycle_state && instance.lifecycle_state !== 'available') throw new Error('INSTANCE_REMOVED');
  const password = await instanceDatabaseService.getInstancePassword(instanceId);
  if (!password) throw new Error('INSTANCE_PASSWORD_MISSING');
  let detectedVersion: string | null = null;
  const result = await databaseService.withConnection(instanceId, async (conn) => {
    detectedVersion = await databaseService.detectVersion(instanceId);
    return { connected: conn.connected, dbType: conn.db_type };
  }, { destroyOnError: true });
  if (!result?.connected) return { connected: false, version: null, dbType: instance.db_type };
  await instanceDatabaseService.markInstanceActive(instanceId);
  await instanceDatabaseService.recordDetectedVersion(instanceId, detectedVersion, instance.db_type);
  return { connected: true, version: detectedVersion, dbType: instance.db_type };
}
