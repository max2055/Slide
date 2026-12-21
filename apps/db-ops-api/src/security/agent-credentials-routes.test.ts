import Fastify from 'fastify';
import mysql from 'mysql2/promise';
import { readFile } from 'node:fs/promises';
import { decryptData } from '../db-connection.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentToolApprovalRoutes } from './agent-tool-approval-routes.js';
import { dbConnection } from '../db-connection.js';

// MAX-349 / #563: real route, platform registry and credential service.
beforeEach(() => vi.stubEnv('ENCRYPTION_KEY', '0123456789abcdef0123456789abcdef'));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function request(secret: unknown, toolName = 'slide_update_db_config') {
  const app = Fastify();
  await registerAgentToolApprovalRoutes(app, async (req) => {
    (req as any).user = {
      userId: 9, username: 'admin', roles: ['admin'], permissions: ['*'],
      sessionVersion: 1, instanceScopes: {}, requestId: 'max-349',
    };
  });
  try {
    return await app.inject({ method: 'POST', url: '/api/agent/credentials',
      payload: { toolName, secret } });
  } finally {
    await app.close();
  }
}

describe('Credential creation input and failure boundary', () => {
  it.each(['x'.repeat(16_385), '', null, 123])('rejects invalid secret before accessing storage %#', async (secret) => {
    const pool = vi.spyOn(dbConnection, 'getPool').mockImplementation(() => { throw new Error('must not access storage'); });
    const response = await request(secret);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ reasonCode: 'CREDENTIAL_REFERENCE_INPUT_INVALID' });
    expect(pool).not.toHaveBeenCalled();
  });

  it('accepts exactly 16384 characters and stores encrypted data without echoing the secret', async () => {
    const execute = vi.fn().mockResolvedValue([{ affectedRows: 1 }]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    const secret = 'x'.repeat(16_384);
    const response = await request(secret);
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ credentialRef: expect.any(String), toolName: 'slide_update_db_config', expiresAt: expect.any(String) });
    expect(execute).toHaveBeenCalledOnce();
    const values = execute.mock.calls[0][1];
    expect(values[3]).not.toBe(secret);
    expect(response.body).not.toContain(secret);
  });

  it.each(['slide_add_database_batch', 'slide_test_connection'])('rejects credential issuance for removed retired tool %s', async (retiredTool) => {
    const pool = vi.spyOn(dbConnection, 'getPool').mockImplementation(() => { throw new Error('must not access storage'); });
    const response = await request('synthetic-secret', retiredTool);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ reasonCode: 'TOOL_NOT_AVAILABLE' });
    expect(pool).not.toHaveBeenCalled();
  });

  it.each([
    'slide_add_database',
    'slide_add_server',
    'slide_update_server',
  ])('issues single-use credential_ref for Tier 1 write tool %s', async (writeTool) => {
    const execute = vi.fn().mockResolvedValue([{ affectedRows: 1 }]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    const response = await request('synthetic-secret', writeTool);
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ credentialRef: expect.any(String), toolName: writeTool });
    expect(response.body).not.toContain('synthetic-secret');
  });

  it.each([
    'list_server_instances',
    'get_server_metrics',
    'get_server_alerts',
    'analyze_server_health',
    'get_server_diagnostics',
    'slide_probe_database',
    'slide_delete_database',
    'slide_delete_server',
    'slide_add_network_device',
    'slide_update_network_device',
    'slide_delete_network_device',
    'slide_list_unclaimed_monitors',
    'slide_adopt_monitor',
    'slide_delete_unclaimed_monitor',
    'slide_sync_monitor',
    'slide_rebuild_monitor',
    'slide_get_hertzbeat_config',
    'slide_get_alert_rule_bindings',
    'slide_update_alert_rule_bindings',
    'execute_sql_readonly',
    'slide_explain_sql',
    'slide_get_schema_objects',
    'slide_get_db_snapshots',
    'collect_server_diagnostics',
    'execute_ssh_readonly',
  ])('rejects credential issuance for tool %s that does not consume credentials', async (nonCredTool) => {
    const pool = vi.spyOn(dbConnection, 'getPool').mockImplementation(() => { throw new Error('must not access storage'); });
    const response = await request('synthetic-secret', nonCredTool);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ reasonCode: 'TOOL_NOT_AVAILABLE' });
    expect(pool).not.toHaveBeenCalled();
  });

  it.each(['unavailable', 'database failure', 'zero rows'])('returns a stable sanitized service error: %s', async (failure) => {
    const execute = vi.fn().mockImplementation(async () => {
      if (failure === 'database failure') throw new Error('private database details');
      return [{ affectedRows: 0 }];
    });
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(failure === 'unavailable' ? null : { execute } as any);
    const response = await request('synthetic-secret');
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ reasonCode: 'CREDENTIAL_REFERENCE_CREATE_FAILED' });
  });
});

// Explicit opt-in: isolated disposable MySQL, never a platform business database.
it.skipIf(!process.env.MAX349_MYSQL_PORT)('MAX-349 real MySQL boundary and encrypted round-trip', async () => {
  const pool = mysql.createPool({ host: '127.0.0.1', port: Number(process.env.MAX349_MYSQL_PORT), user: 'root', database: 'max349' });
  try {
    await pool.query('CREATE TABLE IF NOT EXISTS users (id INT UNSIGNED PRIMARY KEY)');
    await pool.query('INSERT IGNORE INTO users VALUES (9)');
    const migration = await readFile(new URL('../../sql/migrations/056_agent_credential_references.sql', import.meta.url), 'utf8');
    await pool.query(migration);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    const invalid = await request('x'.repeat(16_385));
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toEqual({ reasonCode: 'CREDENTIAL_REFERENCE_INPUT_INVALID' });
    const [empty] = await pool.query<any[]>('SELECT COUNT(*) AS count FROM agent_credential_references');
    expect(empty[0].count).toBe(0);
    const secret = 'x'.repeat(16_384);
    const valid = await request(secret);
    expect(valid.statusCode).toBe(201);
    const [rows] = await pool.query<any[]>('SELECT secret_encrypted FROM agent_credential_references WHERE ref_id = ?', [valid.json().credentialRef]);
    expect(rows).toHaveLength(1);
    expect(rows[0].secret_encrypted).not.toBe(secret);
    expect(decryptData(rows[0].secret_encrypted)).toBe(secret);
  } finally {
    await pool.end();
  }
}, 30_000);
