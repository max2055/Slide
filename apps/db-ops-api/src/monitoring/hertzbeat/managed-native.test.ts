import { describe, expect, it, vi } from 'vitest';
import { createNativeDatabaseManager } from './managed-native.js';

const origin = 'http://127.0.0.1:1157';
const key = '3d24a811-d6c6-4baa-80ec-871a560d6c8a';
const target = { host: '192.0.2.5', port: 5432, database: 'pilot' };
const monitorId = 714324056220160;
const monitor = {
  id: monitorId, name: 'slide-pg-' + key, labels: { slide_owner: key }, instance: '192.0.2.5:5432',
  app: 'postgresql', intervals: 30, scheduleType: 'interval', gmtUpdate: '2026-12-10T03:11:00',
  jobId: 714324056220161, status: 1, type: 0,
};
const testPw = 'fixture';
const config = { operation: 'create', ...target, key, interval: 30, username: 'test_monitor', password: testPw };
const params = [
  { field: 'host', paramValue: target.host }, { field: 'port', paramValue: '5432' }, { field: 'database', paramValue: 'pilot' },
];
const response = (data: unknown) => new Response(JSON.stringify({ code: 0, data }));
const page = (content: unknown[]) => response({ content, totalPages: content.length ? 1 : 0 });

describe('PostgreSQL monitor task ownership', () => {
  it('reconciles a committed create by lookup without another POST', async () => {
    let created = false;
    let posts = 0;
    const request = vi.fn(async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/monitor' && options?.method === 'POST') {
        posts++;
        created = true;
        throw new Error('Response lost after commit');
      }
      if (path === `/api/monitor/${monitorId}`) return response({ monitor, params });
      return page(created ? [monitor] : []);
    });
    const manage = createNativeDatabaseManager(origin, () => 'fixture', request);
    await expect(manage(config)).rejects.toThrow('Response lost after commit');
    await expect(manage({ operation: 'lookup', ...target, key })).resolves.toMatchObject({ monitorId, paused: false });
    expect(posts).toBe(1);
  });

  it('rejects an existing task occupying the history selector before POST', async () => {
    const request = vi.fn(async (url: Parameters<typeof fetch>[0]) =>
      page(new URL(String(url)).searchParams.get('search') === monitor.instance ? [{ ...monitor, name: 'Other task' }] : []));
    const manage = createNativeDatabaseManager(origin, () => 'fixture', request);
    await expect(manage(config)).rejects.toThrow('MONITOR_ENDPOINT_IN_USE');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('checks ownership again before attempting to pause a task', async () => {
    const differentOwner = { ...monitor, labels: { slide_owner: 'external' } };
    const request = vi.fn(async () => response({ monitor: differentOwner, params }));
    const manage = createNativeDatabaseManager(origin, () => 'fixture', request);
    await expect(manage({ operation: 'retire', ...target, key, monitorId })).rejects.toThrow('MONITOR_OWNERSHIP_UNVERIFIED');
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('MySQL 8.4 managed enrollment', () => {
  const mysqlTarget = { ...target, port: 3306 };
  const mysqlTask = { ...monitor, app: 'mysql', name: 'slide-mysql84-' + key, instance: target.host + ':3306' };
  const mysqlParams = [{ field: 'host', paramValue: target.host }, { field: 'port', paramValue: '3306' },
    params[2], { field: 'url', paramValue: `jdbc:mysql://${target.host}:3306/pilot` }];

  it.each(['8.4.13_Linux_aarch64','9.6.0_Linux_aarch64'])('verifies fresh version %s and pauses a verified mismatch', async version => {
    let paused = false;
    const request = vi.fn(async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/metrics/basic')) return response({ id: monitorId, app: 'mysql', metrics: 'basic',
        time: 1796874000000, fields: [{ name: 'version' }], valueRows: [{ values: [{ origin: version }] }] });
      if (path === '/api/monitors/manage' && options?.method === 'DELETE') {
        expect(JSON.parse(String(options.body))).toEqual([monitorId]);
        paused = true;
        return response(null);
      }
      if (path === '/api/monitor/' + monitorId) return response({ monitor: { ...mysqlTask, status: paused ? 0 : 1 }, params: mysqlParams });
      return page([mysqlTask]);
    });
    const manage = createNativeDatabaseManager(origin, () => 'fixture', request, 'mysql');
    const result = await manage({ ...mysqlTarget, operation: 'lookup', key });
    const outOfScope = version.startsWith('9.');
    expect(result).toMatchObject(outOfScope ? { monitorId, paused: true, unsupportedVersion: true } : { monitorId, paused: false });
    expect(request.mock.calls.filter(args => args[1]?.method === 'POST')).toHaveLength(0);
  });
});
