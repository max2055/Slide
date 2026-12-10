import { createConnection, type RowDataPacket } from 'mysql2/promise';
import { actorContextService } from '../auth/actor-context.js';
import { hasInstanceAccess } from '../auth/require-instance-access.js';
import { hasPermission } from '../auth/require-permission.js';
import { instanceDatabaseService } from '../instance-database-service.js';
import { managedMysql84Enabled } from '../monitoring/hertzbeat/managed-bindings.js';
import { instanceAccessLifecycle } from '../resources/instance-access-lifecycle.js';
import { authorizeDatabaseTarget } from '../security/database-target-policy.js';
import type { AnyAgentTool } from '../tools/types.js';

import { databaseMonitoringApp } from '../monitoring/hertzbeat/database-snapshots.js';

const denied = { success: false, errorCode: 'MYSQL_INVESTIGATION_FORBIDDEN', error: '当前调查无权直连此实例' };

export const readMysqlActivityTool: AnyAgentTool = {
  name: 'read_mysql_activity',
  description: '在 MySQL 8.4 调查中读取此刻的活动会话。使用实例的独立调查账号，返回状态、等待类型和持续时间。',
  group: 'db_ops',
  parameters: {
    type: 'object',
    properties: { instance_id: { type: 'integer', minimum: 1, description: 'Slide MySQL 8.4 实例 ID' } },
    required: ['instance_id'],
  },
  async handler(args, context) {
    const id = args.instance_id;
    const actor = context?.actor;
    if (!managedMysql84Enabled() || !context?.sessionId || !context.investigationId || !context.policyDecision?.allow || !actor
      || actor.principalKind === 'service' || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return denied;
    if (!actor.resourceBoundary?.instanceIds.includes(id)) return denied;
    const permitted = (current: typeof actor) => hasPermission(new Set(current.permissions), 'instance:query')
      && hasInstanceAccess(current, id, 'read-only');
    if (!permitted(actor)) return denied;

    try {
      return await instanceAccessLifecycle.track(id, async () => {
        context.signal?.throwIfAborted();
        const live = await actorContextService.revalidateActor(actor, actor.requestId);
        if (!permitted(live)) return denied;
        const instance = await instanceDatabaseService.getPublicConnectionMetadata(id);
        if (!instance || instance.db_type !== 'mysql' || await databaseMonitoringApp(id, undefined, true) !== 'mysql') return denied;
        const password = await instanceDatabaseService.getInstancePassword(id);
        if (!password) return { success: false, errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE', error: '尚未配置独立调查凭据' };
        const target = await authorizeDatabaseTarget({ host: instance.host, port: instance.port, dbType: instance.db_type });
        await instanceAccessLifecycle.assertAvailable(id);
        const current = await instanceDatabaseService.getPublicConnectionMetadata(id);
        if (await databaseMonitoringApp(id, undefined, true) !== 'mysql' || current?.host !== instance.host || current.port !== instance.port || current.database_name !== instance.database_name
          || current.username !== instance.username || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;
        const client = await createConnection({
          host: target.address, port: target.port, database: instance.database_name,
          user: instance.username, password, connectTimeout: 3000,
          connectAttributes: { program_name: 'slide_agent_investigation' },
        });
        const cancel = () => client.destroy();
        context.signal?.addEventListener('abort', cancel, { once: true });
        try {
          context.signal?.throwIfAborted();
          await client.query({ sql: 'START TRANSACTION READ ONLY', timeout: 3500 });
          const [rows] = await client.query<RowDataPacket[]>({ sql: `SELECT CAST(t.PROCESSLIST_ID AS CHAR) AS session_id,
            t.PROCESSLIST_DB AS database_name, t.PROCESSLIST_STATE AS activity_state,
            w.EVENT_NAME AS wait_kind, t.PROCESSLIST_TIME AS duration_seconds
            FROM performance_schema.threads t
            LEFT JOIN performance_schema.events_waits_current w ON w.THREAD_ID = t.THREAD_ID AND w.END_EVENT_ID IS NULL
            WHERE t.TYPE = 'FOREGROUND' AND t.PROCESSLIST_DB = DATABASE()
              AND t.PROCESSLIST_ID <> CONNECTION_ID() AND t.PROCESSLIST_COMMAND IN ('Query', 'Execute')
            ORDER BY duration_seconds DESC, t.PROCESSLIST_ID LIMIT 25`, timeout: 3500 });
          const observedAt = new Date().toISOString();
          context.signal?.throwIfAborted();
          await instanceAccessLifecycle.assertAvailable(id);
          if (await databaseMonitoringApp(id, undefined, true) !== 'mysql'
            || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;
          return { success: true, data: { instanceId: id, source: 'database_direct', observedAt, rows } };
        } finally {
          context.signal?.removeEventListener('abort', cancel);
          client.destroy();
        }
      });
    } catch {
      return { success: false, errorCode: 'MYSQL_INVESTIGATION_UNAVAILABLE', error: '现场会话读取失败或调查权限已变化' };
    }
  },
};
