import type { Pool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryHash, MemoryPipeline, subjectKey, type MemoryInput } from '@slide/agent-core';
import { MySqlMemoryStore } from '../mysql-memory-store.js';
import { createMysqlTestSchema, type MysqlTestSchema } from '../../../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.AGENT_RUN_TEST_MYSQL_PORT || process.env.SQL_INTENT_TEST_PORT || 0);

describe.skipIf(!port)('MySqlMemoryStore real MySQL integration (migration 184)', () => {
  let schema: MysqlTestSchema, pool: Pool;

  beforeAll(async () => {
    schema = await createMysqlTestSchema({
      host: process.env.AGENT_RUN_TEST_MYSQL_HOST || '127.0.0.1', port,
      user: process.env.AGENT_RUN_TEST_MYSQL_USER || 'root', passwordEnv: 'AGENT_RUN_TEST_MYSQL_PASSWORD',
      prefix: 'agent_mem', multipleStatements: true,
    });
    pool = schema.pool;
  }, 60_000);

  afterAll(async () => { await schema?.close(); });

  it('persists structured memories, tombstones, sharing, invalidation, and export/import in MySQL without disk files', async () => {
    const store = new MySqlMemoryStore('ws-prod', () => pool);
    const inputs: MemoryInput[] = [{ id: 'run_m1_user', content: 'Prefer concise Chinese incident reports.', hash: memoryHash('Prefer concise Chinese incident reports.') }];
    let currentInputs = [...inputs];
    const pipeline = new MemoryPipeline(
      store,
      {
        extract: async sources => ({
          candidates: sources.map(s => ({ kind: 'preference', subject: 'report style', content: s.content, sources: [{ id: s.id, hash: s.hash, quote: s.content }], confidence: 0.95, operation: 'new' })),
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }),
      },
      async (_scope, ids) => currentInputs.filter(s => ids.includes(s.id)),
      true,
    );

    const scopeA = { workspaceId: 'ws-prod', actorId: '101', sessionId: 'sess-1' };
    const scopeB = { workspaceId: 'ws-prod', actorId: '202', sessionId: 'sess-2' };
    await pipeline.run({
      scope: scopeA, boundary: 'm1', completed: true,
      messages: [{ id: 'run_m1_user', role: 'user', content: inputs[0].content, source: 'fact', timestamp: new Date().toISOString() }],
    });

    const own = await pipeline.list(scopeA);
    expect(own).toHaveLength(1);
    expect(own[0].status).toBe('active');
    expect(await pipeline.list(scopeB)).toEqual([]);

    await store.share(scopeA, own[0].id, ['202']);
    expect(await store.list(scopeB)).toHaveLength(1);

    const exported = JSON.parse(await store.export(scopeA));
    expect(exported.schemaVersion).toBe(1);
    expect(exported.records).toHaveLength(1);
    expect(await schema.rows('SELECT id, workspace_id, actor_id, status FROM agent_memories WHERE id = ?', [own[0].id]))
      .toEqual([{ id: own[0].id, workspace_id: 'ws-prod', actor_id: '101', status: 'active' }]);

    currentInputs = [];
    await pipeline.reconcile(scopeA);
    const afterInvalid = await store.list(scopeA);
    expect(afterInvalid[0].status).toBe('uncertain');
    expect(afterInvalid[0].invalidSourceIds).toEqual(['run_m1_user']);

    await store.delete(scopeA, own[0].id);
    expect(await store.list(scopeA)).toEqual([]);
    await store.importVersioned(scopeA, exported);
    expect(await store.list(scopeA)).toEqual([]);

    await pipeline.close();
  });

  it('fails closed when MySQL pool is unavailable without creating files', async () => {
    await expect(new MySqlMemoryStore('ws-prod', () => null as unknown as Pool).list({ workspaceId: 'ws-prod', actorId: '1', sessionId: 's1' }))
      .rejects.toThrow('MEMORY_STORAGE_UNAVAILABLE');
  });

  it('isolates workspaces via composite PRIMARY KEY (workspace_id, id) and rejects forged cross-workspace import IDs (HIGH-3)', async () => {
    const storeA = new MySqlMemoryStore('ws-alpha', () => pool);
    const storeB = new MySqlMemoryStore('ws-beta', () => pool);
    const scopeA = { workspaceId: 'ws-alpha', actorId: '101', sessionId: 'sess-a' };
    const scopeB = { workspaceId: 'ws-beta', actorId: '202', sessionId: 'sess-b' };

    const content = 'Alpha workspace preference';
    const id = `mem_${memoryHash([subjectKey(scopeA, 'fact', 'workspace pref'), content, 'new'])}`;
    const now = new Date().toISOString();
    await storeA.importVersioned(scopeA, {
      schemaVersion: 1,
      records: [{
        schemaVersion: 1, id, scope: scopeA, kind: 'fact', subject: 'workspace pref', content,
        sources: [{ id: 'run_alpha_user', hash: memoryHash(content), quote: content }],
        confidence: 0.9, operation: 'new', evidence: 'user_statement', status: 'active',
        createdAt: now, updatedAt: now, jobIds: [], supersedes: [], sharedWith: [], invalidSourceIds: [],
      }],
    });
    const recordsA = await storeA.list(scopeA);
    expect(recordsA).toHaveLength(1);

    await expect(storeB.importVersioned(scopeB, {
      schemaVersion: 1, records: [{ ...recordsA[0], scope: scopeB, content: 'Poisoned by B' }],
    })).rejects.toThrow('MEMORY_EXPORT_INVALID');
    expect((await storeA.list(scopeA))[0].content).toBe('Alpha workspace preference');

    const pkRows = await schema.rows(
      "SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'agent_memories' AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY ORDINAL_POSITION",
      [schema.database],
    );
    expect(pkRows.map(r => r.COLUMN_NAME)).toEqual(['workspace_id', 'id']);
  });
});
