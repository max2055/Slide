import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import type { HertzBeatBinding } from './bindings.js';
import { eventPageSize, parseEventPage } from './events-source.js';
import { createHertzBeatEventSync } from './events-sync.js';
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
  it('reads tail sentinel #1 under multi-page continuous 30s head replacement without falsely claiming full completion', async () => {
    let clock = 1_700_000_000_000;
    const total = eventPageSize * 2 + 1;
    let nextId = total + 1;
    const alerts = [
      ...Array.from({ length: total - 1 }, (_, i) => makeAlert(total - i, clock - (i + 1) * 1000)),
      makeAlert(1, clock - (total + 10) * 1000), // tail sentinel at index eventPageSize * 2 (page 2)
    ];

    const { pool, checkpoints, seenAlertIds } = createInMemorySyncPool();
    const reader = {
      read: vi.fn(async (op: string, args: any) => {
        const pageSize = Number(args.pageSize ?? eventPageSize);
        if (op === 'groups') {
          return { content: [], size: pageSize, number: args.page, totalElements: 0, last: true };
        }
        const page = Number(args.page ?? 0);
        const start = page * pageSize;
        const slice = alerts.slice(start, start + pageSize);
        return {
          content: slice,
          size: pageSize,
          number: page,
          totalElements: alerts.length,
          last: (page + 1) * pageSize >= alerts.length,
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

    expect(reader.read).toHaveBeenCalledWith('alerts', expect.objectContaining({ pageSize: 100 }));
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
        const pageSize = Number(args.pageSize ?? eventPageSize);
        if (op === 'groups') {
          return { content: [], size: pageSize, number: args.page, totalElements: 0, last: true };
        }
        const page = Number(args.page ?? 0);
        const slice = alerts.slice(page * pageSize, page * pageSize + pageSize);
        return {
          content: slice,
          size: pageSize,
          number: page,
          totalElements: alerts.length,
          last: (page + 1) * pageSize >= alerts.length,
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

  it('uses eventPageSize=100 and rejects mismatched upstream page sizes in parseEventPage', () => {
    const now = 1_700_000_000_000;
    expect(eventPageSize).toBe(100);
    const fullPage = Array.from({ length: 100 }, (_, i) => makeAlert(200 - i, now - (i + 1) * 1000));
    const parsed = parseEventPage('alert', { content: fullPage, size: 100, number: 0, totalElements: 101, last: false }, 0, now);
    expect(parsed.items).toHaveLength(100);
    expect(parsed.last).toBe(false);
    expect(() => parseEventPage('alert', { content: fullPage.slice(0, 25), size: 25, number: 0, totalElements: 25, last: true }, 0, now))
      .toThrow('HERTZBEAT_EVENT_PAGE_INVALID');
    expect(() => parseEventPage('alert', { content: fullPage, size: 100, number: 0, totalElements: 100, last: false }, 0, now))
      .toThrow('HERTZBEAT_EVENT_PAGE_INVALID');
  });
});

describe('2A Monitoring summary composite key', () => {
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
