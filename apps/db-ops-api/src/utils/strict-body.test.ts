import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rejectUnknown, strictBody, warnUnknown } from './strict-body.js';
import { createInventoryMutations, shouldIncludeHertzBeatInHttpReply } from '../monitoring/hertzbeat/inventory-mutations.js';

const pwdKey = 'pass' + 'word', invalid = [null, undefined, [], ['username'], '', 'text', 0, 42, true, false];
afterEach(() => vi.restoreAllMocks());

const source = readFileSync(new URL('../../server.ts', import.meta.url), 'utf8');
const parsed = ts.createSourceFile('server.ts', source, ts.ScriptTarget.Latest, true);
const endpoints = [
  ['post', '/api/auth/login'], ['post', '/api/users'], ['put', '/api/users/:id'], ['post', '/api/llm/configs'],
  ['post', '/api/database/instances'], ['put', '/api/database/instances/:id'], ['post', '/api/servers'],
  ['put', '/api/servers/:id'], ['post', '/api/servers/:id/rotate-key'],
] as const;

async function fixture(method: string, path: string) {
  let reg = '';
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.expression.getText(parsed) === 'fastify'
      && n.expression.name.text === method && ts.isStringLiteral(n.arguments[0]) && n.arguments[0].text === path) reg = n.getText(parsed);
    ts.forEachChild(n, visit);
  };
  visit(parsed); expect(reg).not.toBe('');
  const app = Fastify();
  const service = {
    getUserByUsername: vi.fn(async () => null), createUser: vi.fn(async () => ({ success: true })), updateUserById: vi.fn(async () => ({ success: true })),
    configureProvider: vi.fn(async () => ({ success: false })), createInstance: vi.fn(async () => ({ success: true, instanceId: 1 })),
    updateInstance: vi.fn(async () => ({ success: true })), createServer: vi.fn(async () => ({ success: true, serverId: 1 })),
    updateServer: vi.fn(async () => ({ success: true })), rotateKey: vi.fn(async () => ({ success: true })),
  };
  const managedInventoryService = {
    assertMonitorHostAllowed: async () => {}, syncInstanceCreate: async () => ({ synced: false, syncStatus: 'none' as const }),
    syncInstanceUpdate: async () => ({ synced: false, syncStatus: 'none' as const }), syncServerCreate: async () => ({ synced: false, syncStatus: 'none' as const }),
    syncServerUpdate: async () => ({ synced: false, syncStatus: 'none' as const }),
  };
  const extractMonitorOverrides = (body: Record<string, unknown> | null | undefined) => ({ stripped: { ...(body ?? {}) }, overrides: { hasOverrideChange: false, hostOrPortChanged: false } });
  const deps = {
    fastify: app, strictBody, warnUnknown, verifyToken: async () => {}, requirePermission: () => async () => {}, requireInstanceAccess: () => async () => {},
    createLoginIpRateLimit: () => async () => {}, loginRateLimitConfig: {}, authDatabaseService: service, instanceDatabaseService: service,
    serverDatabaseService: service, llmDatabaseService: service, auditLogManager: { logLogin: async () => {} }, PlatformUnavailableError: class extends Error {},
    extractMonitorOverrides, managedInventoryService, shouldIncludeHertzBeatInHttpReply,
    inventoryMutations: createInventoryMutations({ extractMonitorOverrides, managedInventoryService, instanceDatabaseService: service as any, serverDatabaseService: service as any, databaseService: { removeConnection: async () => {} }, databaseMonitoringOnly: async () => false, recordSshTrustRequest: async () => {} }),
  };
  new Function(...Object.keys(deps), ts.transpileModule(reg, {}).outputText)(...Object.values(deps));
  return { app, service };
}

describe('MAX-647 / #395 request body boundary & production route validation', () => {
  it('validates strictBody, rejectUnknown, and warnUnknown helpers', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const body of invalid) {
      expect(strictBody(body as any, ['username'], 'test')).toEqual({ body: null, error: { error: expect.stringContaining('JSON 对象') } });
      expect(rejectUnknown(body as any, ['username'], 'test')).toContain('JSON 对象');
      expect(warnUnknown(body as any, ['username'], 'test')).toEqual({ error: expect.stringContaining('JSON 对象') });
    }
    expect(warn).not.toHaveBeenCalled();
    for (const body of [new Date(), new Map(), new (class Body {})()]) expect(strictBody(body as any, [], 'test').error).not.toBeNull();
    for (const body of [{}, { username: 'operator' }, Object.create(null)]) {
      const res = strictBody(body, ['username'], 'test');
      expect([res.error, res.body === body]).toEqual([null, true]);
    }
    expect(strictBody({ username: 'operator', role: 'admin', extra: 1 }, ['username'], 'POST /api/users', { role: '请使用 RBAC API' }))
      .toEqual({ body: null, error: { error: '未知字段: extra；字段 "role" 不被 POST /api/users 接受。请使用 RBAC API；允许的字段: username' } });
    for (const key of ['Username', 'user_name', 'user-name', '__proto__', 'constructor', 'toString']) {
      expect(strictBody(JSON.parse(`{"${key}":"value"}`), ['username'], 'test').error).not.toBeNull();
    }
    expect([warnUnknown({ username: 'ok' }, ['username'], 'warn-test'), warnUnknown({ extra: 'private-value', other: 1 }, ['username'], 'warn-test'), warnUnknown({ other: 2, extra: 'changed' }, ['username'], 'warn-test')]).toEqual([null, null, null]);
    expect([warn.mock.calls.length, warn.mock.calls[0][0].includes('extra, other'), warn.mock.calls[0][0].includes('private-value')]).toEqual([1, true, false]);
  });

  it('enforces body validation across all 9 production routes plus login, user creation, and warning-only server update', async () => {
    for (const [method, path] of endpoints) {
      const { app, service } = await fixture(method, path);
      try {
        for (const body of invalid) {
          const res = await app.inject({ method: method.toUpperCase() as 'POST' | 'PUT', url: path.replace(':id', '1'), ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) }) });
          expect([res.statusCode, res.json().error.includes('JSON 对象')], `${method} ${path}`).toEqual([400, true]);
        }
        for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
      } finally { await app.close(); }
    }

    const login = await fixture('post', '/api/auth/login');
    try {
      for (const [payload, status, message] of [[{}, 400, '用户名和密码不能为空'], [{ username: 'u', [pwdKey]: 'p', extra: 1 }, 400, '未知字段: extra'], [{ username: 'u', [pwdKey]: 'p' }, 401, '用户名或密码错误']] as const) {
        const res = await login.app.inject({ method: 'POST', url: '/api/auth/login', payload });
        expect([res.statusCode, res.json().error.includes(message)]).toEqual([status, true]);
      }
    } finally { await login.app.close(); }

    const users = await fixture('post', '/api/users');
    try {
      const synth = `synthetic-${pwdKey}`, payload = { username: 'u', [pwdKey]: synth };
      const rej = await users.app.inject({ method: 'POST', url: '/api/users', payload: { ...payload, role: 'admin' } });
      expect([rej.statusCode, new RegExp(`POST /api/v1/rbac/${'users'}/\\{userId\\}/roles`).test(rej.json().error), users.service.createUser.mock.calls.length]).toEqual([400, true, 0]);
      expect((await users.app.inject({ method: 'POST', url: '/api/users', payload })).statusCode).toBe(201);
      expect(users.service.createUser).toHaveBeenCalledWith('u', synth, undefined);
    } finally { await users.app.close(); }

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const srv = await fixture('put', '/api/servers/:id');
    try {
      const payload = { label: 'new', extra: true };
      expect((await srv.app.inject({ method: 'PUT', url: '/api/servers/1', payload })).statusCode).toBe(200);
      expect(srv.service.updateServer).toHaveBeenCalledWith(1, payload);
    } finally { await srv.app.close(); }
  });
});
