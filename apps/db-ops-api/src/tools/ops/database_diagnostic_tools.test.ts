import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../auth/actor-context.js';
import { databaseService } from '../../database-service.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import * as dbSnapshots from '../../monitoring/hertzbeat/database-snapshots.js';
import { createCronToolRegistry } from '../../adapter/get-agent-engine.js';
import { decideToolPolicy } from '../policy.js';
import { MAX_CHAT_RESULT_BYTES } from '../tool-result-budget.js';
import { databaseDiagnosticTools, explainSqlTool, getDbSnapshotsTool, getSchemaObjectsTool } from './database_diagnostic_tools.js';
import { createTestActor } from '../../../tests/helpers/index.js';

const adminActor = createTestActor({ userId: 5, username: 'ops-admin', roles: ['admin'], permissions: ['*'], requestId: 'req-db-diag' });
const viewerActor = createTestActor({ userId: 8, username: 'db-viewer', roles: ['viewer'], permissions: ['instance:view'], instanceScopes: { 12: 'read-only' }, requestId: 'req-viewer' });

describe('Four-engine read-only database diagnostic tools', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('enforces credential/service-actor/cron boundaries and validates EXPLAIN, schema-objects, and snapshot tools', async () => {
    const serviceActor: ActorContext = { ...adminActor, principalKind: 'service' };
    for (const tool of databaseDiagnosticTools) expect(await tool.handler({ instance_id: 12, credential_ref: 'ref-1' }, { actor: adminActor }), tool.name).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
    for (const dt of [explainSqlTool, getSchemaObjectsTool]) {
      expect(decideToolPolicy(serviceActor, dt, { instance_id: 12, sql: 'SELECT 1' })).toMatchObject({ allow: false, reasonCode: 'SERVICE_ACTOR_DENIED' });
      expect(await dt.handler({ instance_id: 12, sql: 'SELECT 1' }, { actor: serviceActor })).toMatchObject({ success: false, errorCode: 'SERVICE_ACTOR_DENIED' });
    }
    const cron = await createCronToolRegistry({ actor: adminActor, refreshActor: async () => adminActor });
    expect([cron.toolNames.includes('slide_explain_sql'), cron.toolNames.includes('slide_get_schema_objects'), cron.toolNames.includes('slide_get_db_snapshots')]).toEqual([false, false, true]);

    // slide_explain_sql: blocks writes, surfaces errors, redacts & bounds 16 KiB
    vi.spyOn(instanceDatabaseService, 'getInstanceById').mockResolvedValue({ id: 12, name: 'pg-main', db_type: 'postgresql', lifecycle_state: 'available' } as any);
    const explainSpy = vi.spyOn(databaseService, 'getExplainPlanJson');
    for (const badSql of ['DELETE FROM orders WHERE id = 1', "SELECT 'x\\'; COMMIT; DROP TABLE users; --'"]) {
      expect(await explainSqlTool.handler({ instance_id: 12, sql: badSql }, { actor: adminActor })).toMatchObject({ success: false, errorCode: 'SQL_READONLY_REJECTED' });
    }
    expect(explainSpy).not.toHaveBeenCalled();
    explainSpy.mockResolvedValueOnce({ plan: { error: 'relation "missing_tbl" does not exist' }, db_type: 'postgresql' });
    expect(await explainSqlTool.handler({ instance_id: 12, sql: 'SELECT * FROM missing_tbl' }, { actor: adminActor })).toMatchObject({ success: false, status: 'error', errorCode: 'EXPLAIN_FAILED' });

    const leakVal = 'super-' + 'sec' + 'ret-jwt-value';
    explainSpy.mockResolvedValueOnce({ plan: { query_block: { table: 'orders', note: `Bearer ${leakVal}`, nested: Array.from({ length: 400 }, (_, i) => ({ node: i, cost: '12345.67', detail: 'x'.repeat(80) })) } }, db_type: 'mysql' });
    const hugeRes = await explainSqlTool.handler({ instance_id: 12, sql: 'SELECT * FROM orders WHERE id = 1' }, { actor: adminActor });
    expect(hugeRes).toMatchObject({ success: true, status: 'warning', data: { dbType: 'mysql', planTruncated: true } });
    expect([JSON.stringify(hugeRes).includes(leakVal), Buffer.byteLength(JSON.stringify(hugeRes, null, 2), 'utf8') <= MAX_CHAT_RESULT_BYTES]).toEqual([false, true]);

    // slide_get_schema_objects: issue mapping, filtering, and 16 KiB degradation
    const schemaSpy = vi.spyOn(databaseService, 'getSchemaObjects');
    schemaSpy.mockImplementationOnce(async (_id, cb) => { cb?.('source-forbidden'); return null; });
    expect(await getSchemaObjectsTool.handler({ instance_id: 12 }, { actor: viewerActor })).toMatchObject({ success: false, errorCode: 'SOURCE_PERMISSION_DENIED' });
    const bigCatalog = [
      { schema: 'app_orders', tables: Array.from({ length: 45 }, (_, t) => ({ name: `order_item_${t}`, columns: Array.from({ length: 18 }, (_, c) => ({ name: `column_${c}_long_descriptor`, type: 'varchar(255)', nullable: true })) })) },
      { schema: 'app_billing', tables: [{ name: 'invoices', columns: [{ name: 'id', type: 'bigint', nullable: false }] }] },
    ];
    schemaSpy.mockResolvedValue(bigCatalog);
    expect(await getSchemaObjectsTool.handler({ instance_id: 12, objectType: 'schema' }, { actor: viewerActor })).toMatchObject({ success: true, data: { total: 2, items: [{ schema: 'app_orders', tableCount: 45 }, { schema: 'app_billing', tableCount: 1 }] } });
    expect(await getSchemaObjectsTool.handler({ instance_id: 12, database: 'app_billing', keyword: 'inv' }, { actor: viewerActor })).toMatchObject({ success: true, data: { total: 1, items: [{ schema: 'app_billing', table: 'invoices', columnCount: 1 }] } });
    const degraded = await getSchemaObjectsTool.handler({ instance_id: 12, database: 'app_orders', limit: 45 }, { actor: viewerActor });
    expect(degraded).toMatchObject({ success: true, status: 'warning', data: { columnsOmitted: true, truncated: true } });
    expect(Buffer.byteLength(JSON.stringify(degraded, null, 2), 'utf8')).toBeLessThanOrEqual(MAX_CHAT_RESULT_BYTES);

    // slide_get_db_snapshots: sessions, capacity, and errors
    const readSpy = vi.spyOn(dbSnapshots, 'readDatabaseSnapshot');
    readSpy.mockResolvedValueOnce({ app: 'postgresql', observedAt: 1700000000000, rows: [{ 'session-id': 101, 'database-name': 'orders', 'activity-state': 'active', 'wait-kind': 'Lock', 'duration-seconds': 12.4 }], group: { id: 'session-snapshot', columns: [] } as any, dimensions: [null] });
    expect(await getDbSnapshotsTool.handler({ instance_id: 12, kind: 'sessions', limit: 10 }, { actor: viewerActor })).toMatchObject({ success: true, data: { app: 'postgresql', kind: 'sessions', total: 1, items: [{ id: 101, database: 'orders', state: 'active', wait_kind: 'Lock', time_seconds: 12.4, query: null }] } });
    readSpy.mockResolvedValueOnce({ app: 'mysql', observedAt: 1700000000000, rows: [{ 'size-bytes': 2 * 1024 ** 3 }], group: { id: 'database-size', columns: [{ id: 'size-bytes', type: 'number', unit: 'B' }] } as any, dimensions: [null] });
    expect(await getDbSnapshotsTool.handler({ instance_id: 12, kind: 'capacity' }, { actor: viewerActor })).toMatchObject({ success: true, data: { app: 'mysql', kind: 'capacity', capacity: { total_size_gb: 2 } } });
    readSpy.mockRejectedValueOnce(new Error('SOURCE_NOT_BOUND'));
    expect(await getDbSnapshotsTool.handler({ instance_id: 12, kind: 'topsql' }, { actor: viewerActor })).toMatchObject({ success: false, errorCode: 'SOURCE_NOT_BOUND' });
  });
});
