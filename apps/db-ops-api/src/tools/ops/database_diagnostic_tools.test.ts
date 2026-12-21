import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../auth/actor-context.js';
import { databaseService } from '../../database-service.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import * as dbSnapshots from '../../monitoring/hertzbeat/database-snapshots.js';
import { createCronToolRegistry } from '../../adapter/get-agent-engine.js';
import { decideToolPolicy } from '../policy.js';
import { MAX_CHAT_RESULT_BYTES } from '../tool-result-budget.js';
import {
  databaseDiagnosticTools,
  explainSqlTool,
  getDbSnapshotsTool,
  getSchemaObjectsTool,
} from './database_diagnostic_tools.js';

const adminActor: ActorContext = {
  userId: 5,
  username: 'ops-admin',
  roles: ['admin'],
  permissions: ['*'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'req-db-diag',
};

const viewerActor: ActorContext = {
  userId: 8,
  username: 'db-viewer',
  roles: ['viewer'],
  permissions: ['instance:view'],
  instanceScopes: { 12: 'read-only' },
  sessionVersion: 1,
  requestId: 'req-viewer',
};

describe('Four-engine read-only database diagnostic tools', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('rejects credentials on all 3 tools and blocks service actors on direct-connect tools', async () => {
    const serviceActor: ActorContext = { ...adminActor, principalKind: 'service' };
    for (const tool of databaseDiagnosticTools) {
      expect(
        await tool.handler({ instance_id: 12, credential_ref: 'ref-1' }, { actor: adminActor }),
        tool.name,
      ).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
    }
    for (const directTool of [explainSqlTool, getSchemaObjectsTool]) {
      expect(decideToolPolicy(serviceActor, directTool, { instance_id: 12, sql: 'SELECT 1' }))
        .toMatchObject({ allow: false, reasonCode: 'SERVICE_ACTOR_DENIED' });
      expect(await directTool.handler({ instance_id: 12, sql: 'SELECT 1' }, { actor: serviceActor }))
        .toMatchObject({ success: false, errorCode: 'SERVICE_ACTOR_DENIED' });
    }
  });

  it('excludes direct-connect tools from Cron while permitting pure snapshot reads', async () => {
    const cron = await createCronToolRegistry({
      actor: adminActor,
      refreshActor: async () => adminActor,
    });
    expect(cron.toolNames).not.toContain('slide_explain_sql');
    expect(cron.toolNames).not.toContain('slide_get_schema_objects');
    expect(cron.toolNames).toContain('slide_get_db_snapshots');
  });

  describe('slide_explain_sql', () => {
    it('blocks non-SELECT statements before calling getExplainPlanJson and surfaces plan error objects as failures', async () => {
      vi.spyOn(instanceDatabaseService, 'getInstanceById').mockResolvedValue({
        id: 12, name: 'pg-main', db_type: 'postgresql', lifecycle_state: 'available',
      } as any);
      const explainSpy = vi.spyOn(databaseService, 'getExplainPlanJson');

      expect(await explainSqlTool.handler(
        { instance_id: 12, sql: 'DELETE FROM orders WHERE id = 1' },
        { actor: adminActor },
      )).toMatchObject({ success: false, errorCode: 'SQL_READONLY_REJECTED' });
      expect(await explainSqlTool.handler(
        { instance_id: 12, sql: "SELECT 'x\\'; COMMIT; DROP TABLE users; --'" },
        { actor: adminActor },
      )).toMatchObject({ success: false, errorCode: 'SQL_READONLY_REJECTED' });
      expect(explainSpy).not.toHaveBeenCalled();

      explainSpy.mockResolvedValueOnce({ plan: { error: 'relation "missing_tbl" does not exist' }, db_type: 'postgresql' });
      expect(await explainSqlTool.handler(
        { instance_id: 12, sql: 'SELECT * FROM missing_tbl' },
        { actor: adminActor },
      )).toMatchObject({ success: false, status: 'error', errorCode: 'EXPLAIN_FAILED' });
    });

    it('degrades oversized EXPLAIN JSON plans into a bounded preview within 16 KiB', async () => {
      vi.spyOn(instanceDatabaseService, 'getInstanceById').mockResolvedValue({
        id: 12, name: 'mysql-main', db_type: 'mysql', lifecycle_state: 'available',
      } as any);
      const hugePlan = {
        query_block: {
          table: 'orders',
          secret_note: 'Bearer super-secret-jwt-value',
          nested: Array.from({ length: 400 }, (_, i) => ({ node: i, cost: '12345.67', detail: 'x'.repeat(80) })),
        },
      };
      vi.spyOn(databaseService, 'getExplainPlanJson').mockResolvedValueOnce({ plan: hugePlan, db_type: 'mysql' });

      const res = await explainSqlTool.handler(
        { instance_id: 12, sql: 'SELECT * FROM orders WHERE id = 1' },
        { actor: adminActor },
      );
      expect(res).toMatchObject({
        success: true,
        status: 'warning',
        data: { dbType: 'mysql', planTruncated: true },
      });
      expect(JSON.stringify(res)).not.toContain('super-secret-jwt-value');
      expect(Buffer.byteLength(JSON.stringify(res, null, 2), 'utf8')).toBeLessThanOrEqual(MAX_CHAT_RESULT_BYTES);
    });
  });

  describe('slide_get_schema_objects', () => {
    it('supports database/keyword/objectType filtering, pagination, issue mapping, and 16 KiB degradation', async () => {
      const schemaSpy = vi.spyOn(databaseService, 'getSchemaObjects');
      schemaSpy.mockImplementationOnce(async (_id, onUnavailable) => {
        onUnavailable?.('source-forbidden');
        return null;
      });
      expect(await getSchemaObjectsTool.handler({ instance_id: 12 }, { actor: viewerActor }))
        .toMatchObject({ success: false, errorCode: 'SOURCE_PERMISSION_DENIED' });

      const bigCatalog = [
        {
          schema: 'app_orders',
          tables: Array.from({ length: 45 }, (_, t) => ({
            name: `order_item_${t}`,
            columns: Array.from({ length: 18 }, (_, c) => ({
              name: `column_${c}_long_descriptor`,
              type: 'varchar(255)',
              nullable: true,
            })),
          })),
        },
        {
          schema: 'app_billing',
          tables: [{ name: 'invoices', columns: [{ name: 'id', type: 'bigint', nullable: false }] }],
        },
      ];

      schemaSpy.mockResolvedValueOnce(bigCatalog);
      const schemaOnly = await getSchemaObjectsTool.handler(
        { instance_id: 12, objectType: 'schema' },
        { actor: viewerActor },
      );
      expect(schemaOnly).toMatchObject({
        success: true,
        data: {
          total: 2,
          items: [
            { schema: 'app_orders', tableCount: 45 },
            { schema: 'app_billing', tableCount: 1 },
          ],
        },
      });

      schemaSpy.mockResolvedValueOnce(bigCatalog);
      const filtered = await getSchemaObjectsTool.handler(
        { instance_id: 12, database: 'app_billing', keyword: 'inv' },
        { actor: viewerActor },
      );
      expect(filtered).toMatchObject({
        success: true,
        data: { total: 1, items: [{ schema: 'app_billing', table: 'invoices', columnCount: 1 }] },
      });

      // Oversized table catalog automatically degrades by omitting columns to stay within 16 KiB
      schemaSpy.mockResolvedValueOnce(bigCatalog);
      const degraded = await getSchemaObjectsTool.handler(
        { instance_id: 12, database: 'app_orders', limit: 45 },
        { actor: viewerActor },
      );
      expect(degraded).toMatchObject({
        success: true,
        status: 'warning',
        data: { columnsOmitted: true, truncated: true },
      });
      expect(Buffer.byteLength(JSON.stringify(degraded, null, 2), 'utf8')).toBeLessThanOrEqual(MAX_CHAT_RESULT_BYTES);
    });
  });

  describe('slide_get_db_snapshots', () => {
    it('projects sessions, topsql, and capacity snapshots and maps snapshot errors cleanly', async () => {
      const readSpy = vi.spyOn(dbSnapshots, 'readDatabaseSnapshot');
      readSpy.mockResolvedValueOnce({
        app: 'postgresql',
        observedAt: 1700000000000,
        rows: [
          { 'session-id': 101, 'database-name': 'orders', 'activity-state': 'active', 'wait-kind': 'Lock', 'duration-seconds': 12.4 },
        ],
        group: { id: 'session-snapshot', columns: [] } as any,
        dimensions: [null],
      });

      const sessions = await getDbSnapshotsTool.handler(
        { instance_id: 12, kind: 'sessions', limit: 10 },
        { actor: viewerActor },
      );
      expect(sessions).toMatchObject({
        success: true,
        data: {
          app: 'postgresql',
          kind: 'sessions',
          total: 1,
          items: [{ id: 101, database: 'orders', state: 'active', wait_kind: 'Lock', time_seconds: 12.4, query: null }],
        },
      });

      readSpy.mockResolvedValueOnce({
        app: 'mysql',
        observedAt: 1700000000000,
        rows: [{ 'size-bytes': 2 * 1024 ** 3 }],
        group: { id: 'database-size', columns: [{ id: 'size-bytes', type: 'number', unit: 'B' }] } as any,
        dimensions: [null],
      });
      const capacity = await getDbSnapshotsTool.handler(
        { instance_id: 12, kind: 'capacity' },
        { actor: viewerActor },
      );
      expect(capacity).toMatchObject({
        success: true,
        data: {
          app: 'mysql',
          kind: 'capacity',
          capacity: { total_size_gb: 2 },
        },
      });

      readSpy.mockRejectedValueOnce(new Error('SOURCE_NOT_BOUND'));
      expect(await getDbSnapshotsTool.handler({ instance_id: 12, kind: 'topsql' }, { actor: viewerActor }))
        .toMatchObject({ success: false, errorCode: 'SOURCE_NOT_BOUND' });
    });
  });
});
