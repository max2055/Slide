import { databaseSnapshotError, databaseSnapshotErrors, projectDatabaseRanking, readDatabaseSnapshot } from './monitoring/hertzbeat/database-snapshots.js';
import { instanceAccessLifecycle } from './resources/instance-access-lifecycle.js';
import { assertWorkflowActive } from './workflows/execution-context.js';
/**
 * 报表生成服务
 */
import { reportDatabaseService, Report, ReportType, ReportFormat } from './report-database-service';
import { instanceDatabaseService } from './instance-database-service';
import { ActorAuthenticationError, actorContextService, type ActorContext } from './auth/actor-context.js';
import { PolicyError } from './resources/policy-primitives.js';
import { hasHertzBeatResourceGrant } from './monitoring/hertzbeat/resource-access.js';
import { readReportMonitoring, reportMonitoringLabels, reportTaskLabels, type ReportMonitoring } from './monitoring/hertzbeat/report-monitoring.js';
import ejs from 'ejs';
import path from 'path';
import fs from 'fs';

export interface ReportOptions {
  /** Explicit authenticated caller; scheduled reports omit it. */
  actor?: ActorContext;
  format?: ReportFormat;
  title?: string;
  includeCharts?: boolean;
  topN?: number;
}

const TEMPLATE_DIR = path.resolve(process.cwd(), 'src/templates/reports');

type InstanceMetricReportType = Extract<ReportType, 'health' | 'performance' | 'capacity'>;

const metricReportLabels: Record<InstanceMetricReportType, string> = {
  health: '健康指标快照报告',
  performance: '性能指标快照报告',
  capacity: '容量指标快照报告',
};

function generateMonitoringHTML(title: string, instanceName: string, generatedAt: string, monitoring: ReportMonitoring): string {
  const escape = ejs.escapeXML;
  const rows = monitoring.samples.map(sample => `<tr>
    <td>${escape(sample.label)}</td><td>${escape(sample.dimension ?? '—')}</td>
    <td>${escape(sample.value ?? '—')}${sample.value !== null && sample.unit ? ` ${escape(sample.unit)}` : ''}</td>
    <td>${escape(sample.observedAt ?? '—')}</td><td>${escape(reportMonitoringLabels[sample.status])}</td>
  </tr>`).join('');
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
    <title>${escape(title)} - ${escape(instanceName)}</title>
    <style>body{font:14px system-ui,sans-serif;margin:24px}table{width:100%;border-collapse:collapse}th,td{padding:10px;text-align:left;border-bottom:1px solid #ddd}th{background:#f5f5f5}</style>
    </head><body><h1>${escape(title)}</h1><p>${escape(instanceName)} · ${escape(generatedAt)}</p>
    <p>${escape(reportMonitoringLabels[monitoring.status])}${monitoring.task ? ` · ${escape(reportTaskLabels[monitoring.task])}` : ''}</p>
    ${monitoring.truncated ? '<p>指标行数超过单组展示上限，报告仅包含部分维度。</p>' : ''}
    ${rows ? `<table><thead><tr><th>指标</th><th>维度</th><th>值</th><th>采集时间</th><th>样本状态</th></tr></thead><tbody>${rows}</tbody></table>` : ''}
    </body></html>`;
}

type DisplaySlowQuery = {
  sql_text: string;
  avg_time_ms: number | null;
  execution_count: number | string | null;
  rows_examined: number | null; max_time_ms?: number | null; min_time_ms?: number | null; total_time_ms?: number | null;
};

async function assertReportInstanceAccess(instanceId: number, actor?: ActorContext) {
  await instanceAccessLifecycle.assertAvailable(instanceId);
  if (!actor) return;
  const live = await actorContextService.revalidateActor(actor, actor.requestId);
  const ref = { resourceKind: 'instance' as const, resourceId: instanceId };
  if (!hasHertzBeatResourceGrant(actor, ref) || !hasHertzBeatResourceGrant(live, ref)) throw new PolicyError('POLICY_FORBIDDEN', 403);
}

/**
 * 慢查询报告回退 HTML
 */
function generateSlowQueryFallbackHTML(
  instanceName: string,
  slowQueries: DisplaySlowQuery[],
  generatedAt: string,
  dataNotice?: string,
  dataSource?: string,
): string {
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>慢查询报告 - ${ejs.escapeXML(instanceName)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; padding: 20px; }
    h1 { color: #333; border-bottom: 2px solid #FF9800; padding-bottom: 10px; }
    table { width: 100%; border-collapse: collapse; margin-top: 20px; }
    th, td { padding: 10px; text-align: left; border-bottom: 1px solid #ddd; }
    th { background: #f5f5f5; }
    code { background: #f5f5f5; padding: 2px 6px; border-radius: 3px; }
  </style>
</head>
<body>
  <h1>\u{1F40C} 慢查询分析报告</h1>
  <p><strong>实例:</strong> ${ejs.escapeXML(instanceName)}</p>
  <p><strong>生成时间:</strong> ${ejs.escapeXML(generatedAt)}</p>
  ${dataSource ? `<p>取数方式 · ${ejs.escapeXML(dataSource)}</p>` : ''}
  <p>${dataNotice ? ejs.escapeXML(dataNotice) : `<strong>慢查询数量:</strong> ${slowQueries.length}`}</p>

  <h2>慢查询列表</h2>
  <table>
    <tr><th>#</th><th>SQL</th><th>平均耗时 (ms)</th><th>执行次数</th><th>rows_examined</th></tr>
    ${slowQueries.map((q, i) => `
      <tr>
        <td>${i + 1}</td>
        <td><code>${ejs.escapeXML(q.sql_text?.substring(0, 80) || '')}${q.sql_text?.length > 80 ? '...' : ''}</code></td>
        <td>${ejs.escapeXML(q.avg_time_ms?.toFixed(2) ?? '未知')}</td>
        <td>${ejs.escapeXML(q.execution_count ?? '未知')}</td>
        <td>${ejs.escapeXML(q.rows_examined ?? '未知')}</td>
      </tr>
    `).join('')}
  </table>
</body>
</html>`;
}

class ReportService {
  /**
   * 生成健康检查报告
   */
  async generateHealthReport(
    instanceId: number,
    options: ReportOptions = {}
  ): Promise<Report> {
    return this.generateSemanticMetricReport('health',instanceId,options);
  }

  /**
   * 生成性能分析报告
   */
  async generatePerformanceReport(
    instanceId: number,
    options: ReportOptions = {}
  ): Promise<Report> {
    return this.generateSemanticMetricReport('performance',instanceId,options);
  }

  /**
   * 生成慢查询报告
   */
  async generateSlowQueryReport(
    instanceId: number,
    options: ReportOptions = {}
  ): Promise<Report> {
    await instanceAccessLifecycle.assertAvailable(instanceId);
    const format = options.format || 'html';
    const topN = options.topN || 20;
    let report: Report | null = null;

    try {
      assertWorkflowActive();
      const instance = await instanceDatabaseService.getInstanceById(instanceId);
      await assertReportInstanceAccess(instanceId, options.actor);
      const instanceName = instance?.name || `Instance-${instanceId}`;
      const reportName = `${instanceName} - 慢查询分析报告`;

      assertWorkflowActive();
      report = await reportDatabaseService.createReport({
        name: reportName,
        type: 'slow_query',
        format,
        instance_id: instanceId,
        status: 'pending',
      });

      // 收集慢查询数据
      assertWorkflowActive();
      let dataNotice: string | undefined;
      let issue: keyof typeof databaseSnapshotErrors | undefined;
      let sampleTime: string | undefined;
      let slowQueries: DisplaySlowQuery[];
      try {
        const snapshot = await readDatabaseSnapshot(instanceId, 'topsql', options.actor);
        slowQueries = projectDatabaseRanking(snapshot.rows).slice(0, topN).map(row => ({ ...row, rows_examined: null }));
        sampleTime = new Date(snapshot.observedAt).toISOString();
        dataNotice = `采样时间 ${sampleTime}。按语句指纹归并的累计耗时。`;
      } catch (error) {
        if (error instanceof ActorAuthenticationError) throw error;
        if (error instanceof Error && error.message === 'RESOURCE_FORBIDDEN')
          throw new PolicyError('POLICY_FORBIDDEN', 403);
        slowQueries = [];
        issue = databaseSnapshotError(error);
        dataNotice = databaseSnapshotErrors[issue];
      }

      // 生成 HTML 内容
      const generatedAt = new Date().toISOString();
      assertWorkflowActive();
      const htmlContent = await this.renderTemplate('slow-query', {
        title: '慢查询分析报告',
        instanceName,
        generatedAt,
        accentColor: '#409eff',
        icon: '\u{1F40C}',
        slowQueries,
        dataNotice,
        dataSource: '监控采样',
      });

      // 准备结构化数据
      const reportData = {
        instance_id: instanceId,
        instance_name: instanceName,
        generated_at: new Date().toISOString(),
        slow_queries_count: issue === undefined ? slowQueries.length : null,
        top_slow_queries: slowQueries,
        recommendations: this.generateSlowQueryRecommendations(slowQueries),
        source_contract: 'hertzbeat_snapshot', query_source: '监控采样 · 语句统计', observed_at: sampleTime ?? null, read_issue: issue ?? null,
      };

      assertWorkflowActive();
      await assertReportInstanceAccess(instanceId, options.actor);
      await reportDatabaseService.updateReportStatus(
        report.id,
        'completed',
        htmlContent,
        reportData
      );

      assertWorkflowActive();
      return (await reportDatabaseService.getReportById(report.id))!;
    } catch (error: any) {
      assertWorkflowActive();
      console.error('生成慢查询报告失败:', error);
      try {
        if (report) {
          assertWorkflowActive();
          await reportDatabaseService.updateReportStatus(report.id, 'failed');
        }
      } catch (innerError: any) {
        assertWorkflowActive();
        console.error('更新报表失败状态时出错:', innerError.message);
      }
      throw error;
    }
  }

  /**
   * 生成容量规划报告
   */
  async generateCapacityReport(
    instanceId: number,
    options: ReportOptions = {}
  ): Promise<Report> {
    return this.generateSemanticMetricReport('capacity',instanceId,options);
  }

  /**
   * 统一入口方法 - 根据 type 路由到具体生成方法
   */
  async generateReport(
    type: ReportType,
    instanceId: number,
    options: ReportOptions = {}
  ): Promise<Report> {
    await instanceAccessLifecycle.assertAvailable(instanceId);

    switch (type) {
      case 'health':
        return this.generateHealthReport(instanceId, options);
      case 'performance':
        return this.generatePerformanceReport(instanceId, options);
      case 'slow_query':
        return this.generateSlowQueryReport(instanceId, options);
      case 'capacity':
        return this.generateCapacityReport(instanceId, options);
      default:
        throw new Error(`未知的报表类型：${type}`);
    }
  }

  private async generateSemanticMetricReport(
    type: InstanceMetricReportType,
    instanceId: number,
    options: ReportOptions,
  ): Promise<Report> {
    const format = options.format || 'html';
    const title = metricReportLabels[type];
    let report: Report | null = null;

    try {
      assertWorkflowActive();
      const instance = await instanceDatabaseService.getInstanceById(instanceId);
      await assertReportInstanceAccess(instanceId, options.actor);
      const instanceName = instance?.name || `Instance-${instanceId}`;
      report = await reportDatabaseService.createReport({
        name: `${instanceName} - ${title}`,
        type,
        format,
        instance_id: instanceId,
        status: 'pending',
      });

      assertWorkflowActive();
      const monitoring = await readReportMonitoring({ type: 'instance', id: instanceId }, type, options.actor);
      const generatedAt = new Date().toISOString();
      const content = generateMonitoringHTML(title, instanceName, generatedAt, monitoring);
      await assertReportInstanceAccess(instanceId, options.actor);
      assertWorkflowActive();
      await reportDatabaseService.updateReportStatus(report.id, 'completed', content, {
        instance_id: instanceId, instance_name: instanceName, generated_at: generatedAt,
        source_contract: monitoring.source, monitoring,
      });
      assertWorkflowActive();
      return (await reportDatabaseService.getReportById(report.id))!;
    } catch (error) {
      assertWorkflowActive();
      if (report) {
        try {
          await reportDatabaseService.updateReportStatus(report.id, 'failed');
        } catch (statusError) {
          assertWorkflowActive();
          console.error('更新报表失败状态时出错:', statusError);
        }
      }
      throw error;
    }
  }

  /**
   * 渲染 EJS 模板
   */
  private async renderTemplate(
    templateName: string,
    context: Record<string, any>
  ): Promise<string> {
    const templatePath = path.join(TEMPLATE_DIR, `${templateName}.ejs`);
    if (!fs.existsSync(templatePath)) {
      console.warn(`模板文件不存在: ${templatePath}，使用内联回退`);
      return this.getFallbackHTML(templateName, context);
    }
    return ejs.renderFile(templatePath, context);
  }

  /**
   * 获取回退 HTML（模板文件不存在时使用）
   */
  private async getFallbackHTML(templateName: string, context: Record<string, any>): Promise<string> {
    if (templateName === 'slow-query') {
      const { instanceName, slowQueries, generatedAt, dataNotice, dataSource } = context;
      return generateSlowQueryFallbackHTML(instanceName, slowQueries, generatedAt, dataNotice, dataSource);
    }
    return `<h1>${context.title || 'Report'}</h1><p>Template not available</p>`;
  }

  /**
   * 生成慢查询优化建议
   */
  private generateSlowQueryRecommendations(slowQueries: DisplaySlowQuery[]): string[] {
    return slowQueries.slice(0, 3).map((q) => {
      if (q.rows_examined !== null && q.rows_examined > 10000) {
        return `SQL 扫描行数过多 (${q.rows_examined})，建议添加索引优化`;
      }
      if (q.avg_time_ms == null) return '平均执行时间未知，建议核对采样后再分析执行计划';
      return `平均执行时间 ${q.avg_time_ms.toFixed(0)}ms，建议分析执行计划`;
    });
  }
}

// 单例
export const reportService = new ReportService();
