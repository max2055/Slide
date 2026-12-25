import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTempDirTracker } from './helpers/index.js';
import { isMigrationChecksumAccepted, loadMigrations, MigrationError, MigrationRunner, splitSqlStatements, statementsForExecution } from '../src/migrations/runner.js';

const SCHEMA_COLS: Record<string, string[]> = {
  users: ['id', 'username', 'password_hash', 'session_version'],
  refresh_tokens: ['id', 'token_hash', 'user_id', 'session_version', 'revoked'],
  approval_requests: ['id', 'status', 'operation_id'],
  operations: ['id', 'actor_id', 'idempotency_key', 'state', 'correlation_id'],
  operation_events: ['id', 'operation_id', 'to_state', 'reason_code'],
  chat_session_shares: ['id', 'session_id', 'granted_by', 'recipient_user_id'],
  llm_providers: ['id', 'name', 'deployment_type', 'api_format'],
  ai_analysis: ['id', 'analysis_type', 'execution_trace', 'analysis_envelope'],
  health_check_history: ['id', 'instance_id', 'health_score', 'status', 'dimensions', 'checks'],
  agent_tool_approvals: ['id', 'tool_name', 'requester_id', 'binding_hash', 'status', 'scope', 'session_key', 'risk_level', 'max_uses', 'used_count', 'expires_at'],
  agent_tool_audit: ['id', 'phase', 'actor_id', 'agent_id', 'request_id', 'tool_name', 'reason_code'],
  agent_credential_references: ['ref_id', 'owner_id', 'tool_name', 'secret_encrypted', 'status', 'expires_at'],
  agent_security_policies: ['agent_id', 'tool_allowlist', 'skill_allowlist', 'allowed_effects', 'resource_scope', 'version', 'updated_by'],
  agent_security_policy_history: ['id', 'agent_id', 'version', 'policy_json', 'change_note', 'changed_by'],
  agent_evidence: ['id', 'owner_user_id', 'resource_type', 'resource_id', 'correlation_id', 'evidence_json', 'observed_at', 'valid_until'],
  metric_definitions: ['id', 'name'], alert_rules: ['id', 'threshold_type', 'dynamic_config'], alert_events: ['id', 'status'],
  alert_event_members: ['id', 'event_id', 'alert_id'], escalation_rules: ['id', 'from_level', 'to_level'],
  maintenance_windows: ['id', 'name', 'day_of_week', 'start_time', 'end_time'], silence_periods: ['id', 'instance_id', 'metric_name', 'silenced_until'],
  alert_event_logs: ['id', 'action'], metric_baselines: ['id', 'instance_id', 'metric_name'],
};
const SCHEMA_STATS = [
  ['refresh_tokens', 'idx_rt_user_session'], ['operations', 'uq_operations_actor_idempotency'], ['operation_events', 'idx_operation_events_operation_created'],
  ['agent_tool_approvals', 'idx_agent_tool_approval_pending'], ['agent_tool_approvals', 'idx_agent_tool_approval_scope'],
  ['agent_tool_audit', 'idx_agent_tool_audit_request'], ['agent_tool_audit', 'idx_agent_tool_audit_agent_created'],
  ['agent_credential_references', 'idx_agent_credential_active'], ['agent_security_policy_history', 'uq_agent_security_policy_history_version'],
  ['agent_evidence', 'idx_agent_evidence_resource_time'], ['agent_evidence', 'idx_agent_evidence_correlation'], ['metric_baselines', 'uk_instance_metric'],
].map(([table_name, index_name]) => ({ table_name, index_name }));
const SCHEMA_FKS = [
  ['sql_execution_history', 'fk_sql_history_approval'], ['approval_requests', 'fk_approval_operation'], ['operations', 'fk_operation_approval'],
  ['operation_events', 'fk_operation_events_operation'], ['agent_tool_approvals', 'fk_agent_tool_approval_requester'],
  ['agent_tool_audit', 'fk_agent_tool_audit_actor'], ['agent_credential_references', 'fk_agent_credential_owner'],
  ['agent_security_policies', 'fk_agent_security_policy_updated_by'], ['agent_security_policy_history', 'fk_agent_security_policy_history_actor'],
  ['agent_evidence', 'fk_agent_evidence_owner'],
].map(([table_name, constraint_name]) => ({ table_name, constraint_name }));
const COLUMN_ROWS = Object.entries(SCHEMA_COLS).flatMap(([table_name, cols]) => cols.map((column_name) => ({ table_name, column_name })));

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
    if (sql.includes("config_key = 'agent_sandbox_enabled'")) return [[{ config_value: 'false', value_type: 'boolean' }]];
    if (sql.includes('information_schema.COLUMNS')) return [this.schemaValid ? COLUMN_ROWS : []];
    if (sql.includes('information_schema.STATISTICS')) return [SCHEMA_STATS];
    if (sql.includes('information_schema.REFERENTIAL_CONSTRAINTS')) return [SCHEMA_FKS];
    if (sql.startsWith('SELECT migration_id')) return [[this.entries.get(values[0])].filter(Boolean)];
    if (sql.startsWith('INSERT INTO app_schema_migrations')) {
      this.entries.set(values[0], { migration_id: values[0], checksum: values[1], status: sql.includes("'running'") ? 'running' : 'baselined' });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith("UPDATE app_schema_migrations SET status = 'completed'")) {
      const repair = sql.includes('AND status = ?');
      const entry = this.entries.get(values[repair ? 1 : 0]);
      if (!entry || (repair && (entry.status !== values[2] || entry.checksum !== values[3]))) return [{ affectedRows: 0 }];
      entry.status = 'completed';
      if (repair) entry.error = values[0];
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith("UPDATE app_schema_migrations SET status = 'failed'")) { this.entries.get(values[2]).status = 'failed'; return [{ affectedRows: 1 }]; }
    return [[{}]];
  }
}

const tempDirs = createTempDirTracker('slide-migrations-');
async function migrationDirectory(files: Record<string, string>) {
  const dir = tempDirs.make();
  await Promise.all(Object.entries(files).map(([name, content]) => writeFile(join(dir, name), content)));
  return dir;
}
afterEach(() => tempDirs.cleanup());

describe('MigrationRunner', () => {
  // #337: baseline must share run's session lock and register atomically.
  it.each(['success', 'insert', 'rollback', 'commit', 'unlock', 'invalid', 'nonempty', 'missing', 'lock'])('baseline session lifecycle: %s', async (scenario) => {
    const directory = await migrationDirectory({ '100_a.sql': 'SELECT 1;', '101_b.sql': 'SELECT 2;' });
    const pool = new FakePool(), query = pool.query.bind(pool), calls: string[] = [];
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
      expect([pool.released, pool.destroyed]).toEqual([1, 0]);
      expect(calls.indexOf('START TRANSACTION')).toBeLessThan(calls.findIndex((s) => s.startsWith('INSERT')));
      expect(calls.indexOf('COMMIT')).toBeLessThan(calls.findIndex((s) => s.includes('RELEASE_LOCK')));
    } else {
      await expect(result).rejects.toThrow();
      expect([pool.destroyed, pool.released]).toEqual([1, 0]);
      if (['insert', 'rollback', 'commit'].includes(scenario)) expect(calls).toContain('ROLLBACK');
      if (['invalid', 'nonempty', 'missing', 'lock'].includes(scenario)) expect(inserts).toBe(0);
    }
    expect(poolQuery.mock.calls.every(([s]) => s.startsWith('CREATE TABLE'))).toBe(true);
    expect(calls[0]).toContain('GET_LOCK');
  });

  // GitHub #474 / OCR-0569: statement errors do not roll back MySQL transactions.
  it.each(['ROLLBACK', 'failed ledger', 'COMMIT', 'none'])('cleans up a failed migration with %s cleanup failure', async (cleanupFailure) => {
    const directory = await migrationDirectory({ '100_failure.sql': 'START TRANSACTION; INSERT INTO probe VALUES (1); INSERT INTO probe VALUES (1); COMMIT;' });
    const pool = new FakePool(), query = pool.query.bind(pool);
    let inserts = 0, failedValues: any[] = [];
    pool.query = async (sql, values = []) => {
      if (sql.startsWith('INSERT INTO probe') && ++inserts === 2) { pool.calls.push(sql); throw new Error('duplicate probe'); }
      if (sql === cleanupFailure || (cleanupFailure === 'failed ledger' && sql.includes("status = 'failed'"))) { pool.calls.push(sql); throw new Error(`cleanup ${cleanupFailure}`); }
      if (sql.includes("status = 'failed'")) failedValues = values;
      return query(sql, values);
    };
    const failure = await new MigrationRunner(pool, directory).run().catch((e) => e);
    expect(String(failure)).toContain('duplicate probe');
    const rollback = pool.calls.indexOf('ROLLBACK');
    expect(rollback).toBeGreaterThan(pool.calls.indexOf('START TRANSACTION'));
    expect([pool.released, pool.destroyed]).toEqual([0, 1]);
    if (cleanupFailure === 'none') {
      expect(failedValues).toEqual([2, 'duplicate probe', '100_failure.sql']);
      expect(pool.calls.findIndex((s) => s.includes("status = 'failed'"))).toBeGreaterThan(rollback);
      expect(pool.calls.at(-1)).toBe('COMMIT');
      await expect(new MigrationRunner(pool, directory).run()).rejects.toThrow('explicit repair');
      expect(inserts).toBe(2);
    } else {
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.errors.map(String).join(' ')).toContain(`cleanup ${cleanupFailure}`);
    }
  });

  it('destroys connection on lock-release failure and enforces ledger/checksum/lock guards', async () => {
    const emptyDir = await migrationDirectory({});
    const p1 = new FakePool(), q1 = p1.query.bind(p1);
    p1.query = async (sql, values) => { if (sql.includes('RELEASE_LOCK')) throw new Error('lock cleanup failed'); return q1(sql, values); };
    await expect(new MigrationRunner(p1, emptyDir).run()).rejects.toThrow('lock cleanup failed');
    expect([p1.destroyed, p1.released]).toEqual([1, 0]);

    const dir = await migrationDirectory({ '100_example.sql': 'CREATE TABLE example (id INT);' });
    const p2 = new FakePool(), runner = new MigrationRunner(p2 as any, dir);
    await runner.run();
    expect(p2.calls.filter((s) => s.startsWith('CREATE TABLE example'))).toHaveLength(1);
    await runner.run();
    expect(p2.calls.filter((s) => s.startsWith('CREATE TABLE example'))).toHaveLength(1);

    p2.entries.set('100_example.sql', { migration_id: '100_example.sql', checksum: createHash('sha256').update('old').digest('hex'), status: 'completed' });
    await expect(runner.run()).rejects.toThrow('Checksum mismatch');
    p2.entries.clear(); p2.lockAvailable = false;
    await expect(runner.run()).rejects.toBeInstanceOf(MigrationError);

    const legacyDir = await migrationDirectory({ '000_schema_baseline.sql': 'SELECT 0;', '009_add_cron_jobs_tables.sql': 'CREATE TABLE cron_jobs (id INT);', '015_add_output_schema.sql': 'ALTER TABLE cron_jobs ADD COLUMN output_schema JSON;' });
    const p3 = new FakePool();
    await new MigrationRunner(p3 as any, legacyDir).run();
    expect(p3.calls).toContain('ALTER TABLE cron_jobs ADD COLUMN output_schema JSON');
    expect(p3.entries.get('015_add_output_schema.sql')?.status).toBe('completed');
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

  it('keeps historical migrations immutable and splits/rewrites compatibility SQL safely', async () => {
    const migrations = await loadMigrations();
    const baseline = migrations.find((m) => m.id === '000_schema_baseline.sql');
    const netFound = migrations.find((m) => m.id === '070_network_device_resource_foundation.sql');
    const sessTimeout = migrations.find((m) => m.id === '082_auth_session_idle_timeout.sql');
    expect(baseline?.checksum).toBe('9f6952edd85f9cff7cd14571a5e70d79acb714ea0f2bd55771b4d52e76a0389a');
    expect(baseline?.sql).not.toContain('auth.session_idle_timeout_minutes');
    expect(netFound?.checksum).toBe('5ca1ec5c8f2c2d40a09cb5e5375eb4ab98851dc7a30eefef077011091ae4cc1b');
    expect(sessTimeout?.sql).toContain('auth.session_idle_timeout_minutes');
    expect(sessTimeout?.sql).toContain('INSERT IGNORE');

    expect(splitSqlStatements("INSERT INTO t VALUES ('a;b'); -- ignored;\nSELECT 1;")).toEqual(["INSERT INTO t VALUES ('a;b')", '-- ignored;\nSELECT 1']);
    const sql10 = 'ALTER TABLE cron_job_logs ADD COLUMN stop_reason VARCHAR(50) AFTER usage;';
    expect(statementsForExecution({ id: '010_add_task_description_log_columns.sql', sql: sql10, checksum: 'h' })).toEqual(['ALTER TABLE cron_job_logs ADD COLUMN stop_reason VARCHAR(50) AFTER `usage`']);
    expect(statementsForExecution({ id: '011_other.sql', sql: sql10, checksum: 'o' })).toEqual(['ALTER TABLE cron_job_logs ADD COLUMN stop_reason VARCHAR(50) AFTER usage']);
    const sql17 = "ALTER TABLE `cron_jobs` ADD COLUMN `task_type` ENUM('script', 'agent') NOT NULL DEFAULT 'agent' AFTER `enabled` COMMENT 'Execution mode: script (SQL/shell) or agent (AI-driven)', ADD COLUMN `script_id` INT UNSIGNED DEFAULT NULL AFTER `task_type` COMMENT 'FK referencing cron_scripts.id for script mode', ADD COLUMN `target_instance_id` INT UNSIGNED DEFAULT NULL AFTER `script_id` COMMENT 'FK referencing database_instances.id — target managed DB instance for script execution';";
    expect(statementsForExecution({ id: '017_add_cron_scripts.sql', sql: sql17, checksum: 'h' })[0]).toContain("COMMENT 'Execution mode: script (SQL/shell) or agent (AI-driven)' AFTER `enabled`");
    const sql15 = "ALTER TABLE cron_jobs\n  ADD COLUMN output_schema JSON DEFAULT NULL AFTER task_description\n  COMMENT 'Expected JSON schema for structured output validation';\n\nALTER TABLE cron_job_logs\n  ADD COLUMN structured_result JSON DEFAULT NULL AFTER result\n  COMMENT 'Parsed structured JSON output matching output_schema';";
    expect(statementsForExecution({ id: '015_add_output_schema.sql', sql: sql15, checksum: 'h' })).toEqual([
      "ALTER TABLE cron_jobs\n  ADD COLUMN output_schema JSON DEFAULT NULL COMMENT 'Expected JSON schema for structured output validation' AFTER task_description",
      "ALTER TABLE cron_job_logs\n  ADD COLUMN structured_result JSON DEFAULT NULL COMMENT 'Parsed structured JSON output matching output_schema' AFTER result",
    ]);
  });

  it.each(historicalChecksums)('pins both sides of the historical exception for %s', (id, old, target) => {
    expect(isMigrationChecksumAccepted(id, target, target)).toBe(true);
    expect(isMigrationChecksumAccepted(id, old, old)).toBe(true);
    expect(isMigrationChecksumAccepted(id, old, target)).toBe(true);
    for (const bad of [['999_unlisted.sql', old, target], ['toString', old, target], [id, '0'.repeat(64), target], [id, old, '0'.repeat(64)], [id, target, old]] as const) {
      expect(isMigrationChecksumAccepted(...bad)).toBe(false);
    }
    for (const [oId, oOld, oTarget] of historicalChecksums) {
      if (oId !== id) {
        expect(isMigrationChecksumAccepted(oId, old, target)).toBe(false);
        expect(isMigrationChecksumAccepted(id, oOld, target)).toBe(false);
        expect(isMigrationChecksumAccepted(id, old, oTarget)).toBe(false);
      }
    }
  });

  describe.each(['completed', 'baselined'])('historical checksum validation for %s entries', (status) => {
    it.each(historicalChecksums)('accepts reviewed SQL and rejects subsequent edits for %s', async (id, old, target) => {
      const migration = (await loadMigrations()).find((item) => item.id === id)!;
      expect(migration.checksum).toBe(target);
      const directory = await migrationDirectory({ [id]: migration.sql });
      const pool = new FakePool(), entry = { migration_id: id, checksum: old, status };
      pool.entries.set(id, entry);
      await new MigrationRunner(pool, directory).run();
      expect(pool.released).toBe(1);
      await writeFile(join(directory, id), migration.sql + '\n-- unreviewed later edit\n');
      await expect(new MigrationRunner(pool, directory).run()).rejects.toThrow(`Checksum mismatch for ${id}`);
      expect(pool.destroyed).toBe(1);
      expect(pool.entries.get(id)).toEqual(entry);
      expect(pool.calls.some((s) => /^(INSERT|UPDATE|ALTER|START TRANSACTION)/.test(s))).toBe(false);
    });
  });
});

describe('external migration repair acknowledgement', () => {
  async function fixture() {
    const id = '100_example.sql';
    const directory = await migrationDirectory({ [id]: 'CREATE TABLE example (id INT);' });
    const [migration] = await loadMigrations(directory);
    const pool = new FakePool();
    pool.entries.set(id, { migration_id: id, checksum: migration.checksum, status: 'failed', statement_index: 1, error: 'original DDL failure' });
    const verify = vi.fn(async () => {});
    const validators = { [id]: { checksum: migration.checksum, verify } };
    return { id, directory, pool, verify, validators };
  }

  it.each(['failed', 'running'])('requires schema + migration verification and never replays DDL for %s entries', async (status) => {
    const { id, directory, pool, verify, validators } = await fixture();
    const original = { ...pool.entries.get(id), status };
    pool.entries.set(id, { ...original });
    const runner = new MigrationRunner(pool, directory, validators);
    pool.schemaValid = false;
    await expect(runner.acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed externally')).rejects.toThrow('Schema invariant');
    expect(pool.entries.get(id)).toEqual(original);
    pool.schemaValid = true;
    verify.mockRejectedValueOnce(new Error('example.id missing'));
    await expect(runner.acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed externally')).rejects.toThrow('example.id missing');
    expect(pool.entries.get(id)).toEqual(original);
    await runner.acknowledgeExternallyRepairedMigration(id, ' operator ', ' fixed externally ');
    const entry = pool.entries.get(id);
    expect([entry.status, entry.statement_index]).toEqual(['completed', 1]);
    expect(JSON.parse(entry.error)).toMatchObject({ actor: 'operator', reason: 'fixed externally', previousError: 'original DDL failure', action: 'acknowledgeExternallyRepairedMigration' });
    if (status === 'running') expect(JSON.parse(entry.error)).toMatchObject({ previousStatus: 'running', previousExecutionOutcome: 'unknown' });
    await runner.run();
    expect(pool.calls.filter((s) => s.startsWith('CREATE TABLE example'))).toHaveLength(0);
    expect(pool.calls.filter((s) => s.includes('RELEASE_LOCK'))).toHaveLength(4);
    expect(pool.released).toBe(4);
  });

  it('inspects unresolved migrations without writing ledger and enforces input, lock, capacity, and validator checks', async () => {
    const { id, directory, pool, validators, verify } = await fixture();
    await expect(new MigrationRunner(pool, directory).acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed')).rejects.toThrow('verification');
    expect(pool.entries.get(id).status).toBe('failed');

    const entry = pool.entries.get(id);
    entry.status = 'running';
    const runner = new MigrationRunner(pool, directory, validators);
    pool.lockAvailable = false;
    await expect(runner.inspectMigrationForRepair(id)).rejects.toThrow('Could not acquire migration lock');
    await expect(runner.acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed')).rejects.toThrow('Could not acquire migration lock');
    pool.lockAvailable = true;
    await expect(runner.inspectMigrationForRepair(id)).resolves.toEqual({ ...entry, executionOutcome: 'unknown' });
    expect(pool.entries.get(id)).toBe(entry);

    entry.status = 'failed';
    await expect(runner.acknowledgeExternallyRepairedMigration('unknown.sql', 'operator', 'fixed')).rejects.toThrow('Unknown migration');
    await expect(runner.acknowledgeExternallyRepairedMigration(id, ' ', 'fixed')).rejects.toThrow('actor and reason');
    await expect(runner.acknowledgeExternallyRepairedMigration(id, 'operator', ' ')).rejects.toThrow('actor and reason');
    expect(verify).not.toHaveBeenCalled();
    await expect(runner.acknowledgeExternallyRepairedMigration(id, 'operator', '修复'.repeat(12000))).rejects.toThrow('ledger capacity');
    expect(pool.entries.get(id).status).toBe('failed');
    expect(pool.entries.get(id).error).toBe('original DDL failure');
  });

  it.each(['completed', 'baselined', 'absent'])('rejects %s state', async (status) => {
    const { id, directory, pool, validators, verify } = await fixture();
    if (status === 'absent') pool.entries.delete(id);
    else pool.entries.get(id).status = status;
    await expect(new MigrationRunner(pool, directory, validators).acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed')).rejects.toThrow('not failed');
    expect(verify).not.toHaveBeenCalled();
    expect(pool.released).toBe(1);
  });

  it.each(['failed', 'running'])('refuses checksum drift and mismatched validator for %s revision', async (status) => {
    const { id, directory, pool, validators, verify } = await fixture();
    const runner = new MigrationRunner(pool, directory, validators);
    const entry = pool.entries.get(id);
    entry.status = status;
    const savedChecksum = entry.checksum;
    entry.checksum = 'changed';
    await expect(runner.inspectMigrationForRepair(id)).rejects.toThrow('Checksum mismatch');
    await expect(runner.acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed')).rejects.toThrow('Checksum mismatch');
    entry.checksum = savedChecksum;
    validators[id].checksum = 'wrong revision';
    await expect(runner.acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed')).rejects.toThrow('verification');
    expect(verify).not.toHaveBeenCalled();
    expect([entry.status, entry.error]).toEqual([status, 'original DDL failure']);
  });

  it.each(['status', 'checksum'])('rejects ledger mutation of %s during verification and destroys connection on lock-cleanup error', async (field) => {
    const { id, directory, pool, validators, verify } = await fixture();
    const entry = pool.entries.get(id);
    verify.mockImplementationOnce(async () => { entry[field] = field === 'status' ? 'running' : entry.checksum.toUpperCase(); });
    await expect(new MigrationRunner(pool, directory, validators).acknowledgeExternallyRepairedMigration(id, 'operator', 'fixed')).rejects.toThrow('changed during repair verification');
    expect(entry.error).toBe('original DDL failure');
    expect(pool.released).toBe(1);

    if (field === 'status') {
      const f2 = await fixture();
      const verifyErr = new Error('migration data missing'), cleanupErr = new Error('lock cleanup failed');
      f2.verify.mockRejectedValueOnce(verifyErr);
      const q = f2.pool.query.bind(f2.pool);
      f2.pool.query = async (sql, values) => { if (sql.includes('RELEASE_LOCK')) throw cleanupErr; return q(sql, values); };
      await expect(new MigrationRunner(f2.pool, f2.directory, f2.validators).acknowledgeExternallyRepairedMigration(f2.id, 'operator', 'fixed')).rejects.toMatchObject({ errors: [verifyErr, cleanupErr] });
      expect([f2.pool.entries.get(f2.id).status, f2.pool.destroyed, f2.pool.released]).toEqual(['failed', 1, 0]);
    }
  });
});
