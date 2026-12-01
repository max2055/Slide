import { createHash } from 'node:crypto';
import { bindDatabaseDriver } from '../database/collector.js';
import { databaseReads, vendorLifecycleSql } from '../database/catalog.js';
import { diagnosticReads } from '../database/diagnostics.js';
import { AdapterError, type Transport } from '../packages/adapters.js';

// Values and opaque native startup identity come from one server statement.
// Startup text is never interpreted in the collector host's timezone.
export const ORACLE_COUNTER_SQL = vendorLifecycleSql.oracle;
export const DAMENG_COUNTER_SQL = vendorLifecycleSql.dameng;
export const VENDOR_EXECUTIONS_COUNTER_SQL: Record<keyof typeof vendorLifecycleSql, string> = {
  oracle: `SELECT TO_CHAR(s.VALUE, 'FM99999999999999999999'),
  TO_CHAR(i.STARTUP_TIME, 'YYYY-MM-DD HH24:MI:SS'), i.INSTANCE_NAME,
  SYS_CONTEXT('USERENV','CON_NAME')
  FROM V$SYSSTAT s CROSS JOIN V$INSTANCE i WHERE s.NAME = 'execute count'`,
  'oracle-11.2': `SELECT TO_CHAR(s.VALUE, 'FM99999999999999999999'),
  TO_CHAR(i.STARTUP_TIME, 'YYYY-MM-DD HH24:MI:SS'), i.INSTANCE_NAME,
  SYS_CONTEXT('USERENV','DB_UNIQUE_NAME')
  FROM V$SYSSTAT s CROSS JOIN V$INSTANCE i WHERE s.NAME = 'execute count'`,
  dameng: `SELECT CAST(s.STAT_VAL AS VARCHAR(20)),
  TO_CHAR(i.START_TIME, 'YYYY-MM-DD HH24:MI:SS'), i.INSTANCE_NAME
  FROM V$SYSSTAT s CROSS JOIN V$INSTANCE i WHERE s.NAME = 'sql executed count'`,
};
export interface VendorCounterState { epoch?: string; firstObservedAt?: string }

/** The state belongs to one live asset connection, never to a credential string.
 * A collector-process restart deliberately establishes a fresh baseline. */
export function vendorCounterTransport(variant: keyof typeof vendorLifecycleSql,
  execute: (sql: string, timeout: number) => Promise<{ rows?: unknown }>, state: VendorCounterState = {},
  clock = () => new Date().toISOString()): Extract<Transport, { method: 'sql' }> {
  const ordinary = bindDatabaseDriver(execute) as Extract<Transport, { method: 'sql' }>;
  const engine = variant === 'dameng' ? 'dameng' : 'oracle';
  const transactionsRead = databaseReads.find(r => r.engine === engine && r.name === 'transactions')!;
  const executionsRead = diagnosticReads.find(r => r.engine === engine && r.name === 'executions');
  return { ...ordinary, counterQuery: async ({ sql, timeout }) => {
    let lifecycleSql: string | null = null;
    if (sql === transactionsRead.sql) {
      lifecycleSql = vendorLifecycleSql[variant];
    } else if (executionsRead && sql === executionsRead.sql) {
      lifecycleSql = VENDOR_EXECUTIONS_COUNTER_SQL[variant];
    }
    if (!lifecycleSql) throw new AdapterError('parse_error');
    const observed_at = clock();
    const { rows } = await execute(lifecycleSql, timeout);
    if (!Array.isArray(rows) || rows.length !== 1 || !Array.isArray(rows[0]) || rows[0].length !== (engine === 'oracle' ? 4 : 3)) throw new AdapterError('parse_error');
    const [value, startup, instance, databaseIdentity] = rows[0];
    if (typeof startup !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(startup)
      || !Number.isFinite(Date.parse(startup.replace(' ', 'T') + 'Z'))
      || typeof instance !== 'string' || !instance || instance.length > 128
      || engine === 'oracle' && (typeof databaseIdentity !== 'string' || !databaseIdentity || databaseIdentity.length > 128)
      || typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value) || BigInt(value) >= 1n << 64n) throw new AdapterError('parse_error');
    const epoch = createHash('sha256').update(JSON.stringify([variant, startup, instance, databaseIdentity ?? null])).digest('hex');
    if (state.epoch !== epoch) { state.epoch = epoch; state.firstObservedAt = observed_at; }
    return { rows: [[value]], observed_at, counter: { bits: '64', discontinuity: {
      epoch, observed_at: state.firstObservedAt!, reason: 'initial',
    } } };
  } };
}
