import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../auth/actor-context.js';
import type { TemplatePin } from '../../contracts/metrics/templates.js';

const { resolveMock, buildPlanMock, inventoryMock, appendHistoryMock, decodeMock, encodeMock, resolveTriggersMock, compileSnapshotMock, stageSnapshotMock } = vi.hoisted(() => ({
  resolveMock: vi.fn(),
  buildPlanMock: vi.fn(),
  inventoryMock: vi.fn(),
  appendHistoryMock: vi.fn(),
  decodeMock: vi.fn(),
  encodeMock: vi.fn(),
  resolveTriggersMock: vi.fn(),
  compileSnapshotMock: vi.fn(),
  stageSnapshotMock: vi.fn(),
}));

vi.mock('../bindings/resolve.js', () => ({ resolveTemplateBinding: resolveMock }));
vi.mock('../bindings/plan.js', () => ({ buildTemplateCollectionPlan: buildPlanMock }));
vi.mock('../config/inventory.js', () => ({ configurationInventory: inventoryMock }));
vi.mock('../policy/configuration-history.js', () => ({ appendConfigurationHistory: appendHistoryMock }));
vi.mock('../bindings/persistence-codec.js', () => ({
  decodeBindingPayload: decodeMock,
  encodeTemplatePendingPayload: encodeMock,
}));
vi.mock('../triggers/resolve.js', () => ({ resolveTriggerRules: resolveTriggersMock }));
vi.mock('../triggers/compile.js', () => ({ compileTriggerSnapshot: compileSnapshotMock }));
vi.mock('../triggers/persistence.js', () => ({
  mysqlTriggerCatalog: vi.fn(() => ({})),
  stageTriggerSnapshot: stageSnapshotMock,
}));

import { syncBoundResourcesForTemplate } from './auto-sync.js';

const pinV1: TemplatePin = { template_id: 'tpl-linux', version: 1, content_hash: `sha256:${'a'.repeat(64)}` };
const pinV2: TemplatePin = { template_id: 'tpl-linux', version: 2, content_hash: `sha256:${'b'.repeat(64)}` };
const pinV3: TemplatePin = { template_id: 'tpl-linux', version: 3, content_hash: `sha256:${'c'.repeat(64)}` };

function makeDecoded(
  resourceType: 'server' | 'instance',
  resourceId: number,
  pin: TemplatePin = pinV1,
  triggers: Array<{ refs: unknown[] }> = [],
) {
  return {
    kind: 'template_pending' as const,
    binding: {
      resource: { type: resourceType, id: resourceId },
      revision: 3,
      group_id: null,
      package: null,
      template_pins: [pin],
      overrides: {},
    },
    pending: {
      base_revision: 2,
      target_revision: 3,
      resolution_identity: `sha256:${'1'.repeat(64)}`,
      plan: { triggers },
    },
    application: { status: 'applied', applied_revision: 3 },
    effective: {
      revision: 3,
      resolution_identity: `sha256:${'e'.repeat(64)}`,
    },
    published_at: '2026-11-27T00:00:00.000Z',
  };
}

describe('syncBoundResourcesForTemplate', () => {
  it('syncs compatible bound resources, hides unreadable targets, and enforces policy lock order', async () => {
    const updates: Array<{ key: string }> = [];
    const lockOrder: string[] = [];
    const commits: number[] = [];
    const rollbacks: number[] = [];

    decodeMock.mockImplementation((raw: string) => {
      const [type, id] = raw.split(':');
      return makeDecoded(type as 'server' | 'instance', Number(id));
    });
    encodeMock.mockImplementation((input: Record<string, unknown>) => JSON.stringify(input));

    const makeConn = () => ({
      execute: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('metric_policy_lock')) {
          lockOrder.push('policy_lock');
          return [[{ id: 1 }], []];
        }
        if (sql.includes('metric_policy_bindings') && sql.includes('FOR UPDATE')) {
          lockOrder.push('binding_lock');
          const key = String(params?.[0]);
          return [[{ resource_key: key, group_id: null, payload: key, capabilities: '[]' }], []];
        }
        if (sql.startsWith('UPDATE metric_policy_bindings')) {
          updates.push({ key: String(params?.[1]) });
          return [{ affectedRows: 1 }, []];
        }
        return [[], []];
      }),
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => { commits.push(1); }),
      rollback: vi.fn(async () => { rollbacks.push(1); }),
      release: vi.fn(),
      destroy: vi.fn(),
    });

    const pool = {
      execute: vi.fn(async () => [[
        { resource_key: 'server:1', payload: 'server:1' },
        { resource_key: 'server:2', payload: 'server:2' },
        { resource_key: 'instance:3', payload: 'instance:3' },
        { resource_key: 'instance:4', payload: 'instance:4' },
      ], []]),
      getConnection: vi.fn(async () => makeConn()),
    } as any;

    inventoryMock.mockImplementation(async (ref: { type: string; id: number }) => ({
      type: ref.type,
      id: String(ref.id),
      attributes: {},
    }));
    resolveMock.mockImplementation(async (candidate: { resource: { id: number } }) => {
      if (candidate.resource.id === 2) {
        return { kind: 'template_resolution', executable: false, triggers: [] };
      }
      return { kind: 'template_resolution', executable: true, triggers: [] };
    });
    buildPlanMock.mockReturnValue({
      identity: `sha256:${'2'.repeat(64)}`,
      settings: { enabled: true, interval_ms: 60000, timeout_ms: 5000, stale_after_ms: 120000, max_counter_gap_ms: 300000, max_rows: 100, max_concurrency: 1, max_series_per_resource: 100 },
      releases: [],
      excluded: [],
    });
    appendHistoryMock.mockResolvedValue(undefined);

    const actor: ActorContext = {
      userId: 1,
      username: 'ops',
      roles: ['operator'],
      permissions: ['metric:manage', 'servers:view', 'servers:manage', 'instance:view'],
      sessionVersion: 1,
      instanceScopes: { 3: 'read-only' }, // can read instance:3, cannot read instance:4
      requestId: 'req-sync',
    };

    const summary = await syncBoundResourcesForTemplate(
      pool,
      actor,
      'tpl-linux',
      pinV2,
      {} as any,
      async () => actor,
    );
    // instance:4 is unreadable and must be omitted from total & skipped.
    expect(summary.total).toBe(3);
    expect(summary.synced).toBe(1);
    expect(updates).toEqual([{ key: 'server:1' }]);
    expect(commits).toHaveLength(1);
    expect(rollbacks).toHaveLength(3);
    expect(lockOrder.slice(0, 2)).toEqual(['policy_lock', 'binding_lock']);
    expect(encodeMock).toHaveBeenCalledWith(expect.objectContaining({
      previous_resolution_identity: `sha256:${'e'.repeat(64)}`,
      target_revision: 4,
      base_revision: 3,
    }));
    expect(summary.skipped).toEqual([
      { resource: { type: 'server', id: 2 }, reason: 'TEMPLATE_BINDING_NOT_EXECUTABLE' },
      { resource: { type: 'instance', id: 3 }, reason: 'RESOURCE_FORBIDDEN' },
    ]);
  });

  it('skips out-of-order downgrades, skips replays, stops on permission revocation, and stages empty trigger snapshots', async () => {
    const updates: string[] = [];
    stageSnapshotMock.mockClear();
    resolveTriggersMock.mockResolvedValue({ kind: 'trigger_candidate', rules: [] });
    compileSnapshotMock.mockReturnValue({ kind: 'template_trigger_snapshot', rules: [] });

    decodeMock.mockImplementation((raw: string) => {
      if (raw === 'server:10') return makeDecoded('server', 10, pinV3);
      if (raw === 'server:11') return makeDecoded('server', 11, pinV2);
      if (raw === 'server:12') return makeDecoded('server', 12, pinV1, [{ refs: [{ rule_id: 'r1' }] }]);
      return makeDecoded('server', 13, pinV1);
    });
    encodeMock.mockImplementation((input: Record<string, unknown>) => JSON.stringify(input));

    const makeConn = () => ({
      execute: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('metric_policy_lock')) return [[{ id: 1 }], []];
        if (sql.includes('metric_policy_bindings') && sql.includes('FOR UPDATE')) {
          const key = String(params?.[0]);
          return [[{ resource_key: key, group_id: null, payload: key, capabilities: '[]' }], []];
        }
        if (sql.startsWith('UPDATE metric_policy_bindings')) {
          updates.push(String(params?.[1]));
          return [{ affectedRows: 1 }, []];
        }
        return [[], []];
      }),
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
      destroy: vi.fn(),
    });

    const pool = {
      execute: vi.fn(async () => [[
        { resource_key: 'server:10', payload: 'server:10' },
        { resource_key: 'server:11', payload: 'server:11' },
        { resource_key: 'server:12', payload: 'server:12' },
        { resource_key: 'server:13', payload: 'server:13' },
      ], []]),
      getConnection: vi.fn(async () => makeConn()),
    } as any;

    inventoryMock.mockResolvedValue({ type: 'server', id: '12', attributes: {} });
    resolveMock.mockResolvedValue({ kind: 'template_resolution', executable: true, triggers: [] });
    buildPlanMock.mockReturnValue({
      identity: `sha256:${'3'.repeat(64)}`,
      settings: { enabled: true, interval_ms: 60000, timeout_ms: 5000, stale_after_ms: 120000, max_counter_gap_ms: 300000, max_rows: 100, max_concurrency: 1, max_series_per_resource: 100 },
      releases: [],
      excluded: [],
    });
    appendHistoryMock.mockResolvedValue(undefined);

    const actor: ActorContext = {
      userId: 1,
      username: 'ops',
      roles: ['operator'],
      permissions: ['metric:manage', 'servers:view', 'servers:manage'],
      sessionVersion: 1,
      instanceScopes: {},
      requestId: 'req-sync-2',
    };
    let reloadCalls = 0;
    const summary = await syncBoundResourcesForTemplate(
      pool,
      actor,
      'tpl-linux',
      pinV2,
      {} as any,
      async () => {
        reloadCalls += 1;
        if (reloadCalls === 4) return { ...actor, permissions: ['servers:view'] }; // metric:manage revoked before server:13
        return actor;
      },
    );

    expect(updates).toEqual(['server:12']);
    expect(stageSnapshotMock).toHaveBeenCalledOnce();
    expect(summary.synced).toBe(1);
    expect(summary.status).toBe('partial');
    expect(summary.error).toBe('TEMPLATE_FORBIDDEN');
    expect(summary.skipped).toEqual([
      { resource: { type: 'server', id: 10 }, reason: 'TEMPLATE_SYNC_SUPERSEDED' },
      { resource: { type: 'server', id: 11 }, reason: 'TEMPLATE_ALREADY_SYNCED' },
    ]);
  });

  it('completes on a single-connection pool without deadlock and keeps total consistent on manage-only error', async () => {
    decodeMock.mockImplementation((raw: string) => makeDecoded('server', Number(raw.split(':')[1])));
    encodeMock.mockImplementation((input: Record<string, unknown>) => JSON.stringify(input));
    inventoryMock.mockResolvedValue({ type: 'server', id: '20', attributes: {} });
    resolveMock.mockImplementation(async (candidate: { resource: { id: number } }) => {
      if (candidate.resource.id === 21) throw new Error('RESOLVE_BOOM');
      return { kind: 'template_resolution', executable: true, triggers: [] };
    });
    buildPlanMock.mockReturnValue({
      identity: `sha256:${'4'.repeat(64)}`,
      settings: { enabled: true, interval_ms: 60000, timeout_ms: 5000, stale_after_ms: 120000, max_counter_gap_ms: 300000, max_rows: 100, max_concurrency: 1, max_series_per_resource: 100 },
      releases: [],
      excluded: [],
    });
    appendHistoryMock.mockResolvedValue(undefined);

    let inUse = 0;
    let peak = 0;
    const pool = {
      execute: vi.fn(async () => {
        expect(inUse).toBe(0);
        return [[
          { resource_key: 'server:20', payload: 'server:20' },
          { resource_key: 'server:21', payload: 'server:21' },
        ], []];
      }),
      getConnection: vi.fn(async () => {
        if (inUse >= 1) throw new Error('POOL_EXHAUSTED');
        inUse += 1;
        peak = Math.max(peak, inUse);
        let released = false;
        const releaseOnce = () => { if (!released) { released = true; inUse -= 1; } };
        return {
          execute: vi.fn(async (sql: string, params?: unknown[]) => {
            if (sql.includes('metric_policy_lock')) return [[{ id: 1 }], []];
            if (sql.includes('metric_policy_bindings') && sql.includes('FOR UPDATE')) {
              const key = String(params?.[0]);
              return [[{ resource_key: key, group_id: null, payload: key, capabilities: '[]' }], []];
            }
            if (sql.startsWith('UPDATE metric_policy_bindings')) return [{ affectedRows: 1 }, []];
            return [[], []];
          }),
          beginTransaction: vi.fn(async () => undefined),
          commit: vi.fn(async () => undefined),
          rollback: vi.fn(async () => undefined),
          release: vi.fn(releaseOnce),
          destroy: vi.fn(releaseOnce),
        };
      }),
    } as any;

    // Actor has servers:manage without servers:view: total must still equal synced + skipped.
    const manageOnlyActor: ActorContext = {
      userId: 2,
      username: 'mgr',
      roles: ['operator'],
      permissions: ['metric:manage', 'servers:manage'],
      sessionVersion: 1,
      instanceScopes: {},
      requestId: 'req-sync-pool1',
    };

    const summary = await syncBoundResourcesForTemplate(
      pool,
      manageOnlyActor,
      'tpl-linux',
      pinV2,
      {} as any,
      async () => manageOnlyActor,
    );

    expect(peak).toBe(1);
    expect(inUse).toBe(0);
    expect(summary.total).toBe(2);
    expect(summary.synced).toBe(1);
    expect(summary.skipped).toEqual([{ resource: { type: 'server', id: 21 }, reason: 'RESOLVE_BOOM' }]);
  });
});
