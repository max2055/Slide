import { randomUUID } from 'node:crypto';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MigrationRunner } from '../migrations/runner.js';
import { createMysqlTestSchema, type MysqlTestSchema } from '../../tests/helpers/index.js';
import { MysqlWorkflowStore } from './worker-runtime.js';
import { MysqlWorkflowJobRetentionStore, runWorkflowJobCleanup, type WorkflowJobRetentionConfig } from './workflow-job-cleanup.js';

const port = process.env.INVESTIGATION_TEST_MYSQL_PORT ?? process.env.REPORT_TEST_MYSQL_PORT;
const CLEAR_TABLES = [
  'agent_runs', 'investigation_requests', 'investigations', 'analysis_dispatches', 'ai_analysis', 'cron_runs',
  'report_schedule_occurrences', 'metric_collect_requests', 'notification_delivery_replays',
  'notification_delivery_attempts', 'report_notification_deliveries', 'notification_delivery_states',
  'workflow_attempts', 'workflow_jobs',
] as const;

describe.skipIf(!port)('workflow_jobs retention cleanup on isolated MySQL (#1192 item 7)', () => {
  const fixedNow = new Date('2026-12-19T12:00:00.000Z');
  let schema: MysqlTestSchema, pool: Pool, retentionStore: MysqlWorkflowJobRetentionStore, workflowStore: MysqlWorkflowStore;
  let ownerUserId: number;
  const baseConfig: WorkflowJobRetentionConfig = { retentionDays: 30, deadLetterRetentionDays: 30, purgeDeadLetter: true, batchSize: 500, maxBatches: 20 };

  beforeAll(async () => {
    const dbPwd = process.env.INVESTIGATION_TEST_MYSQL_PASSWORD ?? process.env.REPORT_TEST_MYSQL_PASSWORD ?? '';
    schema = await createMysqlTestSchema({
      host: process.env.REPORT_TEST_MYSQL_HOST ?? '127.0.0.1', port: Number(port),
      user: process.env.REPORT_TEST_MYSQL_USER ?? 'root', password: dbPwd,
      prefix: 'wf_retention', connectionLimit: 4, collation: 'utf8mb4_0900_ai_ci', setUtcSession: true, schemaMode: 'none',
    });
    pool = schema.pool;
    const initConn = await pool.getConnection();
    try { await initConn.query("SET time_zone = '+00:00'"); } finally { initConn.release(); }
    const runner = new MigrationRunner(pool);
    await runner.run();
    const afterFirst = await runner.inspect();
    await runner.run();
    expect(await runner.inspect()).toEqual(afterFirst);
    const users = await schema.rows('SELECT id FROM users ORDER BY id LIMIT 1');
    ownerUserId = users.length > 0
      ? Number(users[0].id)
      : Number((await pool.query<ResultSetHeader>("INSERT INTO users (username, password_hash, status) VALUES ('wf-retention-fixture', 'fixture-hash', 'active')"))[0].insertId);
    retentionStore = new MysqlWorkflowJobRetentionStore(() => pool);
    workflowStore = new MysqlWorkflowStore(() => pool as never);
  }, 60_000);

  afterAll(async () => { await schema?.close(); });

  beforeEach(async () => {
    await schema.clearTables(CLEAR_TABLES);
    await pool.query("DELETE FROM chat_sessions WHERE session_id LIKE 'wf-ret-%'");
  });

  const seedJob = async (input: {
    id: string; jobType?: string; state: 'queued' | 'running' | 'retry' | 'completed' | 'dead_letter' | 'cancelled';
    updatedAt: string; completedAt?: string | null; leaseOwner?: string | null; leaseExpiresAt?: string | null; payload?: Record<string, unknown>;
  }) => {
    const completedAt = input.completedAt !== undefined ? input.completedAt : input.state === 'completed' ? input.updatedAt : null;
    await pool.execute(
      `INSERT INTO workflow_jobs (id, job_type, schema_version, payload, idempotency_key, state, attempts, max_attempts, available_at, lease_owner, lease_expires_at, completed_at, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?, ?, 1, 5, ?, ?, ?, ?, ?, ?)`,
      [input.id, input.jobType ?? 'analysis.recover', JSON.stringify(input.payload ?? {}), `key:${input.id}`, input.state, input.updatedAt, input.leaseOwner ?? null, input.leaseExpiresAt ?? null, completedAt, input.updatedAt, input.updatedAt],
    );
  };
  const remainingIds = async () => (await schema.rows('SELECT id FROM workflow_jobs ORDER BY id')).map(r => String(r.id));

  it('installs idx_workflow_retention and serves range scans without filesort', async () => {
    const indexes = await schema.rows("SELECT COLUMN_NAME, SEQ_IN_INDEX FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'workflow_jobs' AND INDEX_NAME = 'idx_workflow_retention' ORDER BY SEQ_IN_INDEX");
    expect(indexes.map(r => r.COLUMN_NAME)).toEqual(['state', 'updated_at', 'id']);
    for (let i = 0; i < 40; i++) {
      await seedJob({ id: `idx-old-${String(i).padStart(3, '0')}`, state: 'completed', updatedAt: '2026-10-01 00:00:00' });
      await seedJob({ id: `idx-new-${String(i).padStart(3, '0')}`, state: i % 2 === 0 ? 'completed' : 'queued', updatedAt: '2026-12-18 00:00:00' });
    }
    await pool.query('ANALYZE TABLE workflow_jobs');
    for (const cursor of ['', "AND (updated_at, id) > ('2026-10-01 00:00:00', 'idx-old-009')"]) {
      const [plan] = await schema.rows(
        `EXPLAIN SELECT id, job_type AS jobType, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updatedAt FROM workflow_jobs
         WHERE state = 'completed' AND updated_at < '2026-11-19 12:00:00' ${cursor}
           AND (completed_at IS NULL OR completed_at < '2026-11-19 12:00:00')
           AND (lease_expires_at IS NULL OR lease_expires_at < '2026-12-19 12:00:00')
         ORDER BY updated_at ASC, id ASC LIMIT 10`,
      );
      expect(plan.key).toBe('idx_workflow_retention');
      expect(String(plan.Extra ?? '')).not.toContain('Using filesort');
    }
  });

  it('never deletes queued/running/retry, fresh rows, or live-lease rows while pruning expired terminal rows and keeping audit journals intact', async () => {
    for (const row of [
      { id: 'keep-queued-old', state: 'queued' as const, updatedAt: '2026-01-01 00:00:00' },
      { id: 'keep-running-old', state: 'running' as const, updatedAt: '2026-01-01 00:00:00' },
      { id: 'keep-retry-old', state: 'retry' as const, updatedAt: '2026-01-01 00:00:00' },
      { id: 'keep-completed-fresh', state: 'completed' as const, updatedAt: '2026-11-19 12:00:00' },
      { id: 'keep-cancelled-fresh', state: 'cancelled' as const, updatedAt: '2026-12-10 00:00:00' },
      { id: 'keep-dl-fresh', state: 'dead_letter' as const, updatedAt: '2026-12-10 00:00:00' },
      { id: 'keep-completed-live-lease', state: 'completed' as const, updatedAt: '2026-01-01 00:00:00', leaseOwner: randomUUID(), leaseExpiresAt: '2026-12-19 12:05:00' },
      { id: 'del-completed-old', state: 'completed' as const, updatedAt: '2026-11-19 11:59:59' },
      { id: 'del-cancelled-old', state: 'cancelled' as const, updatedAt: '2026-10-01 00:00:00' },
      { id: 'del-dl-old', jobType: 'report.notify', state: 'dead_letter' as const, updatedAt: '2026-10-01 00:00:00' },
    ]) await seedJob(row);
    await pool.execute("INSERT INTO workflow_attempts (job_id, attempt_number, worker_id, fencing_token, state) VALUES ('del-completed-old', 1, ?, 1, 'succeeded')", [randomUUID()]);
    await pool.execute("INSERT INTO report_notification_deliveries (workflow_job_id, report_id, channel_id, attempt_number, status) VALUES ('del-dl-old', 1, 1, 1, 'failed')");
    const summary = await runWorkflowJobCleanup(baseConfig, { store: retentionStore, now: () => fixedNow });
    expect(summary.deleted).toEqual({ completed: 1, cancelled: 1, dead_letter: 1 });
    expect(summary.retained).toEqual({ completed: 0, cancelled: 0, dead_letter: 0 });
    expect(summary.hasMore).toBe(false);
    expect(await remainingIds()).toEqual(['keep-cancelled-fresh', 'keep-completed-fresh', 'keep-completed-live-lease', 'keep-dl-fresh', 'keep-queued-old', 'keep-retry-old', 'keep-running-old']);
    expect([await schema.count('workflow_attempts'), await schema.count('report_notification_deliveries')]).toEqual([1, 1]);
  });

  it('protects #1126 sending/unknown deliveries and all active/unreconciled child references, and updates observeQueue deadLetter count', async () => {
    const oldAt = '2026-09-01 00:00:00';
    const [dbInst] = await pool.query<ResultSetHeader>("INSERT INTO database_instances (name, host, port, username, password_encrypted) VALUES ('wf-ret-inst', 'fixture.invalid', 3306, 'u', 'p')");
    const instanceId = Number(dbInst.insertId);
    try {
      for (const state of ['unknown', 'sending', 'sent', 'failed', 'skipped', 'retryable'] as const) {
        const id = `dl-notif-${state}`;
        await seedJob({ id, jobType: 'notification.deliver', state: 'dead_letter', updatedAt: oldAt });
        await pool.execute("INSERT INTO notification_delivery_states (business_key, kind, source_id, channel_id, state, workflow_job_id, fencing_token) VALUES (?, 'notification', 1, 1, ?, ?, 1)", [`notification:1:${state}`, state, id]);
      }
      await seedJob({ id: 'done-report-unknown', jobType: 'report.notify', state: 'completed', updatedAt: oldAt });
      await pool.execute("INSERT INTO notification_delivery_states (business_key, kind, source_id, channel_id, state, workflow_job_id, fencing_token) VALUES ('report:1:unknown', 'report', 1, 1, 'unknown', 'done-report-unknown', 1)");

      for (const status of ['pending', 'running', 'completed', 'failed'] as const) {
        const id = `done-analysis-${status}`;
        await seedJob({ id, jobType: 'analysis.dispatch', state: 'completed', updatedAt: oldAt });
        const [ins] = await pool.execute<ResultSetHeader>("INSERT INTO ai_analysis (analysis_type, instance_id, status) VALUES ('fault_diagnosis', ?, ?)", [instanceId, status]);
        await pool.execute("INSERT INTO analysis_dispatches (analysis_id, job_id, request_snapshot, evidence_version, config_version, authorization_version) VALUES (?, ?, '{}', ?, ?, ?)", [ins.insertId, id, 'a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]);
      }
      for (const status of ['queued', 'running', 'success', 'failed'] as const) {
        const id = `done-cron-${status}`;
        await seedJob({ id, jobType: 'cron.execute', state: 'completed', updatedAt: oldAt });
        await pool.execute('INSERT INTO cron_runs (run_id, job_id, request_key, request_hash, status) VALUES (?, 1, ?, ?, ?)', [id, status.padEnd(64, '0'), 'd'.repeat(64), status]);
      }
      let day = 1;
      for (const state of ['queued', 'running', 'completed', 'failed'] as const) {
        const id = `done-repocc-${state}`;
        await seedJob({ id, jobType: 'report.occurrence', state: 'completed', updatedAt: oldAt });
        await pool.execute('INSERT INTO report_schedule_occurrences (config_id, occurrence_at, state, workflow_job_id) VALUES (1, ?, ?, ?)', [`2026-09-0${day++} 00:00:00`, state, id]);
      }
      for (const item of [
        { key: 'open', lifecycle: 'open' }, { key: 'waiting', lifecycle: 'waiting' }, { key: 'closed', lifecycle: 'closed' },
        { key: 'closed-completed', lifecycle: 'closed', runState: 'completed' }, { key: 'closed-partial', lifecycle: 'closed', runState: 'partial' },
        { key: 'archived', lifecycle: 'archived' }, { key: 'archived-partial', lifecycle: 'archived', runState: 'partial' },
      ] as const) {
        const invId = randomUUID(), reqId = randomUUID(), jobId = `done-inv-${item.key}`, sessionId = `wf-ret-${item.key}`;
        await seedJob({ id: jobId, jobType: 'investigation.execute', state: 'completed', updatedAt: oldAt });
        await pool.execute('INSERT INTO chat_sessions (session_id, user_id, title, last_message_at) VALUES (?, ?, ?, NOW())', [sessionId, ownerUserId, item.key]);
        await pool.execute("INSERT INTO investigations (id, title, goal, profile_id, profile_version, session_id, owner_kind, owner_id, scope_version, lifecycle) VALUES (?, ?, 'fixture', 'ops', 1, ?, 'user', ?, ?, ?)", [invId, item.key, sessionId, ownerUserId, 'e'.repeat(64), item.lifecycle]);
        await pool.execute("INSERT INTO investigation_requests (id, investigation_id, actor_kind, actor_id, idempotency_key, request_hash, request_snapshot, job_id, accepted_version) VALUES (?, ?, 'user', ?, ?, ?, '{}', ?, 1)", [reqId, invId, ownerUserId, Buffer.from(`k-${item.key}`), 'f'.repeat(64), jobId]);
        if ('runState' in item) await pool.execute('INSERT INTO agent_runs (id, actor_id, session_id, message_id, idempotency_key, state, expires_at) VALUES (?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 1 DAY))', [randomUUID(), ownerUserId, sessionId, `msg-${item.key}`, `investigation:${reqId}`, item.runState]);
      }
      for (const state of ['accepted', 'running', 'completed', 'failed'] as const) {
        const id = `done-collect-${state}`;
        await seedJob({ id, jobType: 'metrics.collect_now', state: 'completed', updatedAt: oldAt });
        await pool.execute("INSERT INTO metric_collect_requests (id, resource_key, caller_key, actor_id, session_version, revision, resolution_identity, intent_digest, job_id, state) VALUES (?, 'instance:1', ?, ?, 1, 1, ?, ?, ?, ?)", [randomUUID(), `caller-${state}`, ownerUserId, `sha256:${'1'.repeat(64)}`, `sha256:${'2'.repeat(64)}`, id, state]);
      }

      const deadLetters = async () => (await workflowStore.observeQueue()).types.reduce((sum, t) => sum + t.deadLetter, 0);
      expect(await deadLetters()).toBe(6);
      const summary = await runWorkflowJobCleanup(baseConfig, { store: retentionStore, now: () => fixedNow });
      expect(summary.deleted).toEqual({ completed: 11, cancelled: 0, dead_letter: 4 });
      expect(summary.retained).toEqual({ completed: 13, cancelled: 0, dead_letter: 2 });
      expect(await remainingIds()).toEqual([
        'dl-notif-sending', 'dl-notif-unknown', 'done-analysis-pending', 'done-analysis-running', 'done-collect-accepted',
        'done-collect-running', 'done-cron-queued', 'done-cron-running', 'done-inv-archived-partial', 'done-inv-closed-partial',
        'done-inv-open', 'done-inv-waiting', 'done-repocc-queued', 'done-repocc-running', 'done-report-unknown',
      ]);
      expect(await deadLetters()).toBe(2);
      expect(await schema.count('notification_delivery_states')).toBe(7);
    } finally {
      await pool.query('DELETE FROM analysis_dispatches');
      await pool.query('DELETE FROM ai_analysis');
      await pool.execute('DELETE FROM database_instances WHERE id = ?', [instanceId]);
    }
  });

  it('paginates tied timestamps with maxBatches cap, honors dead-letter options, and fences concurrent replay', async () => {
    for (let i = 0; i < 5; i++) await seedJob({ id: `tie-${i}`, state: 'completed', updatedAt: '2026-10-01 00:00:00' });
    await seedJob({ id: 'dl-45d', state: 'dead_letter', updatedAt: '2026-11-04 00:00:00' });
    await seedJob({ id: 'dl-100d', state: 'dead_letter', updatedAt: '2026-09-10 00:00:00' });

    const first = await runWorkflowJobCleanup({ ...baseConfig, batchSize: 2, maxBatches: 2, purgeDeadLetter: false }, { store: retentionStore, now: () => fixedNow });
    expect(first.deleted).toEqual({ completed: 4, cancelled: 0, dead_letter: 0 }); expect(first.hasMore).toBe(true);
    expect(await remainingIds()).toEqual(['dl-100d', 'dl-45d', 'tie-4']);

    const second = await runWorkflowJobCleanup({ ...baseConfig, batchSize: 2, maxBatches: 5, deadLetterRetentionDays: 90 }, { store: retentionStore, now: () => fixedNow });
    expect(second.deleted).toEqual({ completed: 1, cancelled: 0, dead_letter: 1 }); expect(second.hasMore).toBe(false);
    expect(await remainingIds()).toEqual(['dl-45d']);

    const racingStore = {
      selectExpiredCandidates: retentionStore.selectExpiredCandidates.bind(retentionStore),
      findRetainedJobIds: async (candidates: Awaited<ReturnType<typeof retentionStore.selectExpiredCandidates>>) => {
        const res = await retentionStore.findRetainedJobIds(candidates);
        await pool.execute("UPDATE workflow_jobs SET state = 'queued', attempts = 0, updated_at = NOW() WHERE id = 'dl-45d'");
        return res;
      },
      deleteExpiredJobs: retentionStore.deleteExpiredJobs.bind(retentionStore),
    };
    expect((await runWorkflowJobCleanup({ ...baseConfig, deadLetterRetentionDays: 30 }, { store: racingStore, now: () => fixedNow })).deleted.dead_letter).toBe(0);
    expect((await schema.rows("SELECT state FROM workflow_jobs WHERE id = 'dl-45d'"))[0].state).toBe('queued');
  });

  it('allocates zero server-side prepared statements across varying IN-list arities', async () => {
    for (let i = 0; i < 6; i++) await seedJob({ id: `stmt-${i}`, jobType: i % 2 === 0 ? 'report.notify' : 'investigation.execute', state: 'completed', updatedAt: '2026-09-01 00:00:00' });
    const conn = await pool.getConnection();
    try {
      await conn.query("SET time_zone = '+00:00'");
      const connStore = new MysqlWorkflowJobRetentionStore(() => conn);
      const readPrepares = async () => Number((await conn.query<RowDataPacket[]>("SHOW SESSION STATUS LIKE 'Com_stmt_prepare'"))[0][0].Value);
      const before = await readPrepares();
      for (const batchSize of [1, 2, 3]) await runWorkflowJobCleanup({ ...baseConfig, batchSize, maxBatches: 1 }, { store: connStore, now: () => fixedNow });
      expect((await readPrepares()) - before).toBe(0);
      expect(await remainingIds()).toEqual([]);
    } finally { conn.release(); }
  });
});
