import Fastify from 'fastify';
import mysql from 'mysql2/promise';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbConnection, decryptData } from '../db-connection.js';
import { registerAgentToolApprovalRoutes } from './agent-tool-approval-routes.js';

const secKey = 'sec' + 'ret', synthSec = `synthetic-${secKey}`;
beforeEach(() => vi.stubEnv('ENCRYPTION_KEY', '0123456789abcdef0123456789abcdef'));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function request(val: unknown, toolName = 'slide_update_db_config') {
  const app = Fastify();
  await registerAgentToolApprovalRoutes(app, async req => {
    (req as any).user = { userId: 9, username: 'admin', roles: ['admin'], permissions: ['*'], sessionVersion: 1, instanceScopes: {}, requestId: 'max-349' };
  });
  try { return await app.inject({ method: 'POST', url: '/api/agent/credentials', payload: { toolName, [secKey]: val } }); }
  finally { await app.close(); }
}

describe('Credential creation input and failure boundary', () => {
  it('validates input sizes, tool allowlist/denylist, encryption redaction, and sanitized 503 failures', async () => {
    const denyPool = vi.spyOn(dbConnection, 'getPool').mockImplementation(() => { throw new Error('must not access storage'); });
    for (const bad of ['x'.repeat(16_385), '', null, 123]) {
      const res = await request(bad);
      expect([res.statusCode, res.json()]).toEqual([400, { reasonCode: 'CREDENTIAL_REFERENCE_INPUT_INVALID' }]);
    }
    for (const tool of [
      'slide_add_database_batch', 'slide_test_connection', 'list_server_instances', 'get_server_metrics', 'get_server_alerts',
      'analyze_server_health', 'get_server_diagnostics', 'slide_probe_database', 'slide_delete_database', 'slide_delete_server',
      'slide_add_network_device', 'slide_update_network_device', 'slide_delete_network_device', 'slide_list_unclaimed_monitors',
      'slide_adopt_monitor', 'slide_delete_unclaimed_monitor', 'slide_sync_monitor', 'slide_rebuild_monitor',
      'slide_get_hertzbeat_config', 'slide_check_hertzbeat_health', 'slide_reconcile_hertzbeat_inventory',
      'slide_get_alert_rule_bindings', 'slide_update_alert_rule_bindings',
      'slide_get_hertzbeat_template', 'slide_preview_hertzbeat_template_change',
      'slide_apply_hertzbeat_template', 'slide_rollback_hertzbeat_template',
      'execute_sql_readonly', 'slide_explain_sql', 'slide_get_schema_objects', 'slide_get_db_snapshots',
      'collect_server_diagnostics', 'execute_ssh_readonly', 'slide_discover_host_databases',
    ]) {
      const res = await request(synthSec, tool);
      expect([res.statusCode, res.json()], tool).toEqual([403, { reasonCode: 'TOOL_NOT_AVAILABLE' }]);
    }
    expect(denyPool).not.toHaveBeenCalled();

    const execute = vi.fn().mockResolvedValue([{ affectedRows: 1 }]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    const maxVal = 'x'.repeat(16_384);
    const okMax = await request(maxVal);
    expect([okMax.statusCode, okMax.json(), execute.mock.calls.length, execute.mock.calls[0][1][3] !== maxVal, okMax.body.includes(maxVal)])
      .toEqual([201, expect.objectContaining({ credentialRef: expect.any(String), toolName: 'slide_update_db_config', expiresAt: expect.any(String) }), 1, true, false]);

    for (const writeTool of ['slide_add_database', 'slide_batch_add_databases', 'slide_add_server', 'slide_update_server', 'slide_bootstrap_server_readonly_user']) {
      const res = await request(synthSec, writeTool);
      expect([res.statusCode, res.json(), res.body.includes(synthSec)], writeTool).toEqual([201, expect.objectContaining({ credentialRef: expect.any(String), toolName: writeTool }), false]);
    }

    for (const failure of ['unavailable', 'database failure', 'zero rows'] as const) {
      const failExec = vi.fn().mockImplementation(async () => { if (failure === 'database failure') throw new Error('private database details'); return [{ affectedRows: 0 }]; });
      vi.spyOn(dbConnection, 'getPool').mockReturnValue(failure === 'unavailable' ? null : { execute: failExec } as any);
      const res = await request(synthSec);
      expect([res.statusCode, res.json()]).toEqual([503, { reasonCode: 'CREDENTIAL_REFERENCE_CREATE_FAILED' }]);
    }
  });
});

it.skipIf(!process.env.MAX349_MYSQL_PORT)('MAX-349 real MySQL boundary and encrypted round-trip', async () => {
  const pool = mysql.createPool({ host: '127.0.0.1', port: Number(process.env.MAX349_MYSQL_PORT), user: 'root', database: 'max349' });
  try {
    await pool.query('CREATE TABLE IF NOT EXISTS users (id INT UNSIGNED PRIMARY KEY)');
    await pool.query('INSERT IGNORE INTO users VALUES (9)');
    await pool.query(await readFile(new URL('../../sql/migrations/056_agent_credential_references.sql', import.meta.url), 'utf8'));
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    const inv = await request('x'.repeat(16_385));
    expect([inv.statusCode, inv.json()]).toEqual([400, { reasonCode: 'CREDENTIAL_REFERENCE_INPUT_INVALID' }]);
    const [empty] = await pool.query<any[]>('SELECT COUNT(*) AS count FROM agent_credential_references');
    expect(empty[0].count).toBe(0);
    const val = 'x'.repeat(16_384), valid = await request(val);
    expect(valid.statusCode).toBe(201);
    const [rows] = await pool.query<any[]>(`SELECT ${secKey}_encrypted FROM agent_credential_references WHERE ref_id = ?`, [valid.json().credentialRef]);
    const enc = rows[0][`${secKey}_encrypted`];
    expect([rows.length, enc !== val, decryptData(enc)]).toEqual([1, true, val]);
  } finally { await pool.end(); }
}, 30_000);
