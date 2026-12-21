import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { ActorContext } from '../../auth/actor-context.js';
import {
  compactChatPolicyDecision,
  currentChatExecution,
  currentChatToolResultCharLimit,
} from '../../auth/chat-execution.js';
import { hasPermission } from '../../auth/require-permission.js';
import { ALLOWED_HERTZBEAT_APP_SET } from '../../monitoring/hertzbeat/app-profiles.js';
import { isSafeHertzBeatAppName } from '../../monitoring/hertzbeat/client.js';
import {
  HertzBeatTier2Service,
  Tier2ActionError,
  hertzBeatTier2Service,
  sanitizeTier2DisplayText,
  type Tier2MonitorStatusFilter,
} from '../../monitoring/hertzbeat/tier2-service.js';
import { toolCatalog } from '../catalog.js';
import { normalizeToolResult, type AnyAgentTool, type PolicyDecision, type ToolResult } from '../types.js';
import { representativePoints, type HistoryPoint } from './query_metrics.js';

type Mode = 'summary' | 'list' | 'groups' | 'metrics';
type MetricsKind = 'realtime' | 'history';
type Period = '1h' | '6h' | '24h' | '7d';

const MAX_CHAT_RESULT_BYTES = 16 * 1024;
const MAX_OFFSET = 10_000;
const MAX_STRING_CHARS = 256;
const MAX_GROUP_METRIC_NAMES = 20;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;
const SAFE_CATEGORY_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/u;
const SAFE_METRIC_GROUP_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;
const SAFE_FIELD_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;

const QueryTier2MonitorArgsSchema = Type.Object(
  {
    mode: Type.Union([
      Type.Literal('summary'),
      Type.Literal('list'),
      Type.Literal('groups'),
      Type.Literal('metrics'),
    ]),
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
  },
  { additionalProperties: false },
);

const NEXT_ACTIONS: Record<Mode, string[]> = {
  summary: ['减小 limit 并通过 offset 翻页'],
  list: ['按 category、app、status 或 keyword 缩小范围，并减小 limit'],
  groups: ['减小 limit 并通过 offset 翻页，再按单个 metricGroup 查询指标'],
  metrics: ['指定更少的 fields、缩短 period 或减小 limit'],
};

function hasTier2ViewAuthority(actor: ActorContext): boolean {
  if (actor.principalKind === 'service' || actor.resourceBoundary) return false;
  if (actor.username.toLowerCase() === 'admin' || actor.roles.includes('admin')) return true;
  const perms = new Set(actor.permissions);
  return ['metric:view', 'config:view', 'admin:*'].some((code) => hasPermission(perms, code));
}

function boundStrings<T>(value: T): T {
  if (typeof value === 'string') {
    return (value.length > MAX_STRING_CHARS ? value.slice(0, MAX_STRING_CHARS) : value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => boundStrings(entry)) as T;
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, boundStrings(v)]),
    ) as T;
  }
  return value;
}

function chatReceipt(result: ToolResult, policyDecision?: PolicyDecision): Record<string, unknown> {
  const compactDecision = compactChatPolicyDecision(policyDecision);
  return {
    ...normalizeToolResult(result, 'query_tier2_monitor'),
    ...(compactDecision ? { policyDecision: compactDecision } : {}),
  };
}

function fitsChatBudget(result: ToolResult, policyDecision?: PolicyDecision): boolean {
  try {
    const serialized = JSON.stringify(chatReceipt(result, policyDecision), null, 2);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_CHAT_RESULT_BYTES) return false;
    const charLimit = currentChatToolResultCharLimit();
    return charLimit === undefined || serialized.length <= charLimit;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

function oversizedChatResult(mode: Mode, policyDecision?: PolicyDecision): ToolResult {
  const detailed: ToolResult = {
    success: false,
    status: 'error',
    errorCode: 'TIER2_MONITOR_RESULT_TOO_LARGE',
    error: 'Tier 2 监控查询结果超出聊天工具的大小预算，未返回本次数据',
    next_actions: NEXT_ACTIONS[mode],
  };
  if (!currentChatExecution() || fitsChatBudget(detailed, policyDecision)) return detailed;
  const minimal: ToolResult = {
    success: false,
    status: 'error',
    errorCode: 'TIER2_MONITOR_RESULT_TOO_LARGE',
    error: '结果超限，请缩小查询范围',
    summary: '结果超限',
    next_actions: [],
  };
  return fitsChatBudget(minimal, policyDecision)
    ? minimal
    : {
      success: false,
      status: 'error',
      errorCode: 'TIER2_MONITOR_RESULT_TOO_LARGE',
      error: '超限',
      summary: '超限',
      next_actions: [],
    };
}

function enforceBudget(result: ToolResult, mode: Mode, policyDecision?: PolicyDecision): ToolResult {
  const bounded: ToolResult = {
    ...result,
    ...(result.data !== undefined ? { data: boundStrings(result.data) } : {}),
  };
  if (!currentChatExecution() || fitsChatBudget(bounded, policyDecision)) return bounded;
  return oversizedChatResult(mode, policyDecision);
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && (error.name === 'AbortError' || error.message === 'The operation was aborted.');
}

function mapTier2Error(error: unknown, signal?: AbortSignal): ToolResult {
  if (isAbortError(error, signal)) {
    return { success: false, status: 'error', errorCode: 'TOOL_EXECUTION_CANCELLED', error: 'Tier 2 监控查询已取消' };
  }
  if (error instanceof Tier2ActionError) {
    switch (error.code) {
      case 'HERTZBEAT_NOT_ENABLED':
        return { success: false, status: 'error', errorCode: 'HERTZBEAT_NOT_ENABLED', error: 'HertzBeat 集成未启用' };
      case 'HERTZBEAT_AUTH_FAILED':
        return { success: false, status: 'error', errorCode: 'HERTZBEAT_AUTH_FAILED', error: 'HertzBeat 鉴权失败，请检查集成配置' };
      case 'HERTZBEAT_CONFIG_UNAVAILABLE':
      case 'HERTZBEAT_UPSTREAM_UNAVAILABLE':
        return { success: false, status: 'error', errorCode: 'HERTZBEAT_UNAVAILABLE', error: 'HertzBeat 服务暂不可达或响应异常' };
      case 'MONITOR_NOT_FOUND':
        return { success: false, status: 'error', errorCode: 'MONITOR_NOT_FOUND', error: '未找到对应的 HertzBeat 监控任务' };
      case 'TIER1_USE_TIER1_ROUTE':
        return {
          success: false,
          status: 'error',
          errorCode: 'TIER1_USE_QUERY_METRICS',
          error: '该监控任务属于 Slide 深度纳管资产（Tier 1），请改用 query_metrics 查询',
        };
      case 'HERTZBEAT_METRIC_UNAVAILABLE':
        return { success: false, status: 'error', errorCode: 'HERTZBEAT_METRIC_UNAVAILABLE', error: '指定的指标组不存在或不可见' };
      case 'TIER2_HISTORY_UNAVAILABLE':
        return { success: false, status: 'error', errorCode: 'TIER2_HISTORY_UNAVAILABLE', error: '该监控任务缺少唯一目标标识，无法查询历史趋势' };
      case 'TIER2_HISTORY_KEY_AMBIGUOUS':
        return {
          success: false,
          status: 'error',
          errorCode: 'TIER2_HISTORY_KEY_AMBIGUOUS',
          error: '同应用下存在多个相同 instance 的监控任务，为防止历史序列混叠已拒绝查询',
        };
      case 'INVALID_ARGUMENTS':
        return { success: false, status: 'error', errorCode: 'INVALID_ARGUMENTS', error: '查询参数或数值字段无效' };
      default:
        return { success: false, status: 'error', errorCode: 'HERTZBEAT_UNAVAILABLE', error: 'Tier 2 监控查询失败' };
    }
  }
  return { success: false, status: 'error', errorCode: 'HERTZBEAT_UNAVAILABLE', error: 'Tier 2 监控查询失败' };
}

type HistoryMetricEntry = {
  id: string;
  name: string;
  label: string;
  unit: string | null;
  status: 'available' | 'empty';
  series: Array<{ dimension: string | null; points: HistoryPoint[] }>;
};

function projectHistoryMetrics(
  metrics: readonly HistoryMetricEntry[],
  representative: boolean,
  includeExtremes: boolean,
) {
  return metrics.map((metric) => ({
    id: boundStrings(metric.id),
    name: boundStrings(metric.name),
    label: boundStrings(metric.label),
    unit: metric.unit ? boundStrings(metric.unit) : null,
    status: metric.status,
    series: metric.series.map((entry) => {
      const dimension = entry.dimension ? boundStrings(entry.dimension) : null;
      if (!representative) {
        return {
          dimension,
          points: entry.points.map((pt) => (includeExtremes ? pt : { time: pt.time, value: pt.value })),
          omitted_points: 0,
        };
      }
      return {
        dimension,
        ...representativePoints(entry.points, includeExtremes),
      };
    }),
  }));
}

export type Tier2ToolService = Pick<
  HertzBeatTier2Service,
  | 'getSummary'
  | 'listMonitors'
  | 'inspectMonitorGroupsForTool'
  | 'queryMonitorRealtimeGroupForTool'
  | 'queryMonitorHistoryGroupForTool'
>;

export function createQueryTier2MonitorTool(service: Tier2ToolService = hertzBeatTier2Service): AnyAgentTool {
  return {
    name: 'query_tier2_monitor',
    group: 'db_ops',
    readOnly: true,
    description:
      '只读查询 HertzBeat 中非数据库/服务器/网络设备（非 9 类 Tier 1）的通用监控任务（如 website、api、redis、nginx、kafka、jvm、ssl_cert 等）。'
      + '分层按需调用：先用 mode=summary/list 找到 monitorId，再用 mode=groups 查看单个任务的可见指标组，最后用 mode=metrics（realtime 或 history）按单个 metricGroup 读取实时或历史指标。',
    parameters: {
      type: 'object',
      required: ['mode'],
      properties: {
        mode: {
          type: 'string',
          enum: ['summary', 'list', 'groups', 'metrics'],
          description: '查询模式：summary（分类与应用汇总）、list（监控任务列表）、groups（单任务可见指标组目录）、metrics（单指标组实时或历史指标）',
        },
        category: { type: 'string', description: '按 HertzBeat 分类筛选（如 service、cache、webserver、mid、cn）' },
        app: { type: 'string', description: '按非 Tier 1 应用模板名筛选（如 website、redis、nginx）' },
        status: { type: 'string', enum: ['up', 'down', 'paused'], description: '按监控状态筛选' },
        keyword: { type: 'string', description: '按名称/模板/分类/脱敏目标/标签做内存关键字筛选（最多 64 字符）' },
        monitorId: { type: 'integer', minimum: 1, description: 'HertzBeat 监控任务 ID（groups 与 metrics 模式必填）' },
        metricGroup: { type: 'string', description: '单个可见指标组 ID 或原始组名（metrics 模式必填）' },
        kind: { type: 'string', enum: ['realtime', 'history'], description: 'metrics 子模式：realtime（默认）或 history' },
        fields: {
          type: 'array',
          items: { type: 'string' },
          description: 'metrics 字段过滤：realtime 可选（最多 16 项）；history 必填且最多 4 个数值型字段',
        },
        period: { type: 'string', enum: ['1h', '6h', '24h', '7d'], description: 'history 时间窗口，默认 1h' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '单次返回条数上限（最大 50）' },
        offset: { type: 'integer', minimum: 0, maximum: 10000, description: '分页偏移量，默认 0' },
      },
    },
    handler: async (input, context) => {
      const actor = context?.actor;
      if (!actor) {
        return { success: false, status: 'error', errorCode: 'AUTH_REQUIRED', error: '需要已认证的用户上下文' };
      }
      if (!hasTier2ViewAuthority(actor)) {
        return {
          success: false,
          status: 'error',
          errorCode: 'FORBIDDEN',
          error: '无权查询 Tier 2 通用监控（需要 metric:view、config:view 或 admin:* 且不支持服务主体或受限委托上下文）',
        };
      }
      if (!Value.Check(QueryTier2MonitorArgsSchema, input)) {
        return { success: false, status: 'error', errorCode: 'INVALID_ARGUMENTS', error: '查询参数无效' };
      }

      const args = input;
      const mode: Mode = args.mode;
      const policyDecision = context?.policyDecision;
      const signal = context?.signal;

      if (signal?.aborted) {
        return { success: false, status: 'error', errorCode: 'TOOL_EXECUTION_CANCELLED', error: 'Tier 2 监控查询已取消' };
      }

      if (args.category !== undefined && (!SAFE_CATEGORY_RE.test(args.category) || args.category.includes('..'))) {
        return { success: false, status: 'error', errorCode: 'INVALID_ARGUMENTS', error: 'category 格式无效' };
      }
      if (args.app !== undefined) {
        if (!isSafeHertzBeatAppName(args.app)) {
          return { success: false, status: 'error', errorCode: 'INVALID_ARGUMENTS', error: 'app 格式无效' };
        }
        if (ALLOWED_HERTZBEAT_APP_SET.has(args.app)) {
          return {
            success: false,
            status: 'error',
            errorCode: 'TIER1_USE_QUERY_METRICS',
            error: '该应用类型属于 Slide 深度纳管资产（Tier 1），请改用 query_metrics 查询',
          };
        }
      }
      if (args.keyword !== undefined && CONTROL_CHARS_RE.test(args.keyword)) {
        return { success: false, status: 'error', errorCode: 'INVALID_ARGUMENTS', error: 'keyword 包含非法控制字符' };
      }
      if (args.metricGroup !== undefined && (!SAFE_METRIC_GROUP_RE.test(args.metricGroup) || args.metricGroup.includes('..'))) {
        return { success: false, status: 'error', errorCode: 'INVALID_ARGUMENTS', error: 'metricGroup 格式无效' };
      }
      if (args.fields !== undefined && args.fields.some((f) => !SAFE_FIELD_NAME_RE.test(f) || f.includes('..'))) {
        return { success: false, status: 'error', errorCode: 'INVALID_ARGUMENTS', error: 'fields 包含非法字段名' };
      }

      try {
        if (mode === 'summary') {
          const summary = await service.getSummary(signal);
          if (!summary.configured) {
            return { success: false, status: 'error', errorCode: 'HERTZBEAT_NOT_ENABLED', error: 'HertzBeat 集成未启用' };
          }
          const limit = args.limit ?? 30;
          const offset = args.offset ?? 0;
          const apps = summary.apps.slice(offset, offset + limit);
          const next = offset + apps.length;
          const nextOffset = apps.length > 0 && next < summary.apps.length && next <= MAX_OFFSET ? next : null;
          return enforceBudget({
            success: true,
            status: 'success',
            summary: `共 ${summary.total} 个 Tier 2 通用监控任务（正常 ${summary.available}，异常 ${summary.unavailable}，暂停 ${summary.paused}）`,
            data: {
              source: 'hertzbeat',
              total: summary.total,
              available: summary.available,
              unavailable: summary.unavailable,
              paused: summary.paused,
              categories: summary.categories,
              apps,
              total_apps: summary.apps.length,
              next_offset: nextOffset,
            },
          }, mode, policyDecision);
        }

        if (mode === 'list') {
          const limit = args.limit ?? 20;
          const offset = args.offset ?? 0;
          const listed = await service.listMonitors({
            ...(args.category ? { category: args.category } : {}),
            ...(args.app ? { app: args.app } : {}),
            ...(args.status ? { status: args.status as Tier2MonitorStatusFilter } : {}),
            ...(args.keyword ? { keyword: args.keyword } : {}),
            offset,
            pageSize: limit,
          }, signal);
          if (!listed.configured) {
            return { success: false, status: 'error', errorCode: 'HERTZBEAT_NOT_ENABLED', error: 'HertzBeat 集成未启用' };
          }
          const items = listed.items;
          const next = offset + items.length;
          const nextOffset = items.length > 0 && next < listed.total && next <= MAX_OFFSET ? next : null;
          return enforceBudget({
            success: true,
            status: listed.truncated ? 'warning' : 'success',
            summary: `返回 ${items.length} / ${listed.total} 个 Tier 2 监控任务${listed.truncated ? '（已达单次扫描上限 2,000）' : ''}`,
            data: {
              source: 'hertzbeat',
              items,
              total: listed.total,
              next_offset: nextOffset,
              truncated: listed.truncated,
            },
          }, mode, policyDecision);
        }

        if (mode === 'groups') {
          if (!args.monitorId) {
            return { success: false, status: 'error', errorCode: 'INVALID_ARGUMENTS', error: 'groups 模式必须提供 monitorId' };
          }
          const { monitor, groups, catalogRevision } = await service.inspectMonitorGroupsForTool(args.monitorId, signal);
          const limit = args.limit ?? 30;
          const offset = args.offset ?? 0;
          const sliced = groups.slice(offset, offset + limit).map((group) => ({
            id: group.id,
            name: group.name,
            label: group.label,
            priority: group.priority,
            fieldCount: group.columns.length,
            metricNames: group.columns.slice(0, MAX_GROUP_METRIC_NAMES).map((col) => col.name),
          }));
          const next = offset + sliced.length;
          const nextOffset = sliced.length > 0 && next < groups.length && next <= MAX_OFFSET ? next : null;
          return enforceBudget({
            success: true,
            status: 'success',
            summary: `监控任务 #${monitor.id}（${monitor.app}）共 ${groups.length} 个可见指标组`,
            data: {
              source: 'hertzbeat',
              monitor,
              catalogRevision,
              groups: sliced,
              total: groups.length,
              next_offset: nextOffset,
            },
          }, mode, policyDecision);
        }

        // mode === 'metrics'
        if (!args.monitorId || !args.metricGroup) {
          return {
            success: false,
            status: 'error',
            errorCode: 'INVALID_ARGUMENTS',
            error: 'metrics 模式必须提供 monitorId 与单个 metricGroup',
          };
        }
        const kind: MetricsKind = args.kind ?? 'realtime';
        if (kind === 'realtime') {
          const { monitor, group, result } = await service.queryMonitorRealtimeGroupForTool(args.monitorId, args.metricGroup, signal);
          let colIndices = group.columns.map((_, idx) => idx);
          if (args.fields && args.fields.length > 0) {
            const wanted = new Set(args.fields);
            colIndices = group.columns.flatMap((col, idx) => (wanted.has(col.name) || wanted.has(col.id) ? [idx] : []));
            if (colIndices.length === 0) {
              return { success: false, status: 'error', errorCode: 'INVALID_ARGUMENTS', error: '指定的 fields 在该指标组中不存在' };
            }
          }
          const limit = args.limit ?? 30;
          const offset = args.offset ?? 0;
          const totalRows = result.rows.length;
          const slicedRows = result.rows.slice(offset, offset + limit).map((row) => ({
            dimension: row.dimension ? sanitizeTier2DisplayText(row.dimension, MAX_STRING_CHARS) : null,
            values: colIndices.map((idx) => {
              const cell = row.values[idx] ?? null;
              return typeof cell === 'string' ? sanitizeTier2DisplayText(cell, MAX_STRING_CHARS) : cell;
            }),
          }));
          const truncated = Boolean(result.truncated) || offset + slicedRows.length < totalRows;
          return enforceBudget({
            success: true,
            status: result.status === 'available' ? 'success' : 'warning',
            summary: `已读取 #${monitor.id} 指标组 ${group.name} 实时样本（${slicedRows.length}/${totalRows} 行，状态 ${result.status}）`,
            data: {
              source: 'hertzbeat',
              kind: 'realtime',
              monitor,
              group: { id: group.id, name: group.name, label: group.label },
              status: result.status,
              time: result.time,
              staleAfterMs: result.staleAfterMs,
              columns: colIndices.map((idx) => {
                const col = group.columns[idx];
                return { id: col.id, name: col.name, label: col.label, unit: col.unit, type: col.type === 0 ? 'number' : 'text' };
              }),
              rows: slicedRows,
              totalRows,
              truncated,
            },
          }, mode, policyDecision);
        }

        // kind === 'history'
        if (!args.fields || args.fields.length === 0 || args.fields.length > 4) {
          return {
            success: false,
            status: 'error',
            errorCode: 'INVALID_ARGUMENTS',
            error: 'history 模式必须指定 1–4 个数值型 fields',
          };
        }
        const period: Period = args.period ?? '1h';
        const history = await service.queryMonitorHistoryGroupForTool(
          args.monitorId,
          args.metricGroup,
          args.fields,
          period,
          signal,
        );
        const allAvailable = history.metrics.length > 0 && history.metrics.every((m) => m.status === 'available');
        const boundedMonitor = boundStrings(history.monitor);
        const boundedGroup = {
          id: boundStrings(history.group.id),
          name: boundStrings(history.group.name),
          label: boundStrings(history.group.label),
        };
        const buildHistoryResult = (representative: boolean, includeExtremes: boolean): ToolResult => ({
          success: true,
          status: allAvailable && !representative ? 'success' : 'warning',
          summary: `已读取 #${history.monitor.id} 指标组 ${history.group.name} 最近 ${period} 历史指标`
            + (representative ? '（已按代表点降采样以满足上下文预算）' : ''),
          data: {
            source: 'hertzbeat',
            kind: 'history',
            period,
            monitor: boundedMonitor,
            group: boundedGroup,
            projection: {
              kind: representative ? 'representative_points' : 'all_points',
              ...(!includeExtremes ? { point_extremes: 'omitted' } : {}),
            },
            metrics: projectHistoryMetrics(history.metrics, representative, includeExtremes),
          },
          ...(representative ? { next_actions: NEXT_ACTIONS.metrics } : {}),
        });

        const totalPoints = history.metrics.reduce(
          (acc, metric) => acc + metric.series.reduce((sAcc, entry) => sAcc + entry.points.length, 0),
          0,
        );
        const inChat = Boolean(currentChatExecution());
        if (!inChat) {
          return buildHistoryResult(false, true);
        }
        if (totalPoints <= Math.floor(MAX_CHAT_RESULT_BYTES / 48)) {
          const full = buildHistoryResult(false, true);
          if (fitsChatBudget(full, policyDecision)) {
            return full;
          }
        }
        const repWithExtremes = buildHistoryResult(true, true);
        if (fitsChatBudget(repWithExtremes, policyDecision)) {
          return repWithExtremes;
        }
        const repCompact = buildHistoryResult(true, false);
        if (fitsChatBudget(repCompact, policyDecision)) {
          return repCompact;
        }
        return oversizedChatResult(mode, policyDecision);
      } catch (error) {
        return mapTier2Error(error, signal);
      }
    },
  };
}

export const queryTier2MonitorTool = createQueryTier2MonitorTool();
toolCatalog.register(queryTier2MonitorTool);
