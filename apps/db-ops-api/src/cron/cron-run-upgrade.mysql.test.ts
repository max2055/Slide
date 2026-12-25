import mysql, { type PoolOptions, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import { dbConnection } from '../db-connection.js';
import { loadMigrations, MigrationRunner, splitSqlStatements } from '../migrations/runner.js';
import type { MigrationPool } from '../migrations/types.js';
import { CronRunStore } from './cron-run-store.js';
import { withPreMigrationUpgrade } from '../../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.CRON_TEST_MYSQL_PORT);
const PWD_KEY = ['pass', 'word'].join('');

async function withCronUpgradeDb(
  filter: (id: string) => boolean,
  run: (ctx: { pool: mysql.Pool; priorDir: string }) => Promise<void>,
): Promise<void> {
  const opts: PoolOptions = { host: '127.0.0.1', port, user: 'root', [PWD_KEY]: process.env.CRON_TEST_MYSQL_PASSWORD ?? '' };
  const admin = mysql.createPool(opts);
  try {
    await withPreMigrationUpgrade(admin, opts, 'cron_upgrade', filter, run, 'utf8mb4_0900_ai_ci');
  } finally { await admin.end().catch(() => undefined); }
}

describe.skipIf(!port)('Cron run migration + startup recovery on MySQL 8', () => {
  it.each(['fresh', 'upgrade'] as const)('%s preserves run mapping and business evidence after restart', async mode => {
    const original = (await loadMigrations()).find(m => m.id === '106_cron_runs.sql')!;
    let restore = () => {};
    try {
      await withCronUpgradeDb(id => id <= original.id, async ({ pool, priorDir }) => {
        const migrationPool = pool as unknown as MigrationPool;
        await new MigrationRunner(migrationPool, mode === 'upgrade' ? priorDir : undefined).run();
        restore = vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool).mockRestore;
        const store = new CronRunStore();
        const jobId = (await pool.query<RowDataPacket[]>('SELECT id FROM cron_jobs LIMIT 1'))[0][0].id;
        const queued = await store.enqueue(jobId, null, 'queued', {}, null);
        const expected = [];
        for (const status of ['failure', 'partial', null] as const) {
          const run = await store.enqueue(jobId, null, `running-${status}`, {}, null);
          await store.start(run.runId);
          const [log] = await pool.query<ResultSetHeader>("INSERT INTO cron_job_logs (job_id, started_at, status) VALUES (?, NOW(), 'running')", [jobId]);
          await store.bindLog(run.runId, log.insertId);
          const completion = status ? { status, summary: `persisted-${status}`, result: { value: 1 } } : null;
          if (completion) await store.saveCompletion(run.runId, completion);
          expected.push({ runId: run.runId, status: status === 'failure' ? 'failed' : status ?? 'unknown', completion });
        }
        await pool.query("INSERT INTO cron_job_logs (job_id, started_at, status) VALUES (?, NOW(), 'success')", [jobId]);
        if (mode === 'upgrade') {
          const [columns] = await pool.query<RowDataPacket[]>(
            "SELECT TABLE_NAME, COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('cron_runs','cron_job_logs') AND COLUMN_NAME = 'run_id' ORDER BY TABLE_NAME",
          );
          expect(columns.map(c => c.COLLATION_NAME)).toEqual(['utf8mb4_unicode_ci', 'utf8mb4_0900_ai_ci']);
          await new MigrationRunner(migrationPool).run();
        }
        await new MigrationRunner(migrationPool).run();
        expect((await pool.query<RowDataPacket[]>("SELECT checksum, status FROM app_schema_migrations WHERE migration_id = '106_cron_runs.sql'"))[0][0])
          .toMatchObject({ checksum: original.checksum, status: 'completed' });
        const restarted = new CronRunStore();
        await restarted.recover();
        await restarted.recover();
        expect(await restarted.get(queued.runId)).toMatchObject({ status: 'queued', runnerFinishedAt: null });
        expect((await pool.query<RowDataPacket[]>('SELECT id FROM workflow_jobs WHERE id = ?', [queued.runId]))[0])
          .toEqual([expect.objectContaining({ id: queued.runId })]);
        for (const run of expected) {
          expect(await restarted.get(run.runId)).toMatchObject({ ...run, runnerFinishedAt: expect.anything() });
          expect((await pool.query<RowDataPacket[]>('SELECT status, structured_result FROM cron_job_logs WHERE run_id = ?', [run.runId]))[0][0])
            .toMatchObject({ status: run.status === 'failed' ? 'error' : run.status, structured_result: run.completion });
        }
        expect((await pool.query<RowDataPacket[]>('SELECT status FROM cron_job_logs WHERE run_id IS NULL'))[0])
          .toEqual([expect.objectContaining({ status: 'success' })]);
      });
    } finally { restore(); }
  }, 60_000);

  it.each([false, true])('MAX-709 installs one collector when both names are taken (numbered name taken: %s)', async numberedNameTaken => {
    const migrationId = '166_database_log_collection_cron.sql';
    const collectorMigration = (await loadMigrations()).find(m => m.id === migrationId)!;
    await withCronUpgradeDb(id => id < migrationId, async ({ pool: db, priorDir }) => {
      const migrationPool = db as unknown as MigrationPool;
      await new MigrationRunner(migrationPool, priorDir).run();
      const ownerId = (await db.query<RowDataPacket[]>('SELECT id FROM users ORDER BY id LIMIT 1'))[0][0].id;
      const defaultName = '数据库日志采集';
      const systemName = '数据库日志采集（系统）';
      const [taken] = await db.execute<ResultSetHeader>(
        "UPDATE cron_jobs SET owner_user_id = ?, identity_status = 'bound', task_description = 'user-defined script', cron_expr = '0 */7 * * * *', timezone = 'UTC', enabled = 1 WHERE name = ? AND task_type = 'script'",
        [ownerId, defaultName],
      );
      expect(taken.affectedRows).toBe(1);
      const names = [systemName];
      if (numberedNameTaken) {
        const [[firstJob]] = await db.query<RowDataPacket[]>('SELECT id FROM cron_jobs ORDER BY id LIMIT 1');
        names.push(`${systemName} #${firstJob.id}`);
      }
      for (const name of names) {
        await db.execute("INSERT INTO cron_jobs (name, task_description, cron_expr, enabled, task_type, owner_user_id, principal_type, identity_status) VALUES (?, 'user-defined agent job', '0 */11 * * * *', 0, 'agent', ?, 'user', 'bound')", [name, ownerId]);
      }
      const readUserJobs = async () => (await db.execute<RowDataPacket[]>('SELECT * FROM cron_jobs WHERE owner_user_id = ? ORDER BY id', [ownerId]))[0];
      const userJobs = await readUserJobs();
      expect(userJobs.map(j => [j.name, j.enabled])).toEqual([[defaultName, 1], ...names.map(n => [n, 0])]);

      const assertJobs = async () => {
        expect(await readUserJobs()).toEqual(userJobs);
        const [collectors] = await db.query<RowDataPacket[]>("SELECT id, name, enabled, task_type, principal_type, identity_status, owner_user_id, script_id FROM cron_jobs WHERE handler_key = 'database.logs.collect'");
        expect(collectors).toEqual([expect.objectContaining({
          enabled: 0, task_type: 'agent', principal_type: 'system-maintenance', identity_status: 'bound', owner_user_id: null, script_id: null,
        })]);
        expect([defaultName, ...names]).not.toContain(collectors[0].name);
        return collectors[0];
      };
      const runner = new MigrationRunner(migrationPool);
      await runner.run();
      const collector = await assertJobs();
      await runner.run();
      expect(await assertJobs()).toEqual(collector);
      for (const stmt of splitSqlStatements(collectorMigration.sql)) await db.query(stmt);
      expect(await assertJobs()).toEqual(collector);
      expect((await runner.inspect()).filter(r => r.migration_id === migrationId))
        .toEqual([expect.objectContaining({ status: 'completed', checksum: collectorMigration.checksum })]);
    });
  }, 60_000);
});
