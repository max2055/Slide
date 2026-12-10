/**
 * list_active_alerts — 列出活跃告警，支持按严重级别和时间过滤
 *
 * RBAC: 必须提供已认证 Actor，仅返回当前授权与任务资源范围交集的告警。
 */
import type { AnyAgentTool } from '../types.js';
import { toolCatalog } from '../catalog.js';
import { alertDatabaseService } from '../../alert-database-service.js';
import { getAccessibleInstanceIds, hasInstanceAccess } from '../../auth/require-instance-access.js';
import { investigationMonitoringEnabled, monitoringToolFailure, readInvestigationAlerts } from '../../monitoring/hertzbeat/investigation-monitoring.js';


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

      if (investigationMonitoringEnabled()) {
        try {
          const data = await readInvestigationAlerts(context.actor, {
            activeOnly: true, severity: severity as 'emergency' | 'critical' | 'error' | 'warning' | 'info' | undefined,
            since: sinceDate?.getTime(), limit,
          });
          return { success: true, data, status: data.truncated || data.partial ? 'warning' : 'success',
            summary: `返回 ${data.alerts.length} 条已确认的活动告警` };
        } catch (error) { return monitoringToolFailure(error); }
      }
      // 在 LIMIT 前应用当前权限与任务边界的交集；只查询绑定数据库实例的活跃告警（排除 resolved/closed）。
      const result = await alertDatabaseService.getAlerts({
        allowed_instance_ids: getAccessibleInstanceIds(context.actor),
        instance_only: true,
        active_only: true,
        ...(sinceDate ? { since: sinceDate } : {}),
        level: severity,
        limit,
        strict: true,
      });
      const alerts = Array.isArray(result) ? result : result?.items;
      if (!Array.isArray(alerts)) throw new Error('ALERTS_UNAVAILABLE');
      const rawTotal = !Array.isArray(result) && Number.isSafeInteger(Number(result?.total))
        ? Number(result.total) : null;

      // 应用 since 时间过滤（兼容未在 SQL 层按 since 过滤的替身或旧实现）
      let filtered = alerts;
      if (sinceDate) {
        filtered = alerts.filter((a: any) => {
          const createdAt = new Date(a.created_at);
          return createdAt >= sinceDate;
        });
      }

      // RBAC 过滤：根据用户权限缩小可见告警范围
      filtered = filtered.filter((a: any) => hasInstanceAccess(context.actor, Number(a.instance_id)));

      const inactiveStatuses = new Set(['resolved', 'closed']);
      const activeAlerts = filtered.filter((a: any) => !a.status || !inactiveStatuses.has(String(a.status).toLowerCase()));
      const excludedInactiveCount = filtered.length - activeAlerts.length;
      const postFilteredCount = alerts.length - activeAlerts.length;
      const total = rawTotal !== null && postFilteredCount === 0
        ? Math.max(activeAlerts.length, rawTotal)
        : activeAlerts.length;

      // 返回摘要数据
      const summaries = activeAlerts.map((a: any) => ({
        id: a.id,
        level: a.severity || a.level,
        title: a.title,
        instance_id: a.instance_id,
        instance_name: a.instance_name,
        created_at: a.created_at,
        status: a.status,
      }));

      return {
        success: true,
        status: 'success',
        data: {
          total,
          ...(excludedInactiveCount > 0 ? { excluded_inactive_count: excludedInactiveCount } : {}),
          alerts: summaries,
        },
        summary: excludedInactiveCount > 0
          ? `找到 ${total} 条活跃告警（已排除 ${excludedInactiveCount} 条已解决或已关闭记录）`
          : total > summaries.length
            ? `找到 ${total} 条活跃告警（当前返回 ${summaries.length} 条）`
            : `找到 ${total} 条活跃告警`,
      };
    } catch (error: any) {
      return {
        success: false,
        error: `查询告警列表失败: ${error.message}`,
      };
    }
  },
};

toolCatalog.register(listActiveAlertsTool);
