import { describe, expect, it, vi } from 'vitest';
import type { HertzBeatBinding } from './bindings.js';
import { HertzBeatClient } from './client.js';
import { createDirectHertzBeatReader } from './direct-reader.js';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const ubuntuBinding: HertzBeatBinding = Object.freeze({
  sourceId: 'default',
  resourceKind: 'server',
  resourceId: 7,
  resourceHost: '192.0.2.70',
  resourcePort: 22,
  app: 'ubuntu',
  monitorId: 70,
  monitorRevision: '1970-01-01T00:00:00Z',
  verifiedFromMs: 1_700_000_000_000,
  historyFromMs: 1_700_000_000_000,
  monitorHost: '192.0.2.70',
  monitorPort: 22,
  monitorInstance: '192.0.2.70:22',
  managed: true,
});

describe('createDirectHertzBeatReader', () => {
  it('returns 64-hex catalogRevision and stamps boolean history on displayCatalog for ubuntu', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/monitor/70') {
        return json({
          code: 0,
          data: {
            monitor: {
              id: 70, app: 'ubuntu', name: 'web-node', instance: '192.0.2.70:22',
              intervals: 60, status: 1, scheduleType: 'interval',
              gmtCreate: '2026-12-01T01:02:03Z', gmtUpdate: '2026-12-02T04:05:06Z',
            },
            params: [
              { field: 'host', paramValue: '192.0.2.70' },
              { field: 'port', paramValue: '22' },
              { field: 'password', paramValue: '******' },
            ],
          },
        });
      }
      return new Response('nope', { status: 404 });
    });
    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const reader = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [ubuntuBinding] });

    const cat = await reader.read('displayCatalog', { monitorId: 70 }) as {
      catalogRevision: string;
      summary: { id: number; status: string; createdAt: string; updatedAt: string };
      data: Array<{ name: string; columns: Array<{ type: number; history: boolean }> }>;
    };
    expect(cat.catalogRevision).toMatch(/^[0-9a-f]{64}$/u);
    expect(cat.summary).toMatchObject({ id: 70, status: 'up', createdAt: '2026-12-01 01:02:03', updatedAt: '2026-12-02 04:05:06' });
    expect(cat.data.length).toBeGreaterThan(0);
    for (const g of cat.data) {
      for (const c of g.columns) {
        expect(c.history).toBe(c.type === 0);
      }
    }
  });

  it('leniently projects latestGroup by fields[].name and returns null when sample.time < verifiedFromMs', async () => {
    let sampleTime = 1_700_000_050_000;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/monitor/70') {
        return json({
          code: 0,
          data: { monitor: { id: 70, app: 'ubuntu', name: 'web-node', instance: '192.0.2.70:22', status: 1, intervals: 60 }, params: [] },
        });
      }
      if (url.pathname === '/api/monitor/70/metrics/cpu') {
        return json({
          code: 0,
          data: {
            id: 70, app: 'ubuntu', metrics: 'cpu', time: sampleTime,
            fields: [
              { name: 'usage', type: 0, label: false, unit: '%' },
              { name: 'extra_v2_field', type: 0, label: false, unit: 'count' },
            ],
            valueRows: [{ labels: {}, values: [{ origin: '42.5%' }, { origin: '99' }] }],
          },
        });
      }
      return new Response('nope', { status: 404 });
    });
    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const reader = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [ubuntuBinding] });

    const fresh = await reader.read('latestGroup', { monitorId: 70, group: 'cpu', approvedOnly: true }) as {
      data: { group: { columns: Array<{ name: string }> }; sample: { rows: Array<{ values: unknown[] }> } | null };
    };
    const usageIdx = fresh.data.group.columns.findIndex((c) => c.name === 'usage');
    expect(usageIdx).toBeGreaterThanOrEqual(0);
    expect(fresh.data.sample?.rows[0].values[usageIdx]).toBe(42.5);

    sampleTime = ubuntuBinding.verifiedFromMs - 1;
    const preAnchor = await reader.read('latestGroup', { monitorId: 70, group: 'cpu', approvedOnly: true }) as {
      data: { sample: unknown };
    };
    expect(preAnchor.data.sample).toBeNull();
  });

  it('invokes onMonitorNotFound only on explicit not_found and never on 503', async () => {
    let mode: 'not_found' | '503' = '503';
    const mockFetch = vi.fn<typeof fetch>(async () =>
      mode === '503' ? new Response('down', { status: 503 }) : json({ code: 3, data: null }),
    );
    const onNotFound = vi.fn();
    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const reader = createDirectHertzBeatReader({
      client, sourceId: 'default', bindings: () => [ubuntuBinding], onMonitorNotFound: onNotFound,
    });

    await expect(reader.read('monitor', { monitorId: 70 })).rejects.toThrow('HERTZBEAT_READ_UNAVAILABLE');
    expect(onNotFound).not.toHaveBeenCalled();

    mode = 'not_found';
    await expect(reader.read('monitor', { monitorId: 70 })).rejects.toThrow('HERTZBEAT_MONITOR_NOT_FOUND');
    expect(onNotFound).toHaveBeenCalledWith(70);
  });

  it('uses ssh protocol when validating ubuntu.availability alertRule', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/alert/define/5') {
        return json({
          code: 0,
          data: {
            id: 5, type: 'realtime_metric',
            expr: 'equals(__app__,"ubuntu") && equals(__metrics__,"basic") && equals(__instance__,"70") && equals(__available__,"down")',
          },
        });
      }
      if (url.pathname === '/api/apps/ubuntu/define') {
        return json({
          code: 0,
          data: { app: 'ubuntu', metrics: [{ name: 'basic', priority: 0, protocol: 'ssh' }] },
        });
      }
      return new Response('nope', { status: 404 });
    });
    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const reader = createDirectHertzBeatReader({
      client,
      sourceId: 'default',
      bindings: () => [ubuntuBinding],
      allowMappedAlerts: true,
      env: {
        SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: JSON.stringify([
          { ruleId: 5, monitorId: 70, metricId: 'ubuntu.availability', verifiedFromMs: 1_700_000_000_000 },
        ]),
      },
    });
    await expect(reader.read('alertRule', { ruleId: 5 })).resolves.toEqual({
      id: 5, monitorId: 70, app: 'ubuntu', group: 'basic',
    });
  });
});
