import { describe, expect, it } from 'vitest';
import { ActorContextService, type ActorContext } from '../auth/actor-context.js';
import { InvestigationAuthorization } from './authorization.js';
import { MysqlInvestigationStore, InvestigationStoreError, type InvestigationActor } from './store.js';
import { createTestActor } from '../../tests/helpers/index.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = (n: number) => new Date(Date.UTC(2026, 9, 17, 0, 0, n));
type Res = { type: 'instance' | 'server' | 'network_device'; id: number; role: 'primary' | 'related' };
const inv = (n: number, title: string, goal: string, owner_id: number, updated: number, resources: Res[], profile_id: 'ops' | 'system' = 'ops') => ({
  id: id(n), title, goal, profile_id, profile_version: 1, session_id: `s${n}`, owner_kind: 'user' as const, owner_id,
  scope_version: String.fromCharCode(96 + n).repeat(64), lifecycle: 'open' as const, problem_status: 'unconfirmed' as const,
  version: 1, active_request_id: null, created_at: at(1), updated_at: at(updated), resources,
});
const makeActor = (userId: number, permissions: string[], scopes: number[], boundary?: ActorContext['resourceBoundary']) =>
  createTestActor({ userId, username: `user-${userId}`, roles: ['reader'], permissions, instanceScopes: Object.fromEntries(scopes.map(s => [s, 'read-only' as const])), requestId: 'list-aggregation', ...(boundary ? { resourceBoundary: boundary } : {}) });
const userRow = (uid: number, p: string | null, inst: number | null) => ({ id: uid, username: `user-${uid}`, status: 'active', password_hash: 'not-a-service', session_version: 1, role_name: 'reader', permission_code: p, instance_id: inst, access_level: inst === null ? null : 'read-only' });

describe('investigation list authority aggregation', () => {
  const expired = new Date(Date.now() - 86_400_000);
  const investigations = [
    inv(3, 'alpha hidden', 'private', 200, 1000, [{ type: 'instance', id: 101, role: 'primary' }]),
    inv(10, 'beta server', 'capacity', 101, 900, [{ type: 'server', id: 7, role: 'primary' }]),
    inv(4, 'alpha missing instance', 'private', 101, 800, [{ type: 'instance', id: 999, role: 'primary' }]),
    inv(6, 'alpha system', 'platform', 101, 700, [], 'system'),
    inv(2, 'beta member', 'shared', 200, 600, [{ type: 'instance', id: 101, role: 'primary' }]),
    inv(8, 'beta expired', 'old', 200, 500, [{ type: 'instance', id: 101, role: 'primary' }]),
    inv(1, 'alpha one', 'owned', 101, 400, [{ type: 'instance', id: 101, role: 'related' }]),
    inv(9, 'beta outside scope', 'other instance', 101, 300, [{ type: 'instance', id: 102, role: 'primary' }]),
    inv(5, 'beta missing server', 'gone', 101, 200, [{ type: 'server', id: 5, role: 'primary' }]),
    inv(7, 'beta retired', 'unavailable', 101, 100, [{ type: 'instance', id: 50, role: 'primary' }]),
  ];
  const members = [{ investigation_id: id(2), user_id: 101, role: 'viewer', expires_at: null as Date | null }, { investigation_id: id(8), user_id: 101, role: 'viewer', expires_at: expired }, { investigation_id: id(1), user_id: 104, role: 'viewer', expires_at: null as Date | null }];
  const instances = [{ id: 101, lifecycle_state: 'available' }, { id: 102, lifecycle_state: 'available' }, { id: 50, lifecycle_state: 'retired' }];
  const servers = [{ id: 7, lifecycle_state: 'available' }, { id: 5, lifecycle_state: 'deleted' }];
  const snapshots = new Map([[id(6), { context: { subject: { kind: 'platform', component: 'api' } } }], [id(3), { context: { subject: { kind: 'platform', component: 'hidden' } } }]]);
  const perms = new Map([[101, ['chat:view', 'instance:view', 'servers:view', 'network_devices:view', 'config:view']], [102, ['chat:view', 'instance:view', 'servers:view', 'network_devices:view']], [104, ['instance:view']]]);
  const scopes = new Map([[101, [101, 50]], [102, [101, 50]], [104, [101, 50]]]);

  function database(failActor = false) {
    const sql: { sql: string; values: unknown[] }[] = [];
    const active = (e: Date | null) => !e || e.getTime() > Date.now();
    const execute = async (stmt: string, vals: unknown[] = []) => {
      sql.push({ sql: stmt, values: vals });
      if (stmt.includes('FROM users u')) {
        if (failActor) throw new Error('ACTOR_SQL_DOWN');
        const uid = Number(vals[0]), ps = perms.get(uid) ?? [], ss = scopes.get(uid) ?? [];
        return [ps.flatMap(p => (ss.length ? ss : [null]).map(i => userRow(uid, p, i)))];
      }
      if (stmt.includes('investigation_members')) {
        if (stmt.includes('investigation_id = ?') && stmt.includes('user_id = ?')) return [members.filter(m => m.investigation_id === vals[0] && m.user_id === vals[1] && active(m.expires_at)).map(m => ({ role: m.role }))];
        return [members.filter(m => m.user_id === vals[0] && active(m.expires_at)).map(m => ({ investigation_id: m.investigation_id, role: m.role }))];
      }
      if (stmt.includes('investigation_create_keys')) {
        const ids = stmt.includes('IN (') ? vals.map(String) : [String(vals[0])];
        const found = ids.filter(i => snapshots.has(i)).map(i => ({ investigation_id: i, command_snapshot: snapshots.get(i) }));
        return [stmt.includes('investigation_id, command_snapshot') ? found : found.slice(0, 1).map(f => ({ command_snapshot: f.command_snapshot }))];
      }
      if (stmt.includes('investigation_resources')) {
        const src = stmt.includes('WHERE i.lifecycle = ?') ? investigations.filter(i => i.lifecycle === vals[0]) : stmt.includes('investigation_id = ?') ? investigations.filter(i => i.id === vals[0]) : investigations;
        const rows = src.flatMap(i => i.resources.map(r => ({ investigation_id: i.id, resource_type: r.type, resource_id: r.id, role: r.role }))).sort((a, b) => a.investigation_id.localeCompare(b.investigation_id) || a.resource_type.localeCompare(b.resource_type) || a.resource_id - b.resource_id);
        return [stmt.includes('investigation_id = ?') ? rows.map(({ resource_type, resource_id, role }) => ({ resource_type, resource_id, role })) : rows];
      }
      if (stmt.includes('FROM investigations')) return [[...(stmt.includes('WHERE lifecycle = ?') ? investigations.filter(i => i.lifecycle === vals[0]) : investigations)].sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime() || b.id.localeCompare(a.id))];
      if (stmt.includes('database_instances')) { const ids = stmt.includes('IN (') ? vals.map(Number) : [Number(vals[0])]; return [instances.filter(i => ids.includes(i.id) && i.lifecycle_state === 'available').map(i => ({ id: i.id }))]; }
      if (stmt.includes('network_devices')) return [[]];
      if (stmt.includes('servers')) { const ids = stmt.includes('IN (') ? vals.map(Number) : [Number(vals[0])]; const avail = stmt.includes("lifecycle_state = 'available'"); return [servers.filter(s => ids.includes(s.id) && (!avail || s.lifecycle_state === 'available')).map(s => ({ id: s.id }))]; }
      throw new Error(`unexpected SQL: ${stmt}`);
    };
    return { sql, pool: { getConnection: async () => ({ execute, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} }) } };
  }

  const caller = makeActor(101, perms.get(101)!, scopes.get(101)!), principal: InvestigationActor = { kind: 'user', id: 101 };
  const listAs = async (a = caller, p = principal, opts: Record<string, unknown> = { limit: 50, offset: 0 }, fail = false) => {
    const db = database(fail);
    const page = await new MysqlInvestigationStore(() => db.pool as never, new InvestigationAuthorization(new ActorContextService()).forActor(a)).list(p, opts as any);
    return { ...db, page };
  };

  it('matches per-row authority oracle with single-pass reads, paginates/filters accurately, fails closed on DB errors, and supports legacy switch', async () => {
    const agg = await listAs(), oDb = database(), oracle = new InvestigationAuthorization(new ActorContextService()).forActor(caller), oConn = await oDb.pool.getConnection();
    const oracleIds: string[] = [];
    for (const i of [...investigations].sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime() || b.id.localeCompare(a.id))) {
      try { await oracle(oConn as never, principal, { id: i.id, sessionId: i.session_id, profileId: i.profile_id, profileVersion: i.profile_version, scopeVersion: i.scope_version, lifecycle: i.lifecycle, version: i.version, owner: { kind: i.owner_kind, id: i.owner_id }, resources: i.resources }, 'read'); oracleIds.push(i.id); }
      catch (e) { if (!(e instanceof InvestigationStoreError) || e.code !== 'INVESTIGATION_NOT_FOUND') throw e; }
    }
    const cnt = (f: string) => agg.sql.filter(e => e.sql.includes(f)).length;
    const snaps = agg.sql.filter(e => e.sql.includes('investigation_create_keys'));
    expect([oracleIds, agg.page.total, agg.page.items.map(i => i.id), agg.page.items.find(i => i.id === id(6))?.context, agg.page.items.some(i => i.id === id(3) || JSON.stringify(i).includes('hidden'))]).toEqual([[id(10), id(6), id(2), id(1)], 4, oracleIds, { subject: { kind: 'platform', component: 'api' } }, false]);
    expect([cnt('FROM users u'), cnt('investigation_members'), cnt('database_instances'), cnt('investigation_resources'), cnt('investigation_id = ?'), snaps.length, snaps[0].values]).toEqual([1, 1, 1, 1, 0, 1, oracleIds]);

    expect((await listAs(caller, principal, { limit: 2, offset: 0 })).page).toMatchObject({ total: 4, items: [expect.objectContaining({ id: id(10) }), expect.objectContaining({ id: id(6) })] });
    expect((await listAs(caller, principal, { limit: 2, offset: 2 })).page.items.map(i => i.id)).toEqual([id(2), id(1)]);
    expect((await listAs(caller, principal, { limit: 50, query: 'alpha' })).page.items.map(i => i.id)).toEqual([id(6), id(1)]);
    expect((await listAs(caller, principal, { limit: 50, resource: { type: 'instance', id: 101 } })).page.items.map(i => i.id)).toEqual([id(2), id(1)]);
    expect((await listAs(makeActor(101, perms.get(101)!, scopes.get(101)!, { instanceIds: [101], serverIds: [], networkDeviceIds: [] }))).page.items.map(i => i.id)).toEqual([id(6), id(2), id(1)]);
    expect((await listAs(makeActor(101, perms.get(101)!.filter(c => c !== 'config:view'), scopes.get(101)!))).page.items.map(i => i.id)).toEqual([id(10), id(2), id(1)]);
    const denied = (await listAs(makeActor(104, perms.get(104)!, scopes.get(104)!), { kind: 'user', id: 104 })).page;
    expect([denied, JSON.stringify(denied).includes(id(3))]).toEqual([{ items: [], total: 0 }, false]);

    await expect(listAs(caller, principal, { limit: 20 }, true)).rejects.toMatchObject({ statusCode: 503, code: 'INVESTIGATION_QUEUE_UNAVAILABLE' });

    const prev = process.env.INVESTIGATION_LIST_AGGREGATION; process.env.INVESTIGATION_LIST_AGGREGATION = '0';
    try {
      const leg = await listAs();
      expect([leg.page.total, leg.page.items.map(i => i.id), leg.sql.filter(e => e.sql.includes('FROM users u')).length, leg.sql.some(e => e.sql.includes('investigation_id = ?'))]).toEqual([4, oracleIds, investigations.length, true]);
    } finally { if (prev === undefined) delete process.env.INVESTIGATION_LIST_AGGREGATION; else process.env.INVESTIGATION_LIST_AGGREGATION = prev; }
  });
});
