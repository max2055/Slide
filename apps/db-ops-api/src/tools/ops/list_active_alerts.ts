/**
 * list_active_alerts — 列出活跃告警，支持按严重级别和时间过滤
 *
 * RBAC: 必须提供已认证 Actor，仅返回当前授权与任务资源范围交集的告警。
 */
import type { AnyAgentTool } from '../types.js';
import { toolCatalog } from '../catalog.js';
import { monitoringToolFailure, readInvestigationAlerts } from '../../monitoring/hertzbeat/investigation-monitoring.js';


export const listActiveAlertsTool: AnyAgentTool = {
  name: 'list_active_alerts',
  description: '列出当前活跃的数据库告警，支持按严重级别和时间范围过滤',
  parameters: {
    type: 'object',
    properties: {
      severity: {
        type: 'string',
        description: '严重级别过滤：emergency, critical, error, warning, info（可选）',
      },
      since: {
        type: 'string',
        description: '起始时间 ISO 字符串（可选，如 2026-05-01T00:00:00Z）',
      },
      limit: {
        type: 'number',
        description: '返回条数上限（可选，默认 20）',
      },
    },
    required: [],
  },
  group: 'db_ops',
  handler: async (args, context) => {
    try {
      if (!context?.actor) {
        return { success: false, status: 'error', error: '缺少已认证的操作员上下文', errorCode: 'MISSING_ACTOR' };
      }
      const typedArgs = args as {
        severity?: string;
        since?: string;
        limit?: number;
      };

      const severity = typeof typedArgs.severity === 'string' ? typedArgs.severity.toLowerCase() : typedArgs.severity;
      const since = typedArgs.since;
      const validSeverities = new Set(['emergency', 'critical', 'error', 'warning', 'info']);
      if (severity !== undefined && !validSeverities.has(severity)) {
        return { success: false, status: 'error', error: 'severity 必须为 critical、error、warning 或 info', errorCode: 'INVALID_ARGUMENTS' };
      }
      let sinceDate: Date | undefined;
      if (since !== undefined) {
        sinceDate = new Date(since);
        if (Number.isNaN(sinceDate.getTime())) {
          return { success: false, status: 'error', error: 'since 必须是有效的 ISO 时间', errorCode: 'INVALID_ARGUMENTS' };
        }
      }
      const limit = typedArgs.limit === undefined ? 20 : typedArgs.limit;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        return { success: false, status: 'error', error: 'limit 必须为 1-100 的整数', errorCode: 'INVALID_ARGUMENTS' };
      }

      try {
        const data = await readInvestigationAlerts(context.actor, {
          activeOnly: true, severity: severity as 'emergency' | 'critical' | 'error' | 'warning' | 'info' | undefined,
          since: sinceDate?.getTime(), limit,
        });
        return { success: true, data, status: data.truncated || data.partial ? 'warning' : 'success',
          summary: `返回 ${data.alerts.length} 条已确认的活动告警` };
      } catch (error) { return monitoringToolFailure(error); }
    } catch (error: any) {
      return {
        success: false,
        error: `查询告警列表失败: ${error.message}`,
      };
    }
  },
};

toolCatalog.register(listActiveAlertsTool);
