import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { ActorContext } from '../../auth/actor-context.js';
import { currentChatExecution } from '../../auth/chat-execution.js';
import { hasPermission } from '../../auth/require-permission.js';
import { ALLOWED_HERTZBEAT_APP_SET } from '../../monitoring/hertzbeat/app-profiles.js';
import { isSafeHertzBeatAppName } from '../../monitoring/hertzbeat/client.js';
import {
  HertzBeatTier2Service, Tier2ActionError, hertzBeatTier2Service, sanitizeTier2DisplayText, type Tier2MonitorStatusFilter,
} from '../../monitoring/hertzbeat/tier2-service.js';
import { toolCatalog } from '../catalog.js';
import { MAX_CHAT_RESULT_BYTES, buildOversizedChatToolResult, enforceChatToolResultBudget, fitsChatToolResultBudget } from '../tool-result-budget.js';
import type { AnyAgentTool, PolicyDecision, ToolResult } from '../types.js';
import { representativePoints, type HistoryPoint } from './query_metrics.js';

type Mode = 'summary' | 'list' | 'groups' | 'metrics';
type Period = '1h' | '6h' | '24h' | '7d';

const MAX_OFFSET = 10_000, MAX_STRING_CHARS = 256, MAX_GROUP_METRIC_NAMES = 20;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;
const SAFE_CATEGORY_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/u;
const SAFE_IDENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;
const fail = (errorCode: string, error: string): ToolResult => ({ success: false, status: 'error', errorCode, error });

const QueryTier2MonitorArgsSchema = Type.Object({
  mode: Type.Union([Type.Literal('summary'), Type.Literal('list'), Type.Literal('groups'), Type.Literal('metrics')]),
  category: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  app: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  status: Type.Optional(Type.Union([Type.Literal('up'), Type.Literal('down'), Type.Literal('paused')])),
  keyword: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  monitorId: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  metricGroup: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  kind: Type.Optional(Type.Union([Type.Literal('realtime'), Type.Literal('history')])),
  fields: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 16 })),
  period: Type.Optional(Type.Union([Type.Literal('1h'), Type.Literal('6h'), Type.Literal('24h'), Type.Literal('7d')])),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000 })),
}, { additionalProperties: false });

const NEXT_ACTIONS: Record<Mode, string[]> = {
  summary: ['减小 limit 并通过 offset 翻页'],
  list: ['按 category、app、status 或 keyword 缩小范围，并减小 limit'],
  groups: ['减小 limit 并通过 offset 翻页，再按单个 metricGroup 查询指标'],
  metrics: ['指定更少的 fields、缩短 period 或减小 limit'],
};
const TIER2_ERROR_MAP: Record<string, [string, string]> = {
  HERTZBEAT_NOT_ENABLED: ['HERTZBEAT_NOT_ENABLED', 'HertzBeat 集成未启用'],
  HERTZBEAT_AUTH_FAILED: ['HERTZBEAT_AUTH_FAILED', 'HertzBeat 鉴权失败，请检查集成配置'],
  HERTZBEAT_CONFIG_UNAVAILABLE: ['HERTZBEAT_UNAVAILABLE', 'HertzBeat 服务暂不可达或响应异常'],
  HERTZBEAT_UPSTREAM_UNAVAILABLE: ['HERTZBEAT_UNAVAILABLE', 'HertzBeat 服务暂不可达或响应异常'],
  MONITOR_NOT_FOUND: ['MONITOR_NOT_FOUND', '未找到对应的 HertzBeat 监控任务'],
  TIER1_USE_TIER1_ROUTE: ['TIER1_USE_QUERY_METRICS', '该监控任务属于 Slide 深度纳管资产（Tier 1），请改用 query_metrics 查询'],
  HERTZBEAT_METRIC_UNAVAILABLE: ['HERTZBEAT_METRIC_UNAVAILABLE', '指定的指标组不存在或不可见'],
  TIER2_HISTORY_UNAVAILABLE: ['TIER2_HISTORY_UNAVAILABLE', '该监控任务缺少唯一目标标识，无法查询历史趋势'],
  TIER2_HISTORY_KEY_AMBIGUOUS: ['TIER2_HISTORY_KEY_AMBIGUOUS', '同应用下存在多个相同 instance 的监控任务，为防止历史序列混叠已拒绝查询'],
  INVALID_ARGUMENTS: ['INVALID_ARGUMENTS', '查询参数或数值字段无效'],
};

function hasTier2ViewAuthority(actor: ActorContext): boolean {
  if (actor.principalKind === 'service' || actor.resourceBoundary) return false;
  if (actor.username.toLowerCase() === 'admin' || actor.roles.includes('admin')) return true;
  const perms = new Set(actor.permissions);
  return ['metric:view', 'config:view', 'admin:*'].some((c) => hasPermission(perms, c));
}

function boundStrings<T>(value: T): T {
  if (typeof value === 'string') return (value.length > MAX_STRING_CHARS ? value.slice(0, MAX_STRING_CHARS) : value) as T;
  if (Array.isArray(value)) return value.map((e) => boundStrings(e)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, boundStrings(v)])) as T;
  return value;
}

const fitsChatBudget = (result: ToolResult, policyDecision?: PolicyDecision) => fitsChatToolResultBudget('query_tier2_monitor', result, policyDecision);
const oversizedChatResult = (mode: Mode, policyDecision?: PolicyDecision) =>
  buildOversizedChatToolResult('query_tier2_monitor', 'TIER2_MONITOR_RESULT_TOO_LARGE', 'Tier 2 监控查询结果超出聊天工具的大小预算，未返回本次数据', NEXT_ACTIONS[mode], policyDecision);
const enforceBudget = (result: ToolResult, mode: Mode, policyDecision?: PolicyDecision): ToolResult =>
  enforceChatToolResultBudget('query_tier2_monitor', { ...result, ...(result.data !== undefined ? { data: boundStrings(result.data) } : {}) }, {
    errorCode: 'TIER2_MONITOR_RESULT_TOO_LARGE', errorMessage: 'Tier 2 监控查询结果超出聊天工具的大小预算，未返回本次数据', nextActions: NEXT_ACTIONS[mode], policyDecision,
  });

function mapTier2Error(error: unknown, signal?: AbortSignal): ToolResult {
  if (signal?.aborted || (error instanceof Error && (error.name === 'AbortError' || error.message === 'The operation was aborted.'))) {
    return fail('TOOL_EXECUTION_CANCELLED', 'Tier 2 监控查询已取消');
  }
  const mapped = error instanceof Tier2ActionError ? TIER2_ERROR_MAP[error.code] : undefined;
  return mapped ? fail(mapped[0], mapped[1]) : fail('HERTZBEAT_UNAVAILABLE', 'Tier 2 监控查询失败');
}

type HistoryMetricEntry = { id: string; name: string; label: string; unit: string | null; status: 'available' | 'empty'; series: Array<{ dimension: string | null; points: HistoryPoint[] }> };
function projectHistoryMetrics(metrics: readonly HistoryMetricEntry[], representative: boolean, includeExtremes: boolean) {
  return metrics.map((m) => ({
    id: boundStrings(m.id), name: boundStrings(m.name), label: boundStrings(m.label), unit: m.unit ? boundStrings(m.unit) : null, status: m.status,
    series: m.series.map((e) => {
      const dimension = e.dimension ? boundStrings(e.dimension) : null;
      return representative ? { dimension, ...representativePoints(e.points, includeExtremes) }
        : { dimension, points: e.points.map((pt) => (includeExtremes ? pt : { time: pt.time, value: pt.value })), omitted_points: 0 };
    }),
  }));
}

const nextPageOffset = (offset: number, count: number, total: number) =>
  count > 0 && offset + count < total && offset + count <= MAX_OFFSET ? offset + count : null;

export type Tier2ToolService = Pick<HertzBeatTier2Service, 'getSummary' | 'listMonitors' | 'inspectMonitorGroupsForTool' | 'queryMonitorRealtimeGroupForTool' | 'queryMonitorHistoryGroupForTool'>;

export function createQueryTier2MonitorTool(service: Tier2ToolService = hertzBeatTier2Service): AnyAgentTool {
  return {
    name: 'query_tier2_monitor', group: 'db_ops', readOnly: true,
    description: '只读查询 HertzBeat 中非数据库/服务器/网络设备（非 9 类 Tier 1）的通用监控任务（如 website、api、redis、nginx、kafka、jvm、ssl_cert 等）。分层按需调用：先用 mode=summary/list 找到 monitorId，再用 mode=groups 查看单个任务的可见指标组，最后用 mode=metrics（realtime 或 history）按单个 metricGroup 读取实时或历史指标。',
    parameters: {
      type: 'object', required: ['mode'],
      properties: {
        mode: { type: 'string', enum: ['summary', 'list', 'groups', 'metrics'], description: '查询模式：summary（分类与应用汇总）、list（监控任务列表）、groups（单任务可见指标组目录）、metrics（单指标组实时或历史指标）' },
        category: { type: 'string', description: '按 HertzBeat 分类筛选（如 service、cache、webserver、mid、cn）' },
        app: { type: 'string', description: '按非 Tier 1 应用模板名筛选（如 website、redis、nginx）' },
        status: { type: 'string', enum: ['up', 'down', 'paused'], description: '按监控状态筛选' },
        keyword: { type: 'string', description: '按名称/模板/分类/脱敏目标/标签做内存关键字筛选（最多 64 字符）' },
        monitorId: { type: 'integer', minimum: 1, description: 'HertzBeat 监控任务 ID（groups 与 metrics 模式必填）' },
        metricGroup: { type: 'string', description: '单个可见指标组 ID 或原始组名（metrics 模式必填）' },
        kind: { type: 'string', enum: ['realtime', 'history'], description: 'metrics 子模式：realtime（默认）或 history' },
        fields: { type: 'array', items: { type: 'string' }, description: 'metrics 字段过滤：realtime 可选（最多 16 项）；history 必填且最多 4 个数值型字段' },
        period: { type: 'string', enum: ['1h', '6h', '24h', '7d'], description: 'history 时间窗口，默认 1h' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '单次返回条数上限（最大 50）' },
        offset: { type: 'integer', minimum: 0, maximum: 10000, description: '分页偏移量，默认 0' },
      },
    },
    handler: async (input, context) => {
      const actor = context?.actor;
      if (!actor) return fail('AUTH_REQUIRED', '需要已认证的用户上下文');
      if (!hasTier2ViewAuthority(actor)) return fail('FORBIDDEN', '无权查询 Tier 2 通用监控（需要 metric:view、config:view 或 admin:* 且不支持服务主体或受限委托上下文）');
      if (!Value.Check(QueryTier2MonitorArgsSchema, input)) return fail('INVALID_ARGUMENTS', '查询参数无效');

      const args = input, mode: Mode = args.mode, policyDecision = context?.policyDecision, signal = context?.signal;
      if (signal?.aborted) return fail('TOOL_EXECUTION_CANCELLED', 'Tier 2 监控查询已取消');
      if (args.category !== undefined && (!SAFE_CATEGORY_RE.test(args.category) || args.category.includes('..'))) return fail('INVALID_ARGUMENTS', 'category 格式无效');
      if (args.app !== undefined) {
        if (!isSafeHertzBeatAppName(args.app)) return fail('INVALID_ARGUMENTS', 'app 格式无效');
        if (ALLOWED_HERTZBEAT_APP_SET.has(args.app)) return fail('TIER1_USE_QUERY_METRICS', '该应用类型属于 Slide 深度纳管资产（Tier 1），请改用 query_metrics 查询');
      }
      if (args.keyword !== undefined && CONTROL_CHARS_RE.test(args.keyword)) return fail('INVALID_ARGUMENTS', 'keyword 包含非法控制字符');
      if (args.metricGroup !== undefined && (!SAFE_IDENT_RE.test(args.metricGroup) || args.metricGroup.includes('..'))) return fail('INVALID_ARGUMENTS', 'metricGroup 格式无效');
      if (args.fields !== undefined && args.fields.some((f) => !SAFE_IDENT_RE.test(f) || f.includes('..'))) return fail('INVALID_ARGUMENTS', 'fields 包含非法字段名');

      try {
        if (mode === 'summary') {
          const summary = await service.getSummary(signal);
          if (!summary.configured) return fail('HERTZBEAT_NOT_ENABLED', 'HertzBeat 集成未启用');
          const limit = args.limit ?? 30, offset = args.offset ?? 0, apps = summary.apps.slice(offset, offset + limit);
          return enforceBudget({
            success: true, status: 'success',
            summary: `共 ${summary.total} 个 Tier 2 通用监控任务（正常 ${summary.available}，异常 ${summary.unavailable}，暂停 ${summary.paused}）`,
            data: { source: 'hertzbeat', total: summary.total, available: summary.available, unavailable: summary.unavailable, paused: summary.paused, categories: summary.categories, apps, total_apps: summary.apps.length, next_offset: nextPageOffset(offset, apps.length, summary.apps.length) },
          }, mode, policyDecision);
        }
        if (mode === 'list') {
          const limit = args.limit ?? 20, offset = args.offset ?? 0;
          const listed = await service.listMonitors({ ...(args.category ? { category: args.category } : {}), ...(args.app ? { app: args.app } : {}), ...(args.status ? { status: args.status as Tier2MonitorStatusFilter } : {}), ...(args.keyword ? { keyword: args.keyword } : {}), offset, pageSize: limit }, signal);
          if (!listed.configured) return fail('HERTZBEAT_NOT_ENABLED', 'HertzBeat 集成未启用');
          return enforceBudget({
            success: true, status: listed.truncated ? 'warning' : 'success',
            summary: `返回 ${listed.items.length} / ${listed.total} 个 Tier 2 监控任务${listed.truncated ? '（已达单次扫描上限 2,000）' : ''}`,
            data: { source: 'hertzbeat', items: listed.items, total: listed.total, next_offset: nextPageOffset(offset, listed.items.length, listed.total), truncated: listed.truncated },
          }, mode, policyDecision);
        }
        if (mode === 'groups') {
          if (!args.monitorId) return fail('INVALID_ARGUMENTS', 'groups 模式必须提供 monitorId');
          const { monitor, groups, catalogRevision } = await service.inspectMonitorGroupsForTool(args.monitorId, signal);
          const limit = args.limit ?? 30, offset = args.offset ?? 0;
          const sliced = groups.slice(offset, offset + limit).map((g) => ({
            id: g.id, name: g.name, label: g.label, priority: g.priority, fieldCount: g.columns.length, metricNames: g.columns.slice(0, MAX_GROUP_METRIC_NAMES).map((c) => c.name),
          }));
          return enforceBudget({
            success: true, status: 'success', summary: `监控任务 #${monitor.id}（${monitor.app}）共 ${groups.length} 个可见指标组`,
            data: { source: 'hertzbeat', monitor, catalogRevision, groups: sliced, total: groups.length, next_offset: nextPageOffset(offset, sliced.length, groups.length) },
          }, mode, policyDecision);
        }

        if (!args.monitorId || !args.metricGroup) return fail('INVALID_ARGUMENTS', 'metrics 模式必须提供 monitorId 与单个 metricGroup');
        if ((args.kind ?? 'realtime') === 'realtime') {
          const { monitor, group, result } = await service.queryMonitorRealtimeGroupForTool(args.monitorId, args.metricGroup, signal);
          let colIndices = group.columns.map((_, idx) => idx);
          if (args.fields?.length) {
            const wanted = new Set(args.fields);
            colIndices = group.columns.flatMap((col, idx) => (wanted.has(col.name) || wanted.has(col.id) ? [idx] : []));
            if (!colIndices.length) return fail('INVALID_ARGUMENTS', '指定的 fields 在该指标组中不存在');
          }
          const limit = args.limit ?? 30, offset = args.offset ?? 0, totalRows = result.rows.length;
          const slicedRows = result.rows.slice(offset, offset + limit).map((row) => ({
            dimension: row.dimension ? sanitizeTier2DisplayText(row.dimension, MAX_STRING_CHARS) : null,
            values: colIndices.map((idx) => { const c = row.values[idx] ?? null; return typeof c === 'string' ? sanitizeTier2DisplayText(c, MAX_STRING_CHARS) : c; }),
          }));
          return enforceBudget({
            success: true, status: result.status === 'available' ? 'success' : 'warning',
            summary: `已读取 #${monitor.id} 指标组 ${group.name} 实时样本（${slicedRows.length}/${totalRows} 行，状态 ${result.status}）`,
            data: {
              source: 'hertzbeat', kind: 'realtime', monitor, group: { id: group.id, name: group.name, label: group.label },
              status: result.status, time: result.time, staleAfterMs: result.staleAfterMs,
              columns: colIndices.map((idx) => { const c = group.columns[idx]; return { id: c.id, name: c.name, label: c.label, unit: c.unit, type: c.type === 0 ? 'number' : 'text' }; }),
              rows: slicedRows, totalRows, truncated: Boolean(result.truncated) || offset + slicedRows.length < totalRows,
            },
          }, mode, policyDecision);
        }

        if (!args.fields?.length || args.fields.length > 4) return fail('INVALID_ARGUMENTS', 'history 模式必须指定 1–4 个数值型 fields');
        const period: Period = args.period ?? '1h';
        const history = await service.queryMonitorHistoryGroupForTool(args.monitorId, args.metricGroup, args.fields, period, signal);
        const allAvailable = history.metrics.length > 0 && history.metrics.every((m) => m.status === 'available');
        const boundedMonitor = boundStrings(history.monitor);
        const boundedGroup = { id: boundStrings(history.group.id), name: boundStrings(history.group.name), label: boundStrings(history.group.label) };
        const buildHistory = (rep: boolean, extremes: boolean): ToolResult => ({
          success: true, status: allAvailable && !rep ? 'success' : 'warning',
          summary: `已读取 #${history.monitor.id} 指标组 ${history.group.name} 最近 ${period} 历史指标${rep ? '（已按代表点降采样以满足上下文预算）' : ''}`,
          data: {
            source: 'hertzbeat', kind: 'history', period, monitor: boundedMonitor, group: boundedGroup,
            projection: { kind: rep ? 'representative_points' : 'all_points', ...(!extremes ? { point_extremes: 'omitted' } : {}) },
            metrics: projectHistoryMetrics(history.metrics, rep, extremes),
          },
          ...(rep ? { next_actions: NEXT_ACTIONS.metrics } : {}),
        });
        if (!currentChatExecution()) return buildHistory(false, true);
        const totalPoints = history.metrics.reduce((acc, m) => acc + m.series.reduce((s, e) => s + e.points.length, 0), 0);
        for (const [rep, extremes, guard] of [[false, true, totalPoints <= Math.floor(MAX_CHAT_RESULT_BYTES / 48)], [true, true, true], [true, false, true]] as const) {
          if (!guard) continue;
          const candidate = buildHistory(rep, extremes);
          if (fitsChatBudget(candidate, policyDecision)) return candidate;
        }
        return oversizedChatResult(mode, policyDecision);
      } catch (error) { return mapTier2Error(error, signal); }
    },
  };
}

export const queryTier2MonitorTool = createQueryTier2MonitorTool();
toolCatalog.register(queryTier2MonitorTool);
