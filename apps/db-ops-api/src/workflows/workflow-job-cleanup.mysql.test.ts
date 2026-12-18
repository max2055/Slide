import { randomUUID } from 'node:crypto';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MigrationRunner } from '../migrations/runner.js';
import { MysqlWorkflowStore } from './worker-runtime.js';
import {
  MysqlWorkflowJobRetentionStore,
  runWorkflowJobCleanup,
  type WorkflowJobRetentionConfig,
} from './workflow-job-cleanup.js';

// Explicit opt-in; CI and local acceptance inject credentials, never read private files.
const port = process.env.INVESTIGATION_TEST_MYSQL_PORT ?? process.env.REPORT_TEST_MYSQL_PORT;
describe.skipIf(!port)('workflow_jobs retention cleanup on isolated MySQL (#1192 item 7)', () => {
  const database = `wf_retention_${randomUUID().replaceAll('-', '')}`;
  const fixedNow = new Date('2026-12-19T12:00:00.000Z');
  let admin: Pool;
  let pool: Pool;
  let retentionStore: MysqlWorkflowJobRetentionStore;
  let workflowStore: MysqlWorkflowStore;
  let ownerUserId: number;

  const baseConfig: WorkflowJobRetentionConfig = {
    retentionDays: 30,
    deadLetterRetentionDays: 30,
    purgeDeadLetter: true,
    batchSize: 500,
    maxBatches: 20,
  };

  beforeAll(async () => {
    const options = {
      host: process.env.REPORT_TEST_MYSQL_HOST ?? '127.0.0.1',
      port: Number(port),
      user: process.env.REPORT_TEST_MYSQL_USER ?? 'root',
      password:
        process.env.INVESTIGATION_TEST_MYSQL_PASSWORD ?? process.env.REPORT_TEST_MYSQL_PASSWORD ?? '',
      connectionLimit: 4,
      timezone: 'Z',
    };
    admin = mysql.createPool(options);
    await admin.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    pool = mysql.createPool({ ...options, database });
    pool.on('connection', (connection) => {
      connection.query("SET time_zone = '+00:00'");
    });
    const initConn = await pool.getConnection();
    try {
      await initConn.query("SET time_zone = '+00:00'");
    } finally {
      initConn.release();
    }
    const runner = new MigrationRunner(pool);
    await runner.run();
    const afterFirst = await runner.inspect();
    await runner.run();
    expect(await runner.inspect()).toEqual(afterFirst);

    const [users] = await pool.query<RowDataPacket[]>('SELECT id FROM users ORDER BY id LIMIT 1');
    if (users.length > 0) {
      ownerUserId = Number(users[0].id);
    } else {
      const [inserted] = await pool.query<mysql.ResultSetHeader>(
        "INSERT INTO users (username, password_hash, status) VALUES ('wf-retention-fixture', 'fixture-hash', 'active')",
      );
      ownerUserId = Number(inserted.insertId);
    }

    retentionStore = new MysqlWorkflowJobRetentionStore(() => pool);
    workflowStore = new MysqlWorkflowStore(() => pool as never);
  }, 60_000);

  afterAll(async () => {
    try {
      await pool?.end();
    } finally {
      if (admin) {
        try {
          await admin.query(`DROP DATABASE IF EXISTS ${database}`);
        } finally {
          await admin.end();
        }
      }
    }
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM agent_runs');
    await pool.query('DELETE FROM investigation_requests');
    await pool.query('DELETE FROM investigations');
    await pool.query("DELETE FROM chat_sessions WHERE session_id LIKE 'wf-ret-%'");
    await pool.query('DELETE FROM analysis_dispatches');
    await pool.query('DELETE FROM ai_analysis');
    await pool.query('DELETE FROM cron_runs');
    await pool.query('DELETE FROM report_schedule_occurrences');
    await pool.query('DELETE FROM metric_collect_requests');
    await pool.query('DELETE FROM notification_delivery_replays');
    await pool.query('DELETE FROM notification_delivery_attempts');
    await pool.query('DELETE FROM report_notification_deliveries');
    await pool.query('DELETE FROM notification_delivery_states');
    await pool.query('DELETE FROM workflow_attempts');
    await pool.query('DELETE FROM workflow_jobs');
  });

  async function seedJob(input: {
    id: string;
    jobType?: string;
    state: 'queued' | 'running' | 'retry' | 'completed' | 'dead_letter' | 'cancelled';
    updatedAt: string;
    completedAt?: string | null;
    leaseOwner?: string | null;
    leaseExpiresAt?: string | null;
    payload?: Record<string, unknown>;
  }) {
    const completedAt =
      input.completedAt !== undefined
        ? input.completedAt
        : input.state === 'completed'
          ? input.updatedAt
          : null;
    await pool.execute(
      `INSERT INTO workflow_jobs
        (id, job_type, schema_version, payload, idempotency_key, state, attempts, max_attempts,
         available_at, lease_owner, lease_expires_at, completed_at, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?, ?, 1, 5, ?, ?, ?, ?, ?, ?)`,
      [
        input.id,
        input.jobType ?? 'analysis.recover',
        JSON.stringify(input.payload ?? {}),
        `key:${input.id}`,
        input.state,
        input.updatedAt,
        input.leaseOwner ?? null,
        input.leaseExpiresAt ?? null,
        completedAt,
        input.updatedAt,
        input.updatedAt,
      ],
    );
  }

  async function remainingIds(): Promise<string[]> {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT id FROM workflow_jobs ORDER BY id');
    return rows.map((row) => String(row.id));
  }

  it('installs idx_workflow_retention and serves range scans without filesort', async () => {
    const [indexes] = await pool.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME, SEQ_IN_INDEX FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'workflow_jobs' AND INDEX_NAME = 'idx_workflow_retention'
       ORDER BY SEQ_IN_INDEX`,
    );
    expect(indexes.map((r) => r.COLUMN_NAME)).toEqual(['state', 'updated_at', 'id']);

    // Seed enough rows across states so the optimizer uses the index instead of a trivial scan.
    for (let i = 0; i < 40; i++) {
      await seedJob({
        id: `idx-old-${String(i).padStart(3, '0')}`,
        state: 'completed',
        updatedAt: '2026-10-01 00:00:00',
      });
      await seedJob({
        id: `idx-new-${String(i).padStart(3, '0')}`,
        state: i % 2 === 0 ? 'completed' : 'queued',
        updatedAt: '2026-12-18 00:00:00',
      });
    }
    await pool.query('ANALYZE TABLE workflow_jobs');

    const [explainFirst] = await pool.query<RowDataPacket[]>(
      `EXPLAIN SELECT id, job_type AS jobType, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updatedAt
       FROM workflow_jobs
       WHERE state = 'completed' AND updated_at < '2026-11-19 12:00:00'
         AND (completed_at IS NULL OR completed_at < '2026-11-19 12:00:00')
         AND (lease_expires_at IS NULL OR lease_expires_at < '2026-12-19 12:00:00')
       ORDER BY updated_at ASC, id ASC
       LIMIT 10`,
    );
    expect(explainFirst[0].key).toBe('idx_workflow_retention');
    expect(String(explainFirst[0].Extra ?? '')).not.toContain('Using filesort');

    const [explainNext] = await pool.query<RowDataPacket[]>(
      `EXPLAIN SELECT id, job_type AS jobType, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updatedAt
       FROM workflow_jobs
       WHERE state = 'completed' AND updated_at < '2026-11-19 12:00:00'
         AND (updated_at, id) > ('2026-10-01 00:00:00', 'idx-old-009')
         AND (completed_at IS NULL OR completed_at < '2026-11-19 12:00:00')
         AND (lease_expires_at IS NULL OR lease_expires_at < '2026-12-19 12:00:00')
       ORDER BY updated_at ASC, id ASC
       LIMIT 10`,
    );
    expect(explainNext[0].key).toBe('idx_workflow_retention');
    expect(String(explainNext[0].Extra ?? '')).not.toContain('Using filesort');
  });

  it('never deletes queued/running/retry, fresh rows, or live-lease rows while pruning expired terminal rows and keeping audit journals intact', async () => {
    await seedJob({ id: 'keep-queued-old', state: 'queued', updatedAt: '2026-01-01 00:00:00' });
    await seedJob({ id: 'keep-running-old', state: 'running', updatedAt: '2026-01-01 00:00:00' });
    await seedJob({ id: 'keep-retry-old', state: 'retry', updatedAt: '2026-01-01 00:00:00' });
    await seedJob({ id: 'keep-completed-fresh', state: 'completed', updatedAt: '2026-11-19 12:00:00' });
    await seedJob({ id: 'keep-cancelled-fresh', state: 'cancelled', updatedAt: '2026-12-10 00:00:00' });
    await seedJob({ id: 'keep-dl-fresh', state: 'dead_letter', updatedAt: '2026-12-10 00:00:00' });
    await seedJob({
      id: 'keep-completed-live-lease',
      state: 'completed',
      updatedAt: '2026-01-01 00:00:00',
      leaseOwner: randomUUID(),
      leaseExpiresAt: '2026-12-19 12:05:00',
    });

    await seedJob({ id: 'del-completed-old', state: 'completed', updatedAt: '2026-11-19 11:59:59' });
    await seedJob({ id: 'del-cancelled-old', state: 'cancelled', updatedAt: '2026-10-01 00:00:00' });
    await seedJob({
      id: 'del-dl-old',
      jobType: 'report.notify',
      state: 'dead_letter',
      updatedAt: '2026-10-01 00:00:00',
    });
    await pool.execute(
      `INSERT INTO workflow_attempts (job_id, attempt_number, worker_id, fencing_token, state)
       VALUES ('del-completed-old', 1, ?, 1, 'succeeded')`,
      [randomUUID()],
    );
    await pool.execute(
      `INSERT INTO report_notification_deliveries (workflow_job_id, report_id, channel_id, attempt_number, status)
       VALUES ('del-dl-old', 1, 1, 1, 'failed')`,
    );

    const summary = await runWorkflowJobCleanup(baseConfig, {
      store: retentionStore,
      now: () => fixedNow,
    });
    expect(summary.deleted).toEqual({ completed: 1, cancelled: 1, dead_letter: 1 });
    expect(summary.retained).toEqual({ completed: 0, cancelled: 0, dead_letter: 0 });
    expect(summary.hasMore).toBe(false);
    expect(await remainingIds()).toEqual([
      'keep-cancelled-fresh',
      'keep-completed-fresh',
      'keep-completed-live-lease',
      'keep-dl-fresh',
      'keep-queued-old',
      'keep-retry-old',
      'keep-running-old',
    ]);

    // Audit journals remain intact.
    const [attempts] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS cnt FROM workflow_attempts');
    expect(Number(attempts[0].cnt)).toBe(1);
    const [deliveries] = await pool.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS cnt FROM report_notification_deliveries',
    );
    expect(Number(deliveries[0].cnt)).toBe(1);
  });

  it('protects #1126 sending/unknown deliveries and all active/unreconciled child references, and updates observeQueue deadLetter count', async () => {
    const oldAt = '2026-09-01 00:00:00';
    const [dbInst] = await pool.query<mysql.ResultSetHeader>(
      "INSERT INTO database_instances (name, host, port, username, password_encrypted) VALUES ('wf-ret-inst', 'fixture.invalid', 3306, 'u', 'p')",
    );
    const instanceId = Number(dbInst.insertId);
    try {
      // 1. notification_delivery_states (#1126 B3)
      for (const state of ['unknown', 'sending', 'sent', 'failed', 'skipped', 'retryable'] as const) {
        const id = `dl-notif-${state}`;
        await seedJob({ id, jobType: 'notification.deliver', state: 'dead_letter', updatedAt: oldAt });
        await pool.execute(
          `INSERT INTO notification_delivery_states
            (business_key, kind, source_id, channel_id, state, workflow_job_id, fencing_token)
           VALUES (?, 'notification', 1, 1, ?, ?, 1)`,
          [`notification:1:${state}`, state, id],
        );
      }
      await seedJob({
        id: 'done-report-unknown',
        jobType: 'report.notify',
        state: 'completed',
        updatedAt: oldAt,
      });
      await pool.execute(
        `INSERT INTO notification_delivery_states
          (business_key, kind, source_id, channel_id, state, workflow_job_id, fencing_token)
         VALUES ('report:1:unknown', 'report', 1, 1, 'unknown', 'done-report-unknown', 1)`,
      );

      // 2. analysis_dispatches + ai_analysis
      for (const status of ['pending', 'running', 'completed', 'failed'] as const) {
        const id = `done-analysis-${status}`;
        await seedJob({ id, jobType: 'analysis.dispatch', state: 'completed', updatedAt: oldAt });
        const [ins] = await pool.execute<mysql.ResultSetHeader>(
          "INSERT INTO ai_analysis (analysis_type, instance_id, status) VALUES ('fault_diagnosis', ?, ?)",
          [instanceId, status],
        );
        await pool.execute(
          `INSERT INTO analysis_dispatches
            (analysis_id, job_id, request_snapshot, evidence_version, config_version, authorization_version)
           VALUES (?, ?, '{}', ?, ?, ?)`,
          [ins.insertId, id, 'a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)],
        );
      }

      // 3. cron_runs
      for (const status of ['queued', 'running', 'success', 'failed'] as const) {
        const id = `done-cron-${status}`;
        await seedJob({ id, jobType: 'cron.execute', state: 'completed', updatedAt: oldAt });
        await pool.execute(
          `INSERT INTO cron_runs (run_id, job_id, request_key, request_hash, status)
           VALUES (?, 1, ?, ?, ?)`,
          [id, `${status.padEnd(64, '0')}`, 'd'.repeat(64), status],
        );
      }

      // 4. report_schedule_occurrences
      let day = 1;
      for (const state of ['queued', 'running', 'completed', 'failed'] as const) {
        const id = `done-repocc-${state}`;
        await seedJob({ id, jobType: 'report.occurrence', state: 'completed', updatedAt: oldAt });
        await pool.execute(
          `INSERT INTO report_schedule_occurrences (config_id, occurrence_at, state, workflow_job_id)
           VALUES (1, ?, ?, ?)`,
          [`2026-09-0${day++} 00:00:00`, state, id],
        );
      }

      // 5. investigation_requests + investigations + agent_runs (utf8mb4_unicode_ci cross-collation)
      const invCases: Array<{
        key: string;
        lifecycle: 'open' | 'waiting' | 'closed' | 'archived';
        runState?: 'completed' | 'partial';
      }> = [
        { key: 'open', lifecycle: 'open' },
        { key: 'waiting', lifecycle: 'waiting' },
        { key: 'closed', lifecycle: 'closed' },
        { key: 'closed-completed', lifecycle: 'closed', runState: 'completed' },
        { key: 'closed-partial', lifecycle: 'closed', runState: 'partial' },
        { key: 'archived', lifecycle: 'archived' },
        { key: 'archived-partial', lifecycle: 'archived', runState: 'partial' },
      ];
      for (const item of invCases) {
        const invId = randomUUID();
        const reqId = randomUUID();
        const jobId = `done-inv-${item.key}`;
        const sessionId = `wf-ret-${item.key}`;
        await seedJob({ id: jobId, jobType: 'investigation.execute', state: 'completed', updatedAt: oldAt });
        await pool.execute(
          'INSERT INTO chat_sessions (session_id, user_id, title, last_message_at) VALUES (?, ?, ?, NOW())',
          [sessionId, ownerUserId, item.key],
        );
        await pool.execute(
          `INSERT INTO investigations
            (id, title, goal, profile_id, profile_version, session_id, owner_kind, owner_id, scope_version, lifecycle)
           VALUES (?, ?, 'fixture', 'ops', 1, ?, 'user', ?, ?, ?)`,
          [invId, item.key, sessionId, ownerUserId, 'e'.repeat(64), item.lifecycle],
        );
        await pool.execute(
          `INSERT INTO investigation_requests
            (id, investigation_id, actor_kind, actor_id, idempotency_key, request_hash, request_snapshot, job_id, accepted_version)
           VALUES (?, ?, 'user', ?, ?, ?, '{}', ?, 1)`,
          [reqId, invId, ownerUserId, Buffer.from(`k-${item.key}`), 'f'.repeat(64), jobId],
        );
        if (item.runState) {
          await pool.execute(
            `INSERT INTO agent_runs
              (id, actor_id, session_id, message_id, idempotency_key, state, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 1 DAY))`,
            [randomUUID(), ownerUserId, sessionId, `msg-${item.key}`, `investigation:${reqId}`, item.runState],
          );
        }
      }

      // 6. metric_collect_requests (ascii_bin cross-collation)
      for (const state of ['accepted', 'running', 'completed', 'failed'] as const) {
        const id = `done-collect-${state}`;
        await seedJob({ id, jobType: 'metrics.collect_now', state: 'completed', updatedAt: oldAt });
        await pool.execute(
          `INSERT INTO metric_collect_requests
            (id, resource_key, caller_key, actor_id, session_version, revision, resolution_identity, intent_digest, job_id, state)
           VALUES (?, 'instance:1', ?, ?, 1, 1, ?, ?, ?, ?)`,
          [randomUUID(), `caller-${state}`, ownerUserId, `sha256:${'1'.repeat(64)}`, `sha256:${'2'.repeat(64)}`, id, state],
        );
      }

      const beforeQueue = await workflowStore.observeQueue();
      const beforeDeadLetters = beforeQueue.types.reduce((sum, t) => sum + t.deadLetter, 0);
      expect(beforeDeadLetters).toBe(6);

      const summary = await runWorkflowJobCleanup(baseConfig, {
        store: retentionStore,
        now: () => fixedNow,
      });

      expect(summary.deleted).toEqual({ completed: 11, cancelled: 0, dead_letter: 4 });
      expect(summary.retained).toEqual({ completed: 13, cancelled: 0, dead_letter: 2 });
      expect(await remainingIds()).toEqual([
        'dl-notif-sending',
        'dl-notif-unknown',
        'done-analysis-pending',
        'done-analysis-running',
        'done-collect-accepted',
        'done-collect-running',
        'done-cron-queued',
        'done-cron-running',
        'done-inv-archived-partial',
        'done-inv-closed-partial',
        'done-inv-open',
        'done-inv-waiting',
        'done-repocc-queued',
        'done-repocc-running',
        'done-report-unknown',
      ]);

      const afterQueue = await workflowStore.observeQueue();
      const afterDeadLetters = afterQueue.types.reduce((sum, t) => sum + t.deadLetter, 0);
      expect(afterDeadLetters).toBe(2);

      // All 7 delivery state rows (business send gate) remain untouched.
      const [deliveryStates] = await pool.query<RowDataPacket[]>(
        'SELECT COUNT(*) AS cnt FROM notification_delivery_states',
      );
      expect(Number(deliveryStates[0].cnt)).toBe(7);
    } finally {
      await pool.query('DELETE FROM analysis_dispatches');
      await pool.query('DELETE FROM ai_analysis');
      await pool.execute('DELETE FROM database_instances WHERE id = ?', [instanceId]);
    }
  });

  it('paginates tied timestamps with maxBatches cap, honors dead-letter options, and fences concurrent replay', async () => {
    for (let i = 0; i < 5; i++) {
      await seedJob({
        id: `tie-${i}`,
        state: 'completed',
        updatedAt: '2026-10-01 00:00:00',
      });
    }
    await seedJob({ id: 'dl-45d', state: 'dead_letter', updatedAt: '2026-11-04 00:00:00' });
    await seedJob({ id: 'dl-100d', state: 'dead_letter', updatedAt: '2026-09-10 00:00:00' });

    // First run with batchSize=2, maxBatches=2, purgeDeadLetter=false removes 4 of 5 tied completed rows.
    const first = await runWorkflowJobCleanup(
      { ...baseConfig, batchSize: 2, maxBatches: 2, purgeDeadLetter: false },
      { store: retentionStore, now: () => fixedNow },
    );
    expect(first.deleted).toEqual({ completed: 4, cancelled: 0, dead_letter: 0 });
    expect(first.hasMore).toBe(true);
    expect(await remainingIds()).toEqual(['dl-100d', 'dl-45d', 'tie-4']);

    // Second run with deadLetterRetentionDays=90 removes tie-4 and dl-100d, keeping dl-45d.
    const second = await runWorkflowJobCleanup(
      { ...baseConfig, batchSize: 2, maxBatches: 5, deadLetterRetentionDays: 90 },
      { store: retentionStore, now: () => fixedNow },
    );
    expect(second.deleted).toEqual({ completed: 1, cancelled: 0, dead_letter: 1 });
    expect(second.hasMore).toBe(false);
    expect(await remainingIds()).toEqual(['dl-45d']);

    // Concurrent replay moves dl-45d back to queued between select and delete; delete must skip it.
    const racingStore = {
      selectExpiredCandidates: retentionStore.selectExpiredCandidates.bind(retentionStore),
      findRetainedJobIds: async (candidates: Awaited<ReturnType<typeof retentionStore.selectExpiredCandidates>>) => {
        const res = await retentionStore.findRetainedJobIds(candidates);
        await pool.execute(
          "UPDATE workflow_jobs SET state = 'queued', attempts = 0, updated_at = NOW() WHERE id = 'dl-45d'",
        );
        return res;
      },
      deleteExpiredJobs: retentionStore.deleteExpiredJobs.bind(retentionStore),
    };
    const third = await runWorkflowJobCleanup(
      { ...baseConfig, deadLetterRetentionDays: 30 },
      { store: racingStore, now: () => fixedNow },
    );
    expect(third.deleted.dead_letter).toBe(0);
    const [replayed] = await pool.query<RowDataPacket[]>(
      "SELECT state FROM workflow_jobs WHERE id = 'dl-45d'",
    );
    expect(replayed[0].state).toBe('queued');
  });

  it('allocates zero server-side prepared statements across varying IN-list arities', async () => {
    const oldAt = '2026-09-01 00:00:00';
    for (let i = 0; i < 6; i++) {
      await seedJob({
        id: `stmt-${i}`,
        jobType: i % 2 === 0 ? 'report.notify' : 'investigation.execute',
        state: 'completed',
        updatedAt: oldAt,
      });
    }
    const conn = await pool.getConnection();
    try {
      await conn.query("SET time_zone = '+00:00'");
      const connStore = new MysqlWorkflowJobRetentionStore(() => conn);
      const readPrepares = async () => {
        const [rows] = await conn.query<RowDataPacket[]>("SHOW SESSION STATUS LIKE 'Com_stmt_prepare'");
        return Number(rows[0].Value);
      };
      const before = await readPrepares();
      await runWorkflowJobCleanup({ ...baseConfig, batchSize: 1, maxBatches: 1 }, { store: connStore, now: () => fixedNow });
      await runWorkflowJobCleanup({ ...baseConfig, batchSize: 2, maxBatches: 1 }, { store: connStore, now: () => fixedNow });
      await runWorkflowJobCleanup({ ...baseConfig, batchSize: 3, maxBatches: 1 }, { store: connStore, now: () => fixedNow });
      const after = await readPrepares();
      expect(after - before).toBe(0);
      expect(await remainingIds()).toEqual([]);
    } finally {
      conn.release();
    }
  });
});
