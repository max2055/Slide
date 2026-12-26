import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../auth/actor-context.js';
import {
  checkHertzBeatHealth,
  reconcileHertzBeatInventory,
} from './inventory-diagnostics.js';
import { InventoryActionError } from './inventory-service.js';

const adminActor: ActorContext = {
  userId: 1,
  username: 'admin',
  roles: ['admin'],
  permissions: ['*'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'hb-diag-admin',
};

const scopedInstanceOperator: ActorContext = {
  userId: 2,
  username: 'db-op',
  roles: ['operator'],
  permissions: ['instance:manage'],
  instanceScopes: { 10: 'read-write' },
  sessionVersion: 1,
  requestId: 'hb-diag-scoped',
};

function makePublicConfig(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    enabled: true,
    sourceId: 'hb-main',
    apiOrigin: 'http://hertzbeat.internal:1157',
    uiOrigin: null,
    authMode: 'password' as const,
    username: 'admin',
    hasPassword: true,
    hasToken: false,
    passwordUnusable: false,
    tokenUnusable: false,
    allowedMonitorHosts: [],
    hasHistoricalEvents: false,
    ...overrides,
  };
}

describe('HertzBeat inventory diagnostics (Phase 1)', () => {
  describe('checkHertzBeatHealth', () => {
    it('reports healthy when API, warehouse, monitors, and event sync are all green', async () => {
      const client = {
        summary: vi.fn().mockResolvedValue({
          kind: 'found',
          data: {
            apps: [
              { app: 'mysql', category: 'db', size: 2, availableSize: 2, unAvailableSize: 0, unManageSize: 0 },
              { app: 'linux', category: 'os', size: 1, availableSize: 1, unAvailableSize: 0, unManageSize: 0 },
            ],
          },
        }),
        warehouseStatus: vi.fn().mockResolvedValue({ kind: 'found', data: { available: true } }),
      };

      const report = await checkHertzBeatHealth({
        getPublicConfig: async () => makePublicConfig(),
        resolveRuntime: async () => ({ sourceId: 'hb-main', client } as any),
        poolProvider: () => ({} as any),
        readEventStatus: async () => ({
          upstreamStatus: 'fresh',
          scanStatus: 'complete',
          lastSuccessAt: 1_700_000_000_000,
          lastCompleteAt: 1_700_000_000_000,
        }),
        now: () => 1_700_000_001_000,
      });

      expect(report).toMatchObject({
        enabled: true,
        overallStatus: 'healthy',
        apiReachable: true,
        authOk: true,
        warehouseAvailable: true,
        totals: { total: 3, available: 3, unavailable: 0, unManaged: 0 },
        issues: [],
      });
    });

    it('reports disabled cleanly without pretending healthy', async () => {
      const report = await checkHertzBeatHealth({
        getPublicConfig: async () => makePublicConfig({ enabled: false }),
      });
      expect(report).toMatchObject({
        enabled: false,
        overallStatus: 'disabled',
        apiReachable: false,
        authOk: false,
        warehouseAvailable: null,
        issues: ['HERTZBEAT_NOT_ENABLED'],
      });
    });

    it('reports degraded when warehouse is unavailable, monitors are down, or event sync is stale', async () => {
      const client = {
        summary: vi.fn().mockResolvedValue({
          kind: 'found',
          data: {
            apps: [{ app: 'mysql', category: 'db', size: 3, availableSize: 2, unAvailableSize: 1, unManageSize: 0 }],
          },
        }),
        warehouseStatus: vi.fn().mockResolvedValue({ kind: 'found', data: { available: false } }),
      };

      const report = await checkHertzBeatHealth({
        getPublicConfig: async () => makePublicConfig(),
        resolveRuntime: async () => ({ sourceId: 'hb-main', client } as any),
        poolProvider: () => ({} as any),
        readEventStatus: async () => ({
          upstreamStatus: 'stale',
          scanStatus: 'incomplete',
          lastSuccessAt: 1_700_000_000_000,
          lastCompleteAt: null,
        }),
      });

      expect(report.overallStatus).toBe('degraded');
      expect(report.warehouseAvailable).toBe(false);
      expect(report.issues).toEqual([
        'HERTZBEAT_WAREHOUSE_UNAVAILABLE',
        'HERTZBEAT_MONITORS_UNAVAILABLE:1',
        'HERTZBEAT_EVENT_SYNC_STALE',
      ]);
    });

    it('reports unavailable on auth failure and never exposes secrets', async () => {
      const client = {
        summary: vi.fn().mockResolvedValue({ kind: 'auth_failed' }),
        warehouseStatus: vi.fn(),
      };
      const report = await checkHertzBeatHealth({
        getPublicConfig: async () => makePublicConfig(),
        resolveRuntime: async () => ({ sourceId: 'hb-main', client } as any),
      });
      expect(report).toMatchObject({
        overallStatus: 'unavailable',
        apiReachable: true,
        authOk: false,
        warehouseAvailable: null,
        issues: ['HERTZBEAT_AUTH_FAILED'],
      });
      expect(client.warehouseStatus).not.toHaveBeenCalled();
    });
  });

  describe('reconcileHertzBeatInventory', () => {
    it('classifies matchedHealthy, matchedUnhealthy, slideOnly, and hertzbeatOnly accurately', async () => {
      const execute = vi.fn(async (sql: string) => {
        if (sql.includes('UNION')) {
          return [[{ mid: 101 }, { mid: 102 }, { mid: 103 }], []];
        }
        if (sql.includes('FROM database_instances')) {
          return [[
            {
              id: 1, name: 'mysql-ok', host: '10.0.0.1', port: 3306,
              hertzbeat_monitor_id: 101, hertzbeat_app: 'mysql', hertzbeat_sync_status: 'synced',
              hertzbeat_monitor_host: null, hertzbeat_monitor_port: null, hertzbeat_last_error: null,
            },
            {
              id: 2, name: 'mysql-down', host: '10.0.0.2', port: 3306,
              hertzbeat_monitor_id: 102, hertzbeat_app: 'mysql', hertzbeat_sync_status: 'synced',
              hertzbeat_monitor_host: null, hertzbeat_monitor_port: null, hertzbeat_last_error: null,
            },
            {
              id: 3, name: 'mysql-missing', host: '10.0.0.3', port: 3306,
              hertzbeat_monitor_id: 103, hertzbeat_app: 'mysql', hertzbeat_sync_status: 'remote_missing',
              hertzbeat_monitor_host: null, hertzbeat_monitor_port: null, hertzbeat_last_error: 'MONITOR_NOT_FOUND',
            },
            {
              id: 4, name: 'mysql-unbound', host: '10.0.0.4', port: 3306,
              hertzbeat_monitor_id: null, hertzbeat_app: null, hertzbeat_sync_status: 'none',
              hertzbeat_monitor_host: null, hertzbeat_monitor_port: null, hertzbeat_last_error: null,
            },
          ], []];
        }
        return [[], []];
      });

      const listMonitorsByApp = vi.fn(async (app: string) => {
        if (app === 'mysql') {
          return {
            kind: 'found' as const,
            data: [
              { id: 101, app: 'mysql', name: 'hb-101', instance: '10.0.0.1:3306', status: 1, intervals: 60 },
              { id: 102, app: 'mysql', name: 'hb-102', instance: '10.0.0.99:3306', status: 2, intervals: 60 },
              { id: 104, app: 'mysql', name: 'hb-unclaimed', instance: '10.0.0.4:3306', status: 1, intervals: 60, labels: {} },
              { id: 105, app: 'mysql', name: 'hb-orphan', instance: '10.0.0.5:3306', status: 0, intervals: 60, labels: { slide_owner: 'abc' } },
            ],
          };
        }
        return { kind: 'found' as const, data: [] };
      });

      const res = await reconcileHertzBeatInventory(
        adminActor,
        { resourceKind: 'instance', includePaused: true },
        {
          resolveRuntime: async () => ({ sourceId: 'hb-main', client: { listMonitorsByApp } } as any),
          poolProvider: () => ({ execute } as any),
        },
      );

      expect(res.inSync).toBe(false);
      expect(res.counts).toEqual({
        slideTotal: 4,
        hertzbeatTotal: 4,
        matchedHealthy: 1,
        matchedUnhealthy: 1,
        slideOnly: 2,
        hertzbeatOnly: 2,
        skippedPausedUnclaimed: 0,
      });
      expect(res.matchedHealthy[0]).toMatchObject({ resourceId: 1, monitorId: 101, drifts: [] });
      expect(res.matchedUnhealthy[0]).toMatchObject({
        resourceId: 2,
        monitorId: 102,
        monitorStatus: 'down',
        drifts: ['MONITOR_DOWN', 'ENDPOINT_DRIFT'],
      });
      expect(res.slideOnly).toEqual([
        expect.objectContaining({ resourceId: 3, reason: 'REMOTE_MISSING', suggestedAction: 'slide_rebuild_monitor' }),
        expect.objectContaining({ resourceId: 4, reason: 'UNBOUND', suggestedAction: 'slide_adopt_monitor' }),
      ]);
      expect(res.hertzbeatOnly).toEqual([
        expect.objectContaining({
          monitorId: 104,
          candidates: [expect.objectContaining({ id: 4, host: '10.0.0.4', port: 3306 })],
          suggestedAction: 'slide_adopt_monitor',
        }),
        expect.objectContaining({
          monitorId: 105,
          hasSlideOwner: true,
          candidates: [],
          suggestedAction: 'slide_delete_unclaimed_monitor',
        }),
      ]);
    });

    it('enforces actor instanceScopes and never leaks other tenants bound monitors as unclaimed', async () => {
      const execute = vi.fn(async (sql: string) => {
        if (sql.includes('UNION')) {
          return [[{ mid: 201 }, { mid: 202 }], []];
        }
        if (sql.includes('FROM database_instances')) {
          return [[
            {
              id: 10, name: 'visible-db', host: '10.0.0.10', port: 3306,
              hertzbeat_monitor_id: 201, hertzbeat_app: 'mysql', hertzbeat_sync_status: 'synced',
              hertzbeat_monitor_host: null, hertzbeat_monitor_port: null, hertzbeat_last_error: null,
            },
            {
              id: 20, name: 'other-tenant-db', host: '10.0.0.20', port: 3306,
              hertzbeat_monitor_id: 202, hertzbeat_app: 'mysql', hertzbeat_sync_status: 'synced',
              hertzbeat_monitor_host: null, hertzbeat_monitor_port: null, hertzbeat_last_error: null,
            },
          ], []];
        }
        return [[], []];
      });
      const listMonitorsByApp = vi.fn(async (app: string) => app === 'mysql'
        ? {
            kind: 'found' as const,
            data: [
              { id: 201, app: 'mysql', name: 'hb-201', instance: '10.0.0.10:3306', status: 1, intervals: 60 },
              { id: 202, app: 'mysql', name: 'hb-202', instance: '10.0.0.20:3306', status: 1, intervals: 60 },
            ],
          }
        : { kind: 'found' as const, data: [] });

      const res = await reconcileHertzBeatInventory(
        scopedInstanceOperator,
        {},
        {
          resolveRuntime: async () => ({ sourceId: 'hb-main', client: { listMonitorsByApp } } as any),
          poolProvider: () => ({ execute } as any),
        },
      );

      expect(res.inSync).toBe(true);
      expect(res.counts.slideTotal).toBe(1);
      expect(res.matchedHealthy).toHaveLength(1);
      expect(res.matchedHealthy[0].resourceId).toBe(10);
      expect(res.hertzbeatOnly).toEqual([]);
      expect(JSON.stringify(res)).not.toContain('other-tenant-db');
    });

    it('rejects forbidden resource_kind cleanly', async () => {
      await expect(
        reconcileHertzBeatInventory(scopedInstanceOperator, { resourceKind: 'server' }),
      ).rejects.toThrow(InventoryActionError);
    });
  });
});
