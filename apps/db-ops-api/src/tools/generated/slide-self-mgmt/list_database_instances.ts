/**
 * 列出所有数据库实例
 *
 * 返回所有活跃实例的基本信息，不包含密码。
 * Agent 可以使用此工具了解可用的数据库实例。
 */

import type { AnyAgentTool } from '../../types.js';
import { toolCatalog } from '../../catalog.js';
import { instanceDatabaseService } from '../../../instance-database-service.js';
import { canReadResource } from '../../../resources/resource-service.js';
import { publicInstanceDto } from '../../../security/public-dto.js';

export const listDatabaseInstancesTool: AnyAgentTool = {
  name: 'list_database_instances',
  description: '列出所有数据库实例的基本信息（id, name, db_type, host, port, health_status, environment 及 HertzBeat 监控绑定状态）。用于获取可用实例列表和实例 ID。不返回密码等敏感信息。',
  parameters: {
    type: 'object',
    properties: {
      /** 过滤特定数据库类型 */
      db_type: {
        type: 'string',
        description: '按数据库类型过滤（mysql, postgresql, oracle, dameng 等），不传则返回所有',
      },
    },
  },
  group: 'slide_self_mgmt',
  handler: async (args, context) => {
    const dbType = args.db_type;
    if (!context?.actor) {
      return { success: false, status: 'error', data: [], error: '缺少已认证的操作员上下文', errorCode: 'MISSING_ACTOR', next_actions: ['通过已认证的 Agent 会话调用此工具'] };
    }
    if (dbType !== undefined && (typeof dbType !== 'string' || dbType.trim().length === 0)) {
      return { success: false, status: 'error', error: 'db_type 不能为空', errorCode: 'INVALID_ARGUMENTS' };
    }
    const dbTypeFilter = typeof dbType === 'string' ? dbType.trim().toLowerCase() : undefined;

    try {
      const instances = await instanceDatabaseService.getAllInstances();

      const actorVisible = context?.actor
        ? instances.filter((instance) => canReadResource(context.actor!, { type: 'instance', id: instance.id }))
        : [];
      const filtered = dbTypeFilter
        ? actorVisible.filter(inst => inst.db_type === dbTypeFilter)
        : actorVisible;

      const items = filtered.map(inst => {
        const publicInstance = publicInstanceDto(inst as unknown as Record<string, unknown>);
        return {
          id: inst.id,
          name: inst.name,
          db_type: inst.db_type,
          host: inst.host,
          port: inst.port,
          health_status: publicInstance.health_status,
          environment: inst.environment,
          status: inst.status,
          hertzbeat_monitor_id: inst.hertzbeat_monitor_id ?? null,
          hertzbeat_sync_status: inst.hertzbeat_sync_status ?? 'none',
          hertzbeat_app: inst.hertzbeat_app ?? null,
        };
      });

      return {
        success: true,
        status: 'success',
        data: items,
        summary: `找到 ${items.length} 个${dbTypeFilter ? ` ${dbTypeFilter}` : ''}数据库实例`,
        details: {
          count: items.length,
          instances: items,
        },
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: `获取数据库实例列表失败：${errorMessage}`,
        errorCode: 'LIST_INSTANCES_FAILED',
      };
    }
  },
};

// 注册工具到全局目录
toolCatalog.register(listDatabaseInstancesTool);
