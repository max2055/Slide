/** get_instance_summary — 获取数据库实例健康摘要（单个或全部） */
import type { AnyAgentTool } from '../types.js';
import { toolCatalog } from '../catalog.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import { filterByInstanceAccess, hasInstanceAccess } from '../../auth/require-instance-access.js';

const toSummary = (inst: any) => ({ id: inst.id, name: inst.name, db_type: inst.db_type, host: inst.host, port: inst.port });

export const getInstanceSummaryTool: AnyAgentTool = {
  name: 'get_instance_summary',
  description: '获取数据库实例健康摘要，支持查询单个实例或所有实例',
  parameters: {
    type: 'object',
    properties: { instance_id: { type: 'number', description: '实例 ID（可选，不传则返回所有实例摘要）' } },
    required: [],
  },
  group: 'db_ops',
  handler: async (args, context) => {
    try {
      if (!context?.actor) return { success: false, errorCode: 'MISSING_ACTOR', error: 'Actor required' };
      const instanceId = (args as { instance_id?: number }).instance_id;
      if (instanceId !== undefined) {
        if (!Number.isSafeInteger(instanceId) || instanceId <= 0) return { success: false, status: 'error', error: 'instance_id 必须为正整数', errorCode: 'INVALID_ARGUMENTS' };
        if (!hasInstanceAccess(context.actor, instanceId)) return { success: false, status: 'error', error: '无权访问该数据库实例', errorCode: 'INSTANCE_SCOPE_DENIED' };
        const instance = await instanceDatabaseService.getInstanceById(instanceId);
        if (!instance) return { success: false, status: 'error', error: `未找到实例 ID=${instanceId}`, errorCode: 'INSTANCE_NOT_FOUND', next_actions: ['先调用 list_database_instances 获取有效实例 ID'] };
        return { success: true, status: 'success', data: { count: 1, instances: [toSummary(instance)] } };
      }
      const summaries = filterByInstanceAccess(context.actor, await instanceDatabaseService.getAllInstances(), (i) => i.id).map(toSummary);
      return { success: true, status: 'success', data: { count: summaries.length, instances: summaries } };
    } catch (error: any) {
      return { success: false, status: 'error', error: `获取实例摘要失败: ${error.message}`, errorCode: 'INSTANCE_SUMMARY_FAILED', next_actions: ['检查后端数据库连接后重试'] };
    }
  },
};

toolCatalog.register(getInstanceSummaryTool);
