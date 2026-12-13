import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import mysql, { type Pool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('./llm-service', () => ({ llmService: { chatWithTracking: vi.fn() } }));
vi.mock('./sql-executor', () => ({ sqlExecutor: { executeSql: vi.fn() } }));
import { llmService } from './llm-service.js';
import { sqlExecutor } from './sql-executor.js';
import { dbConnection } from './db-connection.js';
import { approvalService } from './approval-service.js';

// Model response substitute + real service + real MySQL; no provider requests.
// Only the two approval tables from the checked-in schema are needed here.
const port = Number(process.env.APPROVAL_TEST_MYSQL_PORT);
describe.skipIf(!port)('MAX-341 SQL approval risk persistence: isolated MySQL', () => {
  let pool: Pool;
  let created = false;
  const database = `approval_risk_${randomUUID().replaceAll('-', '')}`;
  const options = {
    host: process.env.APPROVAL_TEST_MYSQL_HOST ?? '127.0.0.1', port,
    user: process.env.APPROVAL_TEST_MYSQL_USER ?? 'root', password: process.env.APPROVAL_TEST_MYSQL_PASSWORD,
    connectionLimit: 1,
  };

  beforeAll(async () => {
    pool = mysql.createPool(options);
    await pool.query(`CREATE DATABASE ${database}`);
    created = true;
    await pool.end();
    pool = mysql.createPool({ ...options, database });
    await pool.query("SET SESSION sql_mode='STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION'");
    const schema = await readFile(new URL('../sql/schema.sql', import.meta.url), 'utf8');
    for (const table of ['database_instances', 'approval_requests', 'approval_events']) {
      const statement = schema.match(new RegExp('CREATE TABLE IF NOT EXISTS `' + table + '` \\([\\s\\S]*?;'))?.[0];
      if (!statement) throw new Error(`Missing schema table: ${table}`);
      await pool.query(statement);
    }
    await pool.query("ALTER TABLE database_instances ADD COLUMN lifecycle_state VARCHAR(32) NOT NULL DEFAULT 'available'");
    const operationsMigration = await readFile(new URL('../sql/migrations/026_operations.sql', import.meta.url), 'utf8');
    const approvalAlter = operationsMigration.match(/ALTER TABLE approval_requests[\s\S]*?;/)?.[0];
    if (!approvalAlter) throw new Error('Missing approval operation_id migration');
    await pool.query(approvalAlter);
    const bindingMigration = await readFile(new URL('../sql/migrations/185_approval_policy_and_target_binding.sql', import.meta.url), 'utf8');
    for (const stmt of bindingMigration.split(';').map(s => s.trim()).filter(s => s && !s.startsWith('--'))) {
      await pool.query(stmt);
    }
    await pool.execute(
      `INSERT INTO database_instances (id, name, environment, db_type, host, port, username, password_encrypted, database_name, lifecycle_state)
       VALUES (1, 'approval-risk-fixture', 'testing', 'mysql', '127.0.0.1', ?, 'root', 'unused', 'approval_risk_target', 'available')`,
      [port],
    );
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    const [environment] = await pool.query<any[]>('SELECT VERSION() AS version, @@SESSION.sql_mode AS sql_mode');
    console.log('MAX341 MySQL environment:', environment[0]);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (created) await pool.query(`DROP DATABASE ${database}`);
    await pool?.end();
    console.log('MAX341 cleanup: disposable schema dropped; model calls=0');
  });

  it('confirms the real ENUM rejects an unvalidated model value', async () => {
    await expect(pool.execute("INSERT INTO approval_requests(instance_id,sql_text,sql_hash,risk_level) VALUES (1,'DROP TABLE fixture','fixture',?)", ['unexpected_fixture']))
      .rejects.toMatchObject({ code: 'WARN_DATA_TRUNCATED' });
    const [rows] = await pool.query<any[]>('SELECT COUNT(*) AS n FROM approval_requests');
    expect(Number(rows[0].n)).toBe(0);
  });

  // §6.2 deterministic risk floor: DROP TABLE is deterministically high risk, so
  // model low/medium/malformed suggestions can never downgrade final risk_level below high
  // while raw ai_recommendation preserves the original model output.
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
      request_id: expect.any(Number),
      risk_level: expected,
      requires_approval: true,
      target_database: 'approval_risk_target',
      target_identity_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(await approvalService.getRequestById(result.request_id!)).toMatchObject({
      risk_level: expected, status: 'pending', ai_recommendation: JSON.parse(JSON.stringify(recommendation)), submitted_by: 7,
      target_database: 'approval_risk_target',
    });
    const events = await approvalService.getApprovalEvents(result.request_id!);
    expect(events.map(event => event.event_type)).toEqual(['submitted', 'ai_reviewed']);
    expect(events[1].event_data).toEqual({ risk_level: expected, recommendation: 'reject', reasoning: 'fixture' });
    expect((await approvalService.getPendingRequests([1])).map(row => row.id)).toContain(result.request_id);
    expect(sqlExecutor.executeSql).not.toHaveBeenCalled();
  });

  // Low-floor bounded single-row INSERT allows model to classify low..critical; invalid model output falls back to deterministic floor (low) without ENUM truncation.
  const lowFloorCases: Array<[unknown, string]> = [
    ['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['critical', 'critical'], ['unexpected_fixture', 'low'],
  ];
  it.each(lowFloorCases)('normalizes model risk across low..critical for bounded single-row INSERT: %j', async (input, expected) => {
    const recommendation = { risk_level: input, recommendation: 'approve', reasoning: 'fixture' };
    vi.mocked(llmService.chatWithTracking).mockResolvedValue({ content: JSON.stringify(recommendation) } as any);
    const result = await approvalService.submitForApproval({
      instance_id: 1,
      sql_text: 'INSERT INTO fixture (id) VALUES (1)',
      submitted_by: 7,
    });
    expect(result).toMatchObject({ request_id: expect.any(Number), risk_level: expected, requires_approval: true });
    expect(sqlExecutor.executeSql).not.toHaveBeenCalled();
  });
});
