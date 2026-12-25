import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { actorContextService, type ActorContext } from '../auth/actor-context.js';
import { dbConnection } from '../db-connection.js';
import { registerInvestigationRoutes } from './routes.js';
import type { InvestigationSessionBridge } from './session-bridge.js';
import { InvestigationStoreError } from './store.js';

const id = '12345678-1234-4234-a234-123456781234';
const actor: ActorContext = {
  userId: 7, username: 'operator', roles: [], sessionVersion: 1, requestId: 'source-event-test',
  permissions: ['chat:view', 'alert:view', 'servers:view', 'instance:view'], instanceScopes: { 11: 'read-only' },
  resourceBoundary: { serverIds: [21], instanceIds: [11], networkDeviceIds: [] },
};

async function withSetup(
  opts: { actor?: ActorContext; final?: ActorContext; initial?: ActorContext; manual?: number[]; denied?: boolean },
  fn: (f: { read: () => ReturnType<ReturnType<typeof Fastify>['inject']>; execute: ReturnType<typeof vi.fn>; live: ReturnType<typeof vi.spyOn> }) => Promise<void>,
) {
  const execute = vi.fn(async (sql: string, values: unknown[]) => {
    if (sql.includes('FROM investigation_alert_owners')) {
      expect(values).toEqual([id]);
      for (const clause of ['m.alert_id = o.alert_id', 'e.id = m.event_id', "o.lane = 'investigation'", "JSON_UNQUOTE(JSON_EXTRACT(o.command_snapshot, '$.trigger')) = 'auto'"]) expect(sql).toContain(clause);
      return [[{ id: 53, instance_id: 12 }, { id: 52, instance_id: null }, { id: 51, instance_id: 11 }]];
    }
    if (sql.includes('FROM metric_trigger_episodes')) return [values[0] === 52 ? [{ payload: { resource: { type: 'server', id: '21' } } }] : []];
    throw new Error('Unexpected event query');
  });
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as never);
  const caller = opts.actor ?? actor;
  const live = vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(opts.final ?? opts.initial ?? caller).mockResolvedValueOnce(opts.initial ?? caller);
  const context = opts.manual === undefined ? undefined : { entry: { sourceEventIds: opts.manual, returnTo: '/events' } };
  const detail = vi.fn(async () => { if (opts.denied) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND'); return { id, title: 'Existing investigation', activeRequestId: null, context }; });
  const bridge = { storeFor: () => ({ detail }), workflowService: () => ({ canOperate: async () => false }) };
  const observation = { stream: { snapshot: async () => ({ runs: [], watermark: 0 }) }, results: { list: async () => ({ items: [] }) }, evidence: {} };
  const app = Fastify();
  await registerInvestigationRoutes(app, async req => { Object.assign(req, { user: caller }); }, bridge as unknown as InvestigationSessionBridge, observation as never);
  try { await fn({ read: () => app.inject({ url: `/api/investigations/${id}` }), execute, live }); } finally { await app.close(); vi.restoreAllMocks(); }
}

describe('automatic sources in investigation detail', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([{ manual: [45] }, { manual: [] }])('preserves manual entry $manual without probing automatic links', ({ manual }) => withSetup({ manual }, async f => {
    const res = await f.read();
    expect(res.statusCode).toBe(200); expect(res.json().context.entry.sourceEventIds).toEqual(manual);
    expect(res.json()).not.toHaveProperty('sourceEventIds'); expect(f.execute).not.toHaveBeenCalled();
  }));

  it('projects auto-owner events after ACL and guards missing permission, missing access, and scope upgrade', async () => {
    await withSetup({}, async f => {
      const res = await f.read();
      expect(res.statusCode).toBe(200); expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.json()).toMatchObject({ id, sourceEventIds: [52, 51] }); expect(res.json()).not.toHaveProperty('context');
    });
    await withSetup({ actor: { ...actor, permissions: ['chat:view'] } }, async f => {
      const res = await f.read();
      expect(res.statusCode).toBe(200); expect(res.json()).not.toHaveProperty('sourceEventIds'); expect(f.execute).not.toHaveBeenCalled();
    });
    await withSetup({ denied: true }, async f => {
      expect((await f.read()).statusCode).toBe(404); expect(f.execute).not.toHaveBeenCalled();
    });
    await withSetup({ actor: { ...actor, instanceScopes: {} }, initial: actor }, async f => {
      expect((await f.read()).json().sourceEventIds).toEqual([52]);
    });
  });

  it.each([
    { ...actor, permissions: ['chat:view', 'servers:view', 'instance:view'] },
    { ...actor, instanceScopes: {} },
  ])('omits refs when event authority changes after the event reads', final => withSetup({ final }, async f => {
    const res = await f.read();
    expect(res.statusCode).toBe(200); expect(res.json()).not.toHaveProperty('sourceEventIds'); expect(f.live).toHaveBeenCalledTimes(2);
  }));
});
