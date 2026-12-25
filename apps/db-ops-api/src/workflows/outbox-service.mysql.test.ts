import { randomUUID } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OutboxService, type OutboxInput, type TransactionPool } from './outbox-service.js';
import { applyMigrationFiles, createMysqlTestSchema, type MysqlTestSchema } from '../../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.REPORT_TEST_MYSQL_PORT);

describe.skipIf(!port)('outbox in isolated MySQL', () => {
  let schema: MysqlTestSchema, pool: Pool, service: OutboxService;
  const event: OutboxInput = {
    eventType: 'report.ready', schemaVersion: 1, aggregateType: 'report',
    aggregateId: '1', aggregateVersion: 1, payload: { value: 'original' }, idempotencyKey: 'report:1',
  };
  const rows = () => schema.rows<RowDataPacket>('SELECT id, payload FROM outbox_events');

  beforeAll(async () => {
    schema = await createMysqlTestSchema({ port, passwordEnv: 'REPORT_TEST_MYSQL_PASSWORD', prefix: 'outbox_test', connectionLimit: 10, schemaMode: 'none' });
    pool = schema.pool;
    await applyMigrationFiles(pool, ['032_workflow_outbox_jobs']);
    await pool.query('CREATE TABLE business_rows (id CHAR(36) PRIMARY KEY, event_id CHAR(36)) ENGINE=InnoDB');
    service = new OutboxService(pool as unknown as TransactionPool);
  });

  beforeEach(async () => { await schema.clearTables(['business_rows', 'outbox_events']); });
  afterAll(async () => { await schema?.close(); });

  it('returns the actual durable ID on first and repeated append without changing the payload', async () => {
    const first = await service.transaction(async (_c, append) => append(event));
    expect(await service.transaction(async (_c, append) => append({ ...event, payload: { value: 'retry' } }))).toBe(first);
    expect(await rows()).toEqual([{ id: first, payload: { value: 'original' } }]);
  });

  it('100 concurrent same-key appends return one durable ID that every business row can reference', async () => {
    const ids = await Promise.all(Array.from({ length: 100 }, () => service.transaction(async (c, append) => {
      const id = await append(event);
      await c.execute('INSERT INTO business_rows (id, event_id) VALUES (?, ?)', [randomUUID(), id]);
      return id;
    })));
    expect(new Set(ids).size).toBe(1);
    const evRows = await rows();
    expect(evRows).toHaveLength(1);
    expect(evRows[0].id).toBe(ids[0]);
    const [res] = await schema.rows('SELECT COUNT(*) AS count, SUM(o.id IS NULL) AS orphans FROM business_rows b LEFT JOIN outbox_events o ON o.id = b.event_id');
    expect(Number(res.count)).toBe(100);
    expect(Number(res.orphans)).toBe(0);
  });

  it('rolls back business and event rows on SQL failure, then allows a clean retry', async () => {
    await expect(service.transaction(async (c, append) => {
      const id = await append(event);
      await c.execute('INSERT INTO business_rows (id, event_id) VALUES (?, ?)', ['business', id]);
      await c.execute('INSERT INTO business_rows (id, event_id) VALUES (?, ?)', ['business', id]);
    })).rejects.toThrow('Duplicate entry');
    expect(await rows()).toHaveLength(0);
    expect(await schema.count('business_rows')).toBe(0);
    const id = await service.transaction(async (_c, append) => append(event));
    expect((await rows())[0].id).toBe(id);
  });

  it('releases a real pooled connection after a MySQL failure at transaction startup', async () => {
    const conn = await pool.getConnection();
    const release = vi.spyOn(conn, 'release');
    const [identity] = await conn.query<RowDataPacket[]>('SELECT CONNECTION_ID() AS id');
    await schema.admin.query(`KILL CONNECTION ${Number(identity[0].id)}`);
    const work = vi.fn();
    try {
      await expect(new OutboxService({ getConnection: async () => conn as unknown as Awaited<ReturnType<TransactionPool['getConnection']>> }).transaction(work)).rejects.toThrow();
      expect(release).toHaveBeenCalledOnce();
      expect(work).not.toHaveBeenCalled();
      expect(await rows()).toHaveLength(0);
    } finally {
      if (release.mock.calls.length === 0) conn.release();
      release.mockRestore();
    }
    const id = await service.transaction(async (_c, append) => append(event));
    expect((await rows())[0].id).toBe(id);
  });

  it('finds an existing ID even when the transaction snapshot predates its commit', async () => {
    const conn = await pool.getConnection();
    await conn.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    let persistedId = '';
    const snapshotService = new OutboxService({ getConnection: async () => conn as unknown as Awaited<ReturnType<TransactionPool['getConnection']>> });
    const id = await snapshotService.transaction(async (current, append) => {
      const [snapshot] = await current.execute('SELECT id FROM outbox_events') as [unknown[]];
      expect(snapshot).toHaveLength(0);
      persistedId = await service.transaction(async (_c, innerAppend) => innerAppend(event));
      return append(event);
    });
    expect(id).toBe(persistedId);
    expect((await rows())[0].id).toBe(persistedId);
  });
});
