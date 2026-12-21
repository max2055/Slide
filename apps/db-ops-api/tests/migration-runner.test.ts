import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isMigrationChecksumAccepted, loadMigrations, MigrationError, MigrationRunner, splitSqlStatements, statementsForExecution } from '../src/migrations/runner.js';

class FakePool {
  entries = new Map<string, any>();
  calls: string[] = [];
  lockAvailable = true;
  schemaValid = true;
  released = 0;
  destroyed = 0;
  async getConnection() { return { query: this.query.bind(this), release: () => { this.released++; }, destroy: () => { this.destroyed++; } }; }
  async query(sql: string, values: any[] = []): Promise<any> {
    this.calls.push(sql);
    if (sql.includes('GET_LOCK')) return [[{ locked: this.lockAvailable ? 1 : 0 }]];
    if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }]];
    if (sql.startsWith('CREATE TABLE')) return [[{}]];
    if (sql.includes('COUNT(*) AS count') || sql.includes('information_schema.TABLES')) return [[]];
    if (sql.includes('COLUMN_TYPE') && sql.includes('TABLE_NAME, COLUMN_NAME')) {
      return [[
        { table_name: 'alerts', column_name: 'level', column_type: "enum('info','warning','error','critical','p0')" },
        { table_name: 'alert_rules', column_name: 'threshold_type', column_type: "enum('static','dynamic')" },
        { table_name: 'alert_events', column_name: 'status', column_type: "enum('open','investigating','handled','resolved','closed','reviewed')" },
        { table_name: 'alert_event_logs', column_name: 'action', column_type: "enum('escalated','assigned','unassigned','acknowledged','note_added','status_changed','resolved','closed','silenced')" },
      ]];
    }
    if (sql.includes("config_key = 'agent_sandbox_enabled'")) {
      return [[{ config_value: 'false', value_type: 'boolean' }]];
    }
    if (sql.includes('information_schema.COLUMNS') && !this.schemaValid) return [[]];
    if (sql.includes('information_schema.COLUMNS')) return [[
      ...['id', 'username', 'password_hash', 'session_version'].map((column_name) => ({ table_name: 'users', column_name })),
      ...['id', 'token_hash', 'user_id', 'session_version', 'revoked'].map((column_name) => ({ table_name: 'refresh_tokens', column_name })),
      ...['id', 'status', 'operation_id'].map((column_name) => ({ table_name: 'approval_requests', column_name })),
      ...['id', 'actor_id', 'idempotency_key', 'state', 'correlation_id'].map((column_name) => ({ table_name: 'operations', column_name })),
      ...['id', 'operation_id', 'to_state', 'reason_code'].map((column_name) => ({ table_name: 'operation_events', column_name })),
      ...['id', 'session_id', 'granted_by', 'recipient_user_id'].map((column_name) => ({ table_name: 'chat_session_shares', column_name })),
      ...['id', 'name', 'deployment_type', 'api_format'].map((column_name) => ({ table_name: 'llm_providers', column_name })),
      ...['id', 'analysis_type', 'execution_trace', 'analysis_envelope'].map((column_name) => ({ table_name: 'ai_analysis', column_name })),
      ...['id', 'instance_id', 'health_score', 'status', 'dimensions', 'checks'].map((column_name) => ({ table_name: 'health_check_history', column_name })),
      ...['id', 'tool_name', 'requester_id', 'binding_hash', 'status', 'scope', 'session_key', 'risk_level', 'max_uses', 'used_count', 'expires_at'].map((column_name) => ({ table_name: 'agent_tool_approvals', column_name })),
      ...['id', 'phase', 'actor_id', 'agent_id', 'request_id', 'tool_name', 'reason_code'].map((column_name) => ({ table_name: 'agent_tool_audit', column_name })),
      ...['ref_id', 'owner_id', 'tool_name', 'secret_encrypted', 'status', 'expires_at'].map((column_name) => ({ table_name: 'agent_credential_references', column_name })),
      ...['agent_id', 'tool_allowlist', 'skill_allowlist', 'allowed_effects', 'resource_scope', 'version', 'updated_by'].map((column_name) => ({ table_name: 'agent_security_policies', column_name })),
      ...['id', 'agent_id', 'version', 'policy_json', 'change_note', 'changed_by'].map((column_name) => ({ table_name: 'agent_security_policy_history', column_name })),
      ...['id', 'owner_user_id', 'resource_type', 'resource_id', 'correlation_id', 'evidence_json', 'observed_at', 'valid_until'].map((column_name) => ({ table_name: 'agent_evidence', column_name })),
      ...['id', 'name'].map((column_name) => ({ table_name: 'metric_definitions', column_name })),
      ...['id', 'threshold_type', 'dynamic_config'].map((column_name) => ({ table_name: 'alert_rules', column_name })),
      ...['id', 'status'].map((column_name) => ({ table_name: 'alert_events', column_name })),
      ...['id', 'event_id', 'alert_id'].map((column_name) => ({ table_name: 'alert_event_members', column_name })),
      ...['id', 'from_level', 'to_level'].map((column_name) => ({ table_name: 'escalation_rules', column_name })),
      ...['id', 'name', 'day_of_week', 'start_time', 'end_time'].map((column_name) => ({ table_name: 'maintenance_windows', column_name })),
      ...['id', 'instance_id', 'metric_name', 'silenced_until'].map((column_name) => ({ table_name: 'silence_periods', column_name })),
      ...['id', 'action'].map((column_name) => ({ table_name: 'alert_event_logs', column_name })),
      ...['id', 'instance_id', 'metric_name'].map((column_name) => ({ table_name: 'metric_baselines', column_name })),
    ]];
    if (sql.includes('information_schema.STATISTICS')) return [[
      { table_name: 'refresh_tokens', index_name: 'idx_rt_user_session' },
      { table_name: 'operations', index_name: 'uq_operations_actor_idempotency' },
      { table_name: 'operation_events', index_name: 'idx_operation_events_operation_created' },
      { table_name: 'agent_tool_approvals', index_name: 'idx_agent_tool_approval_pending' },
      { table_name: 'agent_tool_approvals', index_name: 'idx_agent_tool_approval_scope' },
      { table_name: 'agent_tool_audit', index_name: 'idx_agent_tool_audit_request' },
      { table_name: 'agent_tool_audit', index_name: 'idx_agent_tool_audit_agent_created' },
      { table_name: 'agent_credential_references', index_name: 'idx_agent_credential_active' },
      { table_name: 'agent_security_policy_history', index_name: 'uq_agent_security_policy_history_version' },
      { table_name: 'agent_evidence', index_name: 'idx_agent_evidence_resource_time' },
      { table_name: 'agent_evidence', index_name: 'idx_agent_evidence_correlation' },
      { table_name: 'metric_baselines', index_name: 'uk_instance_metric' },
    ]];
    if (sql.includes('information_schema.REFERENTIAL_CONSTRAINTS')) return [[
      { table_name: 'sql_execution_history', constraint_name: 'fk_sql_history_approval' },
      { table_name: 'approval_requests', constraint_name: 'fk_approval_operation' },
      { table_name: 'operations', constraint_name: 'fk_operation_approval' },
      { table_name: 'operation_events', constraint_name: 'fk_operation_events_operation' },
      { table_name: 'agent_tool_approvals', constraint_name: 'fk_agent_tool_approval_requester' },
      { table_name: 'agent_tool_audit', constraint_name: 'fk_agent_tool_audit_actor' },
      { table_name: 'agent_credential_references', constraint_name: 'fk_agent_credential_owner' },
      { table_name: 'agent_security_policies', constraint_name: 'fk_agent_security_policy_updated_by' },
      { table_name: 'agent_security_policy_history', constraint_name: 'fk_agent_security_policy_history_actor' },
      { table_name: 'agent_evidence', constraint_name: 'fk_agent_evidence_owner' },
    ]];
    if (sql.startsWith('SELECT migration_id')) return [[this.entries.get(values[0])].filter(Boolean)];
    if (sql.startsWith('INSERT INTO app_schema_migrations')) {
      this.entries.set(values[0], { migration_id: values[0], checksum: values[1], status: sql.includes("'running'") ? 'running' : 'baselined' });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE app_schema_migrations SET status = \'completed\'')) {
      const repair = sql.includes('AND status = ?');
      const entry = this.entries.get(values[repair ? 1 : 0]);
      if (!entry || (repair && (entry.status !== values[2] || entry.checksum !== values[3]))) {
        return [{ affectedRows: 0 }];
      }
      entry.status = 'completed';
      if (repair) entry.error = values[0];
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('UPDATE app_schema_migrations SET status = \'failed\'')) {
      this.entries.get(values[2]).status = 'failed';
      return [{ affectedRows: 1 }];
    }
    return [[{}]];
  }
}

const dirs: string[] = [];
async function migrationDirectory(files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), 'slide-migrations-'));
  dirs.push(dir);
  await Promise.all(Object.entries(files).map(([name, content]) => writeFile(join(dir, name), content)));
  return dir;
}
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe('MigrationRunner', () => {
  // #337: baseline must share run's session lock and register atomically.
  it.each(['success', 'insert', 'rollback', 'commit', 'unlock', 'invalid', 'nonempty', 'missing', 'lock'])('baseline session lifecycle: %s', async scenario => {
    const directory = await migrationDirectory({ '100_a.sql': 'SELECT 1;', '101_b.sql': 'SELECT 2;' });
    const pool = new FakePool();
    const query = pool.query.bind(pool);
    const calls: string[] = [];
    let inserts = 0;
    pool.schemaValid = scenario !== 'invalid';
    pool.lockAvailable = scenario !== 'lock';
    pool.getConnection = async () => ({
      query: async (sql: string, values?: any[]) => {
        calls.push(sql);
        if (sql.startsWith('SELECT migration_id')) return [scenario === 'nonempty' ? [{ migration_id: 'old' }] : []] as any;
        if (sql.includes("TABLE_NAME IN ('users'")) return [scenario === 'missing' ? [] : [{}, {}, {}]] as any;
        if (sql.startsWith('INSERT INTO app_schema_migrations') && ++inserts === 2 && ['insert', 'rollback'].includes(scenario)) throw new Error('insert failure');
        if ((sql === 'ROLLBACK' && scenario === 'rollback') || (sql === 'COMMIT' && scenario === 'commit') || (sql.includes('RELEASE_LOCK') && scenario === 'unlock')) throw new Error('cleanup failure');
        return query(sql, values);
      },
      release: () => { pool.released++; },
      destroy: () => { pool.destroyed++; },
    });
    const poolQuery = vi.spyOn(pool, 'query');
    const result = new MigrationRunner(pool, directory).baseline('operator', 'verified');
    if (scenario === 'success') {
      await result;
      expect(pool.released).toBe(1);
      expect(pool.destroyed).toBe(0);
      expect(calls.indexOf('START TRANSACTION')).toBeLessThan(calls.findIndex(sql => sql.startsWith('INSERT')));
      expect(calls.indexOf('COMMIT')).toBeLessThan(calls.findIndex(sql => sql.includes('RELEASE_LOCK')));
    } else {
      await expect(result).rejects.toThrow();
      expect(pool.destroyed).toBe(1);
      expect(pool.released).toBe(0);
      if (['insert', 'rollback', 'commit'].includes(scenario)) expect(calls).toContain('ROLLBACK');
      if (['invalid', 'nonempty', 'missing', 'lock'].includes(scenario)) expect(inserts).toBe(0);
    }
    expect(poolQuery.mock.calls.every(([sql]) => sql.startsWith('CREATE TABLE'))).toBe(true);
    expect(calls[0]).toContain('GET_LOCK');
  });


  // GitHub #474 / OCR-0569: statement errors do not roll back MySQL transactions.
  it.each(['ROLLBACK', 'failed ledger', 'COMMIT', 'none'])('cleans up a failed migration with %s cleanup failure', async cleanupFailure => {
    const directory = await migrationDirectory({ '100_failure.sql': 'START TRANSACTION; INSERT INTO probe VALUES (1); INSERT INTO probe VALUES (1); COMMIT;' });
    const pool = new FakePool();
    const query = pool.query.bind(pool);
    let inserts = 0;
    let failedValues: any[] = [];
    pool.query = async (sql, values = []) => {
      if (sql.startsWith('INSERT INTO probe') && ++inserts === 2) {
        pool.calls.push(sql);
        throw new Error('duplicate probe');
      }
      if (sql === cleanupFailure || (cleanupFailure === 'failed ledger' && sql.includes("status = 'failed'"))) {
        pool.calls.push(sql);
        throw new Error(`cleanup ${cleanupFailure}`);
      }
      if (sql.includes("status = 'failed'")) failedValues = values;
      return query(sql, values);
    };
    const failure = await new MigrationRunner(pool, directory).run().catch(error => error);
    expect(String(failure)).toContain('duplicate probe');
    const rollback = pool.calls.indexOf('ROLLBACK');
    expect(rollback).toBeGreaterThan(pool.calls.indexOf('START TRANSACTION'));
    expect(pool.released).toBe(0);
    expect(pool.destroyed).toBe(1);
    if (cleanupFailure === 'none') {
      expect(failedValues).toEqual([2, 'duplicate probe', '100_failure.sql']);
      expect(pool.calls.findIndex(sql => sql.includes("status = 'failed'"))).toBeGreaterThan(rollback);
      expect(pool.calls.at(-1)).toBe('COMMIT');
      await expect(new MigrationRunner(pool, directory).run()).rejects.toThrow('explicit repair');
      expect(inserts).toBe(2);
    } else {
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.errors.map(String).join(' ')).toContain(`cleanup ${cleanupFailure}`);
    }
  });

  it('destroys rather than releases a connection when releasing its lock fails', async () => {
    const directory = await migrationDirectory({});
    const pool = new FakePool();
    const query = pool.query.bind(pool);
    pool.query = async (sql, values) => {
      if (sql.includes('RELEASE_LOCK')) throw new Error('lock cleanup failed');
      return query(sql, values);
    };
    await expect(new MigrationRunner(pool, directory).run()).rejects.toThrow('lock cleanup failed');
    expect(pool.destroyed).toBe(1);
    expect(pool.released).toBe(0);
  });

  it('keeps historical migrations immutable and applies later changes forward', async () => {
    const migrations = await loadMigrations();
    const baseline = migrations.find((migration) => migration.id === '000_schema_baseline.sql');
    const networkFoundation = migrations.find((migration) => migration.id === '070_network_device_resource_foundation.sql');
    const sessionTimeout = migrations.find((migration) => migration.id === '082_auth_session_idle_timeout.sql');

    expect(baseline?.checksum).toBe('9f6952edd85f9cff7cd14571a5e70d79acb714ea0f2bd55771b4d52e76a0389a');
    expect(isMigrationChecksumAccepted(
      '000_schema_baseline.sql',
      'ba0ea57599e766dc9c9605746cdd9fa221cc05464fe45ed640b33a668fbcbbb8',
      baseline?.checksum ?? '',
    )).toBe(true);
    expect(baseline?.sql).not.toContain('auth.session_idle_timeout_minutes');
    expect(networkFoundation?.checksum).toBe('5ca1ec5c8f2c2d40a09cb5e5375eb4ab98851dc7a30eefef077011091ae4cc1b');
    expect(isMigrationChecksumAccepted(
      '070_network_device_resource_foundation.sql',
      'b8e1da4a29ff2a47b0703ab4d95746e41812b4bf4d5f46ca293292f816c10583',
      networkFoundation?.checksum ?? '',
    )).toBe(true);
    expect(sessionTimeout?.sql).toContain('auth.session_idle_timeout_minutes');
    expect(sessionTimeout?.sql).toContain('INSERT IGNORE');
  });

  // #535: expected pairs are independent of the production exception table.
  const historicalChecksums = [
    ['000_schema_baseline.sql', 'ba0ea57599e766dc9c9605746cdd9fa221cc05464fe45ed640b33a668fbcbbb8', '9f6952edd85f9cff7cd14571a5e70d79acb714ea0f2bd55771b4d52e76a0389a'],
    ['000_schema_baseline.sql', '729ec2cce91657443417503a6cf0a1852cb6002885fc6f9f9af5755560cdc2b9', '9f6952edd85f9cff7cd14571a5e70d79acb714ea0f2bd55771b4d52e76a0389a'],
    ['067_device_registrations.sql', '94403810bcae74f546a719b6d2f062e1699c18440e2ad76a5c787fa3f2c10ebb', 'b53a8b888ad3842cecd10a42df37d579769d615f3894fad107d04a5fec2da84d'],
    ['070_network_device_resource_foundation.sql', 'b8e1da4a29ff2a47b0703ab4d95746e41812b4bf4d5f46ca293292f816c10583', '5ca1ec5c8f2c2d40a09cb5e5375eb4ab98851dc7a30eefef077011091ae4cc1b'],
    ['071_v010_infrastructure_assistant.sql', '2a070214f68fbc1fd760d1708b3b39d5376d226495a0df5d77c32fb96fd4763f', 'a5e7b11e17674530e818fb21aa626236153065bf7ce66a4af609314bb7aa923c'],
    ['072_agent_execution_controls.sql', 'ddedfc2c11ce30af437a40867959a5e3dfc966e04bddae5ea3b4c2eaeab2335c', '8ff16ebc799d13c22cde6c44a645bbf4702c1af708d66bd1aa37be40f04f517f'],
    ['172_metric_attempts_binding_index.sql', 'beee107877c5b3e6d6746fe5839ad61691922bcc70d3b344667a5b4c7b7448aa', 'ebdd12b607800dcbcd83f841def90cc838ccbcd7e838a3b71b336693b4b555a5'],
    ['173_metric_attempts_binding_comment.sql', '5dd2b88b558aa1239ed2f89aa1b6ac2a737d5dd008592861170a7e7e436ac673', 'ff6a675ee49acccc9d5b20c811edf2b8127f5a14402e27b900349312161b9b5c'],
  ];

  it.each(historicalChecksums)('pins both sides of the historical exception for %s', (id, old, target) => {
    expect(isMigrationChecksumAccepted(id, target, target)).toBe(true);
    expect(isMigrationChecksumAccepted(id, old, old)).toBe(true);
    expect(isMigrationChecksumAccepted(id, old, target)).toBe(true);
    expect(isMigrationChecksumAccepted('999_unlisted.sql', old, target)).toBe(false);
    expect(isMigrationChecksumAccepted('toString', old, target)).toBe(false);
    expect(isMigrationChecksumAccepted(id, '0'.repeat(64), target)).toBe(false);
    expect(isMigrationChecksumAccepted(id, old, '0'.repeat(64))).toBe(false);
    expect(isMigrationChecksumAccepted(id, target, old)).toBe(false);
    for (const [otherId, otherOld, otherTarget] of historicalChecksums) {
      if (otherId !== id) {
        expect(isMigrationChecksumAccepted(otherId, old, target)).toBe(false);
        expect(isMigrationChecksumAccepted(id, otherOld, target)).toBe(false);
        expect(isMigrationChecksumAccepted(id, old, otherTarget)).toBe(false);
      }
    }
  });

  describe.each(['completed', 'baselined'])('historical checksum validation for %s entries', status => {
    it.each(historicalChecksums)('accepts reviewed SQL and rejects subsequent edits for %s', async (id, old, target) => {
      const migration = (await loadMigrations()).find(item => item.id === id)!;
      expect(migration.checksum).toBe(target);
      const directory = await migrationDirectory({ [id]: migration.sql });
      const pool = new FakePool();
      const entry = { migration_id: id, checksum: old, status };
      pool.entries.set(id, entry);
      await new MigrationRunner(pool, directory).run();
      expect(pool.released).toBe(1);
      await writeFile(join(directory, id), migration.sql + '\n-- unreviewed later edit\n');
      await expect(new MigrationRunner(pool, directory).run()).rejects.toThrow(`Checksum mismatch for ${id}`);
      expect(pool.destroyed).toBe(1);
      expect(pool.entries.get(id)).toEqual(entry);
      expect(pool.calls.some(sql => /^(INSERT|UPDATE|ALTER|START TRANSACTION)/.test(sql))).toBe(false);
    });
  });

  it('preserves semicolons inside quoted migration SQL', () => {
    expect(splitSqlStatements("INSERT INTO t VALUES ('a;b'); -- ignored;\nSELECT 1;")).toEqual([
      "INSERT INTO t VALUES ('a;b')",
      '-- ignored;\nSELECT 1',
    ]);
  });

  it('uses the MySQL 9 compatibility spelling without changing historical migration content', () => {
    const sql = 'ALTER TABLE cron_job_logs ADD COLUMN stop_reason VARCHAR(50) AFTER usage;';
    expect(statementsForExecution({ id: '010_add_task_description_log_columns.sql', sql, checksum: 'historic' })).toEqual([
      'ALTER TABLE cron_job_logs ADD COLUMN stop_reason VARCHAR(50) AFTER `usage`',
    ]);
    expect(statementsForExecution({ id: '011_other.sql', sql, checksum: 'other' })).toEqual([
      'ALTER TABLE cron_job_logs ADD COLUMN stop_reason VARCHAR(50) AFTER usage',
    ]);
    const cronSql = "ALTER TABLE `cron_jobs` ADD COLUMN `task_type` ENUM('script', 'agent') NOT NULL DEFAULT 'agent' AFTER `enabled` COMMENT 'Execution mode: script (SQL/shell) or agent (AI-driven)', ADD COLUMN `script_id` INT UNSIGNED DEFAULT NULL AFTER `task_type` COMMENT 'FK referencing cron_scripts.id for script mode', ADD COLUMN `target_instance_id` INT UNSIGNED DEFAULT NULL AFTER `script_id` COMMENT 'FK referencing database_instances.id — target managed DB instance for script execution';";
    expect(statementsForExecution({ id: '017_add_cron_scripts.sql', sql: cronSql, checksum: 'historic' })[0]).toContain("COMMENT 'Execution mode: script (SQL/shell) or agent (AI-driven)' AFTER `enabled`");
  });

  it('uses valid column option order for the historical cron output schema migration', () => {
    const sql = `ALTER TABLE cron_jobs
  ADD COLUMN output_schema JSON DEFAULT NULL AFTER task_description
  COMMENT 'Expected JSON schema for structured output validation';

ALTER TABLE cron_job_logs
  ADD COLUMN structured_result JSON DEFAULT NULL AFTER result
  COMMENT 'Parsed structured JSON output matching output_schema';`;

    expect(statementsForExecution({ id: '015_add_output_schema.sql', sql, checksum: 'historic' })).toEqual([
      "ALTER TABLE cron_jobs\n  ADD COLUMN output_schema JSON DEFAULT NULL COMMENT 'Expected JSON schema for structured output validation' AFTER task_description",
      "ALTER TABLE cron_job_logs\n  ADD COLUMN structured_result JSON DEFAULT NULL COMMENT 'Parsed structured JSON output matching output_schema' AFTER result",
    ]);
  });

  it('uses a ledger and runs completed migrations only once', async () => {
    const directory = await migrationDirectory({ '100_example.sql': 'CREATE TABLE example (id INT);' });
    const pool = new FakePool();
    const runner = new MigrationRunner(pool as any, directory);
    await runner.run();
    const firstRunCalls = pool.calls.filter((sql) => sql.startsWith('CREATE TABLE example')).length;
    await runner.run();
    expect(firstRunCalls).toBe(1);
    expect(pool.calls.filter((sql) => sql.startsWith('CREATE TABLE example'))).toHaveLength(1);
  });

  it('runs cron output schema migration after the legacy snapshot', async () => {
    const directory = await migrationDirectory({
      '000_schema_baseline.sql': 'SELECT 0;',
      '009_add_cron_jobs_tables.sql': 'CREATE TABLE cron_jobs (id INT);',
      '015_add_output_schema.sql': 'ALTER TABLE cron_jobs ADD COLUMN output_schema JSON;',
    });
    const pool = new FakePool();

    await new MigrationRunner(pool as any, directory).run();

    expect(pool.calls).toContain('ALTER TABLE cron_jobs ADD COLUMN output_schema JSON');
    expect(pool.entries.get('015_add_output_schema.sql')?.status).toBe('completed');
  });

  it('blocks changed checksums and unavailable migration locks', async () => {
    const directory = await migrationDirectory({ '100_example.sql': 'SELECT 1;' });
    const pool = new FakePool();
    const runner = new MigrationRunner(pool as any, directory);
    const checksum = createHash('sha256').update('old').digest('hex');
    pool.entries.set('100_example.sql', { migration_id: '100_example.sql', checksum, status: 'completed' });
    await expect(runner.run()).rejects.toThrow('Checksum mismatch');
    pool.entries.clear();
    pool.lockAvailable = false;
    await expect(runner.run()).rejects.toBeInstanceOf(MigrationError);
  });
});


describe('external migration repair acknowledgement', () => {
  async function fixture() {
    const id = '100_example.sql';
    const directory = await migrationDirectory({ [id]: 'CREATE TABLE example (id INT);' });
    const [migration] = await loadMigrations(directory);
    const pool = new FakePool();
    pool.entries.set(id, { migration_id: id, checksum: migration.checksum,
      status: 'failed', statement_index: 1, error: 'original DDL failure' });
    const verify = vi.fn(async () => {});
    const validators = { [id]: { checksum: migration.checksum, verify } };
    return { id, directory, migration, pool, verify, validators };
  }

  it('refuses repair acknowledgement without migration-specific verification', async () => {
    const { id, directory, pool } = await fixture();
    await expect(new MigrationRunner(pool, directory).acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed externally'))
      .rejects.toThrow('verification');
    expect(pool.entries.get(id).status).toBe('failed');
  });

  it.each(['failed', 'running'])('requires both checks and never replays DDL for %s entries', async status => {
    const { id, directory, pool, verify, validators } = await fixture();
    const original = { ...pool.entries.get(id), status };
    pool.entries.set(id, { ...original });
    const runner = new MigrationRunner(pool, directory, validators);
    pool.schemaValid = false;
    await expect(runner.acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed externally'))
      .rejects.toThrow('Schema invariant');
    expect(pool.entries.get(id)).toEqual(original);
    pool.schemaValid = true;
    verify.mockRejectedValueOnce(new Error('example.id missing'));
    await expect(runner.acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed externally'))
      .rejects.toThrow('example.id missing');
    expect(pool.entries.get(id)).toEqual(original);
    await runner.acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed externally');
    const entry = pool.entries.get(id);
    expect(entry.status).toBe('completed');
    expect(entry.statement_index).toBe(1);
    expect(JSON.parse(entry.error)).toMatchObject({ actor: 'operator', reason: 'fixed externally',
      previousError: 'original DDL failure', action: 'acknowledgeExternallyRepairedMigration' });
    if (status === 'running') {
      expect(JSON.parse(entry.error)).toMatchObject({ previousStatus: 'running', previousExecutionOutcome: 'unknown' });
    }
    await runner.run();
    expect(pool.calls.filter(sql => sql.startsWith('CREATE TABLE example'))).toHaveLength(0);
    expect(pool.calls.filter(sql => sql.includes('RELEASE_LOCK'))).toHaveLength(4);
    expect(pool.released).toBe(4);
  });

  it('inspects an unresolved migration under the lock without writing the ledger', async () => {
    const { id, directory, pool } = await fixture();
    const entry = pool.entries.get(id);
    entry.status = 'running';
    const runner = new MigrationRunner(pool, directory);
    pool.lockAvailable = false;
    await expect(runner.inspectMigrationForRepair(id)).rejects.toThrow('Could not acquire migration lock');
    expect(pool.calls).toHaveLength(1);
    pool.lockAvailable = true;
    await expect(runner.inspectMigrationForRepair(id)).resolves.toEqual({
      ...entry, executionOutcome: 'unknown',
    });
    expect(pool.calls.slice(1)).toEqual([
      expect.stringContaining('GET_LOCK'), expect.stringContaining('FROM app_schema_migrations'),
      expect.stringContaining('RELEASE_LOCK'),
    ]);
    expect(pool.entries.get(id)).toBe(entry);
  });

  it.each(['completed', 'baselined', 'absent'])('rejects %s state', async status => {
    const { id, directory, pool, validators, verify } = await fixture();
    if (status === 'absent') pool.entries.delete(id);
    else pool.entries.get(id).status = status;
    await expect(new MigrationRunner(pool, directory, validators)
      .acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed')).rejects.toThrow('not failed');
    expect(verify).not.toHaveBeenCalled();
    expect(pool.released).toBe(1);
  });

  it('rejects unknown IDs, blank audit fields and unavailable locks', async () => {
    const { id, directory, pool, validators } = await fixture();
    const runner = new MigrationRunner(pool, directory, validators);
    await expect(runner.acknowledgeExternallyRepairedMigration('unknown.sql', 'operator', 'fixed'))
      .rejects.toThrow('Unknown migration');
    await expect(runner.acknowledgeExternallyRepairedMigration(id, ' ', 'fixed'))
      .rejects.toThrow('actor and reason');
    await expect(runner.acknowledgeExternallyRepairedMigration(id, 'operator', ' '))
      .rejects.toThrow('actor and reason');
    pool.lockAvailable = false;
    await expect(runner.acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed'))
      .rejects.toThrow('Could not acquire migration lock');
    expect(pool.entries.get(id).status).toBe('failed');
    expect(pool.calls.filter(sql => sql.includes('RELEASE_LOCK'))).toHaveLength(0);
  });

  it.each(['failed', 'running'])('refuses checksum drift and validators for a different %s revision', async status => {
    const { id, directory, pool, validators, verify } = await fixture();
    const runner = new MigrationRunner(pool, directory, validators);
    const entry = pool.entries.get(id);
    entry.status = status;
    const checksum = entry.checksum;
    entry.checksum = 'changed';
    await expect(runner.inspectMigrationForRepair(id)).rejects.toThrow('Checksum mismatch');
    await expect(runner.acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed'))
      .rejects.toThrow('Checksum mismatch');
    entry.checksum = checksum;
    validators[id].checksum = 'wrong revision';
    await expect(runner.acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed'))
      .rejects.toThrow('verification');
    expect(verify).not.toHaveBeenCalled();
    expect(entry.status).toBe(status);
    expect(entry.error).toBe('original DDL failure');
  });

  it('records a successful repair confirmation with trimmed actor and reason', async () => {
    const { id, directory, pool, validators, verify } = await fixture();
    await new MigrationRunner(pool, directory, validators).acknowledgeExternallyRepairedMigration(id, ' operator ', ' fixed externally ');
    expect(verify).toHaveBeenCalledOnce();
    expect(pool.entries.get(id).status).toBe('completed');
    expect(JSON.parse(pool.entries.get(id).error)).toMatchObject({ actor: 'operator', reason: 'fixed externally' });
  });

  it('rejects oversized audit evidence without truncation or changing the failed entry', async () => {
    const { id, directory, pool, validators } = await fixture();
    await expect(new MigrationRunner(pool, directory, validators)
      .acknowledgeExternallyRepairedMigration(id, 'operator', '修复'.repeat(12000))).rejects.toThrow('ledger capacity');
    expect(pool.entries.get(id).status).toBe('failed');
    expect(pool.entries.get(id).error).toBe('original DDL failure');
    expect(pool.released).toBe(1);
  });

  it.each(['status', 'checksum'])('does not confirm a ledger entry when its %s changes during verification', async field => {
    const { id, directory, pool, validators, verify } = await fixture();
    const entry = pool.entries.get(id);
    // Simulate an external writer that does not respect the advisory lock.
    verify.mockImplementationOnce(async () => {
      entry[field] = field === 'status' ? 'running' : entry.checksum.toUpperCase();
    });
    await expect(new MigrationRunner(pool, directory, validators)
      .acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed')).rejects.toThrow('changed during repair verification');
    expect(pool.entries.get(id).error).toBe('original DDL failure');
    expect(pool.released).toBe(1);
  });

  it('destroys the maintenance connection when lock cleanup fails and preserves the verification failure', async () => {
    const { id, directory, pool, validators, verify } = await fixture();
    const verificationError = new Error('migration data missing');
    const cleanupError = new Error('lock cleanup failed');
    verify.mockRejectedValueOnce(verificationError);
    const query = pool.query.bind(pool);
    pool.query = async (sql, values) => {
      if (sql.includes('RELEASE_LOCK')) throw cleanupError;
      return query(sql, values);
    };
    await expect(new MigrationRunner(pool, directory, validators).acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed'))
      .rejects.toMatchObject({ errors: [verificationError, cleanupError] });
    expect(pool.entries.get(id).status).toBe('failed');
    expect(pool.destroyed).toBe(1);
    expect(pool.released).toBe(0);
  });

});
