import { ActorAuthenticationError } from '../../auth/actor-context.js';
/** Canonical first; proprietary extensions require explicit discovery/selection. */
import { z } from 'zod';
import type { AnyAgentTool } from '../types.js';
import { toolCatalog } from '../catalog.js';
import { metricConsumerService } from '../../metrics/consumers/runtime.js';
import type { MetricConsumerService } from '../../metrics/consumers/service.js';
import { PolicyError } from '../../metrics/policy/model.js';
import { hasPermission } from '../../auth/require-permission.js';
import { discoverInvestigationMetrics, monitoringToolFailure, readInvestigationMetrics } from '../../monitoring/hertzbeat/investigation-monitoring.js';
class QueryMetricsArgumentError extends Error {
  constructor(readonly code: 'RESOURCE_AMBIGUOUS' | 'RESOURCE_INVALID' | 'SERIES_INDEX_UNAVAILABLE') {
    super(code);
  }
}
const Args = z.strictObject({
  instance_id: z.number().int().positive().optional(), resourceType: z.enum(['instance', 'server', 'network_device']).optional(), resourceId: z.number().int().positive().optional(),
  mode: z.enum(['realtime', 'history', 'discover', 'inventory']).default('realtime'),
  metric_ids: z.array(z.string().regex(/^[a-z][a-z0-9_.-]{0,127}$/)).min(1).max(32).optional(),
  series_index: z.number().int().min(0).max(99).optional(),
  discovery_offset: z.number().int().min(0).max(100000).optional(),
  discovery_limit: z.number().int().min(1).max(64).optional(),
  from: z.iso.datetime().optional(), to: z.iso.datetime().optional(),
  period: z.enum(['1h', '6h', '24h', '7d']).optional(), interval: z.enum(['1m', '5m', '15m', '1h']).optional(),
}).refine(a => a.series_index === undefined || (a.metric_ids?.length === 1 && ['realtime', 'history'].includes(a.mode)), 'Series selection requires one explicit metric')
  .refine(a => (a.discovery_offset === undefined && a.discovery_limit === undefined) || (a.mode === 'discover' && !a.metric_ids), 'Discovery paging requires discover without metric_ids')
  .refine(a => a.mode !== 'discover' || !a.metric_ids || a.metric_ids.length === 1, 'Discover one complete definition at a time');
export function createQueryMetricsTool(service: MetricConsumerService = metricConsumerService, _clock = () => new Date().toISOString()): AnyAgentTool {
  return {
    name: 'query_metrics', group: 'db_ops',
    description: '读取指定资源的实时或历史监控指标。先用 discover 获取当前资源可用指标 ID，使用返回的 ID 查询。保留采样时间、单位、维度和数据缺口。inventory 读取资源清单属性。',
    parameters: { type: 'object', properties: {
      instance_id: { type: 'number', description: '数据库实例 ID；或使用 resourceType/resourceId' },
      resourceType: { type: 'string', enum: ['instance', 'server', 'network_device'] }, resourceId: { type: 'number' },
      mode: { type: 'string', enum: ['realtime', 'history', 'discover', 'inventory'] },
      metric_ids: { type: 'array', items: { type: 'string' }, description: '使用 discover 返回的指标 ID；不传则查询资源的核心指标' },
      series_index: { type: 'integer', minimum: 0, maximum: 99, description: '仅选择一个明确指标的一条维度序列，0起始；响应保留真实dimensions和总序列数' },
      discovery_offset: { type: 'integer', minimum: 0, maximum: 100000, description: '仅discover索引分页，默认0；按next_offset接续，配置revision改变时重新发现' },
      discovery_limit: { type: 'integer', minimum: 1, maximum: 64, description: '仅discover索引页大小，默认64；discover配一个metric_ids读取完整定义，不能同时分页' },
      from: { type: 'string', description: 'UTC ISO 窗口起点，与 to 同时指定' }, to: { type: 'string', description: 'UTC ISO 窗口终点（不含）' },
      period: { type: 'string', enum: ['1h', '6h', '24h', '7d'] }, interval: { type: 'string', enum: ['1m', '5m', '15m', '1h'] },
    } },
    handler: async (input, context) => {
      if (!context?.actor) return { success: false, status: 'error', errorCode: 'AUTH_REQUIRED', error: '需要已认证的资源权限上下文' };
      try {
        const args = Args.parse(input);
        if (args.instance_id !== undefined && (args.resourceType !== undefined || args.resourceId !== undefined)) throw new QueryMetricsArgumentError('RESOURCE_AMBIGUOUS');
        const ref = { type: args.resourceType ?? 'instance' as const, id: args.resourceId ?? args.instance_id };
        if (!ref.id || Boolean(args.resourceType) !== Boolean(args.resourceId)) throw new QueryMetricsArgumentError('RESOURCE_INVALID');
        const resource = { ...ref, id: ref.id };
        if (args.mode === 'inventory') return { success: true, data: await service.inventory(context.actor, resource) };
        const actor = context.actor;
        if (!hasPermission(new Set(actor.permissions), 'metric:view')) return monitoringToolFailure(new Error('RESOURCE_FORBIDDEN'));
        if (Boolean(args.from) !== Boolean(args.to) || args.from && args.to && Date.parse(args.from) >= Date.parse(args.to)
          || args.mode !== 'history' && (args.from || args.to)) {
          return { success: false, status: 'error', errorCode: 'INVALID_ARGUMENTS', error: '历史查询须同时提供有效的起止时间' };
        }
        try {
          if (args.mode === 'discover') {
            const all = await discoverInvestigationMetrics(actor, resource, context.signal);
            const offset = args.discovery_offset ?? 0, limit = args.discovery_limit ?? 64;
            const definitions = args.metric_ids ? all.filter(metric => metric.id === args.metric_ids![0]) : all.slice(offset, offset + limit);
            if (args.metric_ids && !definitions.length) return { success: false, status: 'error', errorCode: 'UNKNOWN_METRIC', error: '当前资源没有该指标' };
            return { success: true, data: { source: 'hertzbeat', resource, definitions, metric_ids: definitions.map(metric => metric.id),
              discovery: { total: all.length, next_offset: offset + limit < all.length ? offset + limit : null } } };
          }
          const window = args.from && args.to ? { from: Date.parse(args.from), to: Date.parse(args.to) } : undefined;
          const range = args.mode === 'history' && !window ? ({ '1h': '1h', '6h': '6h', '24h': '1d', '7d': '1w' } as const)[args.period ?? '24h'] : undefined;
          const data = await readInvestigationMetrics(actor, resource, { ids: args.metric_ids, window, range, seriesIndex: args.series_index, signal: context.signal });
          return { success: true, status: data.status === 'available' ? 'success' : 'warning', data,
            summary: data.status === 'available' ? '已读取监控指标' : '监控样本缺失、过期或覆盖不完整' };
        } catch (error) { return monitoringToolFailure(error); }
      } catch (e) {
        return { success: false, status: 'error', errorCode: e instanceof ActorAuthenticationError ? 'AUTH_REQUIRED' : e instanceof PolicyError || e instanceof QueryMetricsArgumentError ? e.code : e instanceof z.ZodError ? 'INVALID_ARGUMENTS' : 'QUERY_METRICS_FAILED', error: '标准指标查询失败，未产生健康结论' };
      }
    },
  };
}
export const queryMetricsTool = createQueryMetricsTool();
toolCatalog.register(queryMetricsTool);
