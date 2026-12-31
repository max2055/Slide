import { recordVerifiedCredential } from './chat-credential.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '@slide/agent-core';
import { WebSocket } from 'ws';
import { createHash } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { ActorAuthenticationError, ActorContextService, applyActorSecuritySchema, signAccessToken, type ActorContext } from './actor-context.js';
import { PlatformUnavailableError } from '../lifecycle/platform-unavailable.js';
import { createVerifyToken } from '../auth-middleware.js';
import { DirectAdapter } from '../adapter/direct-adapter.js';
import { agentRunService } from '../adapter/agent-run-service.js';
import { authDatabaseService } from '../auth-database-service.js';
import { RbacService } from './rbac-service.js';
import { dbConnection } from '../db-connection.js';
import { requirePermission } from './require-permission.js';
import { requireInstanceAccess } from './require-instance-access.js';
import { createDeferred, createMockReply, waitForWsClose, waitForWsMessage, waitForWsMessages } from '../../tests/helpers/index.js';

vi.mock('../chat-database-service.js', () => ({
  ChatSessionNotFoundError: class extends Error {},
  ChatSessionInvestigationReadonlyError: class extends Error { code = 'CHAT_SESSION_INVESTIGATION_READONLY'; investigationId = ''; },
  chatDatabaseService: {
    addMessage: vi.fn().mockResolvedValue(undefined),
    createSession: vi.fn().mockResolvedValue({ session_id: 'server-generated-session' }),
    authorizeSession: vi.fn().mockResolvedValue({ session_id: 'authorized-session' }),
    getMessages: vi.fn().mockResolvedValue([]),
    getSessionMetadata: vi.fn().mockResolvedValue(null),
  },
}));
import { chatDatabaseService } from '../chat-database-service.js';

const ACTIVE_ROWS = [
  { id: 7, username: 'alice', status: 'active', session_version: 4, role_name: 'dba', permission_code: 'instance:view', instance_id: 12, access_level: 'read-write' },
  { id: 7, username: 'alice', status: 'active', session_version: 4, role_name: 'dba', permission_code: 'sql:execute', instance_id: 12, access_level: 'read-write' },
];
const actor = (requestId = 'request-1'): ActorContext => recordVerifiedCredential(Object.freeze({
  userId: 7, username: 'alice', roles: Object.freeze(['dba']), permissions: Object.freeze(['instance:view', 'chat:view']),
  sessionVersion: 4, instanceScopes: Object.freeze({ 12: 'read-write' as const }), requestId,
}), 'unit-token', Date.now() / 1000 + 3600);

function mockTxPool(execute: ReturnType<typeof vi.fn>, extra: Record<string, unknown> = {}) {
  const connection = { beginTransaction: vi.fn(), execute, commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), ...extra };
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({ getConnection: vi.fn().mockResolvedValue(connection) } as any);
  return connection;
}

describe('actor context security boundary', () => {
  it('revalidates live grants with immutable delegation ceiling and builds frozen snapshots', async () => {
    const boundary = { instanceIds: [12], serverIds: [5], networkDeviceIds: [6] };
    const execReval = vi.fn().mockImplementation(async () => { boundary.instanceIds.push(99); return [[...ACTIVE_ROWS, { ...ACTIVE_ROWS[0], instance_id: 99 }]]; });
    const reval = await new ActorContextService(() => ({ execute: execReval } as any)).revalidateActor({ ...actor(), resourceBoundary: boundary }, 'revalidated');
    expect(reval.requestId).toBe('revalidated');
    expect(reval.resourceBoundary).toEqual({ instanceIds: [12], serverIds: [5], networkDeviceIds: [6] });
    expect(Object.isFrozen(reval)).toBe(true); expect(Object.isFrozen(reval.resourceBoundary)).toBe(true);
    for (const ids of Object.values(reval.resourceBoundary!)) expect(Object.isFrozen(ids)).toBe(true);
    const { getAccessibleInstanceIds, hasInstanceAccess } = await import('./require-instance-access.js');
    expect(getAccessibleInstanceIds(reval)).toEqual([12]); expect(hasInstanceAccess(reval, 99)).toBe(false);

    const execLoad = vi.fn().mockResolvedValue([ACTIVE_ROWS]);
    const loaded = await new ActorContextService(() => ({ execute: execLoad } as any)).loadActiveActor(7, 4, 'request-1');
    expect(loaded).toEqual({ userId: 7, username: 'alice', roles: ['dba'], permissions: ['instance:view', 'sql:execute'], sessionVersion: 4, instanceScopes: { 12: 'read-write' }, requestId: 'request-1' });
    expect([loaded, loaded.roles, loaded.permissions, loaded.instanceScopes].every(Object.isFrozen)).toBe(true);
    expect(execLoad).toHaveBeenCalledTimes(1);
  });

  it.each([['missing', []], ['inactive', [{ ...ACTIVE_ROWS[0], status: 'inactive' }]], ['stale version', ACTIVE_ROWS]])(
    'rejects %s user/session',
    async (kind, rows) => {
      const svc = new ActorContextService(() => ({ execute: vi.fn().mockResolvedValue([rows]) } as any));
      await expect(svc.loadActiveActor(7, kind === 'stale version' ? 3 : 4, 'request-2')).rejects.toBeInstanceOf(ActorAuthenticationError);
    },
  );

  it('handles DB failure, minimal access token claims, refresh issuance/rotation, and REST middleware', async () => {
    await expect(new ActorContextService(() => ({ execute: vi.fn().mockRejectedValue(new Error('db down')) } as any)).loadActiveActor(7, 4, 'request-3')).rejects.toBeInstanceOf(PlatformUnavailableError);

    const svcTok = new ActorContextService(() => ({ execute: vi.fn().mockResolvedValue([ACTIVE_ROWS]) } as any));
    const accessTok = signAccessToken(actor(), 'access-secret');
    const authRes = await svcTok.authenticateAccessToken(accessTok, 'access-secret', 'access-request');
    const decoded = jwt.verify(accessTok, 'access-secret') as Record<string, unknown>;
    expect(authRes).toMatchObject({ userId: 7, requestId: 'access-request' });
    expect(decoded).toMatchObject({ userId: 7, sessionVersion: 4 });
    expect(decoded.roles).toBeUndefined(); expect(decoded.permissions).toBeUndefined();

    await expect(new ActorContextService(() => ({ execute: vi.fn().mockRejectedValue(new Error('insert failed')) } as any)).issueRefreshToken(actor())).rejects.toBeInstanceOf(PlatformUnavailableError);
    const execIssue = vi.fn().mockResolvedValue([{ affectedRows: 1 }]);
    const refTok = await new ActorContextService(() => ({ execute: execIssue } as any)).issueRefreshToken(actor(), new Date('2030-01-01T00:00:00Z'));
    expect(refTok).toMatch(/^[a-f0-9]{96}$/);
    expect(execIssue).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO refresh_tokens'), [expect.any(String), 7, 4, new Date('2030-01-01T00:00:00Z')]);

    const ops: string[] = [], exp = new Date('2030-01-02T00:00:00Z');
    const connOk = {
      beginTransaction: vi.fn(async () => { ops.push('begin'); }),
      execute: vi.fn(async (sql: string) => {
        if (sql.includes('FROM refresh_tokens')) { ops.push('select-refresh'); return [[{ id: 31, user_id: 7, revoked: false, expires_at: new Date(Date.now() + 60_000), session_version: 4 }]]; }
        if (sql.includes('FROM users')) { ops.push('select-actor'); return [ACTIVE_ROWS]; }
        if (sql.startsWith('UPDATE refresh_tokens')) { ops.push('consume'); return [{ affectedRows: 1 }]; }
        if (sql.startsWith('INSERT INTO refresh_tokens')) { ops.push('insert'); return [{ affectedRows: 1 }]; }
        throw new Error(`unexpected SQL: ${sql}`);
      }),
      commit: vi.fn(async () => { ops.push('commit'); }), rollback: vi.fn(), release: vi.fn(),
    };
    const rot = await new ActorContextService(() => ({ getConnection: vi.fn().mockResolvedValue(connOk) } as any)).rotateRefreshToken('raw-refresh-token', 'refresh-request', exp);
    expect(rot.actor).toMatchObject({ userId: 7, sessionVersion: 4 }); expect(rot.refreshToken).toMatch(/^[a-f0-9]{96}$/);
    expect(ops).toEqual(['begin', 'select-refresh', 'select-actor', 'consume', 'insert', 'commit']);
    expect(connOk.execute).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO refresh_tokens'), [expect.any(String), 7, 4, exp]);

    const insSpy = vi.fn();
    const connInact = {
      beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(),
      execute: vi.fn(async (sql: string) => sql.includes('FROM refresh_tokens') ? [[{ id: 31, user_id: 7, revoked: false, expires_at: new Date(Date.now() + 60_000), session_version: 4 }]] : sql.includes('FROM users') ? [[{ ...ACTIVE_ROWS[0], status: 'inactive' }]] : insSpy()),
    };
    await expect(new ActorContextService(() => ({ getConnection: vi.fn().mockResolvedValue(connInact) } as any)).rotateRefreshToken('raw-refresh-token', 'refresh-request')).rejects.toBeInstanceOf(ActorAuthenticationError);
    expect(insSpy).not.toHaveBeenCalled(); expect(connInact.commit).not.toHaveBeenCalled(); expect(connInact.rollback).toHaveBeenCalledOnce();

    const cur = actor('rest-request'), ctxs = { authenticateAccessToken: vi.fn().mockResolvedValue(cur) };
    const req = { id: 'rest-request', headers: { authorization: 'Bearer opaque-access-token' }, user: undefined as ActorContext | undefined };
    const reply = createMockReply();
    await createVerifyToken('test-secret', ctxs as any)(req, reply);
    expect(ctxs.authenticateAccessToken).toHaveBeenCalledWith('opaque-access-token', 'test-secret', 'rest-request');
    expect(req.user).toBe(cur); expect(reply.send).not.toHaveBeenCalled();
  });
});

describe('actor schema bootstrap & REST authorization snapshot', () => {
  afterEach(() => vi.restoreAllMocks());

  it('creates attributed read-share ACL idempotently and releases connection on failure', async () => {
    const columns = new Set<string>(), indexes = new Set<string>(), tables = new Map<string, any>(); let alterCount = 0;
    const execute = vi.fn(async (sql: string, values: unknown[] = []) => {
      if (sql.includes('information_schema.COLUMNS')) return [[{ count: columns.has(`${values[0]}.${values[1]}`) ? 1 : 0 }]];
      if (sql.includes('information_schema.STATISTICS')) return [[{ count: indexes.has(String(values[1])) ? 1 : 0 }]];
      if (sql.startsWith('ALTER TABLE')) {
        alterCount++;
        if (sql.includes('ALTER TABLE users')) columns.add('users.session_version');
        if (sql.includes('ALTER TABLE refresh_tokens') && sql.includes('ADD COLUMN')) columns.add('refresh_tokens.session_version');
        if (sql.includes('ADD INDEX idx_rt_user_session')) indexes.add('idx_rt_user_session');
        return [{ affectedRows: 0 }];
      }
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS chat_session_shares')) {
        if (!tables.has('chat_session_shares')) {
          tables.set('chat_session_shares', {
            columns: new Set(['session_id', 'granted_by', 'recipient_user_id', 'permission', 'created_at'].filter(c => sql.includes(`${c} `))),
            foreignKeys: new Set(['chat_sessions.session_id', 'users.granted_by', 'users.recipient_user_id'].filter(r => { const [t, c] = r.split('.'); return sql.includes(`FOREIGN KEY (${c})`) && sql.includes(`REFERENCES ${t}`); })),
            unique: new Set(sql.includes('(session_id, recipient_user_id)') ? ['session_id,recipient_user_id'] : []),
            indexes: new Set([...(sql.includes('(recipient_user_id, permission)') ? ['recipient_user_id,permission'] : []), ...(sql.includes('KEY idx_chat_share_grantor (granted_by)') ? ['granted_by'] : [])]),
            permissions: new Set(sql.includes("ENUM('read')") ? ['read'] : []),
          });
        }
        return [{ affectedRows: 0 }];
      }
      throw new Error(`unexpected SQL: ${sql}`);
    });
    const conn = { execute, release: vi.fn() }, poolExec = vi.fn(), pool = { execute: poolExec, getConnection: vi.fn().mockResolvedValue(conn) };
    await applyActorSecuritySchema(pool as any); await applyActorSecuritySchema(pool as any);
    expect(pool.getConnection).toHaveBeenCalledTimes(2); expect(poolExec).not.toHaveBeenCalled(); expect(alterCount).toBe(3); expect(conn.release).toHaveBeenCalledTimes(2);
    expect(tables.get('chat_session_shares')).toEqual({
      columns: new Set(['session_id', 'granted_by', 'recipient_user_id', 'permission', 'created_at']),
      foreignKeys: new Set(['chat_sessions.session_id', 'users.granted_by', 'users.recipient_user_id']),
      unique: new Set(['session_id,recipient_user_id']), indexes: new Set(['recipient_user_id,permission', 'granted_by']), permissions: new Set(['read']),
    });

    const failExec = vi.fn().mockResolvedValueOnce([[{ count: 0 }]]).mockRejectedValueOnce(new Error('alter denied')), failConn = { execute: failExec, release: vi.fn() };
    await expect(applyActorSecuritySchema({ getConnection: vi.fn().mockResolvedValue(failConn) } as any)).rejects.toThrow('alter denied');
    expect(failExec).toHaveBeenCalledTimes(2); expect(failConn.release).toHaveBeenCalledOnce();
  });

  it('enforces REST permissions & instanceScopes solely from actor snapshot without RBAC queries', async () => {
    const execute = vi.fn().mockResolvedValue([[{ code: 'instance:view', access_level: 'admin' }]]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);

    const r1 = createMockReply();
    await requirePermission('instance:view')({ user: { ...actor(), permissions: Object.freeze([]) } } as any, r1 as any);
    expect(r1.code).toHaveBeenCalledWith(403);

    const r2 = createMockReply();
    await requirePermission('instance:view')({ user: { ...actor(), permissions: Object.freeze(['*:view']) } } as any, r2 as any);
    expect(r2.code).not.toHaveBeenCalled();

    const r3 = createMockReply();
    await requireInstanceAccess('read-write')({ user: { ...actor(), permissions: Object.freeze([]), instanceScopes: Object.freeze({ 42: 'admin' }) }, params: { id: '42' } } as any, r3 as any);
    expect(r3.code).not.toHaveBeenCalled();

    const r4 = createMockReply();
    await requireInstanceAccess()({ user: { ...actor(), permissions: Object.freeze([]), instanceScopes: Object.freeze({}) }, params: { id: '42' } } as any, r4 as any);
    expect(r4.code).toHaveBeenCalledWith(403);
    expect(execute).not.toHaveBeenCalled();
  });
});

interface RefreshFixtureOptions { missing?: boolean; revoked?: boolean; expired?: boolean; sessionVersion?: number; actorSessionVersion?: number; failAt?: 'select' | 'insert' | 'commit'; additionalActiveToken?: boolean; commitAppliedBeforeError?: boolean; }
function refreshFixture(opts: RefreshFixtureOptions = {}) {
  const initialHash = createHash('sha256').update('raw-refresh-token').digest('hex');
  let committed = {
    user: { status: 'active', sessionVersion: opts.actorSessionVersion ?? 4 },
    tokens: [
      ...(opts.missing ? [] : [{ id: 31, hash: initialHash, revoked: opts.revoked ?? false, expiresAt: new Date(Date.now() + (opts.expired ? -60_000 : 60_000)), sessionVersion: opts.sessionVersion ?? 4 }]),
      ...(opts.additionalActiveToken ? [{ id: 30, hash: 'different-token-hash', revoked: false, expiresAt: new Date(Date.now() + 60_000), sessionVersion: 4 }] : []),
    ],
  };
  let tx = structuredClone(committed);
  const connection = {
    beginTransaction: vi.fn(async () => { tx = structuredClone(committed); }),
    execute: vi.fn(async (sql: string, v: any[] = []) => {
      if (opts.failAt === 'select' && sql.includes('FROM refresh_tokens')) throw new Error('select failed');
      if (sql.includes('FROM refresh_tokens')) {
        const f = tx.tokens.find(t => t.hash === v[0]);
        return [f ? [{ id: f.id, user_id: 7, revoked: f.revoked, expires_at: f.expiresAt, session_version: f.sessionVersion }] : []];
      }
      if (sql.includes('FROM users')) return [[{ ...ACTIVE_ROWS[0], status: tx.user.status, session_version: tx.user.sessionVersion }]];
      if (sql.startsWith('UPDATE refresh_tokens') && sql.includes('WHERE user_id')) { tx.tokens.forEach(t => { t.revoked = true; }); return [{ affectedRows: tx.tokens.length }]; }
      if (sql.startsWith('UPDATE refresh_tokens')) { const f = tx.tokens.find(t => t.id === v[0] && !t.revoked); if (f) f.revoked = true; return [{ affectedRows: f ? 1 : 0 }]; }
      if (sql.startsWith('INSERT INTO refresh_tokens')) {
        if (opts.failAt === 'insert') throw new Error('insert failed');
        tx.tokens.push({ id: 32, hash: v[0], revoked: false, expiresAt: v[3], sessionVersion: v[2] }); return [{ affectedRows: 1 }];
      }
      throw new Error(`unexpected SQL: ${sql}`);
    }),
    commit: vi.fn(async () => {
      if (opts.failAt === 'commit') { if (opts.commitAppliedBeforeError) committed = structuredClone(tx); throw new Error('commit failed'); }
      committed = structuredClone(tx);
    }),
    rollback: vi.fn(async () => { tx = structuredClone(committed); }), release: vi.fn(),
  };
  return { service: new ActorContextService(() => ({ getConnection: vi.fn().mockResolvedValue(connection) } as any)), connection, state: () => structuredClone(committed) };
}

describe('refresh failure-closed state machine', () => {
  it.each<[string, RefreshFixtureOptions]>([['missing', { missing: true }], ['expired', { expired: true }], ['database error', { failAt: 'select' }], ['stale session version', { actorSessionVersion: 5 }]])(
    'rejects %s without returning rotated token',
    async (name, opts) => {
      const f = refreshFixture(opts);
      await expect(f.service.rotateRefreshToken('raw-refresh-token')).rejects.toBeInstanceOf(name === 'database error' ? PlatformUnavailableError : ActorAuthenticationError);
      expect(f.connection.rollback).toHaveBeenCalledOnce(); expect(f.state().tokens).toHaveLength(opts.missing ? 0 : 1);
    },
  );

  it('handles replay revocation, single-use rotation, insert rollback, and commit failures', async () => {
    const f1 = refreshFixture({ revoked: true, additionalActiveToken: true });
    await expect(f1.service.rotateRefreshToken('raw-refresh-token')).rejects.toBeInstanceOf(ActorAuthenticationError);
    expect(f1.state().tokens).toHaveLength(2); expect(f1.state().tokens.every(t => t.revoked)).toBe(true); expect(f1.connection.commit).toHaveBeenCalledOnce();

    const f2 = refreshFixture();
    const first = await f2.service.rotateRefreshToken('raw-refresh-token');
    expect(first.refreshToken).toMatch(/^[a-f0-9]{96}$/);
    await expect(f2.service.rotateRefreshToken('raw-refresh-token')).rejects.toBeInstanceOf(ActorAuthenticationError);
    expect(f2.state().tokens).toHaveLength(2); expect(f2.state().tokens.every(t => t.revoked)).toBe(true);

    const f3 = refreshFixture({ failAt: 'insert' });
    await expect(f3.service.rotateRefreshToken('raw-refresh-token')).rejects.toBeInstanceOf(PlatformUnavailableError);
    expect(f3.connection.rollback).toHaveBeenCalledOnce(); expect(f3.state().tokens).toHaveLength(1); expect(f3.state().tokens[0].revoked).toBe(false);

    for (const applied of [false, true]) {
      const f4 = refreshFixture({ failAt: 'commit', commitAppliedBeforeError: applied });
      await expect(f4.service.rotateRefreshToken('raw-refresh-token')).rejects.toBeInstanceOf(PlatformUnavailableError);
      expect(f4.connection.release).toHaveBeenCalledOnce();
    }
  });
});

describe('actor session revocation', () => {
  afterEach(() => vi.restoreAllMocks());

  it('bumps session and revokes refresh tokens across status, password, and role mutations', async () => {
    const st1 = { status: 'active', sessionVersion: 4, refreshRevoked: false };
    const c1 = mockTxPool(vi.fn(async (sql: string, v: unknown[]) => {
      if (sql.startsWith('UPDATE users')) { st1.status = String(v[0]); st1.sessionVersion++; return [{ affectedRows: 1 }]; }
      if (sql.startsWith('UPDATE refresh_tokens')) { st1.refreshRevoked = true; return [{ affectedRows: 1 }]; }
      throw new Error(sql);
    }));
    expect((await authDatabaseService.updateUserById(7, { status: 'inactive' })).success).toBe(true);
    expect(st1).toEqual({ status: 'inactive', sessionVersion: 5, refreshRevoked: true }); expect(c1.commit).toHaveBeenCalledOnce();

    const st2 = { roleAssigned: false, sessionVersion: 4, refreshRevoked: false };
    const c2 = mockTxPool(vi.fn(async (sql: string) => {
      if (sql === 'SELECT id FROM users WHERE id = ? FOR UPDATE') return [[{ id: 7 }]];
      if (sql.startsWith('INSERT IGNORE INTO user_roles')) { st2.roleAssigned = true; return [{ affectedRows: 1 }]; }
      if (sql.startsWith('UPDATE users')) { st2.sessionVersion++; return [{ affectedRows: 1 }]; }
      if (sql.startsWith('UPDATE refresh_tokens')) { st2.refreshRevoked = true; return [{ affectedRows: 1 }]; }
      throw new Error(sql);
    }));
    expect((await new RbacService().assignRoleToUser(7, 2)).success).toBe(true);
    expect(st2).toEqual({ roleAssigned: true, sessionVersion: 5, refreshRevoked: true }); expect(c2.commit).toHaveBeenCalledOnce();

    const rawExec = vi.fn().mockResolvedValue([{ affectedRows: 1 }]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: rawExec } as any);
    expect((await new RbacService().assignRoleToUser(7, 2)).success).toBe(false); expect(rawExec).not.toHaveBeenCalled();

    for (const [label, run, mutationPrefix] of [
      ['password', () => authDatabaseService.changePassword(7, 'new-password-123'), null],
      ['revokeRole', () => new RbacService().revokeRoleFromUser(7, 2), 'DELETE FROM user_roles'],
      ['deleteRole', () => new RbacService().deleteRole(2), 'DELETE FROM roles'],
      ['renameRole', () => new RbacService().updateRole(2, { name: 'renamed' }), 'UPDATE roles'],
      ['assignPerm', () => new RbacService().assignPermissionToRole(2, 3), 'INSERT IGNORE INTO role_permissions'],
      ['revokePerm', () => new RbacService().revokePermissionFromRole(2, 3), 'DELETE FROM role_permissions'],
    ] as const) {
      const ops: string[] = [];
      mockTxPool(vi.fn(async (sql: string) => {
        if (sql.includes('SELECT is_system')) return [[{ is_system: false }]];
        if (sql.startsWith('SELECT id FROM permissions')) return [[{ id: 3 }]];
        if (sql.includes('SELECT DISTINCT user_id')) return [[{ user_id: 7 }, { user_id: 8 }]];
        if (mutationPrefix && sql.startsWith(mutationPrefix)) ops.push('mutate');
        if (sql.startsWith('UPDATE users')) ops.push('bump');
        if (sql.startsWith('UPDATE refresh_tokens')) ops.push('revoke');
        return [{ affectedRows: 1 }];
      }), { commit: vi.fn(async () => { ops.push('commit'); }) });
      expect((await run()).success).toBe(true);
      expect(ops).toEqual(label === 'password' ? ['bump', 'revoke', 'commit'] : ['mutate', 'bump', 'revoke', 'commit']);
    }

    let committedPerm = false, txPerm = false;
    const cFail = mockTxPool(vi.fn(async (sql: string) => {
      if (sql.startsWith('SELECT id FROM permissions')) return [[{ id: 3 }]];
      if (sql.includes('SELECT DISTINCT user_id')) return [[{ user_id: 7 }]];
      if (sql.startsWith('INSERT IGNORE INTO role_permissions')) { txPerm = true; return [{ affectedRows: 1 }]; }
      if (sql.startsWith('UPDATE users')) throw new Error('bump failed');
      throw new Error(sql);
    }), { beginTransaction: vi.fn(async () => { txPerm = committedPerm; }), commit: vi.fn(async () => { committedPerm = txPerm; }), rollback: vi.fn(async () => { txPerm = committedPerm; }) });
    expect((await new RbacService().assignPermissionToRole(2, 3)).success).toBe(false);
    expect(committedPerm).toBe(false); expect(cFail.rollback).toHaveBeenCalledOnce();
  });
});

describe('websocket actor boundary', () => {
  const adapters: DirectAdapter[] = [], sockets: WebSocket[] = [];
  let nextPort = 29120;

  beforeEach(() => {
    process.env.JWT_SECRET_KEY = 'test-ws-secret';
    vi.clearAllMocks();
    vi.spyOn(agentRunService, 'findByIdempotencyKey').mockResolvedValue(null);
    vi.mocked(chatDatabaseService.addMessage).mockResolvedValue(undefined);
    vi.mocked(chatDatabaseService.createSession).mockResolvedValue({ session_id: 'server-generated-session' } as any);
    vi.mocked(chatDatabaseService.authorizeSession).mockResolvedValue({ session_id: 'authorized-session' } as any);
    vi.mocked(chatDatabaseService.getMessages).mockResolvedValue([]);
  });
  afterEach(async () => {
    for (const s of sockets.splice(0)) if (s.readyState === WebSocket.OPEN) s.close();
    for (const a of adapters.splice(0)) await a.dispose();
    vi.restoreAllMocks();
  });

  async function startWs(contexts: any, heartbeatIntervalMs = 30_000, autoAuth = true) {
    const adapter = new DirectAdapter({ tools: new ToolRegistry(), llmProvider: {} as any, actorContextService: contexts, heartbeatIntervalMs });
    adapters.push(adapter);
    const port = nextPort++; process.env.AGENT_WS_PORT = String(port);
    await adapter.start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}`); sockets.push(ws);
    await new Promise<void>((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    if (autoAuth) { ws.send(JSON.stringify({ type: 'auth', token: 'ws-access-token' })); expect(await waitForWsMessage(ws)).toEqual({ type: 'auth_ok', capabilities: ['parts-stream-v1'] }); }
    return { adapter, ws };
  }
  const simpleCtx = (a: ActorContext) => ({ authenticateAccessToken: vi.fn().mockResolvedValue(a), revalidateActor: vi.fn().mockResolvedValue(a) });

  it('authenticates via ActorContextService, ignores client userId, and denies unauthorized append/watch', async () => {
    const a1 = actor('ws-auth'), ctx1 = simpleCtx(a1);
    const { adapter: ad1, ws: ws1 } = await startWs(ctx1);
    const chat1 = vi.spyOn(ad1, 'chat').mockImplementation(async (_k, _m, onEvent) => { onEvent({ type: 'complete', finalContent: 'ok' }); return { finalContent: 'ok' } as any; });
    ws1.send(JSON.stringify({ type: 'chat.send', sessionKey: 'actor-session', message: 'hello', userId: 999 }));
    await vi.waitFor(() => expect(chat1).toHaveBeenCalled());
    expect(ctx1.authenticateAccessToken).toHaveBeenCalledWith('ws-access-token', 'test-ws-secret', expect.any(String));
    expect(chat1.mock.calls[0][3]).toBe(a1);

    const a2 = actor('ws-denied-append');
    vi.mocked(chatDatabaseService.addMessage).mockClear();
    vi.mocked(chatDatabaseService.authorizeSession).mockRejectedValueOnce(new Error('Chat session not found'));
    const { adapter: ad2, ws: ws2 } = await startWs(simpleCtx(a2));
    const chat2 = vi.spyOn(ad2, 'chat').mockResolvedValue({ finalContent: 'must not run' } as any);
    ws2.send(JSON.stringify({ type: 'chat.send', sessionKey: 'other-session', message: 'steal it', userId: 999 }));
    expect(await waitForWsMessage(ws2)).toMatchObject({ type: 'error' });
    expect(chatDatabaseService.authorizeSession).toHaveBeenCalledWith(a2, 'other-session', 'append');
    expect(chatDatabaseService.addMessage).not.toHaveBeenCalled(); expect(chat2).not.toHaveBeenCalled();
    expect((ad2 as any).sessionSubscribers.has('other-session')).toBe(false);

    const a3 = actor('ws-denied-watch');
    vi.mocked(chatDatabaseService.authorizeSession).mockRejectedValueOnce(new Error('Chat session not found'));
    const { adapter: ad3, ws: ws3 } = await startWs(simpleCtx(a3));
    ws3.send(JSON.stringify({ type: 'chat.watch', sessionKey: 'other-session', userId: 999 }));
    expect(await waitForWsMessage(ws3)).toMatchObject({ type: 'error' });
    expect(chatDatabaseService.authorizeSession).toHaveBeenCalledWith(a3, 'other-session', 'watch');
    expect((ad3 as any).sessionSubscribers.has('other-session')).toBe(false);
  });

  it('creates server session keys before use and replays durable runs without re-executing', async () => {
    const a1 = actor('ws-new-session');
    vi.spyOn(agentRunService, 'claim').mockResolvedValue({ created: true, run: { id: 'server-run', actorId: a1.userId, sessionId: 'server-generated-session', messageId: 'message-new-session', idempotencyKey: 'idempotency-new-session', state: 'running' } });
    vi.spyOn(agentRunService, 'finish').mockResolvedValue(true);
    const { adapter: ad1, ws: ws1 } = await startWs(simpleCtx(a1));
    const chat1 = vi.spyOn(ad1, 'chat').mockImplementation(async (_k, _m, onEvent) => { onEvent({ type: 'complete', finalContent: 'ok' }); return { finalContent: 'ok' } as any; });
    const announcements = waitForWsMessages(ws1, 2);
    ws1.send(JSON.stringify({ type: 'chat.send', protocolVersion: 2, message: 'hello', messageId: 'message-new-session', idempotencyKey: 'idempotency-new-session', sessionKey: '', userId: 999 }));
    expect(await announcements).toEqual([{ type: 'session.created', sessionKey: 'server-generated-session', messageId: 'message-new-session' }, { type: 'run.started', runId: 'server-run', sessionKey: 'server-generated-session', messageId: 'message-new-session' }]);
    await vi.waitFor(() => expect(chat1).toHaveBeenCalled());
    expect(chatDatabaseService.createSession).toHaveBeenCalledWith(a1, { title: 'hello' });
    expect(chatDatabaseService.addMessage).toHaveBeenCalledWith(a1, 'server-generated-session', expect.objectContaining({ role: 'user', content: 'hello' }));
    expect(chat1.mock.calls[0][0]).toBe('server-generated-session'); expect(chat1.mock.calls[0][3]).toBe(a1);

    vi.mocked(chatDatabaseService.createSession).mockClear();
    const a2 = actor('ws-replay');
    vi.mocked(agentRunService.findByIdempotencyKey).mockResolvedValueOnce({ id: 'existing-run', actorId: a2.userId, sessionId: 'original-session', messageId: 'original-message', idempotencyKey: 'original-idempotency-key', state: 'running' });
    const { adapter: ad2, ws: ws2 } = await startWs(simpleCtx(a2));
    const chat2 = vi.spyOn(ad2, 'chat'), warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    ws2.send(JSON.stringify({ type: 'chat.send', protocolVersion: 2, message: 'replay me', messageId: 'original-message', idempotencyKey: 'original-idempotency-key' }));
    expect(await waitForWsMessage(ws2)).toMatchObject({ type: 'run.snapshot', messageId: 'original-message', sessionKey: 'original-session', run: { id: 'existing-run', state: 'running' } });
    expect(chatDatabaseService.authorizeSession).toHaveBeenCalledWith(a2, 'original-session', 'append');
    expect(chatDatabaseService.createSession).not.toHaveBeenCalled(); expect(chat2).not.toHaveBeenCalled();
    ws2.close();
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith('[DirectAdapter] WebSocket closed', expect.stringContaining('"messageId":"original-message"')));
    expect(warning).toHaveBeenCalledWith('[DirectAdapter] WebSocket closed', expect.stringContaining(`"userId":${a2.userId}`));
  });

  it('revalidates periodically, rejects forged/concurrent auth, and discards late revalidation after close', async () => {
    const a1 = actor('ws-auth'), ctx1 = { authenticateAccessToken: vi.fn().mockResolvedValue(a1), revalidateActor: vi.fn().mockRejectedValue(new ActorAuthenticationError()) };
    const { ws: ws1 } = await startWs(ctx1, 20);
    expect(await waitForWsClose(ws1)).toBe(4001);
    expect(ctx1.revalidateActor).toHaveBeenCalledWith(a1, expect.any(String));

    const firstActor = actor('first-auth'), ctx2 = { authenticateAccessToken: vi.fn().mockResolvedValueOnce(firstActor).mockResolvedValueOnce(Object.freeze({ ...actor('forged-auth'), userId: 999 })), revalidateActor: vi.fn().mockResolvedValue(firstActor) };
    const { ws: ws2 } = await startWs(ctx2);
    const close2 = waitForWsClose(ws2);
    ws2.send(JSON.stringify({ type: 'auth', token: 'forged-second-token' }));
    expect(await close2).toBe(4001); expect(ctx2.authenticateAccessToken).toHaveBeenCalledOnce();

    const authD = createDeferred<ActorContext>(), ctx3 = { authenticateAccessToken: vi.fn().mockReturnValue(authD.promise), revalidateActor: vi.fn() };
    const { adapter: ad3, ws: ws3 } = await startWs(ctx3, 30_000, false);
    const srvSock3 = [...(ad3 as any).wsServer.clients][0] as WebSocket & Record<string, unknown>;
    const close3 = waitForWsClose(ws3);
    ws3.send(JSON.stringify({ type: 'auth', token: 'slow-first-token' }));
    ws3.send(JSON.stringify({ type: 'auth', token: 'concurrent-token' }));
    expect(await close3).toBe(4001);
    authD.resolve(actor('late-auth')); await new Promise(r => setTimeout(r, 10));
    expect(ctx3.authenticateAccessToken).toHaveBeenCalledOnce(); expect(srvSock3._actorContext).toBeUndefined();

    const a4 = actor('ws-current'), revalD = createDeferred<ActorContext>(), ctx4 = { authenticateAccessToken: vi.fn().mockResolvedValue(a4), revalidateActor: vi.fn().mockReturnValue(revalD.promise) };
    const { adapter: ad4, ws: ws4 } = await startWs(ctx4, 10);
    const srvSock4 = [...(ad4 as any).wsServer.clients][0] as WebSocket & Record<string, unknown>;
    await vi.waitFor(() => expect(ctx4.revalidateActor).toHaveBeenCalledOnce());
    await new Promise(r => setTimeout(r, 35)); expect(ctx4.revalidateActor).toHaveBeenCalledOnce();
    const srvClose = new Promise<void>(r => srvSock4.once('close', r));
    ws4.close(); await srvClose;
    revalD.resolve(Object.freeze({ ...a4, username: 'late-result' })); await new Promise(r => setTimeout(r, 10));
    expect(srvSock4._actorContext).toBeUndefined();
  });
});
