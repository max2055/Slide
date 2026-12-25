import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import type { ActorContext } from '../auth/actor-context.js';
import { InstanceHostService, MysqlInstanceHostStore, type InstanceHostMapping, type InstanceHostStore } from './instance-host-service.js';
import { createTestActor } from '../../tests/helpers/index.js';

const actor = (opts: { permissions?: string[]; scopes?: Record<number, 'read-only' | 'read-write' | 'admin'> } = {}): ActorContext => Object.freeze(createTestActor({
  userId: 7, username: 'operator', roles: Object.freeze(['dba']), sessionVersion: 1, requestId: 'instance-host-test',
  permissions: Object.freeze(opts.permissions ?? ['instance:manage', 'instance:view', 'servers:manage', 'servers:view']),
  instanceScopes: Object.freeze(opts.scopes ?? { 10: 'admin', 11: 'read-only' }),
}));

class MemoryStore implements InstanceHostStore {
  instances = new Set([10, 11]); servers = new Set([20, 21, 22]); mappings = new Map<number, InstanceHostMapping[]>();
  async instanceExists(id: number) { return this.instances.has(id); }
  async serversExist(ids: number[]) { return ids.filter(id => this.servers.has(id)); }
  async replaceInstanceHosts(id: number, m: InstanceHostMapping[]) { this.mappings.set(id, m.map(x => ({ ...x }))); return this.listInstanceHosts(id); }
  async expireInstanceHost(id: number, sid: number) {
    const cur = this.mappings.get(id) ?? [], next = cur.filter(x => x.serverId !== sid);
    this.mappings.set(id, next); return next.length !== cur.length;
  }
  async listInstanceHosts(id: number) {
    return (this.mappings.get(id) ?? []).map(m => ({ ...m, host: `host-${m.serverId}`, port: 22, label: null, osType: 'RHEL 8', status: 'online', collectionEnabled: true, validFrom: new Date('2026-08-09T00:00:00Z') }));
  }
  async listServerInstances(sid: number) {
    return [...this.mappings.entries()].flatMap(([instanceId, ms]) => ms.filter(m => m.serverId === sid).map(m => ({ ...m, instanceId, name: `db-${instanceId}`, dbType: 'mysql', environment: 'production', status: 'active', healthStatus: 'healthy', validFrom: new Date('2026-08-09T00:00:00Z') })));
  }
  async countActiveForServer(sid: number) { return (await this.listServerInstances(sid)).length; }
}

const mkTxStore = (execute: (sql: string, values?: unknown[]) => Promise<any>) => {
  let committed = false, rolledBack = false, released = false;
  const conn = { beginTransaction: async () => {}, execute, commit: async () => { committed = true; }, rollback: async () => { rolledBack = true; }, release: () => { released = true; } };
  return { store: new MysqlInstanceHostStore(() => ({ getConnection: async () => conn } as any)), state: () => ({ committed, rolledBack, released }) };
};

describe('InstanceHostService', () => {
  it('replaces, validates, enforces permissions/scopes/delegation boundaries, and blocks deletion', async () => {
    const store = new MemoryStore(), svc = new InstanceHostService(store);
    await svc.replaceHosts(actor(), 10, [{ serverId: 20, role: 'primary', notes: 'writer' }, { serverId: 21, role: 'replica' }]);
    await expect(svc.listHosts(actor(), 10)).resolves.toMatchObject([{ serverId: 20, role: 'primary', host: 'host-20' }, { serverId: 21, role: 'replica', host: 'host-21' }]);

    await expect(svc.replaceHosts(actor(), 10, [{ serverId: 20, role: 'primary' }, { serverId: 20, role: 'replica' }])).rejects.toThrow('INSTANCE_HOST_DUPLICATE');
    await expect(svc.replaceHosts(actor(), 10, [{ serverId: 99, role: 'primary' }])).rejects.toThrow('SERVER_NOT_FOUND');
    await expect(svc.replaceHosts(actor(), 10, [{ serverId: 20, role: 'writer' as any }])).rejects.toThrow('INSTANCE_HOST_ROLE_INVALID');
    await expect(svc.replaceHosts(actor(), 10, Array.from({ length: 33 }, (_, i) => ({ serverId: i + 100, role: 'unknown' as const })))).rejects.toThrow('INSTANCE_HOST_LIMIT');

    await expect(svc.listHosts(actor({ permissions: ['instance:view'], scopes: { 10: 'read-only' } }), 10)).rejects.toThrow('RESOURCE_FORBIDDEN');
    await expect(svc.replaceHosts(actor({ permissions: ['instance:view', 'servers:view'], scopes: { 10: 'read-only' } }), 10, [])).rejects.toThrow('RESOURCE_FORBIDDEN');
    await expect(svc.replaceHosts(actor({ permissions: ['instance:manage', 'servers:manage'], scopes: { 10: 'admin' } }), 10, [{ serverId: 20, role: 'primary' }])).resolves.toMatchObject([{ serverId: 20, role: 'primary', host: 'host-20' }]);

    await expect(svc.assertServerDeletable(20)).rejects.toThrow('SERVER_HAS_INSTANCE_RELATIONS');
    await expect(svc.unlinkHost(actor(), 10, 20)).resolves.toBe(true);
    await expect(svc.assertServerDeletable(20)).resolves.toBeUndefined();

    const mgr = actor({ scopes: { 10: 'admin', 11: 'admin' } });
    await svc.replaceHosts(mgr, 10, [{ serverId: 20, role: 'primary' }]);
    await svc.replaceHosts(mgr, 11, [{ serverId: 20, role: 'replica' }]);
    await expect(svc.listInstances(actor({ permissions: ['instance:view', 'servers:view'], scopes: { 10: 'read-only' } }), 20)).resolves.toEqual([expect.objectContaining({ instanceId: 10 })]);

    await svc.replaceHosts(actor(), 10, [{ serverId: 21, role: 'replica' }]);
    const bounded = { ...actor(), resourceBoundary: { instanceIds: [10], serverIds: [20], networkDeviceIds: [] } };
    await expect(svc.replaceHosts(bounded, 10, [{ serverId: 21, role: 'primary' }])).rejects.toThrow('RESOURCE_FORBIDDEN');
    await expect(svc.unlinkHost(bounded, 10, 21)).rejects.toThrow('RESOURCE_FORBIDDEN');
    await expect(store.listInstanceHosts(10)).resolves.toMatchObject([{ serverId: 21, role: 'replica' }]);
  });
});

describe('MysqlInstanceHostStore current relation integrity', () => {
  it('handles scoped replacement, half-open windows, unended counts, and expire/delete boundaries', async () => {
    const now = new Date('2026-08-10T00:00:00.500Z');
    const writes: Array<{ sql: string; values: unknown[] }> = [];
    const { store: s1 } = mkTxStore(async (sql, values = []) => {
      if (/^(UPDATE|DELETE FROM|INSERT INTO) resource_relations/.test(sql)) { writes.push({ sql, values }); return [{ affectedRows: 1 }]; }
      if (sql.includes('FROM database_instances')) return [[{ id: 10 }]];
      if (sql.includes('FROM servers')) return [[{ id: 20 }]];
      if (sql.includes('JOIN servers s')) return [[{ server_id: 20, metadata: { role: 'replica' }, valid_from: now }, { server_id: 21, metadata: { role: 'primary' }, valid_from: now }]];
      return [[{ id: 1, server_id: 20, metadata: { role: 'primary' }, valid_from: new Date('2026-08-09') }, { id: 2, server_id: 21, metadata: { role: 'primary' }, valid_from: new Date('2026-08-09') }, { id: 3, server_id: 22, metadata: { role: 'replica' }, valid_from: new Date('2026-08-11') }]];
    });
    expect(await s1.replaceInstanceHosts(10, [{ serverId: 20, role: 'replica' }], now, new Set([20]))).toMatchObject([{ serverId: 20, role: 'replica' }]);
    expect(writes).toHaveLength(2);
    expect(writes[0]).toMatchObject({ sql: expect.stringContaining('UPDATE'), values: [now, 1] });
    expect(writes[1]).toMatchObject({ sql: expect.stringContaining('INSERT'), values: [10, 20, expect.any(String), now] });

    const calls: string[] = [];
    const s2 = new MysqlInstanceHostStore(() => ({ execute: async (sql: string) => { calls.push(sql); return sql.includes('COUNT') ? [[{ count: 1 }]] : [[]]; } } as any));
    await s2.listInstanceHosts(10); await s2.listServerInstances(20);
    for (const sql of calls) { expect(sql).toContain('valid_from <= NOW(6)'); expect(sql).toMatch(/valid_until IS NULL OR .*valid_until > NOW\(6\)/); }
    expect(await s2.countActiveForServer(20)).toBe(1);
    expect(calls.at(-1)).toMatch(/valid_until IS NULL OR valid_until > NOW\(6\)/); expect(calls.at(-1)).not.toContain('valid_from <=');

    const updates: unknown[][] = [], deletes: unknown[][] = [];
    const { store: s3, state: st3 } = mkTxStore(async (sql, values = []) => {
      if (sql.startsWith('UPDATE resource_relations')) { updates.push(values); return [{ affectedRows: 1 }]; }
      if (sql.startsWith('DELETE FROM resource_relations')) { deletes.push(values); return [{ affectedRows: 1 }]; }
      if (sql.includes('FROM database_instances')) return [[{ id: 10 }]];
      if (sql.includes('FROM resource_relations')) return [[{ id: 1, valid_from: new Date('2026-08-10T00:00:00.000Z') }, { id: 2, valid_from: now }, { id: 3, valid_from: new Date('2026-08-10T00:00:01.000Z') }]];
      return [{ affectedRows: 1 }];
    });
    expect(await s3.expireInstanceHost(10, 20, now)).toBe(true);
    expect(updates).toEqual([[now, 1]]); expect(deletes).toEqual([[2], [3]]); expect(st3()).toMatchObject({ committed: true, released: true });
  });

  it('locks desired servers, converges duplicates, deletes equal-now rows, and reads enriched mappings before commit', async () => {
    const lockCalls: string[] = [];
    const { store: sLock, state: stLock } = mkTxStore(async (sql) => {
      lockCalls.push(sql);
      if (sql.includes('FROM database_instances')) return [[{ id: 10 }]];
      if (sql.includes('FROM servers')) return [[{ id: 20 }]];
      return sql.includes('FROM resource_relations') ? [[]] : [{ affectedRows: 1 }];
    });
    await expect(sLock.replaceInstanceHosts(10, [{ serverId: 20, role: 'primary' }, { serverId: 21, role: 'replica' }], new Date('2026-08-10T00:00:00Z'))).rejects.toThrow('SERVER_NOT_FOUND');
    expect(lockCalls.some(s => s.includes('FROM servers') && s.includes('FOR UPDATE'))).toBe(true);
    expect(lockCalls.some(s => s.includes('INSERT INTO resource_relations'))).toBe(false);
    expect(stLock().rolledBack).toBe(true);

    const upd: unknown[][] = [], del: unknown[][] = [], t0 = new Date('2026-08-10T00:00:00Z');
    const { store: sConv } = mkTxStore(async (sql, v = []) => {
      if (sql.startsWith('UPDATE resource_relations')) { upd.push(v); return [{ affectedRows: 1 }]; }
      if (sql.startsWith('DELETE FROM resource_relations')) { del.push(v); return [{ affectedRows: 1 }]; }
      if (sql.includes('FROM database_instances')) return [[{ id: 10 }]];
      if (sql.includes('FROM servers')) return [[{ id: 20 }]];
      if (sql.includes('JOIN servers s')) return [[]];
      if (sql.includes('FROM resource_relations')) return [[{ id: 1, server_id: 20, metadata: { role: 'primary', notes: null }, valid_from: new Date('2026-08-01T00:00:00Z') }, { id: 2, server_id: 20, metadata: { role: 'primary', notes: null }, valid_from: new Date('2026-08-02T00:00:00Z') }, { id: 3, server_id: 21, metadata: { role: 'replica', notes: null }, valid_from: new Date('2026-08-20T00:00:00Z') }]];
      return [{ affectedRows: 1 }];
    });
    await sConv.replaceInstanceHosts(10, [{ serverId: 20, role: 'primary' }], t0);
    expect(upd).toEqual([[t0, 2]]); expect(del).toEqual([[3]]);

    const eqNow = new Date('2026-08-10T00:00:00.500Z'), eqWrites: Array<{ sql: string; values: unknown[] }> = [];
    const { store: sEq } = mkTxStore(async (sql, values = []) => {
      if (sql.startsWith('DELETE FROM resource_relations') || sql.includes('INSERT INTO resource_relations')) { eqWrites.push({ sql, values }); return [{ affectedRows: 1 }]; }
      if (sql.includes('FROM database_instances')) return [[{ id: 10 }]];
      if (sql.includes('FROM servers')) return [[{ id: 20 }]];
      if (sql.includes('JOIN servers s')) return [[]];
      if (sql.includes('FROM resource_relations')) return [[{ id: 7, server_id: 20, metadata: { role: 'replica', notes: null }, valid_from: eqNow }]];
      return [{ affectedRows: 1 }];
    });
    await sEq.replaceInstanceHosts(10, [{ serverId: 20, role: 'primary' }], eqNow);
    expect(eqWrites).toHaveLength(2);
    expect(eqWrites[0]).toMatchObject({ sql: expect.stringContaining('DELETE FROM resource_relations'), values: [7] });
    expect(eqWrites[1].sql).toContain('INSERT INTO resource_relations'); expect(eqWrites[1].values.at(-1)).toEqual(eqNow);

    const { store: sEnr, state: stEnr } = mkTxStore(async (sql) => {
      if (sql.includes('FROM database_instances')) return [[{ id: 10 }]];
      if (sql.includes('FROM servers')) return [[{ id: 20 }]];
      if (sql.includes('FROM resource_relations') && sql.includes('FOR UPDATE')) return [[]];
      if (sql.includes('JOIN servers s')) {
        expect(stEnr().committed).toBe(false);
        return [[{ server_id: 20, metadata: { role: 'primary', notes: null }, valid_from: t0, host: 'db-host.internal', port: 22, label: 'db-host', os_type: 'rhel8', status: 'online', collection_enabled: 1 }]];
      }
      return [{ affectedRows: 1 }];
    });
    await expect(sEnr.replaceInstanceHosts(10, [{ serverId: 20, role: 'primary' }], t0)).resolves.toMatchObject([{ serverId: 20, host: 'db-host.internal' }]);
    expect(stEnr().committed).toBe(true);
  });

  it('verifies schema migrations 061/063 and transactional server deletion locking', () => {
    const m61 = new URL('../../sql/migrations/061_instance_host_relation_time_precision.sql', import.meta.url);
    expect(existsSync(m61)).toBe(true);
    const sql61 = readFileSync(m61, 'utf8');
    expect(sql61).toMatch(/valid_from\s+DATETIME\(6\)\s+NOT NULL\s+DEFAULT CURRENT_TIMESTAMP\(6\)\s+COMMENT '有效来源'/i);
    expect(sql61).toMatch(/valid_until\s+DATETIME\(6\)\s+NULL\s+COMMENT '有效截止'/i);

    const m63 = new URL('../../sql/migrations/063_instance_host_relation_metadata_comment.sql', import.meta.url);
    expect(existsSync(m63)).toBe(true);
    expect(readFileSync(m63, 'utf8')).toMatch(/ALTER TABLE\s+resource_relations\s+MODIFY COLUMN metadata\s+JSON\s+NULL\s+COMMENT '关系元数据'\s+AFTER provenance\s*;/i);

    const source = readFileSync(new URL('../server-database-service.ts', import.meta.url), 'utf8');
    const resourceSource = readFileSync(new URL('./resource-service.ts', import.meta.url), 'utf8');
    const queryHelperSource = readFileSync(new URL('../db/query-helper.ts', import.meta.url), 'utf8');
    const method = source.slice(source.indexOf('async deleteServer'), source.indexOf('async testConnection'));
    const relationHelper = resourceSource.slice(resourceSource.indexOf('export async function hasActiveServerRelations'));
    expect(method).toContain('withTransaction('); expect(queryHelperSource).toContain('getConnection()'); expect(queryHelperSource).toContain('beginTransaction()');
    expect(method).toMatch(/SELECT id, host, port, credential_type, host_key_fingerprint FROM servers WHERE id = \? AND lifecycle_state <> 'deleted' FOR UPDATE/);
    expect(method).toContain('hasActiveServerRelations(connection, id)');
    expect(relationHelper).toMatch(/valid_until IS NULL OR \(valid_until > NOW\(6\) AND valid_until > valid_from\)/);
    expect(relationHelper).not.toContain('valid_from <=');
    expect(method).toContain("lifecycle_state = 'deleted'");
    expect(method.indexOf('FOR UPDATE')).toBeLessThan(method.indexOf('UPDATE servers'));
  });
});
