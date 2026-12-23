import type { Pool, PoolConnection } from 'mysql2/promise';

export interface RecordedSqlCall {
  method: 'execute' | 'query';
  sql: string;
  values: unknown[];
}

export type SqlMatcher = string | RegExp | ((sql: string, values: unknown[]) => boolean);

export type SqlHandlerResult =
  | [unknown, unknown?]
  | ((sql: string, values: unknown[]) => [unknown, unknown?] | Promise<[unknown, unknown?]>);

export interface SqlRoute {
  match: SqlMatcher;
  reply: SqlHandlerResult;
}

export interface MockPoolTransactionStats {
  begun: number;
  committed: number;
  rolledBack: number;
  released: number;
}

export interface MockPoolHandle {
  pool: Pool;
  calls: RecordedSqlCall[];
  transactions: MockPoolTransactionStats;
  reset(): void;
}

function matchesSql(matcher: SqlMatcher, sql: string, values: unknown[]): boolean {
  if (typeof matcher === 'string') return sql.includes(matcher);
  if (matcher instanceof RegExp) return matcher.test(sql);
  return matcher(sql, values);
}

export function createMockPool(
  routes: readonly SqlRoute[] = [],
  fallback: SqlHandlerResult = [[], []],
): MockPoolHandle {
  const calls: RecordedSqlCall[] = [];
  const transactions: MockPoolTransactionStats = {
    begun: 0,
    committed: 0,
    rolledBack: 0,
    released: 0,
  };

  async function dispatch(
    method: 'execute' | 'query',
    sql: string,
    values: unknown[] = [],
  ): Promise<[unknown, unknown]> {
    calls.push({ method, sql, values });
    const matched = routes.find((route) => matchesSql(route.match, sql, values));
    const handler = matched ? matched.reply : fallback;
    const result = typeof handler === 'function' ? await handler(sql, values) : handler;
    return [result[0], result[1] ?? []];
  }

  const connection = {
    execute: (sql: string, values?: unknown[]) => dispatch('execute', sql, values),
    query: (sql: string, values?: unknown[]) => dispatch('query', sql, values),
    async beginTransaction() {
      transactions.begun += 1;
    },
    async commit() {
      transactions.committed += 1;
    },
    async rollback() {
      transactions.rolledBack += 1;
    },
    release() {
      transactions.released += 1;
    },
  } as unknown as PoolConnection;

  const pool = {
    execute: (sql: string, values?: unknown[]) => dispatch('execute', sql, values),
    query: (sql: string, values?: unknown[]) => dispatch('query', sql, values),
    async getConnection() {
      return connection;
    },
    async end() {},
  } as unknown as Pool;

  return {
    pool,
    calls,
    transactions,
    reset() {
      calls.length = 0;
      transactions.begun = 0;
      transactions.committed = 0;
      transactions.rolledBack = 0;
      transactions.released = 0;
    },
  };
}
