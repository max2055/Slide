import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requirePermission } from './auth/require-permission.js';
import { hasInstanceAccess } from './auth/require-instance-access.js';
import { isSqlWorkbenchWriteEnabled } from './security/approval-execution-authorizer.js';
import { strictBody } from './utils/strict-body.js';
import { classifySql } from './sql-validator.js';

// Execute the production registration verbatim; server.ts starts workers on import.
const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
const route = source.slice(source.indexOf("  fastify.post('/api/approval/submit'"), source.indexOf('  async function requireApprovalAccess'));
const registration = ts.transpileModule(route, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;

describe('MAX-332 production SQL submit route', () => {
  const prevDrivers = process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
  afterEach(() => {
    if (prevDrivers === undefined) delete process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
    else process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = prevDrivers;
  });

  async function submit(permissions: string[], access?: string, enabledDrivers: string | null = 'mysql') {
    if (enabledDrivers === null) delete process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
    else process.env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS = enabledDrivers;
    const app = Fastify();
    const submitForApproval = vi.fn(async () => ({ request_id: 9, requires_approval: true }));
    const create = vi.fn(async () => ({ id: 'operation', state: 'queued' }));
    const dependencies = {
      fastify: app, sensitiveOperationRateLimitConfig: {}, hertzBeatMonitoringCutover: false,
      verifyToken: async (request: any) => { request.user = { userId: 7, username: 'operator', permissions, roles: [], instanceScopes: access ? { 1: access } : {} }; },
      requirePermission, hasInstanceAccess, isSqlWorkbenchWriteEnabled, strictBody, classifySql,
      instanceDatabaseService: { getInstanceById: async () => ({ id: 1, db_type: 'mysql' }) },
      operationService: { create, setApproval: vi.fn(), transition: vi.fn() },
      approvalService: { submitForApproval }, randomUUID: () => 'test-key',
    };
    new Function(...Object.keys(dependencies), registration)(...Object.values(dependencies));
    try {
      const response = await app.inject({ method: 'POST', url: '/api/approval/submit', payload: { instance_id: 1, sql_text: 'DELETE FROM fixture WHERE id = 1' } });
      return { status: response.statusCode, body: response.json(), calls: submitForApproval.mock.calls.length, operations: create.mock.calls.length };
    } finally { await app.close(); }
  }
  it('allows SQL operators without review permission to apply when driver write gate is enabled', async () => {
    expect(await submit(['instance:query'], 'read-write', 'mysql')).toMatchObject({ status: 200, calls: 1, body: { request_id: 9 } });
  });
  it('blocks approval submission by default when driver write gate is disabled (P0 A)', async () => {
    expect(await submit(['instance:query'], 'read-write', null)).toMatchObject({
      status: 403, calls: 0, operations: 0, body: { reasonCode: 'SQL_WORKBENCH_WRITE_DISABLED' },
    });
  });
  it.each([undefined, 'read-only'])('denies insufficient instance access: %s', async access => {
    expect(await submit(['instance:query'], access, 'mysql')).toMatchObject({ status: 403, calls: 0, operations: 0 });
  });
  it('denies review-only users without SQL operation permission', async () => {
    expect(await submit(['approval:approve'], 'read-write', 'mysql')).toMatchObject({ status: 403, calls: 0, operations: 0 });
  });
});
