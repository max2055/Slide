import { randomUUID } from 'node:crypto';
import mysql, { type Pool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryPipeline, memoryHash, type MemoryInput } from '@slide/agent-core';
import { MigrationRunner } from '../../migrations/runner.js';
import { MySqlMemoryStore } from '../mysql-memory-store.js';

const port = Number(process.env.AGENT_RUN_TEST_MYSQL_PORT || process.env.SQL_INTENT_TEST_PORT || 0);
const host = process.env.AGENT_RUN_TEST_MYSQL_HOST || '127.0.0.1';
const user = process.env.AGENT_RUN_TEST_MYSQL_USER || 'root';
const password = process.env.AGENT_RUN_TEST_MYSQL_PASSWORD || '';

describe.skipIf(!port)('MySqlMemoryStore real MySQL integration (migration 184)', () => {
  const database = `agent_mem_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  let admin: Pool;
  let pool: Pool;

  beforeAll(async () => {
    admin = mysql.createPool({ host, port, user, password, multipleStatements: true });
    await admin.query(`CREATE DATABASE \`${database}\``);
    pool = mysql.createPool({ host, port, user, password, database, multipleStatements: true });
    const runner = new MigrationRunner(pool);
    await runner.run();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
      await admin.end();
    }
  });

  it('persists structured memories, tombstones, sharing, invalidation, and export/import in MySQL without disk files', async () => {
    const store = new MySqlMemoryStore('ws-prod', () => pool);
    const inputs: MemoryInput[] = [
      { id: 'run_m1_user', content: 'Prefer concise Chinese incident reports.', hash: memoryHash('Prefer concise Chinese incident reports.') },
    ];
    let currentInputs = [...inputs];
    const pipeline = new MemoryPipeline(
      store,
      {
        extract: async sources => ({
          candidates: sources.map(s => ({
            kind: 'preference',
            subject: 'report style',
            content: s.content,
            sources: [{ id: s.id, hash: s.hash, quote: s.content }],
            confidence: 0.95,
            operation: 'new',
          })),
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }),
      },
      async (_scope, ids) => currentInputs.filter(s => ids.includes(s.id)),
      true,
    );

    const scopeA = { workspaceId: 'ws-prod', actorId: '101', sessionId: 'sess-1' };
    const scopeB = { workspaceId: 'ws-prod', actorId: '202', sessionId: 'sess-2' };
    await pipeline.run({
      scope: scopeA,
      boundary: 'm1',
      completed: true,
      messages: [{ id: 'run_m1_user', role: 'user', content: inputs[0].content, source: 'fact', timestamp: new Date().toISOString() }],
    });

    // Actor A reads own record; Actor B is isolated until explicitly shared
    const own = await pipeline.list(scopeA);
    expect(own).toHaveLength(1);
    expect(own[0].status).toBe('active');
    expect(await pipeline.list(scopeB)).toEqual([]);

    // Share with Actor B
    await store.share(scopeA, own[0].id, ['202']);
    expect(await store.list(scopeB)).toHaveLength(1);

    // Export & verify DB row exists in agent_memories
    const exported = JSON.parse(await store.export(scopeA));
    expect(exported.schemaVersion).toBe(1);
    expect(exported.records).toHaveLength(1);
    const [rows] = await pool.query<any[]>('SELECT id, workspace_id, actor_id, status FROM agent_memories WHERE id = ?', [own[0].id]);
    expect(rows).toEqual([{ id: own[0].id, workspace_id: 'ws-prod', actor_id: '101', status: 'active' }]);

    // Source removal invalidates active memory to uncertain
    currentInputs = [];
    await pipeline.reconcile(scopeA);
    const afterInvalid = await store.list(scopeA);
    expect(afterInvalid[0].status).toBe('uncertain');
    expect(afterInvalid[0].invalidSourceIds).toEqual(['run_m1_user']);

    // Deletion writes tombstone and prevents revival on replay or versioned import
    await store.delete(scopeA, own[0].id);
    expect(await store.list(scopeA)).toEqual([]);
    await store.importVersioned(scopeA, exported);
    expect(await store.list(scopeA)).toEqual([]);

    await pipeline.close();
  });

  it('fails closed when MySQL pool is unavailable without creating files', async () => {
    const broken = new MySqlMemoryStore('ws-prod', () => null as unknown as Pool);
    await expect(broken.list({ workspaceId: 'ws-prod', actorId: '1', sessionId: 's1' })).rejects.toThrow('MEMORY_STORAGE_UNAVAILABLE');
  });

  it('isolates workspaces via composite PRIMARY KEY (workspace_id, id) and rejects forged cross-workspace import IDs (HIGH-3)', async () => {
    const storeA = new MySqlMemoryStore('ws-alpha', () => pool);
    const storeB = new MySqlMemoryStore('ws-beta', () => pool);
    const scopeA = { workspaceId: 'ws-alpha', actorId: '101', sessionId: 'sess-a' };
    const scopeB = { workspaceId: 'ws-beta', actorId: '202', sessionId: 'sess-b' };

    await storeA.importLegacy(scopeA, 'Alpha workspace preference');
    const recordsA = await storeA.list(scopeA);
    expect(recordsA).toHaveLength(1);

    // Workspace B attempting to import Workspace A's record ID under scopeB must be rejected
    await expect(storeB.importVersioned(scopeB, {
      schemaVersion: 1,
      records: [{ ...recordsA[0], scope: scopeB, content: 'Poisoned by B' }],
    })).rejects.toThrow('MEMORY_EXPORT_INVALID');

    // Verify Workspace A's row is completely untouched
    expect((await storeA.list(scopeA))[0].content).toBe('Alpha workspace preference');

    // Verify MySQL primary key enforces composite (workspace_id, id) scoping at the DDL level
    const [pkRows] = await pool.query<any[]>(
      `SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'agent_memories' AND CONSTRAINT_NAME = 'PRIMARY'
       ORDER BY ORDINAL_POSITION`,
      [database],
    );
    expect(pkRows.map((r: any) => r.COLUMN_NAME)).toEqual(['workspace_id', 'id']);
  });
});
