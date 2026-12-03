import { ActorAuthenticationError, type ActorContext } from './auth/actor-context.js';
import { PolicyError } from './metrics/policy/model.js';
import { metricConsumerService } from './metrics/consumers/runtime.js';
import { internalMetricConsumerService } from './metrics/consumers/runtime.js';
import { resourceMetricRead } from './metrics/consumers/resource-api.js';
import { canReadResource } from './resources/resource-service.js';
import { assertWorkflowActive } from './workflows/execution-context.js';
/**
 * Server Report Service
 *
 * Generates health inspection reports for SSH-managed servers.
 * Produces CPU/memory/disk/load dimension scores with HTML and Markdown output.
 *
 * Requirements: RPT-01, RPT-02, RPT-03, RPT-04
 */
import { dbConnection } from './db-connection';
import { serverDatabaseService } from './server-database-service';
import { reportDatabaseService } from './report-database-service.js';

// ── Types ───────────────────────────────────────────────────────────────────────

export interface ServerReportEntry {
  host: string;
  label: string | null;
  status: string;
  cpu_score: number;
  memory_score: number;
  disk_score: number;
  load_score: number;
  reachability_score: number | null;
  network_score: number | null;
  io_score: number | null;
  health_status: 'healthy' | 'warning' | 'critical' | 'unknown';
  metrics_fresh: boolean;
  metrics_recorded_at: string | null;
  overall_score: number;
  semantic_metrics?: Awaited<ReturnType<typeof resourceMetricRead>>['semantic_metrics'];
  metrics_summary: {
    cpu_usage_pct: number | null;
    memory_usage_pct: number | null;
    disk_usage_pct: number | null;
    load_1min: number | null;
    network_errors: number | null;
    network_drops: number | null;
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

// ── Scoring helpers ─────────────────────────────────────────────────────────────

/**
 * Score a percentage-based metric (cpu, memory):
 * <50% → 100, 50-80% → 60, >80% → 20
 */
function scorePercentile(value: number | null): number {
  if (value === null) return 0;
  if (value < 50) return 100;
  if (value <= 80) return 60;
  return 20;
}

export function scoreNetwork(errors: number | null, drops: number | null): number | null {
  if (errors === null && drops === null) return null;
  const total = (errors ?? 0) + (drops ?? 0);
  if (total <= 0) return 100;
  if (total <= 10) return 60;
  return 20;
}

export function scoreReachability(status: string): number | null {
  if (status === 'online') return 100;
  if (status === 'offline' || status === 'error' || status === 'unreachable') return 0;
  return null;
}

export function scoreIo(load: number | null, ioTimeMs: number | null): number | null {
  const scores: number[] = [];
  if (load !== null) scores.push(scoreLoad(load));
  if (ioTimeMs !== null) {
    scores.push(ioTimeMs <= 100 ? 100 : ioTimeMs <= 1000 ? 60 : 20);
  }
  return scores.length ? scores.reduce((sum, value) => sum + value, 0) / scores.length : null;
}

/**
 * Score load_1min relative to CPU count (assume 4 cores).
 * <1 per core → 100, 1-2 per core → 60, >2 per core → 20
 */
function scoreLoad(value: number | null, coreCount: number = 4): number {
  if (value === null) return 0;
  const loadPerCore = value / coreCount;
  if (loadPerCore < 1) return 100;
  if (loadPerCore <= 2) return 60;
  return 20;
}

/**
 * Score a value (green/amber/red) — used for all dimension scores.
 */
function scoreClass(value: number): string {
  if (value >= 80) return 'good';
  if (value >= 60) return 'warning';
  return 'critical';
}

function reportScores(server: ServerReportEntry) {
  const metrics = server.metrics_summary;
  const dimension = (value: number | null, score: number, unit = '%') => server.metrics_fresh && value !== null
    ? { score, measurement: `${value}${unit}` }
    : { score: null, measurement: null };
  return {
    cpu: dimension(metrics.cpu_usage_pct, server.cpu_score),
    memory: dimension(metrics.memory_usage_pct, server.memory_score),
    disk: dimension(metrics.disk_usage_pct, server.disk_score),
    load: dimension(metrics.load_1min, server.load_score, ''),
    overall: server.health_status === 'unknown' ? null : server.overall_score,
  };
}

function inspectionNote(server: ServerReportEntry): string {
  if (server.reachability_score === 0) {
    return server.health_status === 'unknown' ? '最近连接检查失败，缺少有效采集样本' : '最近连接检查失败';
  }
  if (server.health_status === 'warning' && server.metrics_fresh && server.metrics_summary.disk_usage_pct === null) {
    return '缺少磁盘挂载指标，不判定为健康';
  }
  return server.health_status === 'unknown' ? '缺少有效采集样本' : '';
}

// ── Service ─────────────────────────────────────────────────────────────────────

export class ServerReportService {
  constructor(private readonly now: () => Date = () => new Date()) {}

  /**
   * Generate a health report for all servers with their latest metrics.
   */
  async generateReport(serverIds?: readonly number[], userActor?: ActorContext): Promise<ReportData> {
    const { reportData } = await this.collectReport(serverIds, userActor);
    return reportData;
  }

  private async collectReport(serverIds?: readonly number[], userActor?: ActorContext) {
    const pool = dbConnection.getPool();
    if (!pool) {
      throw new Error('数据库未连接');
    }

    // Enforce the configured target set before querying or rendering.
    if (serverIds && (!serverIds.length || !serverIds.every(id => Number.isSafeInteger(id) && id > 0))) {
      throw new Error('REPORT_SERVER_IDS_INVALID');
    }
    const canReadServer = (id: number) => !userActor || canReadResource(userActor, { type: 'server', id });
    if (serverIds?.some(id => !canReadServer(id))) throw new PolicyError('POLICY_FORBIDDEN', 403);
    const servers = serverIds
      ? await Promise.all([...new Set(serverIds)].map(async id => {
        const server = await serverDatabaseService.getServerById(id);
        if (!server) throw new Error(`REPORT_SERVER_NOT_FOUND:${id}`);
        return server;
      }))
      : (await serverDatabaseService.getAllServers({ strict: true })).filter(server => canReadServer(server.id));
    if (userActor?.resourceBoundary && !servers.length) throw new PolicyError('POLICY_FORBIDDEN', 403);

    // Fetch latest metrics per server
    const serverEntries: ServerReportEntry[] = [];

    for (const server of servers) {
      // Get latest metric values
      const semantic=await resourceMetricRead(userActor ?? {userId:0,username:'server-report',roles:[],permissions:['servers:view'],instanceScopes:{},sessionVersion:0,requestId:`server-report:${server.id}`},{type:'server',id:server.id}, {}, userActor ? metricConsumerService : internalMetricConsumerService);
      const scalarAliases:Record<string,string>={
        'linux.cpu.user_system_percent':'cpu_usage',
        'linux.memory.used_percent':'memory_usage',
        'linux.load.one_minute':'load_1min',
      };
      const rows=semantic.metrics.filter(r=>r.quality.status==='good'&&r.freshness==='fresh')
        .flatMap(r=>{
          if(!r.value||!('value'in r.value))return [];
          const val=Number(r.value.value);
          if(scalarAliases[r.metric_id]&&Object.keys(r.dimensions).length===0){
            return [{metric_name:scalarAliases[r.metric_id],metric_value:val,dimensions:r.dimensions,recorded_at:r.recorded_at}];
          }
          if(r.metric_id==='linux.filesystem.used_ratio'&&r.dimensions?.mount){
            const pct=val<=1?Math.round(val*10000)/100:val;
            return [{metric_name:'disk_usage',metric_value:pct,dimensions:r.dimensions,recorded_at:r.recorded_at}];
          }
          if(r.metric_id==='linux.network.events_total'&&(r.dimensions?.event==='errors'||r.dimensions?.event==='drops')){
            return [{metric_name:r.dimensions.event==='errors'?'network_rx_errors':'network_rx_drops',metric_value:val,dimensions:r.dimensions,recorded_at:r.recorded_at}];
          }
          if(r.metric_id==='linux.block.io_time_ms_total'){
            return [{metric_name:'disk_io_time_ms',metric_value:val,dimensions:r.dimensions,recorded_at:r.recorded_at}];
          }
          return [];
        });
      const metrics: Record<string, number> = {};
      const diskMetrics: { mount: string; value: number }[] = [];
      let networkErrors = 0;
      let networkDrops = 0;
      let networkSeen = false;
      let diskIoTime: number | null = null;
      let latestRecordedAt: Date | null = null;

      for (const row of rows) {
        const name: string = row.metric_name;
        if (row.metric_value === null || row.metric_value === undefined) continue;
        const value = Number(row.metric_value);
        const recordedAt = row.recorded_at ? new Date(row.recorded_at) : null;
        if (recordedAt && !Number.isNaN(recordedAt.getTime()) && (!latestRecordedAt || recordedAt > latestRecordedAt)) latestRecordedAt = recordedAt;

        if (name === 'cpu_usage') {
          metrics.cpu_usage = value;
        } else if (name === 'memory_usage') {
          metrics.memory_usage = value;
        } else if (name === 'load_1min') {
          metrics.load_1min = value;
        } else if (name === 'disk_usage' || name.startsWith('disk_usage_')) {
          const dimensions = typeof row.dimensions === 'string' ? JSON.parse(row.dimensions) : row.dimensions;
          diskMetrics.push({
            mount: dimensions?.mount || name.replace('disk_usage_', ''),
            value,
          });
        } else if (name === 'network_rx_errors' || name === 'network_tx_errors') {
          networkErrors += value;
          networkSeen = true;
        } else if (name === 'network_rx_drops' || name === 'network_tx_drops') {
          networkDrops += value;
          networkSeen = true;
        } else if (name === 'disk_io_time_ms') {
          diskIoTime = (diskIoTime ?? 0) + value;
        }
      }

      // Compute dimension scores
      const cpu_score = scorePercentile(metrics.cpu_usage ?? null);
      const memory_score = scorePercentile(metrics.memory_usage ?? null);

      // Disk: score by worst mount usage so one nearly-full mount is never masked by empty mounts.
      let disk_score = 0;
      const maxDisk = diskMetrics.length > 0 ? Math.max(...diskMetrics.map(m => m.value)) : null;
      if (maxDisk !== null) {
        disk_score = scorePercentile(maxDisk);
      }

      const load_score = scoreLoad(metrics.load_1min ?? null);
      const checkedAt=server.last_check_at?new Date(server.last_check_at).getTime():NaN;
      const reachability_score = Number.isFinite(checkedAt)&&checkedAt<=this.now().getTime()&&this.now().getTime()-checkedAt<=300000?scoreReachability(server.status):null;
      const network_score = scoreNetwork(networkSeen ? networkErrors : null, networkSeen ? networkDrops : null);
      const io_score = scoreIo(metrics.load_1min ?? null, diskIoTime);
      const fresh = latestRecordedAt !== null && this.now().getTime() - latestRecordedAt.getTime() <= 5 * 60 * 1000;
      const weighted: Array<[number | null, number]> = [
        [reachability_score, 30],
        [fresh && metrics.cpu_usage !== undefined ? cpu_score : null, 12.5],
        [fresh && metrics.memory_usage !== undefined ? memory_score : null, 12.5],
        [fresh && diskMetrics.length > 0 ? disk_score : null, 20],
        [fresh ? network_score : null, 15],
        [fresh ? io_score : null, 10],
      ];
      const knownWeight = weighted.reduce((sum, [score, weight]) => score === null ? sum : sum + weight, 0);
      const hasHealthEvidence = weighted.slice(1).some(([score]) => score !== null);
      const overall_score = knownWeight > 0 && hasHealthEvidence
        ? Math.round(weighted.reduce((sum, [score, weight]) => score === null ? sum : sum + score * weight, 0) / knownWeight)
        : 0;
      const rawStatus: ServerReportEntry['health_status'] = !hasHealthEvidence || knownWeight === 0
        ? 'unknown' : overall_score >= 80 ? 'healthy' : overall_score >= 60 ? 'warning' : 'critical';
      // Missing disk mount observations cannot confirm healthy; critical/warning mount pressure caps status.
      const health_status: ServerReportEntry['health_status'] = rawStatus === 'healthy' && diskMetrics.length === 0
        ? 'warning'
        : maxDisk !== null && maxDisk >= 90
          ? 'critical'
          : maxDisk !== null && maxDisk >= 80 && rawStatus === 'healthy'
            ? 'warning'
            : rawStatus;

      serverEntries.push({
        semantic_metrics: semantic.semantic_metrics,
        host: server.host,
        label: server.label,
        status: server.status,
        cpu_score,
        memory_score,
        disk_score,
        load_score,
        reachability_score,
        network_score,
        io_score,
        health_status,
        metrics_fresh: fresh,
        metrics_recorded_at: latestRecordedAt?.toISOString() ?? null,
        overall_score,
        metrics_summary: {
          cpu_usage_pct: metrics.cpu_usage ?? null,
          memory_usage_pct: metrics.memory_usage ?? null,
          disk_usage_pct: maxDisk !== null ? Math.round(maxDisk * 100) / 100 : null,
          load_1min: metrics.load_1min ?? null,
          network_errors: networkSeen ? networkErrors : null,
          network_drops: networkSeen ? networkDrops : null,
          disk_io_time_ms: diskIoTime,
        },
      });
    }

    // Sort by overall_score ascending (worst first)
    serverEntries.sort((a, b) => a.overall_score - b.overall_score);

    // Count categories
    let healthy_count = 0;
    let warning_count = 0;
    let critical_count = 0;
    let unknown_count = 0;

    for (const entry of serverEntries) {
      if (entry.health_status === 'unknown') unknown_count++;
      else if (entry.health_status === 'healthy') healthy_count++;
      else if (entry.health_status === 'warning') warning_count++;
      else critical_count++;
    }

    const reportData: ReportData = {
      generated_at: new Date().toISOString(),
      server_count: serverEntries.length,
      healthy_count,
      warning_count,
      critical_count,
      unknown_count,
      servers: serverEntries,
    };
    return { reportData, targetIds: servers.map(server => server.id) };
  }

  /**
   * Generate and persist a server health report to the reports table.
   * Wraps generateReport() with persistence to enable report history viewing.
   */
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

  /**
   * Format report data as an HTML document.
   */
  generateHtml(reportData: ReportData): string {
    const { generated_at, server_count, healthy_count, warning_count, critical_count, unknown_count, servers } = reportData;
    const genDate = new Date(generated_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

    const scoreCell = (score: number | null, measurement?: string | null) => score === null
      ? '<td class="score score-unavailable">未评分</td>'
      : `<td class="score score-${scoreClass(score)}">${score}${measurement ? `<br><small>${measurement}</small>` : ''}</td>`;
    const rows = servers.map(s => {
      const { cpu, memory, disk, load, overall } = reportScores(s);
      const note = inspectionNote(s);
      return `
      <tr>
        <td>${this._escapeHtml(s.host)}${s.label ? `<br><small>${this._escapeHtml(s.label)}</small>` : ''}</td>
        <td>${this._statusBadge(s.status)}${note ? `<br><small>${note}</small>` : ''}</td>
        ${scoreCell(cpu.score, cpu.measurement)}
        ${scoreCell(memory.score, memory.measurement)}
        ${scoreCell(disk.score, disk.measurement)}
        ${scoreCell(load.score, load.measurement)}
        ${scoreCell(overall)}
      </tr>`;
    }).join('\n');

    const overallHealthClass =
      critical_count > 0 ? 'critical' : warning_count > 0 ? 'warning' : 'good';

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>服务器健康巡检报告</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif; padding: 40px 20px; background: #f5f7fa; color: #333; }
    .container { max-width: 1200px; margin: 0 auto; }
    h1 { font-size: 24px; margin-bottom: 8px; }
    .subtitle { color: #666; font-size: 14px; margin-bottom: 24px; }
    .summary-cards { display: grid; grid-template-columns: repeat(5, 1fr); gap: 16px; margin-bottom: 32px; }
    .card { padding: 20px; border-radius: 12px; background: #fff; box-shadow: 0 1px 4px rgba(0,0,0,0.08); text-align: center; }
    .card .num { font-size: 32px; font-weight: 700; }
    .card .label { font-size: 13px; color: #888; margin-top: 4px; }
    .card.good { border-top: 3px solid #4caf50; }
    .card.good .num { color: #4caf50; }
    .card.warning { border-top: 3px solid #ff9800; }
    .card.warning .num { color: #ff9800; }
    .card.critical { border-top: 3px solid #f44336; }
    .card.critical .num { color: #f44336; }
    .card.neutral { border-top: 3px solid #2196f3; }
    .card.neutral .num { color: #2196f3; }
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
    .overall-health.critical { background: #ffebee; color: #c62828; }
    @media (max-width: 640px) {
      .summary-cards { grid-template-columns: repeat(2, 1fr); }
      table { font-size: 12px; }
      th, td { padding: 8px; }
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>服务器健康巡检报告</h1>
    <p class="subtitle">生成时间: ${genDate}</p>

    <div class="summary-cards">
      <div class="card neutral">
        <div class="num">${server_count}</div>
        <div class="label">服务器总数</div>
      </div>
      <div class="card good">
        <div class="num">${healthy_count}</div>
        <div class="label">健康</div>
      </div>
      <div class="card warning">
        <div class="num">${warning_count}</div>
        <div class="label">警告</div>
      </div>
      <div class="card critical">
        <div class="num">${critical_count}</div>
        <div class="label">严重</div>
      </div>
      <div class="card neutral">
        <div class="num">${unknown_count}</div>
        <div class="label">未评分</div>
      </div>
    </div>

    ${
      critical_count > 0 || warning_count > 0
        ? `<div class="overall-health ${overallHealthClass}">${
            critical_count > 0
              ? `${critical_count} 台服务器存在严重问题，需要立即关注`
              : `${warning_count} 台服务器存在警告，建议检查`
          }</div>`
        : ''
    }

    <table>
      <thead>
        <tr>
          <th>服务器</th>
          <th>状态</th>
          <th>CPU</th>
          <th>内存</th>
          <th>磁盘</th>
          <th>负载</th>
          <th>综合评分</th>
        </tr>
      </thead>
      <tbody>
        ${rows || '<tr><td colspan="7" style="text-align:center;color:#999;">暂无可用的服务器数据</td></tr>'}
      </tbody>
    </table>

    <p style="margin-top: 24px; color: #999; font-size: 12px; text-align: center;">
      Slide — 服务器健康巡检报告 &middot; ${genDate}
    </p>
  </div>
</body>
</html>`;
  }

  /**
   * Format report data as Markdown.
   */
  generateMarkdown(reportData: ReportData): string {
    const { generated_at, server_count, healthy_count, warning_count, critical_count, unknown_count, servers } = reportData;
    const genDate = new Date(generated_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

    let md = `# 服务器健康巡检报告\n\n`;
    md += `**生成时间:** ${genDate}\n\n`;

    md += `## 概览\n\n`;
    md += `| 项目 | 数量 |\n`;
    md += `| --- | --- |\n`;
    md += `| 服务器总数 | ${server_count} |\n`;
    md += `| 健康 | ${healthy_count} |\n`;
    md += `| 警告 | ${warning_count} |\n`;
    md += `| 严重 | ${critical_count} |\n`;
    md += `| 未评分 | ${unknown_count} |\n\n`;

    if (critical_count > 0) {
      md += `> **警告:** ${critical_count} 台服务器存在严重问题，需要立即关注\n\n`;
    } else if (warning_count > 0) {
      md += `> **提示:** ${warning_count} 台服务器存在警告，建议检查\n\n`;
    }

    md += `## 服务器详情\n\n`;
    md += `| 服务器 | 标签 | 状态 | CPU评分 | 内存评分 | 磁盘评分 | 负载评分 | 综合评分 | CPU% | 内存% | 磁盘% | 负载 |\n`;
    md += `| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n`;

    for (const s of servers) {
      const { cpu, memory, disk, load, overall } = reportScores(s);
      const note = inspectionNote(s);
      const statusIcon =
        s.status === 'online'
          ? '🟢'
          : s.status === 'offline'
          ? '⚪'
          : s.status === 'error'
          ? '🔴'
          : '⚫';
      md += `| ${s.host} | ${s.label || '-'} | ${statusIcon} ${s.status}${note ? `（${note}）` : ''} | ${cpu.score ?? '未评分'} | ${memory.score ?? '未评分'} | ${disk.score ?? '未评分'} | ${load.score ?? '未评分'} | **${overall ?? '未评分'}** | ${cpu.measurement ?? '—'} | ${memory.measurement ?? '—'} | ${disk.measurement ?? '—'} | ${load.measurement ?? '—'} |\n`;
    }

    md += `\n---\n*由 Slide 服务器健康巡检系统自动生成 — ${genDate}*\n`;

    return md;
  }

  // ── Private helpers ────────────────────────────────────────────────────────────

  private _escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  private _statusBadge(status: string): string {
    const cssMap: Record<string, string> = {
      online: 'online', offline: 'offline',
      error: 'error', unreachable: 'unreachable',
    };
    const cssClass = cssMap[status] || 'offline';
    return `<span class="status-badge ${cssClass}">${this._escapeHtml(status)}</span>`;
  }
}

// Singleton
export const serverReportService = new ServerReportService();
