import Fastify from 'fastify';
import type { Pool } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import { ActorAuthenticationError, type ActorContext } from '../../auth/actor-context.js';
import { HertzBeatClient } from './client.js';
import { createDirectHertzBeatReader, HertzBeatReadError } from './direct-reader.js';
import type { HertzBeatIntegrationIncidentKind } from './events-contract.js';
import { hertzBeatIntegrationIncidentsPath, registerHertzBeatEventRoutes } from './events-routes.js';
import { createDynamicHertzBeatEventSync, createHertzBeatEventSync } from './events-sync.js';
import {
  classifySyncLaneError,
  createHertzBeatIntegrationIncidentTracker,
  incidentSummaryForCode,
  listIntegrationIncidents,
  recordActiveIntegrationIncident,
  sanitizeIncidentReasonCode,
} from './integration-incidents.js';

interface StoredIncident {
  id: number;
  source_id: string;
  incident_kind: HertzBeatIntegrationIncidentKind;
  status: 'active' | 'resolved';
  severity: 'critical' | 'warning';
  reason_code: string;
  summary: string;
  first_seen_ms: number;
  last_seen_ms: number;
  resolved_ms: number | null;
  resolution_code: string | null;
  occurrence_count: number;
  consecutive_failures: number;
}

function createInMemoryIncidentPool() {
  let nextId = 1;
  const rows: StoredIncident[] = [];
  const checkpoints = new Map<string, any>();

  const execute = vi.fn(async (sql: string, params: any[] = []) => {
    if (sql.includes('SET TRANSACTION ISOLATION LEVEL')) return [{}];
    if (sql.includes('INSERT IGNORE INTO hertzbeat_alert_sync')) {
      const key = `${params[0]}:${params[1]}`;
      if (!checkpoints.has(key)) {
        checkpoints.set(key, {
          source_id: params[0],
          lane: params[1],
          generation: 1,
          next_page: 0,
          last_success_ms: null,
          last_failure_ms: null,
          last_complete_ms: null,
          head_hash: null,
          prior_page_hash: null,
          source_total: null,
        });
      }
      return [{ affectedRows: 1 }];
    }
    if (sql.includes('FROM hertzbeat_alert_sync WHERE source_id = ? AND lane = ?')) {
      const row = checkpoints.get(`${params[0]}:${params[1]}`);
      return [row ? [{ ...row }] : []];
    }
    if (sql.includes('FROM hertzbeat_alert_sync WHERE source_id = ?')) {
      return [[...checkpoints.values()].filter((r) => r.source_id === params[0]).map((r) => ({ ...r }))];
    }
    if (sql.includes('UPDATE hertzbeat_alert_sync SET last_failure_ms = ?')) {
      const key = `${params[1]}:${params[2]}`;
      const existing = checkpoints.get(key);
      if (existing) existing.last_failure_ms = params[0];
      return [{ affectedRows: existing ? 1 : 0 }];
    }
    if (sql.includes('UPDATE hertzbeat_alert_sync') && sql.includes('SET generation = ?')) {
      const key = `${params[8]}:${params[9]}`;
      const existing = checkpoints.get(key)!;
      const completion = params[6];
      checkpoints.set(key, {
        ...existing,
        generation: params[0],
        next_page: params[1],
        head_hash: params[2],
        prior_page_hash: params[3],
        source_total: params[4],
        last_success_ms: params[5],
        last_complete_ms: completion === 'complete' ? params[7] : completion === 'restart' ? null : existing.last_complete_ms,
        last_failure_ms: null,
      });
      return [{ affectedRows: 1 }];
    }
    if (sql.includes('INSERT INTO hertzbeat_integration_incidents')) {
      const [sourceId, kind, severity, reasonCode, summary, firstSeen, lastSeen, consecutiveFailures] = params;
      const active = rows.find((r) => r.source_id === sourceId && r.incident_kind === kind && r.status === 'active');
      if (active) {
        active.severity = severity;
        active.reason_code = reasonCode;
        active.summary = summary;
        active.last_seen_ms = Math.max(active.last_seen_ms, lastSeen);
        active.occurrence_count += 1;
        active.consecutive_failures = Math.max(active.consecutive_failures + 1, consecutiveFailures);
        return [{ affectedRows: 2 }];
      }
      rows.push({
        id: nextId++,
        source_id: sourceId,
        incident_kind: kind,
        status: 'active',
        severity,
        reason_code: reasonCode,
        summary,
        first_seen_ms: firstSeen,
        last_seen_ms: lastSeen,
        resolved_ms: null,
        resolution_code: null,
        occurrence_count: 1,
        consecutive_failures: consecutiveFailures,
      });
      return [{ affectedRows: 1 }];
    }
    if (sql.includes('SELECT 1 AS found FROM hertzbeat_integration_incidents')) {
      const [sourceId, kind] = params;
      const found = rows.some((r) => r.source_id === sourceId && r.incident_kind === kind && r.status === 'active');
      return [found ? [{ found: 1 }] : []];
    }
    if (sql.includes('UPDATE hertzbeat_integration_incidents') && sql.includes('WHERE source_id = ? AND incident_kind = ?')) {
      const [resolvedAt, resolutionCode, sourceId, kind] = params;
      let affected = 0;
      for (const row of rows) {
        if (row.source_id === sourceId && row.incident_kind === kind && row.status === 'active') {
          row.status = 'resolved';
          row.resolved_ms = Math.max(row.last_seen_ms, resolvedAt);
          row.resolution_code = resolutionCode;
          affected += 1;
        }
      }
      return [{ affectedRows: affected }];
    }
    if (sql.includes('UPDATE hertzbeat_integration_incidents') && sql.includes("resolution_code = 'INTEGRATION_DISABLED'")) {
      const [resolvedAt] = params;
      let affected = 0;
      for (const row of rows) {
        if (row.status === 'active') {
          row.status = 'resolved';
          row.resolved_ms = Math.max(row.last_seen_ms, resolvedAt);
          row.resolution_code = 'INTEGRATION_DISABLED';
          affected += 1;
        }
      }
      return [{ affectedRows: affected }];
    }
    if (sql.includes('UPDATE hertzbeat_integration_incidents') && sql.includes("resolution_code = 'SOURCE_CHANGED'")) {
      const [resolvedAt, activeSourceId] = params;
      let affected = 0;
      for (const row of rows) {
        if (row.status === 'active' && row.source_id !== activeSourceId) {
          row.status = 'resolved';
          row.resolved_ms = Math.max(row.last_seen_ms, resolvedAt);
          row.resolution_code = 'SOURCE_CHANGED';
          affected += 1;
        }
      }
      return [{ affectedRows: affected }];
    }
    if (sql.includes('AS active_count')) {
      const activeCount = rows.filter((r) => r.status === 'active').length;
      const resolvedCount = rows.filter((r) => r.status === 'resolved').length;
      return [[{ active_count: activeCount, resolved_count: resolvedCount }]];
    }
    if (sql.includes('FROM hertzbeat_integration_incidents')) {
      const hasWhere = sql.includes('WHERE status = ?');
      const status = hasWhere ? params[0] : 'all';
      const limit = Number(hasWhere ? params[1] : params[0]);
      const offset = Number(hasWhere ? params[2] : params[1]);
      let filtered = status === 'all' ? [...rows] : rows.filter((r) => r.status === status);
      filtered.sort((a, b) => {
        if (status === 'active') {
          const sev = (a.severity === 'critical' ? 0 : 1) - (b.severity === 'critical' ? 0 : 1);
          if (sev !== 0) return sev;
          return b.last_seen_ms - a.last_seen_ms || b.id - a.id;
        }
        if (status === 'resolved') {
          return (b.resolved_ms ?? 0) - (a.resolved_ms ?? 0) || b.last_seen_ms - a.last_seen_ms || b.id - a.id;
        }
        const st = (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1);
        if (st !== 0) return st;
        return b.last_seen_ms - a.last_seen_ms || b.id - a.id;
      });
      return [filtered.slice(offset, offset + limit).map((r) => ({ ...r }))];
    }
    return [[{ id: 1 }]];
  });

  const connection = {
    execute,
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
    release: vi.fn(),
  };

  const pool = {
    execute,
    getConnection: vi.fn(async () => connection),
  } as unknown as Pool;

  return { pool, rows, checkpoints, execute };
}

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return Object.freeze({
    userId: 101,
    username: 'ops-viewer',
    roles: Object.freeze(['viewer']),
    permissions: Object.freeze(['alert:view']),
    sessionVersion: 1,
    instanceScopes: Object.freeze({}),
    requestId: 'req-incident-test',
    ...overrides,
  });
}

describe('HertzBeat integration incidents: sanitization & direct-reader classification', () => {
  it('enforces closed reasonCode and summary allowlists on write and read, stripping secrets/raw upstream payloads', async () => {
    const { pool, rows } = createInMemoryIncidentPool();
    const untrustedPayload = ['UNTRUSTED_UPSTREAM_BODY', 'sensitive-credential-marker', 'internal-host-10.0.0.9:1157'].join(' ');

    expect(sanitizeIncidentReasonCode('upstream_unavailable', untrustedPayload)).toBe('HERTZBEAT_UPSTREAM_UNAVAILABLE');
    expect(sanitizeIncidentReasonCode('auth_failed', 'HERTZBEAT_UPSTREAM_HTTP_5XX')).toBe('HERTZBEAT_AUTH_FAILED');
    expect(classifySyncLaneError(new Error(untrustedPayload))).toEqual({
      kind: 'upstream_unavailable',
      reasonCode: 'HERTZBEAT_UPSTREAM_UNAVAILABLE',
    });

    await recordActiveIntegrationIncident(pool, {
      sourceId: 'hb-main',
      kind: 'auth_failed',
      reasonCode: untrustedPayload,
      observedAt: 1_700_000_000_000,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].reason_code).toBe('HERTZBEAT_AUTH_FAILED');
    expect(rows[0].summary).toBe(incidentSummaryForCode('HERTZBEAT_AUTH_FAILED'));
    expect(JSON.stringify(rows[0])).not.toContain('sensitive-credential-marker');
    expect(JSON.stringify(rows[0])).not.toContain('10.0.0.9');

    // Defense-in-depth on read: even if DB row were tampered, projected output stays allowlisted.
    rows[0].reason_code = untrustedPayload;
    rows[0].summary = `raw upstream dump ${untrustedPayload}`;
    const page = await listIntegrationIncidents(pool, { status: 'active', limit: 20, offset: 0 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0].reasonCode).toBe('HERTZBEAT_AUTH_FAILED');
    expect(page.items[0].summary).toBe(incidentSummaryForCode('HERTZBEAT_AUTH_FAILED'));
    expect(JSON.stringify(page)).not.toContain('sensitive-credential-marker');
    expect(JSON.stringify(page)).not.toContain('10.0.0.9');
  });

  it('direct-reader throws HertzBeatReadError with backward-compatible message while distinguishing auth_failed vs HTTP 5xx', async () => {
    let status = 401;
    const mockFetch = vi.fn<typeof fetch>(async () => new Response('secret-upstream-body-password=123', { status }));
    const client = new HertzBeatClient({
      origin: 'http://127.0.0.1:1157',
      auth: { mode: 'token', token: 'fixture-token' },
      request: mockFetch,
    });
    const reader = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [] });

    let captured: unknown;
    try {
      await reader.read('alerts', { page: 0, pageSize: 100 });
    } catch (error) {
      captured = error;
    }
    expect(captured).toBeInstanceOf(HertzBeatReadError);
    expect((captured as Error).message).toBe('HERTZBEAT_READ_UNAVAILABLE');
    expect(classifySyncLaneError(captured)).toEqual({
      kind: 'auth_failed',
      reasonCode: 'HERTZBEAT_AUTH_FAILED',
    });

    status = 503;
    try {
      await reader.read('alerts', { page: 0, pageSize: 100 });
    } catch (error) {
      captured = error;
    }
    expect(captured).toBeInstanceOf(HertzBeatReadError);
    expect((captured as Error).message).toBe('HERTZBEAT_READ_UNAVAILABLE');
    expect(classifySyncLaneError(captured)).toEqual({
      kind: 'upstream_unavailable',
      reasonCode: 'HERTZBEAT_UPSTREAM_HTTP_5XX',
    });
  });
});

describe('HertzBeat integration incidents: debounce, dedup, auto-resolution, and lifecycle convergence', () => {
  it('debounces upstream_unavailable (3 ticks), dedupes repeated failures, continues across restart, and auto-resolves on recovery', async () => {
    const { pool, rows } = createInMemoryIncidentPool();
    let clock = 1_700_000_000_000;
    let mode: 'ok' | 'fail503' = 'fail503';

    const reader = {
      read: vi.fn(async (_op: string, args: any) => {
        if (mode === 'fail503') {
          throw new HertzBeatReadError('upstream_unavailable', 'HERTZBEAT_UPSTREAM_HTTP_5XX');
        }
        return { content: [], size: args.pageSize, number: args.page, totalElements: 0, last: true };
      }),
    };

    const tracker = createHertzBeatIntegrationIncidentTracker({ upstreamFailureThreshold: 3 });
    const sync = createHertzBeatEventSync({
      sourceId: 'hb-main',
      reader: reader as any,
      bindings: [],
      rules: [],
      pool: () => pool,
      now: () => clock,
      incidentTracker: tracker,
    });

    // Ticks 1 & 2: transient blips should NOT open an incident yet (even though 2 lanes fail each tick)
    await sync.run();
    clock += 30_000;
    await sync.run();
    expect(rows).toHaveLength(0);

    // Tick 3: reaches threshold -> opens 1 active upstream_unavailable incident
    clock += 30_000;
    await sync.run();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source_id: 'hb-main',
      incident_kind: 'upstream_unavailable',
      status: 'active',
      severity: 'critical',
      reason_code: 'HERTZBEAT_UPSTREAM_HTTP_5XX',
      occurrence_count: 1,
      consecutive_failures: 3,
      resolved_ms: null,
    });

    // Tick 4: dedupes into the SAME active row
    clock += 30_000;
    await sync.run();
    expect(rows).toHaveLength(1);
    expect(rows[0].occurrence_count).toBe(2);
    expect(rows[0].consecutive_failures).toBe(4);
    expect(rows[0].last_seen_ms).toBe(clock);

    // Simulated process restart with fresh tracker: updates active DB incident on very 1st failing tick
    const restartedTracker = createHertzBeatIntegrationIncidentTracker({ upstreamFailureThreshold: 3 });
    const restartedSync = createHertzBeatEventSync({
      sourceId: 'hb-main',
      reader: reader as any,
      bindings: [],
      rules: [],
      pool: () => pool,
      now: () => clock,
      incidentTracker: restartedTracker,
    });
    clock += 30_000;
    await restartedSync.run();
    expect(rows).toHaveLength(1);
    expect(rows[0].occurrence_count).toBe(3);
    expect(rows[0].consecutive_failures).toBe(5);

    // Recovery tick: auto-resolves active incident with RECOVERED
    mode = 'ok';
    clock += 30_000;
    await restartedSync.run();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'resolved',
      resolved_ms: clock,
      resolution_code: 'RECOVERED',
    });
  });

  it('tracks auth_failed immediately without creating spurious upstream_unavailable and auto-resolves on recovery', async () => {
    const { pool, rows } = createInMemoryIncidentPool();
    let clock = 1_700_000_000_000;
    const tracker = createHertzBeatIntegrationIncidentTracker();

    const authErr = new HertzBeatReadError('auth_failed', 'HERTZBEAT_AUTH_FAILED');
    await tracker.recordSyncTick(pool, {
      sourceId: 'hb-auth',
      observedAt: clock,
      lanes: [
        { lane: 'alert', ok: false, error: authErr },
        { lane: 'group', ok: false, error: authErr },
      ],
      observation: {
        upstreamStatus: 'unavailable',
        lastSuccessAt: null,
        lastCompleteAt: null,
        scanStatus: 'unavailable',
        lastCheckedAt: clock,
        observedAt: clock,
      },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      incident_kind: 'auth_failed',
      status: 'active',
      severity: 'critical',
      reason_code: 'HERTZBEAT_AUTH_FAILED',
      occurrence_count: 1,
    });

    // Repeated auth failure dedupes
    clock += 30_000;
    await tracker.recordSyncTick(pool, {
      sourceId: 'hb-auth',
      observedAt: clock,
      lanes: [
        { lane: 'alert', ok: false, error: authErr },
        { lane: 'group', ok: false, error: authErr },
      ],
      observation: {
        upstreamStatus: 'unavailable',
        lastSuccessAt: null,
        lastCompleteAt: null,
        scanStatus: 'unavailable',
        lastCheckedAt: clock,
        observedAt: clock,
      },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].occurrence_count).toBe(2);

    // Credentials fixed -> auto-resolves
    clock += 30_000;
    await tracker.recordSyncTick(pool, {
      sourceId: 'hb-auth',
      observedAt: clock,
      lanes: [
        { lane: 'alert', ok: true },
        { lane: 'group', ok: true },
      ],
      observation: {
        upstreamStatus: 'fresh',
        lastSuccessAt: clock,
        lastCompleteAt: clock,
        scanStatus: 'complete',
        lastCheckedAt: clock,
        observedAt: clock,
      },
    });
    expect(rows[0]).toMatchObject({
      status: 'resolved',
      resolved_ms: clock,
      resolution_code: 'RECOVERED',
    });
  });

  it('detects sync_stale, sync_incomplete (with bootstrap grace), and low-frequency warehouse_unavailable with auto-recovery', async () => {
    const { pool, rows } = createInMemoryIncidentPool();
    let clock = 1_700_000_000_000;
    let warehouseAvailable = false;
    const probeWarehouse = vi.fn(async () => ({ kind: 'found' as const, data: { available: warehouseAvailable } }));

    const tracker = createHertzBeatIntegrationIncidentTracker({
      syncStaleThresholdMs: 120_000,
      syncCompleteStaleMs: 1_800_000,
      syncIncompleteGraceMs: 600_000,
      warehouseProbeIntervalMs: 120_000,
    });

    // Tick 1: first multi-page sweep (lastCompleteAt = null) -> should NOT open sync_incomplete yet,
    // DOES probe warehouse once and opens warehouse_unavailable because available === false.
    await tracker.recordSyncTick(pool, {
      sourceId: 'hb-1',
      observedAt: clock,
      lanes: [{ lane: 'alert', ok: true }, { lane: 'group', ok: true }],
      observation: {
        upstreamStatus: 'stale',
        lastSuccessAt: clock,
        lastCompleteAt: null,
        scanStatus: 'incomplete',
        lastCheckedAt: clock,
        observedAt: clock,
      },
      probeWarehouse,
    });
    expect(probeWarehouse).toHaveBeenCalledTimes(1);
    expect(rows.map((r) => [r.incident_kind, r.status])).toEqual([['warehouse_unavailable', 'active']]);

    // Tick 2 (+30s): within warehouse probe cadence -> does NOT re-probe warehouse yet.
    // Also simulates sync_stale (lastSuccessAt lagged by 180s).
    clock += 30_000;
    await tracker.recordSyncTick(pool, {
      sourceId: 'hb-1',
      observedAt: clock,
      lanes: [{ lane: 'alert', ok: true }, { lane: 'group', ok: true }],
      observation: {
        upstreamStatus: 'stale',
        lastSuccessAt: clock - 180_000,
        lastCompleteAt: null,
        scanStatus: 'incomplete',
        lastCheckedAt: clock,
        observedAt: clock,
      },
      probeWarehouse,
    });
    expect(probeWarehouse).toHaveBeenCalledTimes(1);
    expect(rows.filter((r) => r.status === 'active').map((r) => r.incident_kind).sort()).toEqual([
      'sync_stale',
      'warehouse_unavailable',
    ]);

    // Tick 3 (+10m): exceeds syncIncompleteGraceMs -> opens sync_incomplete, AND warehouse probe window elapsed -> dedupes warehouse_unavailable
    clock += 600_000;
    await tracker.recordSyncTick(pool, {
      sourceId: 'hb-1',
      observedAt: clock,
      lanes: [{ lane: 'alert', ok: true }, { lane: 'group', ok: true }],
      observation: {
        upstreamStatus: 'stale',
        lastSuccessAt: clock,
        lastCompleteAt: null,
        scanStatus: 'incomplete',
        lastCheckedAt: clock,
        observedAt: clock,
      },
      probeWarehouse,
    });
    expect(probeWarehouse).toHaveBeenCalledTimes(2);
    // sync_stale recovered because lastSuccessAt is fresh; sync_incomplete opened; warehouse_unavailable incremented
    const byKind = Object.fromEntries(rows.map((r) => [r.incident_kind, r]));
    expect(byKind.sync_stale.status).toBe('resolved');
    expect(byKind.sync_incomplete.status).toBe('active');
    expect(byKind.warehouse_unavailable.status).toBe('active');
    expect(byKind.warehouse_unavailable.occurrence_count).toBe(2);

    // Tick 4 (+120s): scan finishes complete AND warehouse becomes available -> both auto-resolve!
    warehouseAvailable = true;
    clock += 120_000;
    await tracker.recordSyncTick(pool, {
      sourceId: 'hb-1',
      observedAt: clock,
      lanes: [{ lane: 'alert', ok: true }, { lane: 'group', ok: true }],
      observation: {
        upstreamStatus: 'fresh',
        lastSuccessAt: clock,
        lastCompleteAt: clock,
        scanStatus: 'complete',
        lastCheckedAt: clock,
        observedAt: clock,
      },
      probeWarehouse,
    });
    expect(probeWarehouse).toHaveBeenCalledTimes(3);
    expect(rows.every((r) => r.status === 'resolved' && r.resolution_code === 'RECOVERED')).toBe(true);
  });

  it('converges active incidents on sourceId switch, integration disable, and unusable credentials', async () => {
    const { pool, rows } = createInMemoryIncidentPool();
    let clock = 1_700_000_000_000;
    let state: 'hb-a-auth-fail' | 'hb-b-ok' | 'disabled' | 'unusable' | 'error' = 'hb-a-auth-fail';

    const tracker = createHertzBeatIntegrationIncidentTracker();
    const dynamicSync = createDynamicHertzBeatEventSync(
      async () => {
        if (state === 'disabled' || state === 'unusable' || state === 'error') return undefined;
        const sourceId = state === 'hb-a-auth-fail' ? 'hb-a' : 'hb-b';
        return {
          sourceId,
          sourceKey: `${sourceId}|http://127.0.0.1:1157`,
          reader: {
            read: vi.fn(async (_op: string, args: any) => {
              if (state === 'hb-a-auth-fail') throw new HertzBeatReadError('auth_failed', 'HERTZBEAT_AUTH_FAILED');
              return { content: [], size: args.pageSize, number: args.page, totalElements: 0, last: true };
            }),
          },
          bindings: [],
          rules: [],
          pool: () => pool,
          now: () => clock,
        };
      },
      undefined,
      {
        incidentTracker: tracker,
        pool: () => pool,
        inspectConfigState: async () => (state === 'disabled' ? 'disabled' : state === 'unusable' ? 'unusable' : state === 'error' ? 'error' : 'enabled'),
        readUnusableSourceId: async () => 'hb-b',
        now: () => clock,
      },
    );

    // 1. hb-a fails auth
    await dynamicSync.run();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source_id: 'hb-a', incident_kind: 'auth_failed', status: 'active' });

    // 2. Switch sourceId to hb-b -> hb-a incident converges with SOURCE_CHANGED
    state = 'hb-b-ok';
    clock += 30_000;
    await dynamicSync.run();
    expect(rows[0]).toMatchObject({
      source_id: 'hb-a',
      status: 'resolved',
      resolved_ms: clock,
      resolution_code: 'SOURCE_CHANGED',
    });

    // 3. Credentials become unusable while enabled -> records auth_failed (HERTZBEAT_CREDENTIALS_UNUSABLE)
    state = 'unusable';
    clock += 30_000;
    await dynamicSync.run();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      source_id: 'hb-b',
      incident_kind: 'auth_failed',
      reason_code: 'HERTZBEAT_CREDENTIALS_UNUSABLE',
      status: 'active',
    });

    // 4. Transient DB error during config inspection -> does NOT falsely resolve active incident
    state = 'error';
    clock += 30_000;
    await dynamicSync.run();
    expect(rows[1].status).toBe('active');

    // 5. Integration explicitly disabled -> converges active incident with INTEGRATION_DISABLED
    state = 'disabled';
    clock += 30_000;
    await dynamicSync.run();
    expect(rows[1]).toMatchObject({
      status: 'resolved',
      resolved_ms: clock,
      resolution_code: 'INTEGRATION_DISABLED',
    });
  });
});

describe('GET /api/monitoring/hertzbeat/integration-incidents route security & contract', () => {
  async function createRouteApp(options: {
    actor?: ActorContext;
    liveActor?: ActorContext | 'auth_error' | 'revoke_on_second_check';
    enabled?: boolean;
    poolAvailable?: boolean;
  }) {
    const { pool, rows } = createInMemoryIncidentPool();
    const app = Fastify();
    let revalidateCalls = 0;
    const access = {
      locked: vi.fn(async (_conn: any, actor: ActorContext) => {
        revalidateCalls += 1;
        if (options.liveActor === 'auth_error') throw new ActorAuthenticationError();
        if (options.liveActor === 'revoke_on_second_check') {
          return revalidateCalls >= 2 ? makeActor({ permissions: [] }) : actor;
        }
        return options.liveActor ?? actor;
      }),
      readResource: vi.fn(async () => true),
      readScope: vi.fn(async () => true),
    };
    const verify = async (request: any) => {
      if (options.actor) request.user = options.actor;
    };
    const poolProvider = () => (options.poolAvailable === false ? null : pool);
    registerHertzBeatEventRoutes(
      app,
      verify,
      options.enabled === false
        ? async () => undefined
        : {
          sourceId: 'hb-route',
          reader: { read: vi.fn() },
          bindings: [],
          rules: [],
          pool: poolProvider,
        },
      access,
      undefined,
      false,
      poolProvider,
    );
    return { app, pool, rows, access };
  }

  it('denies unauthenticated, service actors, resource-bounded actors, and insufficient permissions with no-store', async () => {
    const cases: Array<{ name: string; actor?: ActorContext; expectedStatus: number }> = [
      { name: 'unauthenticated', actor: undefined, expectedStatus: 401 },
      { name: 'service actor with admin:*', actor: makeActor({ principalKind: 'service', permissions: ['admin:*', 'config:view', 'alert:view'] }), expectedStatus: 403 },
      { name: 'resource-bounded actor with alert:view', actor: makeActor({ permissions: ['alert:view', 'config:view'], resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } }), expectedStatus: 403 },
      { name: 'human with only metric:view', actor: makeActor({ permissions: ['metric:view', 'chat:view'] }), expectedStatus: 403 },
    ];

    for (const c of cases) {
      const { app } = await createRouteApp({ actor: c.actor });
      const res = await app.inject({ method: 'GET', url: hertzBeatIntegrationIncidentsPath });
      expect(res.statusCode, c.name).toBe(c.expectedStatus);
      expect(res.headers['cache-control'], c.name).toBe('private, no-store');
      await app.close();
    }
  });

  it('enforces real-time permission and session revalidation (before and after read)', async () => {
    // Live permission revoked before read
    const revokedBefore = await createRouteApp({
      actor: makeActor({ permissions: ['alert:view'] }),
      liveActor: makeActor({ permissions: ['metric:view'] }),
    });
    const r1 = await revokedBefore.app.inject({ method: 'GET', url: hertzBeatIntegrationIncidentsPath });
    expect(r1.statusCode).toBe(403);
    expect(r1.headers['cache-control']).toBe('private, no-store');
    await revokedBefore.app.close();

    // Live permission revoked mid-request (second check)
    const revokedAfter = await createRouteApp({
      actor: makeActor({ permissions: ['config:view'] }),
      liveActor: 'revoke_on_second_check',
    });
    const r2 = await revokedAfter.app.inject({ method: 'GET', url: hertzBeatIntegrationIncidentsPath });
    expect(r2.statusCode).toBe(403);
    await revokedAfter.app.close();

    // Session revoked (ActorAuthenticationError) -> 401
    const sessionRevoked = await createRouteApp({
      actor: makeActor({ permissions: ['config:view'] }),
      liveActor: 'auth_error',
    });
    const r3 = await sessionRevoked.app.inject({ method: 'GET', url: hertzBeatIntegrationIncidentsPath });
    expect(r3.statusCode).toBe(401);
    await sessionRevoked.app.close();
  });

  it('allows human config:view, alert:view, and admin:* with strict query validation, pagination, and disabled history read', async () => {
    for (const perms of [['config:view'], ['alert:view'], ['admin:*']]) {
      const { app, pool } = await createRouteApp({ actor: makeActor({ permissions: perms }) });
      await recordActiveIntegrationIncident(pool, {
        sourceId: 'hb-route',
        kind: 'warehouse_unavailable',
        observedAt: 1_700_000_000_000,
      });
      const res = await app.inject({ method: 'GET', url: `${hertzBeatIntegrationIncidentsPath}?status=active&limit=10&offset=0` });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.json()).toMatchObject({
        enabled: true,
        sourceId: 'hb-route',
        activeCount: 1,
        resolvedCount: 0,
        total: 1,
        nextOffset: null,
        items: [expect.objectContaining({
          incidentKind: 'warehouse_unavailable',
          reasonCode: 'HERTZBEAT_WAREHOUSE_UNAVAILABLE',
          status: 'active',
        })],
      });
      await app.close();
    }

    // Rejects invalid / unknown query parameters (fail-closed)
    const { app, pool } = await createRouteApp({ actor: makeActor({ permissions: ['config:view'] }), enabled: false });
    await recordActiveIntegrationIncident(pool, {
      sourceId: 'hb-old',
      kind: 'auth_failed',
      observedAt: 1_700_000_000_000,
    });
    const invalidUrls = [
      `${hertzBeatIntegrationIncidentsPath}?unknown=1`,
      `${hertzBeatIntegrationIncidentsPath}?status=open`,
      `${hertzBeatIntegrationIncidentsPath}?limit=0`,
      `${hertzBeatIntegrationIncidentsPath}?limit=51`,
      `${hertzBeatIntegrationIncidentsPath}?offset=-1`,
      `${hertzBeatIntegrationIncidentsPath}?status=active&status=resolved`,
    ];
    for (const url of invalidUrls) {
      const bad = await app.inject({ method: 'GET', url });
      expect(bad.statusCode, url).toBe(400);
      expect(bad.headers['cache-control']).toBe('private, no-store');
    }

    // Disabled integration still revalidates actor and serves persisted history with enabled: false
    const disabledRes = await app.inject({ method: 'GET', url: `${hertzBeatIntegrationIncidentsPath}?status=all` });
    expect(disabledRes.statusCode).toBe(200);
    expect(disabledRes.json()).toMatchObject({
      enabled: false,
      sourceId: null,
      activeCount: 1,
      total: 1,
    });
    await app.close();

    // Missing DB pool fails closed with 503
    const unavailable = await createRouteApp({ actor: makeActor({ permissions: ['alert:view'] }), poolAvailable: false });
    const r503 = await unavailable.app.inject({ method: 'GET', url: hertzBeatIntegrationIncidentsPath });
    expect(r503.statusCode).toBe(503);
    expect(r503.headers['cache-control']).toBe('private, no-store');
    await unavailable.app.close();
  });
});
