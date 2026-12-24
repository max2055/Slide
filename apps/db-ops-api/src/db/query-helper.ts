import type mysql from 'mysql2/promise';
import { dbConnection } from '../db-connection.js';

export interface SqlExecutable {
  execute<T = any>(sql: string, values?: any): Promise<[T, any?]>;
}

export interface SqlTransactionalConnection extends SqlExecutable {
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
  destroy?(): void;
}

export interface SqlTransactionalPool<C extends SqlTransactionalConnection = SqlTransactionalConnection> extends SqlExecutable {
  getConnection(): Promise<C>;
}

export function requirePool(errorMessage = '数据库未连接', provider: () => mysql.Pool | null = () => dbConnection.getPool()): mysql.Pool {
  const pool = provider();
  if (!pool) throw new Error(errorMessage);
  return pool;
}

/**
 * Runs `fn` inside a MySQL transaction. If rollback fails, destroys the connection
 * instead of returning an unknown-state transaction back to the pool.
 */
export async function withTransaction<T, C extends SqlTransactionalConnection = mysql.PoolConnection>(
  pool: SqlTransactionalPool<C>,
  fn: (connection: C) => Promise<T>,
  options: {
    /** Return true to commit, false to rollback cleanly while returning the value. */
    shouldCommit?: (result: T) => boolean;
    onRollbackError?: (error: unknown) => void;
  } = {},
): Promise<T> {
  const connection = await pool.getConnection();
  let reusable = false;
  const rollbackSafe = async () => {
    try {
      await connection.rollback();
      reusable = true;
    } catch (rollbackErr) {
      options.onRollbackError?.(rollbackErr);
      try {
        connection.destroy?.();
      } catch {
        // Ignore secondary destroy errors; never release an unknown-state connection.
      }
    }
  };

  try {
    await connection.beginTransaction();
    const result = await fn(connection);
    if (options.shouldCommit && !options.shouldCommit(result)) {
      await rollbackSafe();
      return result;
    }
    await connection.commit();
    reusable = true;
    return result;
  } catch (error) {
    if (!reusable) await rollbackSafe();
    throw error;
  } finally {
    if (reusable) connection.release();
  }
}

export type UpdateColumnSpec<T, K extends keyof T = keyof T> =
  | readonly [K, string]
  | readonly [K, string, (value: NonNullable<T[K]> | T[K]) => unknown];

/**
 * Builds parameterized `col = ?` assignments from an allowlisted column mapping,
 * skipping keys whose value in `source` is `undefined`.
 */
export function buildUpdateSet<T extends Record<string, any>>(
  source: T,
  specs: readonly UpdateColumnSpec<T, any>[],
): { sets: string[]; values: any[] } {
  const sets: string[] = [];
  const values: any[] = [];
  for (const spec of specs) {
    const [key, column, transform] = spec;
    const raw = source[key];
    if (raw === undefined) continue;
    sets.push(`${column} = ?`);
    values.push(transform ? transform(raw as any) : raw);
  }
  return { sets, values };
}

export function parseJsonColumn<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return raw as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function batchInsert(
  executor: SqlExecutable,
  table: string,
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
  batchSize = 1000,
): Promise<void> {
  if (rows.length === 0) return;
  const rowPlaceholder = `(${columns.map(() => '?').join(', ')})`;
  const colList = columns.join(', ');
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    const placeholders = batch.map(() => rowPlaceholder).join(', ');
    await executor.execute(`INSERT INTO ${table} (${colList}) VALUES ${placeholders}`, batch.flat());
  }
}
