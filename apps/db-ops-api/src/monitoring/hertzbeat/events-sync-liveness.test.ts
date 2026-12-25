import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import type { HertzBeatBinding } from './bindings.js';
import { eventPageSize, parseEventPage } from './events-source.js';
import { createHertzBeatEventSync } from './events-sync.js';
import { monitoringSummaryCacheKey } from './monitoring-summary.js';

const sourceId = 'hb-liveness';
const baseBinding: HertzBeatBinding = {
  sourceId, monitorId: 101, app: 'postgresql', resourceKind: 'instance', resourceId: 11,
  resourceHost: '10.0.0.11', resourcePort: 5432, monitorHost: '10.0.0.11', monitorPort: 5432,
  monitorInstance: '10.0.0.11:5432', verifiedFromMs: 1_000, historyFromMs: 1_000, monitorRevision: '2026-12-13T00:00:00', managed: true,
};
const makeAlert = (id: number, startAt: number) => ({
  id, fingerprint: `fp-${id}`, startAt, activeAt: startAt, endAt: null, status: 'firing',
  labels: { severity: 'warning', instance: baseBinding.monitorInstance, __monitor_id__: String(baseBinding.monitorId) },
});

function createInMemorySyncPool() {
  const checkpoints = new Map<string, any>(), seenAlertIds = new Set<number>();
  const execute = vi.fn(async (sql: string, params: any[] = []) => {
    if (sql.includes('INSERT IGNORE INTO hertzbeat_alert_sync')) {
      const k = `${params[0]}:${params[1]}`;
      if (!checkpoints.has(k)) checkpoints.set(k, { source_id: params[0], lane: params[1], generation: 1, next_page: 0, last_success_ms: null, last_failure_ms: null, last_complete_ms: null, head_hash: null, prior_page_hash: null, source_total: null });
      return [{ affectedRows: 1 }];
    }
    if (sql.includes('FROM hertzbeat_alert_sync WHERE source_id = ? AND lane = ?')) { const r = checkpoints.get(`${params[0]}:${params[1]}`); return [r ? [{ ...r }] : []]; }
    if (sql.includes('FROM hertzbeat_alert_sync WHERE source_id = ?')) return [[...checkpoints.values()].filter(r => r.source_id === params[0]).map(r => ({ ...r }))];
    if (sql.includes('INSERT INTO hertzbeat_alert_occurrences')) { seenAlertIds.add(Number(params[1])); return [{ affectedRows: 1 }]; }
    if (sql.includes('UPDATE hertzbeat_alert_sync') && sql.includes('SET generation = ?')) {
      const k = `${params[8]}:${params[9]}`, ex = checkpoints.get(k)!, c = params[6];
      checkpoints.set(k, { ...ex, generation: params[0], next_page: params[1], head_hash: params[2], prior_page_hash: params[3], source_total: params[4], last_success_ms: params[5], last_complete_ms: c === 'complete' ? params[7] : c === 'restart' ? null : ex.last_complete_ms, last_failure_ms: null });
      return [{ affectedRows: 1 }];
    }
    return [[{ id: 1 }]];
  });
  const conn = { execute, beginTransaction: vi.fn(async () => {}), commit: vi.fn(async () => {}), rollback: vi.fn(async () => {}), release: vi.fn() };
  return { pool: { execute, getConnection: vi.fn(async () => conn) } as unknown as Pool, checkpoints, seenAlertIds };
}
const makeReader = (alerts: ReturnType<typeof makeAlert>[]) => ({
  read: vi.fn(async (op: string, args: any) => {
    const ps = Number(args.pageSize ?? eventPageSize);
    if (op === 'groups') return { content: [], size: ps, number: args.page, totalElements: 0, last: true };
    const p = Number(args.page ?? 0), s = p * ps;
    return { content: alerts.slice(s, s + ps), size: ps, number: p, totalElements: alerts.length, last: s + ps >= alerts.length };
  }),
});

describe('2A HertzBeat event sync liveness and summary cache key', () => {
  it('reads tail sentinel #1 under continuous head replacement and growing 500-alert streams without faking completion', async () => {
    let clock = 1_700_000_000_000;
    const total = eventPageSize * 2 + 1; let nextId = total + 1;
    const alerts1 = [...Array.from({ length: total - 1 }, (_, i) => makeAlert(total - i, clock - (i + 1) * 1000)), makeAlert(1, clock - (total + 10) * 1000)];
    const m1 = createInMemorySyncPool(), r1 = makeReader(alerts1);
    const sync1 = createHertzBeatEventSync({ sourceId, reader: r1 as any, bindings: [baseBinding], rules: [], pool: () => m1.pool, now: () => clock });
    for (let i = 0; i < 10; i++) { await sync1.run(); clock += 30_000; alerts1.splice(0, 1); alerts1.unshift(makeAlert(nextId++, clock - 500)); }
    expect(r1.read).toHaveBeenCalledWith('alerts', expect.objectContaining({ pageSize: 100 }));
    expect([m1.seenAlertIds.has(1), m1.checkpoints.get(`${sourceId}:alert`)?.last_complete_ms]).toEqual([true, null]);

    let clock2 = 1_700_000_000_000, nextId2 = 501;
    const alerts2 = Array.from({ length: 500 }, (_, i) => makeAlert(500 - i, clock2 - (i + 1) * 1000));
    const m2 = createInMemorySyncPool(), r2 = makeReader(alerts2);
    const sync2 = createHertzBeatEventSync({ sourceId, reader: r2 as any, bindings: [baseBinding], rules: [], pool: () => m2.pool, now: () => clock2 });
    for (let i = 0; i < 25; i++) { await sync2.run(); clock2 += 15_000; alerts2.unshift(makeAlert(nextId2++, clock2 - 200)); }
    expect([m2.seenAlertIds.has(1), m2.seenAlertIds.has(520)]).toEqual([true, true]);
  });

  it('validates eventPageSize=100 in parseEventPage and produces stable/sensitive composite summary cache keys', () => {
    const now = 1_700_000_000_000, full = Array.from({ length: 100 }, (_, i) => makeAlert(200 - i, now - (i + 1) * 1000));
    const parsed = parseEventPage('alert', { content: full, size: 100, number: 0, totalElements: 101, last: false }, 0, now);
    expect([eventPageSize, parsed.items.length, parsed.last]).toEqual([100, 100, false]);
    expect(() => parseEventPage('alert', { content: full.slice(0, 25), size: 25, number: 0, totalElements: 25, last: true }, 0, now)).toThrow('HERTZBEAT_EVENT_PAGE_INVALID');
    expect(() => parseEventPage('alert', { content: full, size: 100, number: 0, totalElements: 100, last: false }, 0, now)).toThrow('HERTZBEAT_EVENT_PAGE_INVALID');

    const a = structuredClone(baseBinding), b = structuredClone(baseBinding);
    expect([a !== b, monitoringSummaryCacheKey(a) === monitoringSummaryCacheKey(b), monitoringSummaryCacheKey({ ...a, monitorRevision: '2026-12-13T01:00:00' }) !== monitoringSummaryCacheKey(a), monitoringSummaryCacheKey({ ...a, monitorHost: '10.0.0.99' }) !== monitoringSummaryCacheKey(a)]).toEqual([true, true, true, true]);
  });
});
