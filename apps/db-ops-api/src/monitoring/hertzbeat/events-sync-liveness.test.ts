import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import type { HertzBeatBinding } from './bindings.js';
import { createHertzBeatEventSync } from './events-sync.js';
import { createManagedBindingCache } from './managed-binding-cache.js';
import { monitoringSummaryCacheKey } from './monitoring-summary.js';

const sourceId = 'hb-liveness';
const baseBinding: HertzBeatBinding = {
  sourceId,
  monitorId: 101,
  app: 'postgresql',
  resourceKind: 'instance',
  resourceId: 11,
  resourceHost: '10.0.0.11',
  resourcePort: 5432,
  monitorHost: '10.0.0.11',
  monitorPort: 5432,
  monitorInstance: '10.0.0.11:5432',
  verifiedFromMs: 1_000,
  historyFromMs: 1_000,
  monitorRevision: '2026-12-13T00:00:00',
  managed: true,
};

function makeAlert(id: number, startAt: number) {
  return {
    id,
    fingerprint: `fp-${id}`,
    startAt,
    activeAt: startAt,
    endAt: null,
    status: 'firing',
    labels: { severity: 'warning', instance: baseBinding.monitorInstance, __monitor_id__: String(baseBinding.monitorId) },
  };
}

function createInMemorySyncPool() {
  const checkpoints = new Map<string, any>();
  const seenAlertIds = new Set<number>();
  const execute = vi.fn(async (sql: string, params: any[] = []) => {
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
      const rows = [...checkpoints.values()].filter(r => r.source_id === params[0]).map(r => ({ ...r }));
      return [rows];
    }
    if (sql.includes('INSERT INTO hertzbeat_alert_occurrences')) {
      seenAlertIds.add(Number(params[1]));
      return [{ affectedRows: 1 }];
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
  return { pool, checkpoints, seenAlertIds };
}

describe('2A HertzBeat event sync liveness under continuous head churn', () => {
  it('reads tail sentinel #1 under 51-item continuous 30s head replacement without falsely claiming full completion', async () => {
    let clock = 1_700_000_000_000;
    let nextId = 52;
    const alerts = [
      ...Array.from({ length: 50 }, (_, i) => makeAlert(51 - i, clock - (i + 1) * 1000)),
      makeAlert(1, clock - 60_000), // tail sentinel at index 50 (page 2)
    ];

    const { pool, checkpoints, seenAlertIds } = createInMemorySyncPool();
    const reader = {
      read: vi.fn(async (op: string, args: any) => {
        if (op === 'groups') {
          return { content: [], size: 25, number: args.page, totalElements: 0, last: true };
        }
        const page = Number(args.page ?? 0);
        const start = page * 25;
        const slice = alerts.slice(start, start + 25);
        return {
          content: slice,
          size: 25,
          number: page,
          totalElements: alerts.length,
          last: (page + 1) * 25 >= alerts.length,
        };
      }),
    };

    const sync = createHertzBeatEventSync({
      sourceId,
      reader: reader as any,
      bindings: [baseBinding],
      rules: [],
      pool: () => pool,
      now: () => clock,
    });

    for (let round = 0; round < 10; round++) {
      await sync.run();
      clock += 30_000;
      // Continuously replace head item while preserving tail sentinel #1
      alerts.splice(0, 1);
      alerts.unshift(makeAlert(nextId++, clock - 500));
    }

    // Tail sentinel #1 MUST have been read even though every poll saw a new head
    expect(seenAlertIds.has(1)).toBe(true);
    // Coverage honesty: last_complete_ms remains null during uninterrupted head churn
    expect(checkpoints.get(`${sourceId}:alert`)?.last_complete_ms).toBeNull();
  });

  it('reaches tail sentinel #1 across 500 growing alerts (+1 every 15s) within bounded rounds', async () => {
    let clock = 1_700_000_000_000;
    let nextId = 501;
    const alerts = Array.from({ length: 500 }, (_, i) => makeAlert(500 - i, clock - (i + 1) * 1000));
    const { pool, seenAlertIds } = createInMemorySyncPool();
    const reader = {
      read: vi.fn(async (op: string, args: any) => {
        if (op === 'groups') {
          return { content: [], size: 25, number: args.page, totalElements: 0, last: true };
        }
        const page = Number(args.page ?? 0);
        const slice = alerts.slice(page * 25, page * 25 + 25);
        return {
          content: slice,
          size: 25,
          number: page,
          totalElements: alerts.length,
          last: (page + 1) * 25 >= alerts.length,
        };
      }),
    };

    const sync = createHertzBeatEventSync({
      sourceId,
      reader: reader as any,
      bindings: [baseBinding],
      rules: [],
      pool: () => pool,
      now: () => clock,
    });

    for (let round = 0; round < 25; round++) {
      await sync.run();
      clock += 15_000;
      alerts.unshift(makeAlert(nextId++, clock - 200));
    }

    expect(seenAlertIds.has(1)).toBe(true);
    expect(seenAlertIds.has(520)).toBe(true);
  });
});

describe('2A Managed binding cache (reader-server) & summary composite key', () => {
  it('coalesces 10 consecutive /v1/read binding checks into 1 SQL query and invalidates immediately on write', async () => {
    let clock = 10_000;
    const execute = vi.fn(async () => [[]]);
    const cache = createManagedBindingCache({ execute }, [], { ttlMs: 2_000, now: () => clock });

    for (let i = 0; i < 10; i++) {
      const res = await cache.load();
      expect(res.bindings).toEqual([]);
    }
    expect(execute).toHaveBeenCalledTimes(1);

    // Write invalidation forces immediate fresh read even within TTL
    cache.invalidate();
    await cache.load();
    expect(execute).toHaveBeenCalledTimes(2);

    // After TTL expiry, loads fresh bindings
    clock += 2_500;
    await cache.load();
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it('produces identical composite keys for freshly deserialized managed binding copies and distinct keys on revision/host change', () => {
    const copyA = structuredClone(baseBinding);
    const copyB = structuredClone(baseBinding);
    expect(copyA).not.toBe(copyB);
    expect(monitoringSummaryCacheKey(copyA)).toBe(monitoringSummaryCacheKey(copyB));
    expect(monitoringSummaryCacheKey({ ...copyA, monitorRevision: '2026-12-13T01:00:00' }))
      .not.toBe(monitoringSummaryCacheKey(copyA));
    expect(monitoringSummaryCacheKey({ ...copyA, monitorHost: '10.0.0.99' }))
      .not.toBe(monitoringSummaryCacheKey(copyA));
  });
});
