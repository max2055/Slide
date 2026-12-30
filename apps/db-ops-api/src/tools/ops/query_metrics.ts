import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { ActorAuthenticationError, actorContextService, type ActorContext } from '../../auth/actor-context.js';
import { currentChatExecution } from '../../auth/chat-execution.js';
import { hasPermission } from '../../auth/require-permission.js';
import { formatQueryMetricsSummary } from '../../investigations/execution-summary.js';
import { discoverInvestigationMetrics, monitoringToolFailure, readInvestigationMetrics } from '../../monitoring/hertzbeat/investigation-monitoring.js';
import { PolicyError, type Ref } from '../../resources/policy-primitives.js';
import { canReadResource, resourceService } from '../../resources/resource-service.js';
import { toolCatalog } from '../catalog.js';
import { MAX_CHAT_RESULT_BYTES, buildOversizedChatToolResult, enforceChatToolResultBudget, fitsChatToolResultBudget } from '../tool-result-budget.js';
import type { AnyAgentTool, PolicyDecision, ToolResult } from '../types.js';

class QueryMetricsArgumentError extends Error {
  constructor(readonly code: 'RESOURCE_AMBIGUOUS' | 'RESOURCE_INVALID' | 'SERIES_INDEX_UNAVAILABLE' | 'INVALID_ARGUMENTS') { super(code); }
}
type Mode = 'realtime' | 'history' | 'discover' | 'inventory';
interface QueryMetricsArgs {
  instance_id?: number; resourceType?: 'instance' | 'server' | 'network_device'; resourceId?: number; mode: Mode;
  metric_ids?: string[]; series_index?: number; dimension_value?: string; discovery_offset?: number; discovery_limit?: number;
  from?: string; to?: string; period?: '1h' | '6h' | '24h' | '7d'; interval?: '1m' | '5m' | '15m' | '1h';
  focus?: 'balanced' | 'peak' | 'trough' | 'onset'; threshold?: number;
}
const QueryMetricsArgsSchema = Type.Object({
  instance_id: Type.Optional(Type.Integer({ minimum: 1 })),
  resourceType: Type.Optional(Type.Union([Type.Literal('instance'), Type.Literal('server'), Type.Literal('network_device')])),
  resourceId: Type.Optional(Type.Integer({ minimum: 1 })),
  mode: Type.Optional(Type.Union([Type.Literal('realtime'), Type.Literal('history'), Type.Literal('discover'), Type.Literal('inventory')])),
  metric_ids: Type.Optional(Type.Array(Type.String({ pattern: '^[a-z][a-z0-9_.-]{0,127}$' }), { minItems: 1, maxItems: 32 })),
  series_index: Type.Optional(Type.Integer({ minimum: 0, maximum: 99 })),
  dimension_value: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  discovery_offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 100000 })),
  discovery_limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 })),
  from: Type.Optional(Type.String()), to: Type.Optional(Type.String()),
  period: Type.Optional(Type.Union([Type.Literal('1h'), Type.Literal('6h'), Type.Literal('24h'), Type.Literal('7d')])),
  interval: Type.Optional(Type.Union([Type.Literal('1m'), Type.Literal('5m'), Type.Literal('15m'), Type.Literal('1h')])),
  focus: Type.Optional(Type.Union([Type.Literal('balanced'), Type.Literal('peak'), Type.Literal('trough'), Type.Literal('onset')])),
  threshold: Type.Optional(Type.Number()),
}, { additionalProperties: false });

const ISO_UTC_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const isIsoDateTime = (v: string) => ISO_UTC_DATETIME_RE.test(v) && Number.isFinite(Date.parse(v));
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

function parseQueryMetricsArgs(input: unknown): QueryMetricsArgs {
  if (!Value.Check(QueryMetricsArgsSchema, input)) throw new QueryMetricsArgumentError('INVALID_ARGUMENTS');
  const a: QueryMetricsArgs = { ...input, mode: input.mode ?? 'realtime' };
  const singleMetricRead = a.metric_ids?.length === 1 && ['realtime', 'history'].includes(a.mode);
  if (a.dimension_value !== undefined) {
    const trimmed = a.dimension_value.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(a.dimension_value) || !singleMetricRead || a.series_index !== undefined) {
      throw new QueryMetricsArgumentError('INVALID_ARGUMENTS');
    }
    a.dimension_value = trimmed;
  }
  if ((a.from !== undefined && !isIsoDateTime(a.from)) || (a.to !== undefined && !isIsoDateTime(a.to))
    || (a.series_index !== undefined && !singleMetricRead)
    || ((a.discovery_offset !== undefined || a.discovery_limit !== undefined) && !(a.mode === 'discover' && !a.metric_ids))
    || (a.mode === 'discover' && a.metric_ids && a.metric_ids.length !== 1)) {
    throw new QueryMetricsArgumentError('INVALID_ARGUMENTS');
  }
  return a;
}

export interface ResourceInventoryReader { inventory(actor: ActorContext, ref: Ref): Promise<unknown>; }
const defaultResourceInventoryReader: ResourceInventoryReader = {
  async inventory(actor, ref) {
    const live = await actorContextService.revalidateActor(actor, actor.requestId);
    if (!hasPermission(new Set(live.permissions), 'metric:view') || !canReadResource(live, ref)) throw new PolicyError('RESOURCE_FORBIDDEN', 403);
    try {
      const detail = await resourceService.detail(live, ref);
      if (!detail) throw new PolicyError('RESOURCE_NOT_FOUND', 404);
      return { type: ref.type, id: String(ref.id), resource: detail.resource, attributes: detail.resource };
    } catch (error) {
      if (error instanceof Error && error.message === 'RESOURCE_NOT_FOUND') throw new PolicyError('RESOURCE_NOT_FOUND', 404);
      if (error instanceof Error && error.message === 'RESOURCE_FORBIDDEN') throw new PolicyError('RESOURCE_FORBIDDEN', 403);
      throw error;
    }
  },
};

type MetricReadData = Awaited<ReturnType<typeof readInvestigationMetrics>>;
export type HistoryPoint = { time: number; value: number | null; min?: number; max?: number };
type HistorySeries = { dimension: string | null; points: HistoryPoint[] };

const NARROW_METRICS = '使用明确 metric_ids，按 dimension_value 或 series_index 筛选';
const nextActions: Record<Mode, string[]> = {
  realtime: [NARROW_METRICS], history: [NARROW_METRICS, '缩短 from/to 或 period'],
  discover: ['减少 discovery_limit 并按 next_offset 翻页；查看单个定义时使用一个明确的 metric_ids'],
  inventory: ['在资源详情中查看资源属性'],
};
const finiteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const compactPoint = (pt: HistoryPoint, includeExtremes: boolean): HistoryPoint => includeExtremes ? pt : { time: pt.time, value: pt.value };

export function representativePoints(points: HistoryPoint[], includeExtremes: boolean) {
  const counts = { total: points.length, missing_values: 0 };
  let latestValue: HistoryPoint | undefined, latestMissing: HistoryPoint | undefined;
  let minValue: { point: HistoryPoint; value: number } | undefined, maxValue: { point: HistoryPoint; value: number } | undefined;
  let minSample: { point: HistoryPoint; value: number } | undefined, maxSample: { point: HistoryPoint; value: number } | undefined;
  for (const pt of points) {
    if (pt.value === null) { counts.missing_values++; latestMissing = pt; }
    else {
      latestValue = pt;
      if (finiteNumber(pt.value)) {
        if (!minValue || pt.value < minValue.value) minValue = { point: pt, value: pt.value };
        if (!maxValue || pt.value > maxValue.value) maxValue = { point: pt, value: pt.value };
      }
    }
    if (finiteNumber(pt.min) && (!minSample || pt.min < minSample.value)) minSample = { point: pt, value: pt.min };
    if (finiteNumber(pt.max) && (!maxSample || pt.max > maxSample.value)) maxSample = { point: pt, value: pt.max };
  }
  const retained = new Set([points[0], minValue?.point, maxValue?.point, ...(includeExtremes ? [minSample?.point, maxSample?.point] : []), latestValue, latestMissing, points.at(-1)]);
  const hiddenMin = !includeExtremes && minSample && (!minValue || minSample.value < minValue.value) ? { value: minSample.value, time: minSample.point.time } : undefined;
  const hiddenMax = !includeExtremes && maxSample && (!maxValue || maxSample.value > maxValue.value) ? { value: maxSample.value, time: maxSample.point.time } : undefined;
  const selected = points.filter((p) => retained.has(p));
  return {
    point_counts: counts,
    ...(hiddenMin || hiddenMax ? { sample_extremes: { ...(hiddenMin ? { min: hiddenMin } : {}), ...(hiddenMax ? { max: hiddenMax } : {}) } } : {}),
    points: selected.map((p) => compactPoint(p, includeExtremes)), omitted_points: points.length - selected.length,
  };
}

function compactMetricReadData(data: MetricReadData, representative: boolean, hasSeries: boolean, includeExtremes = true) {
  return {
    ...data,
    projection: { kind: representative ? 'representative_points' : hasSeries ? 'all_points' : 'summary', definition_detail: 'summary', ...(!includeExtremes ? { point_extremes: 'omitted' } : {}) },
    metrics: data.metrics.map((metric) => {
      const { group: _g, field: _f, nativeType: _nt, numericType: _num, maximum: _mx, stateValues: _sv, readDimension: _rd, ...summary } = metric as Record<string, unknown>;
      if (!Array.isArray(summary.series)) return summary;
      return {
        ...summary,
        series: (summary.series as HistorySeries[]).map((e) => representative
          ? { dimension: e.dimension, ...representativePoints(e.points, includeExtremes) }
          : { dimension: e.dimension, points: e.points.map((p) => compactPoint(p, includeExtremes)), omitted_points: 0 }),
      };
    }),
  };
}

function chatMetricResult(result: ToolResult<MetricReadData> & { data: MetricReadData }, mode: 'history' | 'realtime', policyDecision?: PolicyDecision): ToolResult {
  if (!currentChatExecution()) return result;
  let pointCount = 0, hasSeries = false, hasPointExtremes = false;
  for (const m of result.data.metrics) {
    if (!('series' in m) || !Array.isArray(m.series)) continue;
    hasSeries = true;
    for (const e of m.series) {
      pointCount += e.points.length;
      if (!hasPointExtremes && e.points.some((p) => finiteNumber(p.min) || finiteNumber(p.max))) hasPointExtremes = true;
    }
  }
  const fits = (r: ToolResult) => fitsChatToolResultBudget('query_metrics', r, policyDecision);
  const couldFitAll = pointCount <= MAX_CHAT_RESULT_BYTES / 48;
  if (couldFitAll && fits(result)) return result;
  const projected = { ...result, status: 'warning' as const, summary: `${result.summary}。本次结果已压缩，按省略计数和覆盖判断可用证据`, next_actions: [...nextActions[mode], ...(result.next_actions ?? [])] };
  for (const [rep, extremes, guard] of [[false, true, couldFitAll], [true, true, hasSeries], [true, false, hasSeries && hasPointExtremes]] as const) {
    if (!guard) continue;
    const candidate = { ...projected, data: compactMetricReadData(result.data, rep, hasSeries, extremes) };
    if (fits(candidate)) return candidate;
  }
  return buildOversizedChatToolResult('query_metrics', 'QUERY_METRICS_RESULT_TOO_LARGE', '指标查询结果超出聊天工具的大小限制，未返回本次查询数据', nextActions[mode], policyDecision);
}

export function createQueryMetricsTool(service: ResourceInventoryReader = defaultResourceInventoryReader, _clock = () => new Date().toISOString()): AnyAgentTool {
  return {
    name: 'query_metrics', group: 'db_ops',
    description: '读取指定资源的实时或历史监控指标。先用 discover 获取当前资源可用指标 ID，使用返回的 ID 查询。保留采样时间、单位、维度和数据缺口。inventory 读取资源清单属性。',
    parameters: {
      type: 'object',
      properties: {
        instance_id: { type: 'number', description: '数据库实例 ID；或使用 resourceType/resourceId' },
        resourceType: { type: 'string', enum: ['instance', 'server', 'network_device'] }, resourceId: { type: 'number' },
        mode: { type: 'string', enum: ['realtime', 'history', 'discover', 'inventory'] },
        metric_ids: { type: 'array', items: { type: 'string' }, description: '使用 discover 返回的指标 ID；不传则查询资源的核心指标' },
        series_index: { type: 'integer', minimum: 0, maximum: 99, description: '仅选择一个明确指标的一条维度序列，0起始；与 dimension_value 互斥' },
        dimension_value: { type: 'string', description: '按精确维度值定向筛选单个指标序列（如挂载点 "/" 或网卡名 "eth0"，1–128 字符），与 series_index 互斥；未命中时返回可用维度列表' },
        discovery_offset: { type: 'integer', minimum: 0, maximum: 100000, description: '仅discover索引分页，默认0；按next_offset接续，配置revision改变时重新发现' },
        discovery_limit: { type: 'integer', minimum: 1, maximum: 64, description: '仅discover索引页大小，默认64；discover配一个metric_ids读取完整定义，不能同时分页' },
        from: { type: 'string', description: 'UTC ISO 窗口起点，与 to 同时指定' }, to: { type: 'string', description: 'UTC ISO 窗口终点（不含）' },
        period: { type: 'string', enum: ['1h', '6h', '24h', '7d'] }, interval: { type: 'string', enum: ['1m', '5m', '15m', '1h'] },
        focus: { type: 'string', enum: ['balanced', 'peak', 'trough', 'onset'], description: '历史指标投影侧重：balanced/peak/trough/onset' },
        threshold: { type: 'number', description: '配合 focus=onset 突出首次超过阈值的样本' },
      },
    },
    handler: async (input, context) => {
      if (!context?.actor) return { success: false, status: 'error', errorCode: 'AUTH_REQUIRED', error: '需要已认证的资源权限上下文' };
      const limitBudget = (res: ToolResult, mode: Mode) => enforceChatToolResultBudget('query_metrics', res, {
        errorCode: 'QUERY_METRICS_RESULT_TOO_LARGE', errorMessage: '指标查询结果超出聊天工具的大小限制，未返回本次查询数据',
        nextActions: nextActions[mode], policyDecision: context.policyDecision,
      });
      try {
        const args = parseQueryMetricsArgs(input);
        if (args.instance_id !== undefined && (args.resourceType !== undefined || args.resourceId !== undefined)) throw new QueryMetricsArgumentError('RESOURCE_AMBIGUOUS');
        const id = args.resourceId ?? args.instance_id;
        if (!id || Boolean(args.resourceType) !== Boolean(args.resourceId)) throw new QueryMetricsArgumentError('RESOURCE_INVALID');
        const resource = { type: args.resourceType ?? 'instance' as const, id };
        if (args.mode === 'inventory') return limitBudget({ success: true, data: await service.inventory(context.actor, resource) }, args.mode);
        if (!hasPermission(new Set(context.actor.permissions), 'metric:view')) return monitoringToolFailure(new Error('RESOURCE_FORBIDDEN'));
        if (Boolean(args.from) !== Boolean(args.to) || (args.from && args.to && Date.parse(args.from) >= Date.parse(args.to)) || (args.mode !== 'history' && (args.from || args.to))) {
          return { success: false, status: 'error', errorCode: 'INVALID_ARGUMENTS', error: '历史查询须同时提供有效的起止时间' };
        }
        try {
          if (args.mode === 'discover') {
            const all = await discoverInvestigationMetrics(context.actor, resource, context.signal);
            const offset = args.discovery_offset ?? 0, limit = args.discovery_limit ?? 64;
            const definitions = args.metric_ids ? all.filter((m) => m.id === args.metric_ids![0]) : all.slice(offset, offset + limit);
            if (args.metric_ids && !definitions.length) return { success: false, status: 'error', errorCode: 'UNKNOWN_METRIC', error: '当前资源没有该指标' };
            return limitBudget({
              success: true, data: { source: 'hertzbeat', resource, definitions, metric_ids: definitions.map((m) => m.id), discovery: { total: all.length, next_offset: offset + limit < all.length ? offset + limit : null } },
            }, args.mode);
          }
          const window = args.from && args.to ? { from: Date.parse(args.from), to: Date.parse(args.to) } : undefined;
          const range = args.mode === 'history' && !window ? ({ '1h': '1h', '6h': '6h', '24h': '1d', '7d': '1w' } as const)[args.period ?? '24h'] : undefined;
          const data = await readInvestigationMetrics(context.actor, resource, {
            ids: args.metric_ids, window, range, seriesIndex: args.series_index, dimensionValue: args.dimension_value, focus: args.focus, threshold: args.threshold, signal: context.signal,
          });
          return chatMetricResult({ success: true, status: data.status === 'available' ? 'success' : 'warning', data, summary: formatQueryMetricsSummary(data, args.metric_ids) }, args.mode, context.policyDecision);
        } catch (error) { return monitoringToolFailure(error); }
      } catch (e) {
        return {
          success: false, status: 'error',
          errorCode: e instanceof ActorAuthenticationError ? 'AUTH_REQUIRED' : e instanceof PolicyError || e instanceof QueryMetricsArgumentError ? e.code : 'QUERY_METRICS_FAILED',
          error: '标准指标查询失败，未产生健康结论',
        };
      }
    },
  };
}
export const queryMetricsTool = createQueryMetricsTool();
toolCatalog.register(queryMetricsTool);
