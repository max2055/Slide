/** list_active_alerts — 列出活跃告警，支持按严重级别和时间过滤（须提供已认证 Actor）。 */
import type { AnyAgentTool } from '../types.js';
import { toolCatalog } from '../catalog.js';
import { monitoringToolFailure, readInvestigationAlerts } from '../../monitoring/hertzbeat/investigation-monitoring.js';

const validSeverities = new Set(['emergency', 'critical', 'error', 'warning', 'info']);

export const listActiveAlertsTool: AnyAgentTool = {
  name: 'list_active_alerts',
  description: '列出当前活跃的数据库告警，支持按严重级别和时间范围过滤',
  parameters: {
    type: 'object',
    properties: {
      severity: { type: 'string', description: '严重级别过滤：emergency, critical, error, warning, info（可选）' },
      since: { type: 'string', description: '起始时间 ISO 字符串（可选，如 2026-05-01T00:00:00Z）' },
      limit: { type: 'number', description: '返回条数上限（可选，默认 20）' },
    },
    required: [],
  },
  group: 'db_ops',
  handler: async (args, context) => {
    try {
      if (!context?.actor) return { success: false, status: 'error', error: '缺少已认证的操作员上下文', errorCode: 'MISSING_ACTOR' };
      const typed = args as { severity?: string; since?: string; limit?: number };
      const severity = typeof typed.severity === 'string' ? typed.severity.toLowerCase() : typed.severity;
      if (severity !== undefined && !validSeverities.has(severity)) {
        return { success: false, status: 'error', error: 'severity 必须为 critical、error、warning 或 info', errorCode: 'INVALID_ARGUMENTS' };
      }
      const sinceDate = typed.since !== undefined ? new Date(typed.since) : undefined;
      if (sinceDate && Number.isNaN(sinceDate.getTime())) {
        return { success: false, status: 'error', error: 'since 必须是有效的 ISO 时间', errorCode: 'INVALID_ARGUMENTS' };
      }
      const limit = typed.limit === undefined ? 20 : typed.limit;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        return { success: false, status: 'error', error: 'limit 必须为 1-100 的整数', errorCode: 'INVALID_ARGUMENTS' };
      }
      try {
        const data = await readInvestigationAlerts(context.actor, {
          activeOnly: true, severity: severity as 'emergency' | 'critical' | 'error' | 'warning' | 'info' | undefined,
          since: sinceDate?.getTime(), limit,
        });
        return { success: true, data, status: data.truncated || data.partial ? 'warning' : 'success', summary: `返回 ${data.alerts.length} 条已确认的活动告警` };
      } catch (err) { return monitoringToolFailure(err); }
    } catch (err: any) { return { success: false, error: `查询告警列表失败: ${err.message}` }; }
  },
};

toolCatalog.register(listActiveAlertsTool);
