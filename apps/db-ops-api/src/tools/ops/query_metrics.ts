import { ActorAuthenticationError, actorContextService, type ActorContext } from '../../auth/actor-context.js';
import { compactChatPolicyDecision, currentChatExecution, currentChatToolResultCharLimit } from '../../auth/chat-execution.js';
/** Canonical first; proprietary extensions require explicit discovery/selection. */
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { normalizeToolResult, type AnyAgentTool, type PolicyDecision, type ToolResult } from '../types.js';
import { toolCatalog } from '../catalog.js';
import { PolicyError, type Ref } from '../../resources/policy-primitives.js';
import { canReadResource, resourceService } from '../../resources/resource-service.js';
import { hasPermission } from '../../auth/require-permission.js';
import { discoverInvestigationMetrics, monitoringToolFailure, readInvestigationMetrics } from '../../monitoring/hertzbeat/investigation-monitoring.js';
class QueryMetricsArgumentError extends Error {
  constructor(readonly code: 'RESOURCE_AMBIGUOUS' | 'RESOURCE_INVALID' | 'SERIES_INDEX_UNAVAILABLE' | 'INVALID_ARGUMENTS') {
    super(code);
  }
}

type Mode = 'realtime' | 'history' | 'discover' | 'inventory';
interface QueryMetricsArgs {
  instance_id?: number;
  resourceType?: 'instance' | 'server' | 'network_device';
  resourceId?: number;
  mode: Mode;
  metric_ids?: string[];
  series_index?: number;
  discovery_offset?: number;
  discovery_limit?: number;
  from?: string;
  to?: string;
  period?: '1h' | '6h' | '24h' | '7d';
  interval?: '1m' | '5m' | '15m' | '1h';
  focus?: 'balanced' | 'peak' | 'trough' | 'onset';
  threshold?: number;
}

const QueryMetricsArgsSchema = Type.Object(
  {
    instance_id: Type.Optional(Type.Integer({ minimum: 1 })),
    resourceType: Type.Optional(Type.Union([Type.Literal('instance'), Type.Literal('server'), Type.Literal('network_device')])),
    resourceId: Type.Optional(Type.Integer({ minimum: 1 })),
    mode: Type.Optional(Type.Union([Type.Literal('realtime'), Type.Literal('history'), Type.Literal('discover'), Type.Literal('inventory')])),
    metric_ids: Type.Optional(Type.Array(Type.String({ pattern: '^[a-z][a-z0-9_.-]{0,127}$' }), { minItems: 1, maxItems: 32 })),
    series_index: Type.Optional(Type.Integer({ minimum: 0, maximum: 99 })),
    discovery_offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 100000 })),
    discovery_limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 })),
    from: Type.Optional(Type.String()),
    to: Type.Optional(Type.String()),
    period: Type.Optional(Type.Union([Type.Literal('1h'), Type.Literal('6h'), Type.Literal('24h'), Type.Literal('7d')])),
    interval: Type.Optional(Type.Union([Type.Literal('1m'), Type.Literal('5m'), Type.Literal('15m'), Type.Literal('1h')])),
    focus: Type.Optional(Type.Union([Type.Literal('balanced'), Type.Literal('peak'), Type.Literal('trough'), Type.Literal('onset')])),
    threshold: Type.Optional(Type.Number()),
  },
  { additionalProperties: false },
);

const ISO_UTC_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
function isIsoDateTime(value: string): boolean {
  return ISO_UTC_DATETIME_RE.test(value) && Number.isFinite(Date.parse(value));
}

function parseQueryMetricsArgs(input: unknown): QueryMetricsArgs {
  if (!Value.Check(QueryMetricsArgsSchema, input)) {
    throw new QueryMetricsArgumentError('INVALID_ARGUMENTS');
  }
  const a: QueryMetricsArgs = { ...input, mode: input.mode ?? 'realtime' };
  if (a.from !== undefined && !isIsoDateTime(a.from)) throw new QueryMetricsArgumentError('INVALID_ARGUMENTS');
  if (a.to !== undefined && !isIsoDateTime(a.to)) throw new QueryMetricsArgumentError('INVALID_ARGUMENTS');
  if (a.series_index !== undefined && !(a.metric_ids?.length === 1 && ['realtime', 'history'].includes(a.mode))) {
    throw new QueryMetricsArgumentError('INVALID_ARGUMENTS');
  }
  if ((a.discovery_offset !== undefined || a.discovery_limit !== undefined) && !(a.mode === 'discover' && !a.metric_ids)) {
    throw new QueryMetricsArgumentError('INVALID_ARGUMENTS');
  }
  if (a.mode === 'discover' && a.metric_ids && a.metric_ids.length !== 1) {
    throw new QueryMetricsArgumentError('INVALID_ARGUMENTS');
  }
  return a;
}

export interface ResourceInventoryReader {
  inventory(actor: ActorContext, ref: Ref): Promise<unknown>;
}

const defaultResourceInventoryReader: ResourceInventoryReader = {
  async inventory(actor: ActorContext, ref: Ref) {
    const live = await actorContextService.revalidateActor(actor, actor.requestId);
    if (!hasPermission(new Set(live.permissions), 'metric:view') || !canReadResource(live, ref)) {
      throw new PolicyError('RESOURCE_FORBIDDEN', 403);
    }
    let detail;
    try {
      detail = await resourceService.detail(live, ref);
    } catch (error) {
      if (error instanceof Error && error.message === 'RESOURCE_NOT_FOUND') {
        throw new PolicyError('RESOURCE_NOT_FOUND', 404);
      }
      if (error instanceof Error && error.message === 'RESOURCE_FORBIDDEN') {
        throw new PolicyError('RESOURCE_FORBIDDEN', 403);
      }
      throw error;
    }
    if (!detail) {
      throw new PolicyError('RESOURCE_NOT_FOUND', 404);
    }
    return {
      type: ref.type,
      id: String(ref.id),
      resource: detail.resource,
      attributes: detail.resource,
    };
  },
};
type MetricReadData = Awaited<ReturnType<typeof readInvestigationMetrics>>;
export type HistoryPoint = { time: number; value: number | null; min?: number; max?: number };
type HistorySeries = { dimension: string | null; points: HistoryPoint[] };

// Separate from the runtime's configurable character limit for normalized results.
const MAX_CHAT_RESULT_BYTES = 16 * 1024;
const NARROW_METRICS = '使用一个明确的 metric_ids，必要时使用 series_index 指定维度序列';
const NARROW_HISTORY = '缩短 from/to 或 period';
const nextActions: Record<Mode, string[]> = {
  realtime: [NARROW_METRICS],
  history: [NARROW_METRICS, NARROW_HISTORY],
  discover: ['减少 discovery_limit 并按 next_offset 翻页；查看单个定义时使用一个明确的 metric_ids'],
  inventory: ['在资源详情中查看资源属性'],
};

function chatReceipt(result: ToolResult, policyDecision?: PolicyDecision): Record<string, unknown> {
  const compactDecision = compactChatPolicyDecision(policyDecision);
  return {
    ...normalizeToolResult(result, 'query_metrics'),
    ...(compactDecision ? { policyDecision: compactDecision } : {}),
  };
}

function fitsChatBudget(result: ToolResult, policyDecision?: PolicyDecision): boolean {
  try {
    const serialized = JSON.stringify(chatReceipt(result, policyDecision), null, 2);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_CHAT_RESULT_BYTES) return false;
    const limit = currentChatToolResultCharLimit();
    return limit === undefined || serialized.length <= limit;
  } catch (error) {
    // Node cannot materialize a JSON string beyond its maximum string length.
    if (error instanceof RangeError) return false;
    throw error;
  }
}

function oversizedChatResult(mode: Mode, policyDecision?: PolicyDecision): ToolResult {
  const detailed: ToolResult = { success: false, status: 'error', errorCode: 'QUERY_METRICS_RESULT_TOO_LARGE',
    error: '指标查询结果超出聊天工具的大小限制，未返回本次查询数据',
    next_actions: nextActions[mode] };
  if (!currentChatExecution() || fitsChatBudget(detailed, policyDecision)) return detailed;
  const minimal: ToolResult = { success: false, status: 'error', errorCode: 'QUERY_METRICS_RESULT_TOO_LARGE',
    error: '结果超限，请缩小查询范围', summary: '结果超限', next_actions: [] };
  return fitsChatBudget(minimal, policyDecision) ? minimal
    : { success: false, status: 'error', errorCode: 'QUERY_METRICS_RESULT_TOO_LARGE', error: '超限', summary: '超限', next_actions: [] };
}

function limitChatResult(result: ToolResult, mode: Mode, policyDecision?: PolicyDecision): ToolResult {
  return !currentChatExecution() || fitsChatBudget(result, policyDecision) ? result : oversizedChatResult(mode, policyDecision);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function compactPoint(point: HistoryPoint, includeExtremes: boolean): HistoryPoint {
  if (includeExtremes) return point;
  return { time: point.time, value: point.value };
}

export function representativePoints(points: HistoryPoint[], includeExtremes: boolean) {
  const counts = { total: points.length, missing_values: 0 };
  let latestValue: HistoryPoint | undefined, latestMissing: HistoryPoint | undefined;
  let minValue: { point: HistoryPoint; value: number } | undefined;
  let maxValue: { point: HistoryPoint; value: number } | undefined;
  let minSample: { point: HistoryPoint; value: number } | undefined;
  let maxSample: { point: HistoryPoint; value: number } | undefined;
  for (const point of points) {
    if (point.value === null) {
      counts.missing_values++;
      latestMissing = point;
    } else {
      latestValue = point;
      if (finiteNumber(point.value)) {
        if (!minValue || point.value < minValue.value) minValue = { point, value: point.value };
        if (!maxValue || point.value > maxValue.value) maxValue = { point, value: point.value };
      }
    }
    if (finiteNumber(point.min) && (!minSample || point.min < minSample.value)) minSample = { point, value: point.min };
    if (finiteNumber(point.max) && (!maxSample || point.max > maxSample.value)) maxSample = { point, value: point.max };
  }
  // When point min/max are omitted, select extreme points strictly by displayed point.value
  // and emit compact sample_extremes whenever intra-bucket min/max exceed displayed values.
  const retained = new Set([
    points[0],
    minValue?.point,
    maxValue?.point,
    ...(includeExtremes ? [minSample?.point, maxSample?.point] : []),
    latestValue,
    latestMissing,
    points.at(-1),
  ]);
  const hiddenMin = !includeExtremes && minSample && (!minValue || minSample.value < minValue.value)
    ? { value: minSample.value, time: minSample.point.time } : undefined;
  const hiddenMax = !includeExtremes && maxSample && (!maxValue || maxSample.value > maxValue.value)
    ? { value: maxSample.value, time: maxSample.point.time } : undefined;
  const selected = points.filter(point => retained.has(point));
  return {
    point_counts: counts,
    ...((hiddenMin || hiddenMax) ? { sample_extremes: { ...(hiddenMin ? { min: hiddenMin } : {}), ...(hiddenMax ? { max: hiddenMax } : {}) } } : {}),
    points: selected.map(point => compactPoint(point, includeExtremes)),
    omitted_points: points.length - selected.length,
  };
}

function compactMetricEntry(metric: MetricReadData['metrics'][number], representative: boolean, includeExtremes: boolean) {
  const {
    group: _group,
    field: _field,
    nativeType: _nativeType,
    numericType: _numericType,
    maximum: _maximum,
    stateValues: _stateValues,
    readDimension: _readDimension,
    ...summary
  } = metric as Record<string, unknown>;
  if (!Array.isArray(summary.series)) return summary;
  const series = summary.series as HistorySeries[];
  return {
    ...summary,
    series: series.map(entry => {
      if (!representative) {
        return {
          dimension: entry.dimension,
          points: entry.points.map(point => compactPoint(point, includeExtremes)),
          omitted_points: 0,
        };
      }
      const selected = representativePoints(entry.points, includeExtremes);
      return { dimension: entry.dimension, ...selected };
    }),
  };
}

function compactMetricReadData(data: MetricReadData, representative: boolean, hasSeries: boolean, includeExtremes = true) {
  return {
    ...data,
    projection: {
      kind: representative ? 'representative_points' : hasSeries ? 'all_points' : 'summary',
      definition_detail: 'summary',
      ...(!includeExtremes ? { point_extremes: 'omitted' } : {}),
    },
    metrics: data.metrics.map(metric => compactMetricEntry(metric, representative, includeExtremes)),
  };
}

function chatMetricResult(result: ToolResult<MetricReadData> & { data: MetricReadData }, mode: 'history' | 'realtime',
  policyDecision?: PolicyDecision): ToolResult {
  if (!currentChatExecution()) return result;
  let pointCount = 0;
  let hasSeries = false;
  let hasPointExtremes = false;
  for (const metric of result.data.metrics) {
    if (!('series' in metric) || !Array.isArray(metric.series)) continue;
    hasSeries = true;
    for (const entry of metric.series) {
      pointCount += entry.points.length;
      if (!hasPointExtremes && entry.points.some(point => finiteNumber(point.min) || finiteNumber(point.max))) {
        hasPointExtremes = true;
      }
    }
  }
  // Even a minimal serialized point takes roughly 48+ bytes when indented.
  const couldFitAllPoints = pointCount <= MAX_CHAT_RESULT_BYTES / 48;
  if (couldFitAllPoints && fitsChatBudget(result, policyDecision)) return result;
  const projected = {
    ...result, status: 'warning' as const,
    summary: `${result.summary}。本次结果已压缩，按省略计数和覆盖判断可用证据`,
    next_actions: [...nextActions[mode], ...(result.next_actions ?? [])],
  };
  if (couldFitAllPoints) {
    const allPoints = { ...projected, data: compactMetricReadData(result.data, false, hasSeries, true) };
    if (fitsChatBudget(allPoints, policyDecision)) return allPoints;
  }
  if (hasSeries) {
    const representativeWithExtremes = { ...projected, data: compactMetricReadData(result.data, true, hasSeries, true) };
    if (fitsChatBudget(representativeWithExtremes, policyDecision)) return representativeWithExtremes;
    if (hasPointExtremes) {
      const representative = { ...projected, data: compactMetricReadData(result.data, true, hasSeries, false) };
      if (fitsChatBudget(representative, policyDecision)) return representative;
    }
  }
  return oversizedChatResult(mode, policyDecision);
}

export function createQueryMetricsTool(service: ResourceInventoryReader = defaultResourceInventoryReader, _clock = () => new Date().toISOString()): AnyAgentTool {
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
      focus: { type: 'string', enum: ['balanced', 'peak', 'trough', 'onset'], description: '历史指标投影侧重：balanced/peak/trough/onset' },
      threshold: { type: 'number', description: '配合 focus=onset 突出首次超过阈值的样本' },
    } },
    handler: async (input, context) => {
      if (!context?.actor) return { success: false, status: 'error', errorCode: 'AUTH_REQUIRED', error: '需要已认证的资源权限上下文' };
      try {
        const args = parseQueryMetricsArgs(input);
        if (args.instance_id !== undefined && (args.resourceType !== undefined || args.resourceId !== undefined)) throw new QueryMetricsArgumentError('RESOURCE_AMBIGUOUS');
        const ref = { type: args.resourceType ?? 'instance' as const, id: args.resourceId ?? args.instance_id };
        if (!ref.id || Boolean(args.resourceType) !== Boolean(args.resourceId)) throw new QueryMetricsArgumentError('RESOURCE_INVALID');
        const resource = { ...ref, id: ref.id };
        if (args.mode === 'inventory') {
          return limitChatResult({ success: true, data: await service.inventory(context.actor, resource) }, args.mode, context.policyDecision);
        }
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
            return limitChatResult({ success: true, data: { source: 'hertzbeat', resource, definitions, metric_ids: definitions.map(metric => metric.id),
              discovery: { total: all.length, next_offset: offset + limit < all.length ? offset + limit : null } } }, args.mode, context.policyDecision);
          }
          const window = args.from && args.to ? { from: Date.parse(args.from), to: Date.parse(args.to) } : undefined;
          const range = args.mode === 'history' && !window ? ({ '1h': '1h', '6h': '6h', '24h': '1d', '7d': '1w' } as const)[args.period ?? '24h'] : undefined;
          const data = await readInvestigationMetrics(actor, resource, {
            ids: args.metric_ids,
            window,
            range,
            seriesIndex: args.series_index,
            focus: args.focus,
            threshold: args.threshold,
            signal: context.signal,
          });
          return chatMetricResult({ success: true, status: data.status === 'available' ? 'success' : 'warning', data,
            summary: data.status === 'available' ? '已读取监控指标' : '监控样本缺失、过期或覆盖不完整' }, args.mode, context.policyDecision);
        } catch (error) { return monitoringToolFailure(error); }
      } catch (e) {
        return { success: false, status: 'error', errorCode: e instanceof ActorAuthenticationError ? 'AUTH_REQUIRED' : e instanceof PolicyError || e instanceof QueryMetricsArgumentError ? e.code : 'QUERY_METRICS_FAILED', error: '标准指标查询失败，未产生健康结论' };
      }
    },
  };
}
export const queryMetricsTool = createQueryMetricsTool();
toolCatalog.register(queryMetricsTool);
