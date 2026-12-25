import type { Pool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('./llm-service', () => ({ llmService: { chatWithTracking: vi.fn() } }));
vi.mock('./sql-executor', () => ({ sqlExecutor: { executeSql: vi.fn() } }));
import { approvalService } from './approval-service.js';
import { dbConnection } from './db-connection.js';
import { llmService } from './llm-service.js';
import { sqlExecutor } from './sql-executor.js';
import { createMysqlTestSchema, type MysqlTestSchema } from '../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.APPROVAL_TEST_MYSQL_PORT);

describe.skipIf(!port)('MAX-341 SQL approval risk persistence: isolated MySQL', () => {
  let schema: MysqlTestSchema, pool: Pool;

  beforeAll(async () => {
    schema = await createMysqlTestSchema({
      host: process.env.APPROVAL_TEST_MYSQL_HOST ?? '127.0.0.1', port,
      user: process.env.APPROVAL_TEST_MYSQL_USER ?? 'root', passwordEnv: 'APPROVAL_TEST_MYSQL_PASSWORD',
      prefix: 'approval_risk', connectionLimit: 2,
    });
    pool = schema.pool;
    await pool.query("SET SESSION sql_mode='STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION'");
    await pool.execute(
      "INSERT INTO database_instances (id, name, environment, db_type, host, port, username, password_encrypted, database_name, lifecycle_state) VALUES (1, 'approval-risk-fixture', 'testing', 'mysql', '127.0.0.1', ?, 'root', 'unused', 'approval_risk_target', 'available')",
      [port],
    );
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    console.log('MAX341 MySQL environment:', (await schema.rows('SELECT VERSION() AS version, @@SESSION.sql_mode AS sql_mode'))[0]);
  }, 60_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await schema?.close();
    console.log('MAX341 cleanup: disposable schema dropped; model calls=0');
  }, 30_000);

  it('confirms the real ENUM rejects an unvalidated model value', async () => {
    await expect(pool.execute("INSERT INTO approval_requests(instance_id,sql_text,sql_hash,risk_level) VALUES (1,'DROP TABLE fixture','fixture',?)", ['unexpected_fixture']))
      .rejects.toMatchObject({ code: 'WARN_DATA_TRUNCATED' });
    expect(await schema.count('approval_requests')).toBe(0);
  });

  const ddlCases: Array<[unknown, string]> = [
    ['low', 'high'], ['medium', 'high'], ['high', 'high'], ['critical', 'critical'],
    ['LOW', 'high'], ['Medium', 'high'], ['HiGh', 'high'], ['CRITICAL', 'critical'],
    [' high\n', 'high'], ['', 'high'], ['  ', 'high'], [null, 'high'], [undefined, 'high'],
    [[], 'high'], [['low'], 'high'], [{}, 'high'], [{ value: 'low' }, 'high'],
    [0, 'high'], [1, 'high'], [false, 'high'], [true, 'high'], ['unexpected_fixture', 'high'],
  ];
  it.each(ddlCases)('enforces deterministic DDL risk floor and persists raw recommendation for %j', async (input, expected) => {
    const recommendation = { risk_level: input, recommendation: 'reject', reasoning: 'fixture' };
    vi.mocked(llmService.chatWithTracking).mockResolvedValue({ content: JSON.stringify(recommendation) } as any);
    const result = await approvalService.submitForApproval({ instance_id: 1, sql_text: 'DROP TABLE fixture', submitted_by: 7 });
    expect(result).toMatchObject({
      request_id: expect.any(Number), risk_level: expected, requires_approval: true,
      target_database: 'approval_risk_target', target_identity_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(await approvalService.getRequestById(result.request_id!)).toMatchObject({
      risk_level: expected, status: 'pending', ai_recommendation: JSON.parse(JSON.stringify(recommendation)),
      submitted_by: 7, target_database: 'approval_risk_target',
    });
    const events = await approvalService.getApprovalEvents(result.request_id!);
    expect(events.map(e => e.event_type)).toEqual(['submitted', 'ai_reviewed']);
    expect(events[1].event_data).toEqual({ risk_level: expected, recommendation: 'reject', reasoning: 'fixture' });
    expect((await approvalService.getPendingRequests([1])).map(r => r.id)).toContain(result.request_id);
    expect(sqlExecutor.executeSql).not.toHaveBeenCalled();
  });

  const lowFloorCases: Array<[unknown, string]> = [
    ['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['critical', 'critical'], ['unexpected_fixture', 'low'],
  ];
  it.each(lowFloorCases)('normalizes model risk across low..critical for bounded single-row INSERT: %j', async (input, expected) => {
    vi.mocked(llmService.chatWithTracking).mockResolvedValue({ content: JSON.stringify({ risk_level: input, recommendation: 'approve', reasoning: 'fixture' }) } as any);
    expect(await approvalService.submitForApproval({ instance_id: 1, sql_text: 'INSERT INTO fixture (id) VALUES (1)', submitted_by: 7 }))
      .toMatchObject({ request_id: expect.any(Number), risk_level: expected, requires_approval: true });
    expect(sqlExecutor.executeSql).not.toHaveBeenCalled();
  });
});
