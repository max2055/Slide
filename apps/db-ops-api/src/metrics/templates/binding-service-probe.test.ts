/**
 * MAX-238 / NATIVE-CONFIGURATION-FLOW-R2 — the bootstrap probe's wiring.
 *
 * The resource has no binding row. What is proven here is the *order and shape*
 * of the real seam: the exact pinned collectors are read once per release through
 * the accepted runner, the live grant is re-read before/after the reads, and only
 * then is one evidence row written. A refusal or failed read writes nothing.
 * Candidates against a bound resource are fenced to its exact native revision.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../auth/actor-context.js';
import type { Pool } from 'mysql2/promise';
import type { ResourceBindingCandidate } from '../../contracts/metrics/templates.js';
import type { Capability } from '../../contracts/metrics/index.js';
import { TemplateBindingService } from './binding-service.js';
import { encodeTemplatePendingPayload, encodeTemplateStoppedPayload } from '../bindings/persistence-codec.js';
import { PolicyError } from '../policy/model.js';

const AT = '2026-10-30T02:00:00.000Z';
const hash = (character: string) => `sha256:${character.repeat(64)}`;
const PIN = { template_id: 'tpl-max238', version: 1, content_hash: hash('b') };

const state = vi.hoisted(() => ({
  runs: [] as Array<{ selection: Record<string, unknown>; execution: Record<string, unknown> }>,
  runResult: null as null | (() => Record<string, unknown>),
  bound: false,
  stopped: false,
  evidenceWrites: [] as Array<{ sql: string; params: unknown[] }>,
  evidenceRows: new Map<string, unknown>(),
  evidenceQueryFails: false,
  credentialVersion: 'fixture-ciphertext-v1',
  liveCalls: 0,
  liveRevokedAfter: Number.POSITIVE_INFINITY,
  resolved: null as unknown,
  bindingCapabilities: [] as Capability[],
  resolvedCapabilities: [] as Capability[],
}));

vi.mock('../packages/runner.js', () => ({
  runPackage: async (registry: unknown, selection: Record<string, unknown>, execution: Record<string, unknown>) => {
    state.runs.push({ selection, execution });
    return state.runResult!();
  },
}));
vi.mock('../bindings/resolve.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../bindings/resolve.js')>();
  return { ...actual, resolveTemplateBinding: async (_candidate: unknown, context: { capabilities: Capability[] }) => {
    state.resolvedCapabilities = context.capabilities;
    return state.resolved;
  } };
});
vi.mock('../bindings/plan.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../bindings/plan.js')>();
  return { ...actual, buildTemplateCollectionPlan: () => ({ releases: [] }) };
});
vi.mock('../scheduler/store.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../scheduler/store.js')>();
  return { ...actual, MysqlScheduleStore: class { async reserve() { return { release: async () => undefined }; } } };
});
vi.mock('../../resources/resource-service.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../resources/resource-service.js')>();
  return { ...actual, MysqlResourceRelationStore: class { async exists() { return true; } } };
});

const admin: ActorContext = {
  userId: 7, username: 'operator', roles: ['admin'], permissions: ['*'], sessionVersion: 3,
  instanceScopes: { 11: 'admin' }, requestId: 'req-max238-probe',
};
const resource = { type: 'instance' as const, id: '11', attributes: {} };
const capability = () => ({
  resource_id: '11', metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' }, status: 'supported' as const, method: 'sql' as const,
  basis: [{ kind: 'method' as const, evidence: 'fixed_read_succeeded' }], evaluated_at: AT,
  valid_until: new Date(Date.parse(AT) + 120_000).toISOString(),
});
const resolution = () => ({
  kind: 'template_resolution', internal: true, persisted: false, applied: false,
  binding: {} as ResourceBindingCandidate, resource: { type: 'instance', id: '11' }, revision: 0, group: null,
  templates: [], triggers: [],
  settings: { enabled: true, interval_ms: 60000, timeout_ms: 5000, stale_after_ms: 120000,
    max_counter_gap_ms: 300000, max_rows: 100, max_concurrency: 1, max_series_per_resource: 100 },
  sources: {}, metric_sources: {}, platform_limits: {},
  releases: [{
    release: { id: 'pkg', version: '1.0.0', digest: hash('c') }, release_ref: `pkg@1.0.0#${hash('c')}`,
    applicability: [{ attribute: 'db.version', value: '8.4', supported_values: ['8.4'], status: 'supported' }],
    collectors: [{
      release: { id: 'pkg', version: '1.0.0', digest: hash('c') }, release_ref: `pkg@1.0.0#${hash('c')}`,
      collector_id: 'mysql-status', implementation_id: 'builtin:mysql.status.v2', method: 'sql',
      estimated_cost: 'low', collector_timeout_ms: 5000, timeout_ms: 5000,
      timeout_source: { layer: 'package', releases: [] },
      items: [
        { pin: PIN, template_id: 'tpl-max238', item_id: 'uptime', item_version: 1,
          canonical_metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' }, unit: 'count', dimensions: {},
          release: { id: 'pkg', version: '1.0.0', digest: hash('c') }, release_ref: `pkg@1.0.0#${hash('c')}`,
          collector_id: 'mysql-status', implementation_id: 'builtin:mysql.status.v2', method: 'sql',
          mapping: { metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' }, raw_field: 'x', input_unit: 'count',
            output_unit: 'count', transform_version: '1.0.0', steps: [] },
          enabled: true, decision: 'capability_unknown', capability: capability() },
        { pin: PIN, template_id: 'tpl-max238', item_id: 'off', item_version: 1,
          canonical_metric: { id: 'db.off_metric', semantic_version: '1.0.0' }, unit: 'count', dimensions: {},
          release: { id: 'pkg', version: '1.0.0', digest: hash('c') }, release_ref: `pkg@1.0.0#${hash('c')}`,
          collector_id: 'mysql-status', implementation_id: 'builtin:mysql.status.v2', method: 'sql',
          mapping: { metric: { id: 'db.off_metric', semantic_version: '1.0.0' }, raw_field: 'y', input_unit: 'count',
            output_unit: 'count', transform_version: '1.0.0', steps: [] },
          enabled: false, decision: 'disabled', capability: capability() },
      ],
    }],
  }],
  excluded: [], executable: false,
});

function storedBinding(stopped = false) {
  const payload = encodeTemplatePendingPayload({
    binding: { resource: { type: 'instance', id: 11 }, revision: 1, package: null, group_id: null,
      template_pins: stopped ? [] : [PIN], overrides: stopped ? { enabled: 'disable' } : {} },
    base_revision: 0, target_revision: 1, resolution_identity: hash('a'),
    plan: { kind: 'template_collection_plan', internal: true, persisted: false, applied: false,
      executable: !stopped, identity: hash('a'), resource: { type: 'instance', id: '11' }, revision: 0,
      settings: { ...resolution().settings, enabled: !stopped }, parameters: [], triggers: [], releases: [], excluded: [],
      budget: { estimate: true, request_unit: 'logical_reads', estimated_series_upper_bound: 0,
        max_series_per_resource: 100, requests_per_hour_estimate: 0 } } as never,
    decided_at: AT, operation_key: 'probe-stop', applied_revision: null,
    previous_resolution_identity: null, previous_effective: null, published_at: AT,
  });
  return stopped ? encodeTemplateStoppedPayload(payload) : payload;
}

function fakePool() {
  const connection = {
    async beginTransaction() { return undefined; },
    async commit() { return undefined; },
    async rollback() { return undefined; },
    release() { return undefined; },
    destroy() { return undefined; },
    async execute(sql: string, params: unknown[] = []): Promise<[unknown, unknown]> {
      const key = sql.replace(/\s+/g, ' ').trim();
      if (/^SET TRANSACTION ISOLATION LEVEL READ COMMITTED$/i.test(key)) return [{}, []];
      if (/^INSERT INTO metric_capability_evidence/.test(key)) {
        state.evidenceWrites.push({ sql: key, params });
        state.evidenceRows.set(String(params[0]), JSON.parse(String(params[1])) as unknown);
        return [{ affectedRows: 1 }, []];
      }
      if (/^SELECT payload FROM metric_capability_evidence/.test(key)) {
        if (state.evidenceQueryFails) throw new Error('driver detail');
        return [state.evidenceRows.has(String(params[0])) ? [{ payload: JSON.stringify(state.evidenceRows.get(String(params[0]))) }] : [], []];
      }
      if (/^SELECT host, port, username, db_type, database_name, password_encrypted FROM database_instances/.test(key)) {
        return [[{ host: '127.0.0.1', port: 13421, username: 'target_ro', db_type: 'mysql',
          database_name: 'slide_target', password_encrypted: state.credentialVersion }], []];
      }
      if (/^SELECT payload AS stopped_payload FROM metric_policy_bindings/.test(key)) return [state.bound ? [{ stopped_payload: storedBinding(state.stopped) }] : [], []];
      throw new Error(`unexpected ${key}`);
    },
  };
  return {
    async execute(sql: string, params: unknown[] = []): Promise<[unknown, unknown]> {
      const key = sql.replace(/\s+/g, ' ').trim();
      if (/^SELECT host, port, username, db_type, database_name, password_encrypted FROM database_instances/.test(key)) {
        return [[{ host: '127.0.0.1', port: 13421, username: 'target_ro', db_type: 'mysql',
          database_name: 'slide_target', password_encrypted: state.credentialVersion }], []];
      }
      if (/^SELECT payload AS stopped_payload FROM metric_policy_bindings/.test(key)) return [state.bound ? [{ stopped_payload: storedBinding(state.stopped) }] : [], []];
      if (/^SELECT capabilities, payload FROM metric_policy_bindings/.test(key)) return [state.bound
        ? [{ capabilities: state.bindingCapabilities, payload: storedBinding(state.stopped) }] : [], []];
      if (/^SELECT payload FROM metric_capability_evidence/.test(key)) {
        if (state.evidenceQueryFails) throw new Error('driver detail');
        return [state.evidenceRows.has(String(params[0])) ? [{ payload: JSON.stringify(state.evidenceRows.get(String(params[0]))) }] : [], []];
      }
      throw new Error(`unexpected ${key}`);
    },
    getConnection: async () => connection,
  } as unknown as Pool;
}

function service(overrides: { access?: () => Promise<unknown>; live?: () => Promise<ActorContext> } = {}) {
  const pool = fakePool();
  return new TemplateBindingService({
    pool: () => pool,
    registry: {} as never,
    access: { resolve: overrides.access ?? (async () => ({ resource, credential_ref: 'credential:asset-instance-11',
      evidence: {}, resolve: async () => { throw new Error('not used'); } })) } as never,
    clock: () => new Date(AT),
    inventory: async () => ({ ...resource, attributes: {} }) as never,
    reload: overrides.live ?? (async () => {
      state.liveCalls++;
      if (state.liveCalls > state.liveRevokedAfter) throw new PolicyError('TEMPLATE_BINDING_FORBIDDEN', 403);
      return admin;
    }),
    relations: { exists: async () => true } as never,
  });
}

const body = () => ({ expected_revision: 0, template_pins: [PIN], overrides: {}, group_id: null });

describe('bootstrap probe wiring', () => {
  const reset = () => {
    state.runs = []; state.bound = false; state.stopped = false; state.evidenceWrites = []; state.evidenceRows.clear();
    state.credentialVersion = 'fixture-ciphertext-v1'; state.evidenceQueryFails = false;
    state.liveCalls = 0; state.liveRevokedAfter = Number.POSITIVE_INFINITY;
    state.bindingCapabilities = []; state.resolvedCapabilities = [];
    state.resolved = resolution();
    state.runResult = () => ({ decision: 'attempted', observations: [], attempts: [], capabilities: [capability()] });
  };

  it('runs exactly the pinned enabled collectors read-only, then writes one evidence row', async () => {
    reset();
    const result = await service().probe(admin, { type: 'instance', id: 11 }, body());
    expect(state.runs).toHaveLength(1);
    // The disabled item is not probed; the selected metric is.
    expect(state.runs[0].execution.collector_ids).toEqual(['mysql-status']);
    expect(state.runs[0].execution.metric_keys).toEqual(['db.uptime_seconds@1.0.0']);
    expect((state.runs[0].selection.overrides as { enabled: boolean }).enabled).toBe(true);
    expect(state.evidenceWrites).toHaveLength(1);
    expect(result.capabilities).toHaveLength(1);
    expect(result.revision).toBe(0);
  });

  it('MAX238: an exact stopped revision can acquire fresh rebind evidence', async () => {
    reset(); state.bound = true; state.stopped = true;
    const result = await service().probe(admin, { type: 'instance', id: 11 }, { ...body(), expected_revision: 1 });
    expect(result.capabilities).toHaveLength(1);
    expect(state.evidenceWrites).toHaveLength(1);
  });

  it('a bound resource never gets evidence for a stale revision', async () => {
    reset(); state.bound = true;
    await expect(service().probe(admin, { type: 'instance', id: 11 }, body()))
      .rejects.toMatchObject({ code: 'TEMPLATE_BINDING_ALREADY_BOUND' });
    expect(state.runs).toHaveLength(0);
    expect(state.evidenceWrites).toHaveLength(0);
  });

  it('a native candidate can probe the exact active revision without replacing its binding', async () => {
    reset(); state.bound = true;
    const binding = service();
    const ref = { type: 'instance' as const, id: 11 };
    await expect(binding.probe(admin, ref, body()))
      .rejects.toMatchObject({ code: 'TEMPLATE_BINDING_ALREADY_BOUND' });
    expect(state.runs).toHaveLength(0);

    const input = { ...body(), expected_revision: 1 };
    const candidate = await binding.probe(admin, ref, input);
    expect(candidate.revision).toBe(1);
    expect(state.runs).toHaveLength(1);
    expect(state.evidenceWrites).toHaveLength(1);
  });

  it('resolves an active edit with the exact probe evidence and keeps the binding facts for a different draft', async () => {
    reset(); state.bound = true;
    const oldCapability = { ...capability(), metric: { id: 'db.old_metric', semantic_version: '1.0.0' } };
    state.bindingCapabilities = [oldCapability];
    const binding = service();
    const ref = { type: 'instance' as const, id: 11 };
    const input = { ...body(), expected_revision: 1 };
    await binding.preview(admin, ref, input);
    expect(state.resolvedCapabilities).toEqual([oldCapability]);

    await binding.probe(admin, ref, input);
    await binding.preview(admin, ref, input);
    expect(state.resolvedCapabilities).toEqual([capability()]);
    expect(state.bindingCapabilities).toEqual([oldCapability]);

    await binding.preview(admin, ref, { ...input, overrides: { interval_ms: { mode: 'set', value: 30000 } } });
    expect(state.resolvedCapabilities).toEqual([oldCapability]);
    await binding.preview({ ...admin, userId: 9 }, ref, input);
    expect(state.resolvedCapabilities).toEqual([oldCapability]);
  });

  it('discards a probe when the binding revision changes during the read', async () => {
    reset();
    state.runResult = () => {
      state.bound = true;
      return { decision: 'attempted', observations: [], attempts: [], capabilities: [capability()] };
    };
    await expect(service().probe(admin, { type: 'instance', id: 11 }, body()))
      .rejects.toMatchObject({ code: 'TEMPLATE_BINDING_ALREADY_BOUND' });
    expect(state.runs).toHaveLength(1);
    expect(state.evidenceWrites).toHaveLength(0);
  });

  it('discards read evidence when the credential changes during the probe', async () => {
    reset(); state.bound = true;
    state.runResult = () => {
      state.credentialVersion = 'fixture-ciphertext-v2';
      return { decision: 'attempted', observations: [], attempts: [], capabilities: [capability()] };
    };
    await expect(service().probe(admin, { type: 'instance', id: 11 }, { ...body(), expected_revision: 1 }))
      .rejects.toMatchObject({ code: 'TRANSACTION_DEPENDENCY_CHANGED' });
    expect(state.runs).toHaveLength(1);
    expect(state.evidenceWrites).toHaveLength(0);
  });

  it('a failed credential/target read stores nothing', async () => {
    reset();
    const failing = service({ access: async () => { throw new Error('permission_denied'); } });
    await expect(failing.probe(admin, { type: 'instance', id: 11 }, body())).rejects.toThrow('permission_denied');
    expect(state.evidenceWrites).toHaveLength(0);
  });

  it('a revoked grant after the real reads stores nothing', async () => {
    reset();
    // The first live reads succeed (request start and before each request); the
    // one after the IO is revoked, so no evidence may be persisted.
    state.liveRevokedAfter = 3;
    await expect(service().probe(admin, { type: 'instance', id: 11 }, body()))
      .rejects.toBeInstanceOf(PolicyError);
    expect(state.runs).toHaveLength(1);
    expect(state.evidenceWrites).toHaveLength(0);
  });

  it('an all-unknown read is a probe refusal that stores nothing', async () => {
    reset();
    state.runResult = () => ({ decision: 'capability_unknown', observations: [], attempts: [],
      capabilities: [{ ...capability(), status: 'unknown' }] });
    // Unknown is not support: a connection/parse failure must not leave a
    // capability record that a later preview could mistake for probed facts.
    await expect(service().probe(admin, { type: 'instance', id: 11 }, body()))
      .rejects.toMatchObject({ code: 'TEMPLATE_BINDING_PROBE_FAILED' });
    expect(state.evidenceWrites).toHaveLength(0);
  });

  it('an empty capability set is never stored as evidence', async () => {
    reset();
    state.runResult = () => ({ decision: 'capability_unknown', observations: [], attempts: [], capabilities: [] });
    await expect(service().probe(admin, { type: 'instance', id: 11 }, body()))
      .rejects.toMatchObject({ code: 'TEMPLATE_BINDING_PROBE_FAILED' });
    expect(state.evidenceWrites).toHaveLength(0);
  });

  /* --- R3: an explicit probe re-acquires instead of consuming old evidence --- */

  it('R3: an expired evidence row does not block the explicit re-probe that replaces it', async () => {
    reset();
    const first = await service().probe(admin, { type: 'instance', id: 11 }, body());
    expect(first.capabilities).toHaveLength(1);
    expect(state.evidenceRows.size).toBe(1);
    const stored = [...state.evidenceRows.values()][0] as { expires_at: string };
    stored.expires_at = '2026-10-30T01:00:00.000Z';

    // The old code resolved the context first, read the expired row and answered
    // 503 before any remote read. The explicit probe must re-acquire for real.
    const again = await service().probe(admin, { type: 'instance', id: 11 }, body());
    expect(again.capabilities).toHaveLength(1);
    expect(state.runs).toHaveLength(2);
    expect(state.evidenceWrites).toHaveLength(2);
    const replaced = [...state.evidenceRows.values()][0] as { expires_at: string; probed_at: string };
    expect(Date.parse(replaced.expires_at)).toBeGreaterThan(Date.parse(replaced.probed_at));
  });

  it('R3: a corrupt evidence row is recoverable by a real re-probe', async () => {
    reset();
    await service().probe(admin, { type: 'instance', id: 11 }, body());
    for (const key of state.evidenceRows.keys()) state.evidenceRows.set(key, { format: 'broken' });
    const again = await service().probe(admin, { type: 'instance', id: 11 }, body());
    expect(again.capabilities).toHaveLength(1);
    expect(state.evidenceWrites).toHaveLength(2);
  });

  it('R3: an unreadable evidence store is still a failure, not an implicit absence', async () => {
    reset();
    state.evidenceQueryFails = true;
    await expect(service().probe(admin, { type: 'instance', id: 11 }, body()))
      .rejects.toMatchObject({ code: 'CAPABILITY_EVIDENCE_UNAVAILABLE' });
    expect(state.runs).toHaveLength(0);
    expect(state.evidenceWrites).toHaveLength(0);
  });

  it('R3: a rotated credential version can never reuse the old probe evidence', async () => {
    reset();
    await service().probe(admin, { type: 'instance', id: 11 }, body());
    expect(state.evidenceRows.size).toBe(1);
    state.credentialVersion = 'fixture-ciphertext-v2';
    await service().probe(admin, { type: 'instance', id: 11 }, body());
    // A different target/credential version is a different evidence key, so the
    // old facts cannot answer for it and a real re-probe stores its own row.
    expect(state.runs).toHaveLength(2);
    expect(state.evidenceWrites).toHaveLength(2);
    expect(state.evidenceRows.size).toBe(2);
  });

  it('R3: another principal cannot consume evidence probed by this one', async () => {
    reset();
    await service().probe(admin, { type: 'instance', id: 11 }, body());
    expect(state.evidenceRows.size).toBe(1);
    const other = { ...admin, userId: 9, username: 'other' };
    // The row is keyed by the principal that probed it, so this principal has no
    // usable evidence and must acquire its own instead of inheriting support.
    await service().probe(other, { type: 'instance', id: 11 }, body());
    expect(state.runs).toHaveLength(2);
    expect(state.evidenceRows.size).toBe(2);
  });
});
