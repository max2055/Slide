import { Client } from 'pg';
import { actorContextService } from '../auth/actor-context.js';
import { hasInstanceAccess } from '../auth/require-instance-access.js';
import { hasPermission } from '../auth/require-permission.js';
import { instanceDatabaseService } from '../instance-database-service.js';
import { managedPostgresEnabled } from '../monitoring/hertzbeat/managed-bindings.js';
import { databaseMonitoringApp } from '../monitoring/hertzbeat/database-snapshots.js';
import { hertzBeatRuntime } from '../monitoring/hertzbeat/runtime.js';
import { instanceAccessLifecycle } from '../resources/instance-access-lifecycle.js';
import { authorizeDatabaseTarget } from '../security/database-target-policy.js';
import type { AnyAgentTool } from '../tools/types.js';

const denied = { success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN', error: '当前调查无权直连此实例' };

export const readPostgresActivityTool: AnyAgentTool = {
  name: 'read_postgres_activity',
  description: '在 PostgreSQL 调查中读取此刻的活动会话。使用实例的独立调查账号，返回状态、等待类型和持续时间。',
  group: 'db_ops',
  parameters: {
    type: 'object',
    properties: { instance_id: { type: 'integer', minimum: 1, description: 'Slide PostgreSQL 实例 ID' } },
    required: ['instance_id'],
  },
  async handler(args, context) {
    const id = args.instance_id;
    const actor = context?.actor;
    if (!context?.sessionId || !context.investigationId || !context.policyDecision?.allow || !actor
      || actor.principalKind === 'service' || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return denied;
    const pgAllowed = managedPostgresEnabled()
      || hertzBeatRuntime.isCachedDbEnabled()
      || await hertzBeatRuntime.resolve().then(r => r?.mode === 'db', () => false)
      || await databaseMonitoringApp(id, undefined, true).then(app => app === 'postgresql', () => false);
    if (!pgAllowed) return denied;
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
        if (!instance || instance.db_type !== 'postgresql') return denied;
        const password = await instanceDatabaseService.getInstancePassword(id);
        if (!password) return { success: false, errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE', error: '尚未配置独立调查凭据' };
        const target = await authorizeDatabaseTarget({ host: instance.host, port: instance.port, dbType: instance.db_type });
        await instanceAccessLifecycle.assertAvailable(id);
        const current = await instanceDatabaseService.getPublicConnectionMetadata(id);
        if (current?.host !== instance.host || current.port !== instance.port || current.database_name !== instance.database_name
          || current.username !== instance.username || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;
        const client = new Client({
          host: target.address, port: target.port, database: instance.database_name || 'postgres',
          user: instance.username, password, connectionTimeoutMillis: 3000, query_timeout: 4000,
          statement_timeout: 3500, application_name: 'slide_agent_investigation',
        });
        const cancel = () => { void client.end().catch(() => undefined); };
        context.signal?.addEventListener('abort', cancel, { once: true });
        try {
          context.signal?.throwIfAborted();
          await client.connect();
          await client.query('BEGIN READ ONLY');
          const { rows } = await client.query(`SELECT pid, datname AS database_name, state, wait_event_type, wait_event,
            EXTRACT(EPOCH FROM (clock_timestamp() - query_start))::float8 AS duration_seconds
            FROM pg_catalog.pg_stat_activity WHERE datname = current_database()
              AND pid <> pg_backend_pid() AND state = 'active'
            ORDER BY query_start LIMIT 50`);
          const observedAt = new Date().toISOString();
          context.signal?.throwIfAborted();
          await instanceAccessLifecycle.assertAvailable(id);
          if (!permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;
          return { success: true, data: { instanceId: id, source: 'database_direct', observedAt, rows } };
        } finally {
          context.signal?.removeEventListener('abort', cancel);
          await client.end().catch(() => undefined);
        }
      });
    } catch {
      return { success: false, errorCode: 'POSTGRES_INVESTIGATION_UNAVAILABLE', error: '现场会话读取失败或调查权限已变化' };
    }
  },
};
