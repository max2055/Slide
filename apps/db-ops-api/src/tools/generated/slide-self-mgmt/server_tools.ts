/** Read-only server operations tools backed by ServerDiagnosticService. */
import type { AnyAgentTool, ToolExecutionContext } from '../../types.js';
import { toolCatalog } from '../../catalog.js';
import { serverDiagnosticService } from '../../../server-diagnostic-service.js';
import { monitoringToolFailure, readInvestigationAlerts, readInvestigationMetrics } from '../../../monitoring/hertzbeat/investigation-monitoring.js';

const GROUP = 'slide_self_mgmt';
const ADVERTISED_RANGES = ['1h', '6h', '24h', '7d'] as const;
const RANGES = ['1h', '6h', '24h', '7d', '30d'] as const;
const SECTIONS = ['services', 'listeningPorts', 'topProcesses', 'systemLogs', 'interfaceErrors'] as const;

const actorCanView = (ctx?: ToolExecutionContext) => { const p = ctx?.actor?.permissions ?? []; return p.includes('*') || p.includes('servers:view') || p.includes('servers:*'); };
const serverIdOf = (args: Record<string, unknown>) => typeof args.serverId === 'number' && Number.isSafeInteger(args.serverId) && args.serverId > 0 ? args.serverId : null;
const limitOf = (args: Record<string, unknown>, fb = 100) => {
  if (args.maxRows === undefined && args.limit === undefined) return fb;
  const v = args.maxRows ?? args.limit;
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= 100 ? v : null;
};
const err = (error: string, errorCode: string) => ({ success: false, error, errorCode });

function guardServerRead(args: Record<string, unknown>, ctx: ToolExecutionContext | undefined, needId: boolean, needLimit = true) {
  if (!actorCanView(ctx)) return { error: err('权限不足或缺少 actor 上下文', 'RESOURCE_FORBIDDEN') };
  const id = needId ? serverIdOf(args) : 0;
  if (needId && id === null) return { error: err('serverId 必须为正整数', 'INVALID_PARAMETER') };
  const maxRows = needLimit ? limitOf(args) : 100;
  if (needLimit && maxRows === null) return { error: err('maxRows 必须是 1-100 的整数', 'INVALID_PARAMETER') };
  return { id: id!, maxRows: maxRows! };
}

function capDiagnosticRows(diagnostics: any, sectionName: string | undefined, maxRows: number): any {
  const copy: any = { ...diagnostics, sections: {} };
  for (const name of (sectionName ? [sectionName] : [...SECTIONS])) {
    const src = diagnostics.sections?.[name];
    if (src) copy.sections[name] = { ...src, items: Array.isArray(src.items) ? src.items.slice(0, maxRows) : [] };
  }
  for (const [alias, sec] of [['serviceStatus', 'services'], ['listeningPorts', 'listeningPorts'], ['topProcesses', 'topProcesses'], ['recentSystemLogs', 'systemLogs'], ['interfaceErrors', 'interfaceErrors']] as const) {
    copy[alias] = copy.sections[sec] ?? { ...diagnostics[alias], items: [] };
  }
  return copy;
}

export const listServerInstancesTool: AnyAgentTool = {
  name: 'list_server_instances', description: '列出已纳管服务器及其状态。结果仅来自已登记服务器，最多返回 100 条。',
  parameters: { type: 'object', properties: { maxRows: { type: 'number', default: 100 } } },
  group: GROUP, readOnly: true, requiredPermissions: ['servers:view'],
  handler: async (args, ctx) => {
    const g = guardServerRead(args, ctx, false);
    if ('error' in g) return g.error;
    try { const data = await serverDiagnosticService.listServerSummaries(g.maxRows); return { success: true, data, summary: `找到 ${data.length} 台服务器`, details: { count: data.length } }; }
    catch (e: any) { return err(e.message, 'LIST_SERVERS_FAILED'); }
  },
};

export const getServerMetricsTool: AnyAgentTool = {
  name: 'get_server_metrics', description: '查询服务器最新指标或有限时间范围内的历史指标，并返回新鲜度与数据缺口。',
  parameters: { type: 'object', properties: { serverId: { type: 'number' }, metricName: { type: 'string' }, range: { type: 'string', enum: [...ADVERTISED_RANGES] }, maxRows: { type: 'number', default: 100 } }, required: ['serverId'] },
  group: GROUP, readOnly: true, requiredPermissions: ['servers:view'],
  handler: async (args, ctx) => {
    const g = guardServerRead(args, ctx, true);
    if ('error' in g) return g.error;
    const range = args.range === undefined ? undefined : args.range as string;
    if (range !== undefined && !(RANGES as readonly string[]).includes(range)) return err('range 无效', 'TIME_RANGE_INVALID');
    if (args.metricName !== undefined && (typeof args.metricName !== 'string' || !/^[a-z][a-z0-9_.-]{0,127}$/.test(args.metricName))) return err('metricName 无效', 'METRIC_NAME_INVALID');
    if (range === '30d') return { success: false, status: 'error', errorCode: 'HERTZBEAT_RANGE_UNAVAILABLE', error: '当前监控工具支持 1 小时、6 小时、24 小时及 7 天历史查询' };
    try {
      const data = await readInvestigationMetrics(ctx!.actor!, { type: 'server', id: g.id }, {
        ids: typeof args.metricName === 'string' ? [args.metricName] : undefined,
        range: range === '24h' ? '1d' : range === '7d' ? '1w' : range as '1h' | '6h' | undefined, limit: g.maxRows, signal: ctx?.signal,
      });
      return { success: true, status: data.status === 'available' ? 'success' : 'warning', data };
    } catch (e) { return monitoringToolFailure(e); }
  },
};

export const getServerAlertsTool: AnyAgentTool = {
  name: 'get_server_alerts', description: '查询服务器告警，默认只返回未解决告警，最多返回 100 条。',
  parameters: { type: 'object', properties: { serverId: { type: 'number' }, activeOnly: { type: 'boolean', default: true }, maxRows: { type: 'number', default: 100 }, limit: { type: 'number' } }, required: ['serverId'] },
  group: GROUP, readOnly: true, requiredPermissions: ['servers:view'],
  handler: async (args, ctx) => {
    const g = guardServerRead(args, ctx, true);
    if ('error' in g) return g.error;
    try {
      const data = await readInvestigationAlerts(ctx!.actor!, { resource: { type: 'server', id: g.id }, activeOnly: args.activeOnly !== false, limit: g.maxRows });
      return { success: true, status: data.truncated || data.partial ? 'warning' : 'success', data };
    } catch (e) { return monitoringToolFailure(e); }
  },
};

export const analyzeServerHealthTool: AnyAgentTool = {
  name: 'analyze_server_health', description: '基于新鲜服务器指标生成只读健康分析；缺失或过期指标返回 unknown，不视为健康。',
  parameters: { type: 'object', properties: { serverId: { type: 'number' } }, required: ['serverId'] },
  group: GROUP, readOnly: true, requiredPermissions: ['servers:view'],
  handler: async (args, ctx) => {
    const g = guardServerRead(args, ctx, true, false);
    if ('error' in g) return g.error;
    try {
      const data = await readInvestigationMetrics(ctx!.actor!, { type: 'server', id: g.id }, { signal: ctx?.signal });
      return { success: true, status: 'warning', data: { ...data, overall_health: 'unknown' }, summary: '已读取服务器监控样本，健康状态需结合业务阈值和告警判断' };
    } catch (e) { return monitoringToolFailure(e); }
  },
};

export const getServerDiagnosticsTool: AnyAgentTool = {
  name: 'get_server_diagnostics', description: '读取已有的固定 profile 服务器诊断快照，可按 section 过滤。采集请使用服务器详情的诊断入口。',
  parameters: { type: 'object', properties: { serverId: { type: 'number' }, section: { type: 'string', enum: [...SECTIONS] }, maxRows: { type: 'number', default: 100 } }, required: ['serverId'] },
  group: GROUP, readOnly: true, requiredPermissions: ['servers:view'],
  handler: async (args, ctx) => {
    const g = guardServerRead(args, ctx, true);
    if ('error' in g) return g.error;
    if (args.section !== undefined && !(SECTIONS as readonly string[]).includes(String(args.section))) return err('section 无效', 'SECTION_INVALID');
    if (args.refresh === true) return err('请通过服务器详情的诊断入口采集快照', 'DIAGNOSTIC_REFRESH_REQUIRES_COLLECTION');
    try {
      const diag = await serverDiagnosticService.readDiagnosticsSnapshot(g.id);
      return { success: true, data: capDiagnosticRows(diag, args.section as string | undefined, g.maxRows), summary: `服务器 #${g.id} 诊断证据`, details: { server_id: g.id, expiresAt: diag.expiresAt, gaps: diag.gaps } };
    } catch (e: any) { return err(e.message, e.message === 'SERVER_NOT_FOUND' || e.message === 'DIAGNOSTIC_SNAPSHOT_NOT_FOUND' ? e.message : 'GET_DIAGNOSTICS_FAILED'); }
  },
};

toolCatalog.registerAll([listServerInstancesTool, getServerMetricsTool, getServerAlertsTool, analyzeServerHealthTool, getServerDiagnosticsTool]);
