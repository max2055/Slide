import { actorContextService } from './auth/actor-context.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { alertDatabaseService } from './alert-database-service.js';
import type { ActorContext } from './auth/actor-context.js';
import { databaseStorageDiscoveryService } from './database-storage-discovery-service.js';
import { databaseLogService } from './database-log-service.js';
import { dbConnection } from './db-connection.js';
import {
  instanceDiagnosticContextService,
  safeInstanceMetadataProvider,
} from './instance-diagnostic-context-service.js';
import * as monitoring from './monitoring/hertzbeat/investigation-monitoring.js';
import * as snapshots from './monitoring/hertzbeat/database-snapshots.js';
import { metricsDatabaseService } from './metrics-database-service.js';
import { instanceHostService } from './resources/instance-host-service.js';

const actor: ActorContext = Object.freeze({
  userId: 3,
  username: 'dba',
  roles: Object.freeze(['dba']),
  permissions: Object.freeze(['instance:view', 'servers:view', 'metric:view', 'alert:view', 'log:view']),
  sessionVersion: 1,
  instanceScopes: Object.freeze({ 7: 'read-only' }),
  requestId: 'diagnostic-evidence-adapter-test',
});

describe('strict diagnostic evidence reads', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects with stable unavailable codes when the application database is disconnected', async () => {
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(null);

    await expect(metricsDatabaseService.getSlowQueries(7, 20, { strict: true }))
      .rejects.toThrow('SLOW_QUERIES_UNAVAILABLE');
    await expect(alertDatabaseService.getAlerts({ instance_id: 7, limit: 50, offset: 0, strict: true }))
      .rejects.toThrow('ALERTS_UNAVAILABLE');
    await expect(databaseLogService.getLogs(7, { limit: 50, offset: 0, strict: true }))
      .rejects.toThrow('LOGS_UNAVAILABLE');
  });

  it('rejects with stable query codes instead of converting backend failures to empty evidence', async () => {
    const failure = new Error('sensitive backend details');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({
      execute: vi.fn(async () => { throw failure; }),
      query: vi.fn(async () => { throw failure; }),
    } as any);

    await expect(metricsDatabaseService.getSlowQueries(7, 20, { strict: true }))
      .rejects.toThrow('SLOW_QUERIES_QUERY_FAILED');
    await expect(alertDatabaseService.getAlerts({ instance_id: 7, limit: 50, offset: 0, strict: true }))
      .rejects.toThrow('ALERTS_QUERY_FAILED');
    await expect(databaseLogService.getLogs(7, { limit: 50, offset: 0, strict: true }))
      .rejects.toThrow('LOGS_QUERY_FAILED');
  });

  it('uses strict HertzBeat realtime reads in the production diagnostic context adapter', async () => {
    vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(actor);
    vi.spyOn(safeInstanceMetadataProvider, 'getInstance').mockResolvedValue({ id: 7, db_type: 'mysql' });
    const realtime = vi.spyOn(monitoring, 'readInvestigationMetrics').mockRejectedValue(new Error('REALTIME_METRICS_QUERY_FAILED'));
    vi.spyOn(monitoring, 'readInvestigationAlerts').mockResolvedValue({ source: 'hertzbeat', alerts: [], truncated: false, partial: false } as any);
    vi.spyOn(snapshots, 'readDatabaseSnapshot').mockResolvedValue({ rows: [], observedAt: Date.now() } as any);
    vi.spyOn(databaseStorageDiscoveryService, 'discover').mockResolvedValue({ descriptors: [], gaps: [] });
    vi.spyOn(instanceHostService, 'listHosts').mockResolvedValue([]);

    const result = await instanceDiagnosticContextService.collect(actor, 7);

    expect(realtime).toHaveBeenCalledWith(expect.objectContaining({ instanceScopes: { 7: 'read-only' } }), { type: 'instance', id: 7 });
    expect(result.database.realtimeMetrics).toBeNull();
    expect(result.gaps).toContainEqual(expect.objectContaining({
      section: 'realtime', code: 'REALTIME_METRICS_QUERY_FAILED',
    }));
  });
});
