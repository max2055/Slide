import { describe, expect, it } from 'vitest';
import { MysqlResourceRelationStore, ResourceService, canManageResource, canReadResource, hasActiveServerRelations } from './resource-service.js';
import { CapabilityService } from './capability-service.js';
import type { ActorContext } from '../auth/actor-context.js';

const actor = (scopes: Record<number, 'read-only' | 'read-write' | 'admin'>, permissions = ['instance:manage']): ActorContext => ({
  userId: 1, username: 'test', roles: [], permissions, sessionVersion: 1, instanceScopes: scopes, requestId: 'test',
});
const rel = (source: any, target: any, relationType: any, extra: Record<string, unknown> = {}) => ({
  source, target, relationType, provenance: 'manual', validFrom: new Date('2026-08-10T00:00:00Z'), ...extra,
});
const makeService = (overrides: Record<string, unknown> = {}) =>
  new ResourceService({ exists: async () => true, insertRelation: async () => {}, listRelations: async () => [], ...overrides } as any);

describe('Resource relations', () => {
  it('supports network-device topology with dedicated permissions and rejects direct device-to-instance edges', async () => {
    const saved: unknown[] = [];
    const service = makeService({ insertRelation: async (r: unknown) => { saved.push(r); } });
    const manager = actor({}, ['servers:manage', 'network_devices:manage', 'instance:manage']);
    await service.createRelation(manager, rel({ type: 'server', id: 2 }, { type: 'network_device', id: 9 }, 'connected_to'));
    await service.createRelation(manager, rel({ type: 'network_device', id: 9 }, { type: 'server', id: 2 }, 'serves'));
    expect(saved).toHaveLength(2);

    await expect(service.createRelation(manager, rel({ type: 'network_device', id: 9 }, { type: 'instance', id: 11 }, 'serves'))).rejects.toThrow('RESOURCE_RELATION_TOPOLOGY_INVALID');
    await expect(service.createRelation(manager, rel({ type: 'instance', id: 11 }, { type: 'network_device', id: 9 }, 'connected_to'))).rejects.toThrow('RESOURCE_RELATION_TOPOLOGY_INVALID');
  });

  it('does not treat instance-wide permissions as server permissions and requires server manage for runs_on', async () => {
    const instanceAdmin = actor({ 1: 'admin' }, ['instance:*']);
    expect(canReadResource(instanceAdmin, { type: 'server', id: 20 })).toBe(false);
    expect(canManageResource(instanceAdmin, { type: 'server', id: 20 })).toBe(false);
    expect(canReadResource(actor({}, ['servers:*']), { type: 'server', id: 20 })).toBe(true);
    expect(canManageResource(actor({}, ['servers:*']), { type: 'server', id: 20 })).toBe(true);
    await expect(makeService().createRelation(instanceAdmin, rel({ type: 'instance', id: 1 }, { type: 'server', id: 20 }, 'runs_on'))).rejects.toThrow('RESOURCE_FORBIDDEN');
  });

  it('filters unreadable endpoints and enforces scope on relation creation', async () => {
    const hiddenServer = rel({ type: 'instance', id: 1 }, { type: 'server', id: 20 }, 'runs_on', { validFrom: new Date(0), validUntil: null });
    const visibleInstance = rel({ type: 'instance', id: 1 }, { type: 'instance', id: 2 }, 'replicates_to', { validFrom: new Date(0), validUntil: null });
    const saved: unknown[] = [];
    const service = makeService({ insertRelation: async (r: unknown) => { saved.push(r); }, listRelations: async () => [hiddenServer, visibleInstance] });

    await expect(service.currentRelations(actor({ 1: 'read-only', 2: 'read-only' }, ['instance:view']), { type: 'instance', id: 1 }, new Date(1))).resolves.toEqual([visibleInstance]);
    await service.createRelation(actor({ 1: 'admin', 2: 'read-write' }), rel({ type: 'instance', id: 1 }, { type: 'instance', id: 2 }, 'replicates_to', { validFrom: new Date('2026-07-18T00:00:00Z') }));
    expect(saved).toHaveLength(1);
    await expect(service.createRelation(actor({ 1: 'admin' }), rel({ type: 'instance', id: 1 }, { type: 'instance', id: 2 }, 'replicates_to', { validFrom: new Date() }))).rejects.toThrow('RESOURCE_FORBIDDEN');
  });

  it('rejects self/invalid/bad-topology relations and hides expired or future relations', async () => {
    const expiredSvc = makeService({ listRelations: async () => [rel({ type: 'instance', id: 1 }, { type: 'instance', id: 2 }, 'runs_on', { provenance: 'collector', validFrom: new Date(0), validUntil: new Date(1) })] });
    await expect(expiredSvc.createRelation(actor({ 1: 'admin' }), rel({ type: 'instance', id: 1 }, { type: 'instance', id: 1 }, 'depends_on', { validFrom: new Date() }))).rejects.toThrow('RESOURCE_RELATION_SELF');
    await expect(expiredSvc.createRelation(actor({ 1: 'admin', 2: 'read-write' }), rel({ type: 'instance', id: 1 }, { type: 'instance', id: 2 }, 'depends_on', { validFrom: new Date('invalid') }))).rejects.toThrow('RESOURCE_RELATION_WINDOW_INVALID');
    await expect(expiredSvc.currentRelations(actor({ 1: 'read-only', 2: 'read-only' }), { type: 'instance', id: 1 }, new Date(2))).resolves.toEqual([]);

    const futureSvc = makeService({ listRelations: async () => [rel({ type: 'instance', id: 1 }, { type: 'server', id: 2 }, 'runs_on', { validFrom: new Date(20), validUntil: null })] });
    const manager = actor({ 1: 'admin', 2: 'admin' }, ['instance:manage', 'servers:manage']);
    await expect(futureSvc.createRelation(manager, rel({ type: 'instance', id: 1 }, { type: 'instance', id: 2 }, 'runs_on', { validFrom: new Date(1) }))).rejects.toThrow('RESOURCE_RELATION_TOPOLOGY_INVALID');
    await expect(futureSvc.createRelation(manager, rel({ type: 'server', id: 2 }, { type: 'instance', id: 1 }, 'hosts', { validFrom: new Date(1) }))).rejects.toThrow('RESOURCE_RELATION_TOPOLOGY_INVALID');
    await expect(futureSvc.currentRelations(actor({ 1: 'read-only' }, ['servers:view']), { type: 'instance', id: 1 }, new Date(10))).resolves.toEqual([]);
  });
});

describe('MysqlResourceRelationStore', () => {
  it('locks both endpoints and rejects an overlapping canonical relation in one transaction', async () => {
    const calls: string[] = [];
    let rolledBack = false;
    const connection = {
      beginTransaction: async () => { calls.push('BEGIN'); },
      execute: async (sql: string) => { calls.push(sql); return [sql.includes('FROM resource_relations') ? [{ id: 9 }] : [{ id: 1 }]]; },
      commit: async () => { calls.push('COMMIT'); },
      rollback: async () => { rolledBack = true; },
      release: () => {},
    };
    const store = new MysqlResourceRelationStore(() => ({ execute: connection.execute, getConnection: async () => connection } as any));

    await expect(store.insertRelation(rel({ type: 'instance', id: 1 }, { type: 'server', id: 20 }, 'runs_on', { validUntil: new Date('2026-08-11T00:00:00Z') }))).rejects.toThrow('RESOURCE_RELATION_OVERLAP');
    expect(calls[0]).toBe('BEGIN');
    expect(calls.some((sql) => sql.includes('database_instances') && sql.includes('FOR UPDATE'))).toBe(true);
    expect(calls.some((sql) => sql.includes('servers') && sql.includes('FOR UPDATE'))).toBe(true);
    expect(calls.find((sql) => sql.includes('FROM resource_relations'))).toContain('valid_until > ?');
    expect(rolledBack).toBe(true);
    expect(calls.some((sql) => sql.includes('INSERT INTO resource_relations'))).toBe(false);
  });

  it('filters soft-deleted assets in existsOn, describe, and checks all active server relations (#1188)', async () => {
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const store = new MysqlResourceRelationStore(() => ({
      execute: async (sql: string, values?: unknown[]) => { queries.push({ sql, values }); return [[]]; },
      getConnection: async () => { throw new Error('unused'); },
    } as any));

    for (const ref of [{ type: 'instance' as const, id: 1 }, { type: 'server' as const, id: 2 }, { type: 'network_device' as const, id: 3 }]) {
      expect(await store.exists(ref)).toBe(false);
      expect(await store.describe(ref)).toBeNull();
    }
    expect(queries.filter((q) => q.sql.includes("lifecycle_state = 'available'"))).toHaveLength(3);
    expect(queries.filter((q) => q.sql.includes("lifecycle_state <> 'deleted'"))).toHaveLength(3);

    let relSql = '';
    let relValues: unknown[] | undefined;
    expect(await hasActiveServerRelations({ execute: async (sql: string, values?: unknown[]) => { relSql = sql; relValues = values; return [[{ id: 99 }]]; } }, 42)).toBe(true);
    expect(relSql).toContain("source_type = 'server'");
    expect(relSql).toContain("target_type = 'server'");
    expect(relSql).toContain('valid_until > valid_from');
    expect(relSql).not.toContain("relation_type = 'runs_on'");
    expect(relValues).toEqual([42, 42]);

    const admin = actor({}, ['*']);
    expect(canReadResource(admin, { type: 'unknown' as any, id: 1 })).toBe(false);
    expect(canManageResource(admin, { type: 'unknown' as any, id: 1 })).toBe(false);
    await expect(store.exists({ type: 'unknown' as any, id: 1 })).rejects.toThrow('RESOURCE_TYPE_INVALID');
    await expect(store.describe({ type: 'unknown' as any, id: 1 })).rejects.toThrow('RESOURCE_TYPE_INVALID');
  });
});

describe('Resource detail and capabilities', () => {
  it('uses a common detail contract without returning credentials', async () => {
    const service = makeService({ describe: async (resource: any) => ({ resource, label: 'db-a', status: 'active', attributes: { host: 'db.example', port: 3306 } }) });
    await expect(service.detail(actor({ 1: 'read-only' }), { type: 'instance', id: 1 })).resolves.toEqual(expect.objectContaining({ label: 'db-a', attributes: { host: 'db.example', port: 3306 } }));
  });

  it('expires verified capabilities and validates probe evidence and state', async () => {
    const expiredCap = new CapabilityService({
      list: async () => [], put: async () => {},
      get: async () => ({ resource: { type: 'instance', id: 1 }, key: 'metrics', state: 'verified', evidence: { probe: 'collector' }, checkedAt: new Date(0), validUntil: new Date(1) }),
    });
    await expect(expiredCap.get(actor({ 1: 'read-only' }), { type: 'instance', id: 1 }, 'metrics', new Date(2))).resolves.toMatchObject({ state: 'configured', reason: 'capability_verification_expired' });

    const cap = new CapabilityService({ list: async () => [], get: async () => null, put: async () => {} });
    await expect(cap.put(actor({ 1: 'admin' }), { resource: { type: 'instance', id: 1 }, key: 'metrics', state: 'verified', evidence: { source: 'config' }, checkedAt: new Date() })).rejects.toThrow('CAPABILITY_VERIFICATION_EVIDENCE_REQUIRED');
    await expect(cap.put(actor({ 1: 'admin' }), { resource: { type: 'instance', id: 1 }, key: 'metrics', state: 'invented' as any, checkedAt: new Date() })).rejects.toThrow('CAPABILITY_STATE_INVALID');
  });
});
