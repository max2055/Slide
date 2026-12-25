import { loadSecurityConfig } from '../config/security-config.js';
import { bootstrapProductionAdmin } from './production-bootstrap.js';
import { insertDevelopmentAccountSeeds } from './development-account-seeds.js';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MigrationConnection, MigrationLedgerEntry, MigrationPool, MigrationRepairVerifications, SqlMigration } from './types.js';
import { assertSchemaInvariants } from './invariants.js';

const defaultDirectory = join(dirname(fileURLToPath(import.meta.url)), '../../sql/migrations');
const lockName = 'slide:db-ops:migrations:v1';
const snapshotId = '000_schema_baseline.sql';
const GET_LOCK_SQL = "SELECT GET_LOCK(LEFT(CONCAT(COALESCE(DATABASE(), ''), ':', ?), 64), 30) AS locked";
const RELEASE_LOCK_SQL = "SELECT RELEASE_LOCK(LEFT(CONCAT(COALESCE(DATABASE(), ''), ':', ?), 64)) AS released";

const pair = (recordedChecksum: string, currentChecksum: string) => Object.freeze({ recordedChecksum, currentChecksum });

export const LEGACY_MIGRATION_CHECKSUMS: Readonly<Record<string, readonly { recordedChecksum: string; currentChecksum: string }[]>> = Object.freeze({
  '000_schema_baseline.sql': Object.freeze([
    pair('ba0ea57599e766dc9c9605746cdd9fa221cc05464fe45ed640b33a668fbcbbb8', '9f6952edd85f9cff7cd14571a5e70d79acb714ea0f2bd55771b4d52e76a0389a'),
    pair('729ec2cce91657443417503a6cf0a1852cb6002885fc6f9f9af5755560cdc2b9', '9f6952edd85f9cff7cd14571a5e70d79acb714ea0f2bd55771b4d52e76a0389a'),
  ]),
  '071_v010_infrastructure_assistant.sql': Object.freeze([pair('2a070214f68fbc1fd760d1708b3b39d5376d226495a0df5d77c32fb96fd4763f', 'a5e7b11e17674530e818fb21aa626236153065bf7ce66a4af609314bb7aa923c')]),
  '067_device_registrations.sql': Object.freeze([pair('94403810bcae74f546a719b6d2f062e1699c18440e2ad76a5c787fa3f2c10ebb', 'b53a8b888ad3842cecd10a42df37d579769d615f3894fad107d04a5fec2da84d')]),
  '070_network_device_resource_foundation.sql': Object.freeze([pair('b8e1da4a29ff2a47b0703ab4d95746e41812b4bf4d5f46ca293292f816c10583', '5ca1ec5c8f2c2d40a09cb5e5375eb4ab98851dc7a30eefef077011091ae4cc1b')]),
  '072_agent_execution_controls.sql': Object.freeze([pair('ddedfc2c11ce30af437a40867959a5e3dfc966e04bddae5ea3b4c2eaeab2335c', '8ff16ebc799d13c22cde6c44a645bbf4702c1af708d66bd1aa37be40f04f517f')]),
  '172_metric_attempts_binding_index.sql': Object.freeze([pair('beee107877c5b3e6d6746fe5839ad61691922bcc70d3b344667a5b4c7b7448aa', 'ebdd12b607800dcbcd83f841def90cc838ccbcd7e838a3b71b336693b4b555a5')]),
  '173_metric_attempts_binding_comment.sql': Object.freeze([pair('5dd2b88b558aa1239ed2f89aa1b6ac2a737d5dd008592861170a7e7e436ac673', 'ff6a675ee49acccc9d5b20c811edf2b8127f5a14402e27b900349312161b9b5c')]),
});

export function isMigrationChecksumAccepted(migrationId: string, recordedChecksum: string, currentChecksum: string): boolean {
  if (recordedChecksum === currentChecksum) return true;
  return Object.hasOwn(LEGACY_MIGRATION_CHECKSUMS, migrationId)
    && LEGACY_MIGRATION_CHECKSUMS[migrationId].some(p => p.recordedChecksum === recordedChecksum && p.currentChecksum === currentChecksum);
}

export class MigrationError extends Error {}

export async function loadMigrations(directory = defaultDirectory): Promise<SqlMigration[]> {
  const files = (await readdir(directory)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort();
  return Promise.all(files.map(async (id) => {
    const sql = await readFile(join(directory, id), 'utf8');
    return { id, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  }));
}

export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '', quote: string | null = null, lineComment = false, blockComment = false;
  const push = (raw: string) => { const s = raw.trim(); if (s && !/^--[^\n]*(\n|$)\s*$/.test(s)) statements.push(s); };
  for (let i = 0; i < sql.length; i++) {
    const char = sql[i], next = sql[i + 1];
    if (lineComment) { current += char; if (char === '\n') lineComment = false; continue; }
    if (blockComment) { current += char; if (char === '*' && next === '/') { current += next; i++; blockComment = false; } continue; }
    if (!quote && ((char === '-' && next === '-' && /\s/.test(sql[i + 2] ?? '')) || char === '#')) { current += char; lineComment = true; continue; }
    if (!quote && char === '/' && next === '*') { current += char; blockComment = true; continue; }
    current += char;
    if (quote) {
      if (char === '\\') { current += next ?? ''; i++; continue; }
      if (char === quote) quote = null;
    } else if (char === "'" || char === '"' || char === '`') quote = char;
    else if (char === ';') { push(current.slice(0, -1)); current = ''; }
  }
  push(current);
  return statements;
}

export function statementsForExecution(migration: SqlMigration): string[] {
  const statements = splitSqlStatements(migration.sql);
  if (migration.id === '010_add_task_description_log_columns.sql') return statements.map(s => s.replace(/\bAFTER usage\b/, 'AFTER `usage`'));
  if (migration.id === '058_complete_schema_comments.sql') return statements.map(s => s.replace('MODIFY COLUMN `display_name` varchar(50)', 'MODIFY COLUMN `display_name` varchar(100)'));
  if (migration.id === '015_add_output_schema.sql') return statements.map(s => s.replace(/DEFAULT NULL AFTER (task_description|result)\s+COMMENT ('[^']*')/, 'DEFAULT NULL COMMENT $2 AFTER $1'));
  if (migration.id === '017_add_cron_scripts.sql') {
    return statements.map(s => s.replace(
      /ADD COLUMN `task_type` ENUM\('script', 'agent'\) NOT NULL DEFAULT 'agent' AFTER `enabled`\s+COMMENT 'Execution mode: script \(SQL\/shell\) or agent \(AI-driven\)',\s+ADD COLUMN `script_id` INT UNSIGNED DEFAULT NULL AFTER `task_type`\s+COMMENT 'FK referencing cron_scripts\.id for script mode',\s+ADD COLUMN `target_instance_id` INT UNSIGNED DEFAULT NULL AFTER `script_id`\s+COMMENT 'FK referencing database_instances\.id — target managed DB instance for script execution'/,
      "ADD COLUMN `task_type` ENUM('script', 'agent') NOT NULL DEFAULT 'agent' COMMENT 'Execution mode: script (SQL/shell) or agent (AI-driven)' AFTER `enabled`,\n  ADD COLUMN `script_id` INT UNSIGNED DEFAULT NULL COMMENT 'FK referencing cron_scripts.id for script mode' AFTER `task_type`,\n  ADD COLUMN `target_instance_id` INT UNSIGNED DEFAULT NULL COMMENT 'FK referencing database_instances.id — target managed DB instance for script execution' AFTER `script_id`",
    ));
  }
  return statements;
}

export class MigrationRunner {
  constructor(
    private readonly pool: MigrationPool,
    private readonly directory = defaultDirectory,
    private readonly repairVerifications: MigrationRepairVerifications = {},
  ) {}

  async inspect(): Promise<MigrationLedgerEntry[]> {
    await this.ensureLedger();
    const [rows] = await this.pool.query<MigrationLedgerEntry[]>('SELECT migration_id, checksum, status, statement_index, error FROM app_schema_migrations ORDER BY migration_id');
    return rows;
  }

  private async acquireLock(connection: MigrationConnection): Promise<void> {
    const [locks] = await connection.query<Array<{ locked: number }>>(GET_LOCK_SQL, [lockName]);
    if (Number(locks[0]?.locked) !== 1) throw new MigrationError('Could not acquire migration lock');
  }

  async run(): Promise<void> {
    loadSecurityConfig();
    await this.ensureLedger();
    const connection = await this.pool.getConnection();
    try {
      await this.acquireLock(connection);
      await this.runLocked(connection);
      await assertSchemaInvariants(this.pool);
      if (process.env.NODE_ENV === 'production') {
        await bootstrapProductionAdmin(connection, process.env, LEGACY_MIGRATION_CHECKSUMS[snapshotId].map(p => p.recordedChecksum));
      }
      await connection.query(RELEASE_LOCK_SQL, [lockName]);
    } catch (error) {
      connection.destroy();
      throw error;
    }
    connection.release();
  }

  async baseline(actor: string, reason: string): Promise<void> {
    if (!actor.trim() || !reason.trim()) throw new MigrationError('Baseline requires actor and reason');
    await this.ensureLedger();
    const migrations = await loadMigrations(this.directory);
    const connection = await this.pool.getConnection();
    let transactionStarted = false;
    try {
      await this.acquireLock(connection);
      const [existing] = await connection.query<MigrationLedgerEntry[]>('SELECT migration_id FROM app_schema_migrations LIMIT 1');
      if (existing.length) throw new MigrationError('Schema migration ledger is not empty');
      const [tables] = await connection.query<Array<{ name: string }>>(
        `SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('users', 'approval_requests', 'operations')`,
      );
      if (tables.length < 3) throw new MigrationError('Schema cannot be baselined: required tables are missing');
      await assertSchemaInvariants(connection);
      await connection.query('START TRANSACTION');
      transactionStarted = true;
      for (const m of migrations) {
        await connection.query(`INSERT INTO app_schema_migrations (migration_id, checksum, status, finished_at, error) VALUES (?, ?, 'baselined', NOW(), ?)`, [m.id, m.checksum, `baseline by ${actor}: ${reason}`]);
      }
      await connection.query('COMMIT');
      transactionStarted = false;
      await connection.query(RELEASE_LOCK_SQL, [lockName]);
    } catch (error) {
      try { if (transactionStarted) await connection.query('ROLLBACK'); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Baseline failed and rollback failed'); }
      finally { connection.destroy(); }
      throw error;
    }
    connection.release();
  }

  async inspectMigrationForRepair(id: string): Promise<MigrationLedgerEntry & { executionOutcome: 'unknown' | 'failure_recorded' }> {
    return this.withRepairEntry(id, async (_connection, recorded) => ({ ...recorded, executionOutcome: recorded.status === 'running' ? 'unknown' : 'failure_recorded' }));
  }

  async acknowledgeExternallyRepairedMigration(id: string, actor: string, reason: string): Promise<void> {
    if (!actor.trim() || !reason.trim()) throw new MigrationError('Repair requires actor and reason');
    await this.withRepairEntry(id, async (connection, recorded) => {
      const { status, checksum, error } = recorded;
      const verification = Object.hasOwn(this.repairVerifications, id) ? this.repairVerifications[id] : undefined;
      if (!verification || verification.checksum !== checksum) throw new MigrationError(`Migration ${id} requires checksum-bound repair verification`);
      await assertSchemaInvariants(connection);
      await verification.verify(connection);
      const audit = JSON.stringify({
        action: 'acknowledgeExternallyRepairedMigration', actor: actor.trim(), reason: reason.trim(), checksum, previousError: error,
        ...(status === 'running' ? { previousStatus: status, previousExecutionOutcome: 'unknown' } : {}),
      });
      if (Buffer.byteLength(audit, 'utf8') > 65535) throw new MigrationError('Repair audit record exceeds ledger capacity');
      const [result] = await connection.query<{ affectedRows: number }>(
        `UPDATE app_schema_migrations SET status = 'completed', error = ?, finished_at = NOW() WHERE migration_id = ? AND status = ? AND CAST(checksum AS BINARY) = CAST(? AS BINARY)`,
        [audit, id, status, checksum],
      );
      if (Number(result.affectedRows) !== 1) throw new MigrationError(`Migration ${id} changed during repair verification`);
    });
  }

  private async withRepairEntry<T>(id: string, operation: (connection: MigrationConnection, recorded: MigrationLedgerEntry) => Promise<T>): Promise<T> {
    const migration = (await loadMigrations(this.directory)).find((item) => item.id === id);
    if (!migration) throw new MigrationError(`Unknown migration ${id}`);
    const connection = await this.pool.getConnection();
    try { await this.acquireLock(connection); } catch (error) { connection.destroy(); throw error; }

    let outcome: { value: T } | { error: unknown };
    try {
      const [rows] = await connection.query<MigrationLedgerEntry[]>('SELECT migration_id, checksum, status, statement_index, error FROM app_schema_migrations WHERE migration_id = ?', [id]);
      const recorded = rows[0];
      if (!recorded || (recorded.status !== 'failed' && recorded.status !== 'running')) throw new MigrationError(`Migration ${id} is not failed or running`);
      if (!isMigrationChecksumAccepted(id, recorded.checksum, migration.checksum)) throw new MigrationError(`Checksum mismatch for ${id}`);
      outcome = { value: await operation(connection, recorded) };
    } catch (error) { outcome = { error }; }

    try {
      const [locks] = await connection.query<Array<{ released: number }>>(RELEASE_LOCK_SQL, [lockName]);
      if (Number(locks[0]?.released) !== 1) throw new MigrationError('Could not release migration lock');
    } catch (cleanupError) {
      connection.destroy();
      if ('error' in outcome) throw new AggregateError([outcome.error, cleanupError], 'Migration repair operation and lock cleanup failed', { cause: outcome.error });
      throw cleanupError;
    }
    connection.release();
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  }

  private async runLocked(connection: MigrationConnection): Promise<void> {
    const migrations = await loadMigrations(this.directory);
    const [ledgerRows] = await connection.query<Array<{ count: number }>>('SELECT COUNT(*) AS count FROM app_schema_migrations');
    const [existingTables] = await connection.query<Array<{ name: string }>>(`SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'`);
    if (Number(ledgerRows[0]?.count ?? 0) === 0 && existingTables.length > 0) throw new MigrationError('Existing schema has no migration ledger; run explicit baseline after inspection');
    for (const migration of migrations) {
      const [rows] = await connection.query<MigrationLedgerEntry[]>('SELECT migration_id, checksum, status, statement_index, error FROM app_schema_migrations WHERE migration_id = ?', [migration.id]);
      const recorded = rows[0];
      if (recorded) {
        if (!isMigrationChecksumAccepted(migration.id, recorded.checksum, migration.checksum)) throw new MigrationError(`Checksum mismatch for ${migration.id}`);
        if (recorded.status === 'completed' || recorded.status === 'baselined') continue;
        throw new MigrationError(`Migration ${migration.id} requires explicit repair: ${recorded.error ?? recorded.status}`);
      }
      await this.apply(connection, migration);
      if (migration.id === snapshotId) await this.recordSnapshotCoverage(connection, migrations);
    }
  }

  private async apply(connection: MigrationConnection, migration: SqlMigration): Promise<void> {
    await connection.query("INSERT INTO app_schema_migrations (migration_id, checksum, status, started_at) VALUES (?, ?, 'running', NOW())", [migration.id, migration.checksum]);
    const statements = statementsForExecution(migration);
    let statementIndex = 0;
    try {
      for (; statementIndex < statements.length; statementIndex++) {
        const statement = statements[statementIndex];
        if (migration.id === snapshotId && /INSERT INTO `users`/.test(statement)) {
          if (process.env.NODE_ENV !== 'production') await insertDevelopmentAccountSeeds(connection, statement);
          continue;
        }
        await connection.query(statement);
      }
      await connection.query(`UPDATE app_schema_migrations SET status = 'completed', finished_at = NOW(), statement_index = NULL, error = NULL WHERE migration_id = ?`, [migration.id]);
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 4096) : String(error).slice(0, 4096);
      const failure = new MigrationError(`Migration ${migration.id} failed at statement ${statementIndex}: ${message}`, { cause: error });
      try {
        await connection.query('ROLLBACK');
        await connection.query(`UPDATE app_schema_migrations SET status = 'failed', finished_at = NOW(), statement_index = ?, error = ? WHERE migration_id = ?`, [statementIndex, message, migration.id]);
        await connection.query('COMMIT');
      } catch (cleanupError) {
        throw new AggregateError([failure, cleanupError], `${failure.message}; migration cleanup failed`, { cause: failure });
      }
      throw failure;
    }
  }

  private async recordSnapshotCoverage(connection: MigrationConnection, migrations: SqlMigration[]): Promise<void> {
    const coveredBySnapshot = (id: string) => id > snapshotId && ((id < '009_' && !id.startsWith('007_')) || (id >= '011_' && id < '017_' && id !== '015_add_output_schema.sql') || id.startsWith('018_'));
    for (const m of migrations.filter((item) => coveredBySnapshot(item.id))) {
      await connection.query(`INSERT INTO app_schema_migrations (migration_id, checksum, status, finished_at, error) VALUES (?, ?, 'baselined', NOW(), 'covered by 000_schema_baseline.sql')`, [m.id, m.checksum]);
    }
  }

  private async ensureLedger(): Promise<void> {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS app_schema_migrations (
      migration_id VARCHAR(255) NOT NULL PRIMARY KEY, checksum CHAR(64) NOT NULL,
      status ENUM('running','completed','failed','baselined') NOT NULL, statement_index INT NULL,
      error TEXT NULL, started_at DATETIME NULL, finished_at DATETIME NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  }
}
