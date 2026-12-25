import { randomUUID } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatDatabaseService } from './chat-database-service.js';
import { runCleanup } from './session-cleanup.js';
import { createMysqlTestSchema, type MysqlTestSchema } from '../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.INVESTIGATION_TEST_MYSQL_PORT ?? process.env.REPORT_TEST_MYSQL_PORT);

describe.skipIf(!port)('MAX-623/#381/#592 maintenance with production MySQL schema', () => {
  let schema: MysqlTestSchema, pool: Pool, service: ChatDatabaseService;

  beforeAll(async () => {
    const started = Date.now();
    schema = await createMysqlTestSchema({
      host: process.env.REPORT_TEST_MYSQL_HOST ?? '127.0.0.1', port,
      user: process.env.REPORT_TEST_MYSQL_USER ?? 'root',
      passwordEnv: ['INVESTIGATION_TEST_MYSQL_PASSWORD', 'REPORT_TEST_MYSQL_PASSWORD'],
      prefix: 'max623', connectionLimit: 2,
    });
    pool = schema.pool;
    console.log(`[MAX-623] Production migrations complete in ${Date.now() - started}ms`);
    service = new ChatDatabaseService(() => pool);
  }, 30_000);

  afterAll(async () => { await schema?.close(); });
  beforeEach(async () => { await schema.clearTables(['investigations', 'agent_runs', 'chat_messages', 'chat_sessions']); });

  const seed = async (ids: string[], messageCount = 3) => {
    await pool.query('INSERT INTO chat_sessions (session_id, user_id, title, last_message_at) VALUES ?', [ids.map(id => [id, 1, id, new Date()])]);
    await pool.query('INSERT INTO chat_messages (session_id, message_id, role, content) VALUES ?',
      [ids.flatMap(id => Array.from({ length: messageCount }, (_, i) => [id, `${id}-${i}`, 'user', 'fixture']))]);
  };
  const count = async (id: string) => Number((await schema.rows('SELECT COUNT(*) AS cnt FROM chat_messages WHERE session_id = ?', [id]))[0].cnt);
  const metadata = async (id: string) => {
    const raw = (await schema.rows('SELECT metadata FROM chat_sessions WHERE session_id = ?', [id]))[0].metadata;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };
  const fact = (id: string) => pool.query(
    `INSERT INTO agent_canonical_facts (session_id, message_id, turn_sequence, ordinal, entry_json)
     SELECT session_id, CONCAT(session_id, '-fact'), id, 0, JSON_OBJECT('fixture', true) FROM chat_messages WHERE session_id = ? ORDER BY id LIMIT 1`,
    [id],
  );
  const factSessions = async () => (await schema.rows<RowDataPacket>('SELECT session_id FROM agent_canonical_facts')).map(r => r.session_id);

  it('skips each protected session, reaches older sessions beyond 1000, and repeats safely', async () => {
    const ordinary = Array.from({ length: 1001 }, (_, i) => `ordinary-${i}`);
    await seed([...ordinary, 'investigation', 'audit', 'pending', 'running']);
    await pool.query("INSERT INTO agent_runs (id, actor_id, session_id, message_id, idempotency_key, state, expires_at) VALUES (?, 1, 'running', 'running-2', 'fixture', 'running', DATE_ADD(NOW(), INTERVAL 1 DAY))", [randomUUID()]);
    const pending = { canonicalRuntimeCheckpoint: { pendingToolCalls: [{ id: 'unsettled' }] } };
    const audit = { canonicalRetentionBoundaries: Array.from({ length: 1000 }, () => ({ beforeSequence: 1 })) };
    await pool.query('UPDATE chat_sessions SET metadata = ? WHERE session_id = ?', [JSON.stringify(pending), 'pending']);
    await pool.query('UPDATE chat_sessions SET metadata = ? WHERE session_id = ?', [JSON.stringify(audit), 'audit']);
    await pool.query("INSERT INTO investigations (id, title, goal, profile_id, profile_version, session_id, owner_kind, owner_id, scope_version) VALUES (?, 'Protected', 'Fixture', 'ops', 1, 'investigation', 'user', 1, ?)", [randomUUID(), 'a'.repeat(64)]);
    await fact('pending');
    await fact('ordinary-0');
    expect(await runCleanup(30, 2, { store: service })).toEqual({ processed: 1001, skipped: 4, failed: 0, deletedMessages: 1001 });
    const rows = await schema.rows<RowDataPacket>('SELECT session_id, COUNT(*) AS cnt FROM chat_messages GROUP BY session_id');
    for (const row of rows) expect(Number(row.cnt)).toBe(ordinary.includes(row.session_id) ? 2 : 3);
    expect(rows).toHaveLength(1005);
    expect(await metadata('pending')).toEqual(pending);
    expect(await metadata('audit')).toEqual(audit);
    expect((await metadata('ordinary-0')).canonicalRetentionBoundaries).toHaveLength(1);
    expect(await factSessions()).toEqual(['pending']);
    expect(await runCleanup(30, 2, { store: service })).toEqual({ processed: 1001, skipped: 4, failed: 0, deletedMessages: 0 });
    expect((await metadata('ordinary-0')).canonicalRetentionBoundaries).toHaveLength(1);
  }, 30_000);

  it('continues after a concurrent deletion between enumeration and lock', async () => {
    await seed(['eligible', 'deleted']);
    const store = {
      deleteOldSessionsForMaintenance: service.deleteOldSessionsForMaintenance.bind(service),
      getSessionsForMaintenance: service.getSessionsForMaintenance.bind(service),
      enforceMessageCapForMaintenance: async (id: string, max: number) => {
        if (id === 'deleted') await pool.query('DELETE FROM chat_sessions WHERE session_id = ?', [id]);
        return service.enforceMessageCapForMaintenance(id, max);
      },
    };
    expect(await runCleanup(30, 2, { store, batchSize: 1 })).toEqual({ processed: 1, skipped: 1, failed: 0, deletedMessages: 1 });
    expect(await count('eligible')).toBe(2);
  });

  it('rolls back a single deadlock and caps the rest of the current and next pages (#1017)', async () => {
    await seed(['next-page', 'same-page']);
    await seed(['deadlocked'], 20);
    await fact('deadlocked');
    const blocker = await pool.getConnection();
    let competingLock: Promise<unknown> | undefined;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await blocker.query('SET SESSION innodb_lock_wait_timeout = 5');
      await blocker.beginTransaction();
      const contended = new ChatDatabaseService(() => ({
        query: pool.query.bind(pool),
        getConnection: async () => {
          const conn = await pool.getConnection();
          const query = conn.query.bind(conn);
          vi.spyOn(conn, 'query').mockImplementation((async (sql: string, values?: unknown[]) => {
            if (!competingLock && sql.includes('DELETE cm FROM chat_messages')) {
              await blocker.query('UPDATE chat_messages SET content = ? WHERE session_id = ?', ['competing', 'deadlocked']);
              competingLock = blocker.query('SELECT id FROM chat_sessions WHERE session_id = ? FOR UPDATE', ['deadlocked']).finally(() => blocker.rollback());
              void competingLock.catch(() => {});
            }
            return query(sql, values);
          }) as typeof conn.query);
          return conn;
        },
      }));
      expect(await runCleanup(30, 2, { store: contended, batchSize: 2 })).toEqual({ processed: 2, skipped: 0, failed: 1, deletedMessages: 2 });
      await competingLock;
      expect(warn).toHaveBeenCalledExactlyOnceWith('[SessionCleanup] Message cap failed for session', { sessionId: 'deadlocked', code: 'CHAT_MAINTENANCE_CAP_DEADLOCK' });
      expect(await count('deadlocked')).toBe(20);
      expect(await metadata('deadlocked')).toBeNull();
      expect(await factSessions()).toEqual(['deadlocked']);
      expect(await count('same-page')).toBe(2);
      expect(await count('next-page')).toBe(2);
      expect(await runCleanup(30, 2, { store: service, batchSize: 2 })).toEqual({ processed: 3, skipped: 0, failed: 0, deletedMessages: 18 });
    } finally {
      warn.mockRestore();
      await competingLock?.catch(() => {});
      blocker.destroy();
    }
  }, 10_000);

  it('rolls back audit, facts and messages on storage failure and stops the traversal', async () => {
    await seed(['later', 'broken']);
    await fact('broken');
    const failure = Object.assign(new Error('injected connection loss before message deletion'), { code: 'PROTOCOL_CONNECTION_LOST' });
    const failing = new ChatDatabaseService(() => ({
      query: pool.query.bind(pool),
      getConnection: async () => {
        const conn = await pool.getConnection();
        return {
          beginTransaction: conn.beginTransaction.bind(conn), commit: conn.commit.bind(conn), rollback: conn.rollback.bind(conn),
          release: conn.release.bind(conn), destroy: conn.destroy.bind(conn),
          query: (async (sql: string, values?: unknown[]) => {
            if (sql.includes('DELETE cm FROM chat_messages')) throw failure;
            return conn.query(sql, values);
          }) as typeof pool.query,
        };
      },
    }));
    await expect(runCleanup(30, 2, { store: failing })).rejects.toBe(failure);
    expect(await metadata('broken')).toBeNull();
    expect(await count('broken')).toBe(3);
    expect(await count('later')).toBe(3);
    expect(await factSessions()).toEqual(['broken']);
    expect((await runCleanup(30, 2, { store: service })).deletedMessages).toBe(2);
  });

  it('reads a pending checkpoint committed by a concurrent session lock holder', async () => {
    await seed(['locked']);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('SELECT id FROM chat_sessions WHERE session_id = ? FOR UPDATE', ['locked']);
      const cleanup = runCleanup(30, 2, { store: service });
      await conn.query('UPDATE chat_sessions SET metadata = ? WHERE session_id = ?', [JSON.stringify({ canonicalRuntimeCheckpoint: { pending_tool_calls: [{ id: 'intent' }] } }), 'locked']);
      await conn.commit();
      expect(await cleanup).toEqual({ processed: 0, skipped: 1, failed: 0, deletedMessages: 0 });
      expect(await count('locked')).toBe(3);
    } finally { await conn.rollback(); conn.release(); }
  });
});
