/**
 * Server Report Service — health inspection reports for SSH-managed servers (HTML & Markdown).
 */
import { ActorAuthenticationError, actorContextService, type ActorContext } from './auth/actor-context.js';
import { PolicyError } from './resources/policy-primitives.js';
import { canReadResource } from './resources/resource-service.js';
import { assertWorkflowActive } from './workflows/execution-context.js';
import { readReportMonitoring, reportMonitoringLabels, reportTaskLabels, type ReportMonitoring } from './monitoring/hertzbeat/report-monitoring.js';
import { dbConnection } from './db-connection';
import { serverDatabaseService } from './server-database-service';
import { reportDatabaseService } from './report-database-service.js';

export interface ServerReportEntry {
  host: string;
  label: string | null;
  status: string;
  cpu_score: number | null;
  memory_score: number | null;
  disk_score: number | null;
  load_score: number | null;
  reachability_score: number | null;
  network_score: number | null;
  io_score: number | null;
  health_status: 'healthy' | 'warning' | 'critical' | 'unknown';
  metrics_fresh: boolean;
  metrics_recorded_at: string | null;
  overall_score: number | null;
  monitoring?: ReportMonitoring;
  semantic_metrics?: unknown;
  metrics_summary: {
    cpu_usage_pct: number | null;
    memory_usage_pct: number | null;
    disk_usage_pct: number | null;
    load_1min: number | null;
    network_errors: number | null;
    network_drops: number | null;
    network_errors_per_second?: number | null;
    network_drops_per_second?: number | null;
    disk_io_time_ms: number | null;
  };
}

export interface ReportData {
  generated_at: string;
  server_count: number;
  healthy_count: number;
  warning_count: number;
  critical_count: number;
  unknown_count: number;
  servers: ServerReportEntry[];
}

export type ReportFormat = 'html' | 'md';

const WARNING_NETWORK_EVENTS_PER_SECOND = 10 / 60;

function scorePercentile(value: number | null): number {
  if (value === null) return 0;
  return value < 50 ? 100 : value <= 80 ? 60 : 20;
}

/** The warning band allows up to 10 events per minute at the observed rate. */
export function scoreNetwork(errorsPerSecond: number | null, dropsPerSecond: number | null): number | null {
  if (errorsPerSecond === null || dropsPerSecond === null) return null;
  const total = errorsPerSecond + dropsPerSecond;
  if (total <= 0) return 100;
  return total <= WARNING_NETWORK_EVENTS_PER_SECOND + 1e-12 ? 60 : 20;
}

export function scoreReachability(status: string): number | null {
  if (status === 'online') return 100;
  if (status === 'offline' || status === 'error' || status === 'unreachable') return 0;
  return null;
}

function scoreLoad(value: number | null, coreCount: number = 4): number {
  if (value === null) return 0;
  const loadPerCore = value / coreCount;
  return loadPerCore < 1 ? 100 : loadPerCore <= 2 ? 60 : 20;
}

function scoreClass(value: number): string {
  return value >= 80 ? 'good' : value >= 60 ? 'warning' : 'critical';
}

function reportScores(server: ServerReportEntry) {
  const metrics = server.metrics_summary;
  const dimension = (value: number | null, score: number | null, unit = '%') =>
    server.metrics_fresh && value !== null ? { score, measurement: `${value}${unit}` } : { score: null, measurement: null };
  const rates = [
    metrics.network_errors_per_second != null ? `错误 ${metrics.network_errors_per_second} 次/秒` : null,
    metrics.network_drops_per_second != null ? `丢包 ${metrics.network_drops_per_second} 次/秒` : null,
  ].filter(Boolean);
  return {
    cpu: dimension(metrics.cpu_usage_pct, server.cpu_score),
    memory: dimension(metrics.memory_usage_pct, server.memory_score),
    disk: dimension(metrics.disk_usage_pct, server.disk_score),
    load: dimension(metrics.load_1min, server.load_score, ''),
    network: {
      score: server.metrics_fresh ? server.network_score : null,
      measurement: server.metrics_fresh && rates.length
        ? `${server.network_score === null ? '部分观测 ' : ''}${rates.join('，')}`
        : null,
    },
    io: { score: null, measurement: '缺少有效 I/O 样本' },
    overall: server.health_status === 'unknown' ? null : server.overall_score,
  };
}

function inspectionNote(server: ServerReportEntry): string {
  if (server.monitoring) {
    const coverage = reportMonitoringLabels[server.monitoring.status];
    return [coverage !== server.status ? coverage : null, server.metrics_recorded_at ? `最近样本 ${server.metrics_recorded_at}` : null]
      .filter(Boolean).join(' · ');
  }
  if (server.reachability_score === 0) {
    return server.health_status === 'unknown' ? '最近连接检查失败，缺少有效采集样本' : '最近连接检查失败';
  }
  if (server.health_status === 'warning' && server.metrics_fresh && server.metrics_summary.disk_usage_pct === null) {
    return '缺少磁盘挂载指标，不判定为健康';
  }
  return server.health_status === 'unknown' ? '缺少有效采集样本' : '';
}

function monitoringEntry(server: { host: string; label: string | null }, monitoring: ReportMonitoring): ServerReportEntry {
  const usable = monitoring.task === 'up'
    ? monitoring.samples.filter((s) => s.status === 'available' && typeof s.value === 'number' && s.observedAt !== null)
    : [];
  const scalar = (group: string, field: string) => {
    const records = usable.filter((s) => s.group === group && s.field === field && s.dimension === null);
    return records.length === 1 ? (records[0].value as number) : null;
  };
  const cpu = scalar('cpu', 'usage');
  const memory = scalar('memory', 'usage');
  const load = scalar('cpu', 'load');
  const cores = scalar('cpu', 'cores');
  const diskSamples = monitoring.samples.filter((s) => s.group === 'disk-free' && s.field === 'usage');
  const completeDisk = !monitoring.truncated && diskSamples.length > 0 && diskSamples.every((s) => usable.includes(s) && s.dimension !== null);
  const measuredDisk = diskSamples.filter((s) => usable.includes(s) && s.dimension !== null);
  const disk = measuredDisk.length ? Math.max(...measuredDisk.map((s) => s.value as number)) : null;
  const cpuScore = cpu === null ? null : scorePercentile(cpu);
  const memoryScore = memory === null ? null : scorePercentile(memory);
  const diskScore = disk === null || !completeDisk ? null : scorePercentile(disk);
  const score = cpuScore === null || memoryScore === null || diskScore === null
    ? null
    : Math.round((cpuScore * 12.5 + memoryScore * 12.5 + diskScore * 20) / 45);
  const health = disk !== null && disk >= 90 ? 'critical'
    : score === null ? 'unknown'
      : score < 60 ? 'critical'
        : (disk ?? 0) >= 80 || score < 80 ? 'warning' : 'healthy';
  const recordedAt = monitoring.samples.reduce<string | null>(
    (latest, s) => (s.observedAt && (latest === null || s.observedAt > latest) ? s.observedAt : latest),
    null,
  );
  return {
    host: server.host,
    label: server.label,
    status: monitoring.task ? reportTaskLabels[monitoring.task] : reportMonitoringLabels[monitoring.status],
    cpu_score: cpuScore,
    memory_score: memoryScore,
    disk_score: diskScore,
    load_score: load === null || cores === null ? null : scoreLoad(load, cores),
    reachability_score: null,
    network_score: null,
    io_score: null,
    overall_score: score,
    health_status: health,
    metrics_fresh: usable.length > 0,
    metrics_recorded_at: recordedAt,
    monitoring,
    metrics_summary: {
      cpu_usage_pct: cpu, memory_usage_pct: memory, disk_usage_pct: disk, load_1min: load,
      network_errors: null, network_drops: null, disk_io_time_ms: null,
    },
  };
}

const REPORT_HTML_STYLE = `
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif; padding: 40px 20px; background: #f5f7fa; color: #333; }
    .container { max-width: 1200px; margin: 0 auto; }
    h1 { font-size: 24px; margin-bottom: 8px; }
    .subtitle { color: #666; font-size: 14px; margin-bottom: 24px; }
    .summary-cards { display: grid; grid-template-columns: repeat(5, 1fr); gap: 16px; margin-bottom: 32px; }
    .card { padding: 20px; border-radius: 12px; background: #fff; box-shadow: 0 1px 4px rgba(0,0,0,0.08); text-align: center; }
    .card .num { font-size: 32px; font-weight: 700; }
    .card .label { font-size: 13px; color: #888; margin-top: 4px; }
    .card.good { border-top: 3px solid #4caf50; } .card.good .num { color: #4caf50; }
    .card.warning { border-top: 3px solid #ff9800; } .card.warning .num { color: #ff9800; }
    .card.critical { border-top: 3px solid #f44336; } .card.critical .num { color: #f44336; }
    .card.neutral { border-top: 3px solid #2196f3; } .card.neutral .num { color: #2196f3; }
    table { width: 100%; border-collapse: collapse; background: #fff; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 4px rgba(0,0,0,0.08); }
    th { background: #f5f7fa; padding: 12px 16px; text-align: left; font-size: 13px; font-weight: 600; color: #555; border-bottom: 2px solid #e8eaed; }
    td { padding: 12px 16px; border-bottom: 1px solid #f0f0f0; font-size: 14px; }
    tr:last-child td { border-bottom: none; }
    .score { text-align: center; font-weight: 600; padding: 6px 10px; border-radius: 6px; }
    .score-good { background: #e8f5e9; color: #2e7d32; }
    .score-warning { background: #fff3e0; color: #e65100; }
    .score-critical { background: #ffebee; color: #c62828; }
    .score-unavailable { background: #f5f7fa; color: #607d8b; }
    small { color: #999; font-size: 12px; }
    .status-badge { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 12px; font-weight: 600; }
    .status-badge.online { background: #e8f5e9; color: #2e7d32; }
    .status-badge.offline { background: #eceff1; color: #607d8b; }
    .status-badge.error { background: #ffebee; color: #c62828; }
    .status-badge.unreachable { background: #fce4ec; color: #ad1457; }
    .overall-health { font-size: 14px; margin-bottom: 24px; padding: 12px 16px; border-radius: 8px; font-weight: 600; }
    .overall-health.good { background: #e8f5e9; color: #2e7d32; }
    .overall-health.warning { background: #fff3e0; color: #e65100; }
    .overall-health.critical { background: #ffebee; color: #c62828; }`;

const STATUS_ICONS: Record<string, string> = { online: '🟢', offline: '⚪', error: '🔴' };

export class ServerReportService {
  constructor(private readonly now: () => Date = () => new Date()) {}

  async generateReport(serverIds?: readonly number[], userActor?: ActorContext): Promise<ReportData> {
    return (await this.collectReport(serverIds, userActor)).reportData;
  }

  private async collectReport(serverIds?: readonly number[], userActor?: ActorContext) {
    if (!dbConnection.getPool()) throw new Error('数据库未连接');
    if (serverIds && (!serverIds.length || !serverIds.every((id) => Number.isSafeInteger(id) && id > 0))) {
      throw new Error('REPORT_SERVER_IDS_INVALID');
    }
    const canReadServer = (id: number) => !userActor || canReadResource(userActor, { type: 'server', id });
    if (serverIds?.some((id) => !canReadServer(id))) throw new PolicyError('POLICY_FORBIDDEN', 403);
    const servers = serverIds
      ? await Promise.all([...new Set(serverIds)].map(async (id) => {
          const server = await serverDatabaseService.getServerById(id);
          if (!server) throw new Error(`REPORT_SERVER_NOT_FOUND:${id}`);
          return server;
        }))
      : (await serverDatabaseService.getAllServers({ strict: true })).filter((s) => canReadServer(s.id));
    if (userActor?.resourceBoundary && !servers.length) throw new PolicyError('POLICY_FORBIDDEN', 403);

    const serverEntries: ServerReportEntry[] = [];
    for (const server of servers) {
      assertWorkflowActive();
      const monitoring = await readReportMonitoring({ type: 'server', id: server.id }, 'server_health', userActor);
      serverEntries.push(monitoringEntry(server, monitoring));
    }
    serverEntries.sort((a, b) => (a.overall_score ?? -1) - (b.overall_score ?? -1));
    if (userActor) {
      const live = await actorContextService.revalidateActor(userActor, userActor.requestId);
      if (servers.some((s) => !canReadResource(live, { type: 'server', id: s.id }))) throw new PolicyError('POLICY_FORBIDDEN', 403);
    }

    const counts = { healthy: 0, warning: 0, critical: 0, unknown: 0 };
    for (const entry of serverEntries) counts[entry.health_status]++;

    const reportData: ReportData = {
      generated_at: this.now().toISOString(),
      server_count: serverEntries.length,
      healthy_count: counts.healthy,
      warning_count: counts.warning,
      critical_count: counts.critical,
      unknown_count: counts.unknown,
      servers: serverEntries,
    };
    return { reportData, targetIds: servers.map((s) => s.id) };
  }

  async generateAndPersist(serverIds?: number[], userActor?: ActorContext): Promise<{ success: boolean; reportId?: number; error?: string }> {
    try {
      assertWorkflowActive();
      const { reportData, targetIds } = await this.collectReport(serverIds, userActor);
      const singleServerId = serverIds && targetIds.length === 1 ? targetIds[0] : undefined;
      const htmlContent = this.generateHtml(reportData);
      assertWorkflowActive();
      const report = await reportDatabaseService.createReport({
        name: `服务器巡检报告 - ${new Date().toISOString().substring(0, 10)}`,
        type: 'server_health',
        format: 'html',
        instance_id: null,
        server_id: singleServerId,
        server_target_ids: singleServerId === undefined ? targetIds : undefined,
        content: htmlContent,
        data: reportData,
        status: 'completed',
      });
      return { success: true, reportId: report.id };
    } catch (error: any) {
      assertWorkflowActive();
      if (userActor && (error instanceof ActorAuthenticationError || error instanceof PolicyError)) throw error;
      return { success: false, error: error.message };
    }
  }

  generateHtml(reportData: ReportData): string {
    const { generated_at, server_count, healthy_count, warning_count, critical_count, unknown_count, servers } = reportData;
    const genDate = new Date(generated_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const scoreCell = (score: number | null, measurement?: string | null) =>
      `<td class="score score-${score === null ? 'unavailable' : scoreClass(score)}">${score ?? '未评分'}${measurement ? `<br><small>${measurement}</small>` : ''}</td>`;

    const rows = servers.map((s) => {
      const { cpu, memory, disk, load, network, io, overall } = reportScores(s);
      const note = inspectionNote(s);
      return `
      <tr>
        <td>${this._escapeHtml(s.host)}${s.label ? `<br><small>${this._escapeHtml(s.label)}</small>` : ''}</td>
        <td>${s.monitoring ? this._escapeHtml(s.status) : this._statusBadge(s.status)}${note ? `<br><small>${this._escapeHtml(note)}</small>` : ''}</td>
        ${scoreCell(cpu.score, cpu.measurement)}${scoreCell(memory.score, memory.measurement)}${scoreCell(disk.score, disk.measurement)}${scoreCell(load.score, load.measurement)}${scoreCell(overall)}${scoreCell(network.score, network.measurement)}${scoreCell(io.score, io.measurement)}
      </tr>`;
    }).join('\n');

    const cards = [
      ['neutral', server_count, '服务器总数'],
      ['good', healthy_count, '健康'],
      ['warning', warning_count, '警告'],
      ['critical', critical_count, '严重'],
      ['neutral', unknown_count, '未评分'],
    ].map(([cls, num, label]) => `<div class="card ${cls}"><div class="num">${num}</div><div class="label">${label}</div></div>`).join('\n      ');

    const banner = critical_count > 0
      ? `<div class="overall-health critical">${critical_count} 台服务器存在严重问题，需要立即关注</div>`
      : warning_count > 0
        ? `<div class="overall-health warning">${warning_count} 台服务器存在警告，建议检查</div>`
        : '';

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>服务器健康巡检报告</title>
  <style>${REPORT_HTML_STYLE}
  </style>
</head>
<body>
  <div class="container">
    <h1>服务器健康巡检报告</h1>
    <p class="subtitle">生成时间: ${genDate}</p>
    ${servers.some((s) => s.monitoring) ? '<p class="subtitle">综合评分使用当前 CPU、内存及挂载点样本。监控任务状态单独显示。网络和磁盘 I/O 缺少可比样本时显示未评分。</p>' : ''}
    <div class="summary-cards">
      ${cards}
    </div>
    ${banner}
    <table>
      <thead><tr><th>服务器</th><th>状态</th><th>CPU</th><th>内存</th><th>磁盘</th><th>负载</th><th>综合评分</th><th>网络</th><th>磁盘 I/O</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="9" style="text-align:center;color:#999;">暂无可用的服务器数据</td></tr>'}</tbody>
    </table>
    <p style="margin-top: 24px; color: #999; font-size: 12px; text-align: center;">Slide — 服务器健康巡检报告 &middot; ${genDate}</p>
  </div>
</body>
</html>`;
  }

  generateMarkdown(reportData: ReportData): string {
    const { generated_at, server_count, healthy_count, warning_count, critical_count, unknown_count, servers } = reportData;
    const genDate = new Date(generated_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const lines = [
      '# 服务器健康巡检报告', '',
      `**生成时间:** ${genDate}`, '',
      ...(servers.some((s) => s.monitoring) ? ['综合评分使用当前 CPU、内存及挂载点样本。监控任务状态单独显示。', ''] : []),
      '## 概览', '',
      '| 项目 | 数量 |', '| --- | --- |',
      `| 服务器总数 | ${server_count} |`,
      `| 健康 | ${healthy_count} |`,
      `| 警告 | ${warning_count} |`,
      `| 严重 | ${critical_count} |`,
      `| 未评分 | ${unknown_count} |`, '',
      ...(critical_count > 0
        ? [`> **警告:** ${critical_count} 台服务器存在严重问题，需要立即关注`, '']
        : warning_count > 0 ? [`> **提示:** ${warning_count} 台服务器存在警告，建议检查`, ''] : []),
      '## 服务器详情', '',
      '| 服务器 | 标签 | 状态 | CPU评分 | 内存评分 | 磁盘评分 | 负载评分 | 综合评分 | CPU% | 内存% | 磁盘% | 负载 | 网络 | 磁盘 I/O |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ];

    for (const s of servers) {
      const { cpu, memory, disk, load, network, io, overall } = reportScores(s);
      const note = inspectionNote(s);
      const statusIcon = STATUS_ICONS[s.status] ?? '⚫';
      const networkText = `${network.score ?? '未评分'}${network.measurement ? `（${network.measurement}）` : ''}`;
      lines.push(`| ${s.host} | ${s.label || '-'} | ${statusIcon} ${s.status}${note ? `（${note}）` : ''} | ${cpu.score ?? '未评分'} | ${memory.score ?? '未评分'} | ${disk.score ?? '未评分'} | ${load.score ?? '未评分'} | **${overall ?? '未评分'}** | ${cpu.measurement ?? '—'} | ${memory.measurement ?? '—'} | ${disk.measurement ?? '—'} | ${load.measurement ?? '—'} | ${networkText} | 未评分（${io.measurement}） |`);
    }
    lines.push('', '---', `*由 Slide 服务器健康巡检系统自动生成 — ${genDate}*`, '');
    return lines.join('\n');
  }

  private _escapeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }

  private _statusBadge(status: string): string {
    const cssClass = ['online', 'offline', 'error', 'unreachable'].includes(status) ? status : 'offline';
    return `<span class="status-badge ${cssClass}">${this._escapeHtml(status)}</span>`;
  }
}

export const serverReportService = new ServerReportService();
