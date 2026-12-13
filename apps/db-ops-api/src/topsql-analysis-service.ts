import type { ActorContext } from './auth/actor-context.js';
/**
 * TopSQL AI 分析服务
 * 慢查询数据收集 → LLM 分析 → 结果存储
 * 事件触发模式（无 cron 循环）
 */
import { collectTopSqlEvidence } from './analysis/topsql-evidence.js';
import { dispatchOrReuse } from './ai-agent-bridge.js';
import { databaseService } from './database-service.js';
import { withOnDemandDatabaseConnection } from './on-demand-db.js';
import { aiAnalysisDatabaseService } from './ai-analysis-database-service.js';
import { dbConnection } from './db-connection.js';

export interface SlowQueryRecord {
  id: number;
  instance_id: number;
  sql_text: string;
  sql_hash: string;
  avg_time_ms: number;
  max_time_ms: number | null;
  min_time_ms: number | null;
  execution_count: number;
  total_time_ms: number;
  rows_examined: number;
  rows_sent: number;
  first_seen: Date;
  last_seen: Date;
  digest_text: string | null;
  schema_name: string | null;
  user_name: string | null;
  host_name: string | null;
  created_at: Date;
  updated_at: Date;
}

async function getSlowQueryById(instanceId: number, slowQueryId: number): Promise<SlowQueryRecord | null> {
  const pool = dbConnection.getPool();
  if (!pool) throw new Error('SLOW_QUERIES_UNAVAILABLE');
  try {
    const [rows] = await pool.execute(
      `SELECT id, instance_id, sql_text, sql_hash, avg_time_ms, max_time_ms,
              min_time_ms, execution_count, total_time_ms, rows_examined,
              rows_sent, first_seen, last_seen, digest_text, schema_name,
              user_name, host_name, created_at, updated_at
       FROM slow_queries
       WHERE instance_id = ? AND id = ?`,
      [instanceId, slowQueryId],
    ) as [SlowQueryRecord[], unknown];
    const row = rows[0];
    if (!row) return null;
    return {
      ...row,
      avg_time_ms: Number(row.avg_time_ms),
      max_time_ms: row.max_time_ms == null ? null : Number(row.max_time_ms),
      min_time_ms: row.min_time_ms == null ? null : Number(row.min_time_ms),
      total_time_ms: Number(row.total_time_ms),
    };
  } catch (error) {
    throw new Error('SLOW_QUERIES_QUERY_FAILED', { cause: error });
  }
}

class TopSQLAnalysisService {
  /**
   * 分析慢查询（主入口）
   * @returns analysisId - 立即返回，LLM 分析在后台执行
   */
  async analyzeSlowQuery(
    slowQueryId: number,
    instanceId: number,
    trigger: 'manual' | 'auto' = 'manual',
    actor?: ActorContext,
  ): Promise<number> {
    // 获取慢查询详情
    const slowQuery = await getSlowQueryById(instanceId, slowQueryId);

    if (!slowQuery) {
      throw new Error(`慢查询 #${slowQueryId} 不存在`);
    }

    return this._runAnalysis(slowQuery, instanceId, trigger, actor);
  }

  async reanalyzeSlowQuery(slowQueryId: number, instanceId: number, trigger: 'manual' | 'auto' = 'manual', actor?: ActorContext, retryOf?: number): Promise<number> {
    const slowQuery = await getSlowQueryById(instanceId, slowQueryId);
    if (!slowQuery) throw new Error(`慢查询 #${slowQueryId} 不存在`);
    return this._runAnalysis(slowQuery, instanceId, trigger, actor, retryOf, false);
  }

  /**
   * 获取分析状态
   */
  async getAnalysisStatus(analysisId: number) {
    return aiAnalysisDatabaseService.getAnalysisById(analysisId);
  }

  /**
   * 获取实例分析历史
   */
  async getInstanceAnalysisHistory(instanceId: number, limit: number = 20) {
    return aiAnalysisDatabaseService.getAnalysisList({
      instance_id: instanceId,
      analysis_type: 'topsql_analysis',
      limit,
    });
  }

  /**
   * 获取服务状态
   */
  async getStatus(): Promise<{ runningAnalyses: number; totalCompleted: number }> {
    const running = await aiAnalysisDatabaseService.getAnalysisList({
      status: 'running',
      limit: 1,
    });
    const completed = await aiAnalysisDatabaseService.getAnalysisList({
      status: 'completed',
      limit: 1,
    });
    return {
      runningAnalyses: running.length,
      totalCompleted: completed.length,
    };
  }

  /**
   * 后台执行分析流程
   */
  private async _runAnalysis(
    slowQuery: SlowQueryRecord,
    instanceId: number,
    trigger: 'manual' | 'auto',
    actor?: ActorContext, retryOf?: number, reuseCompleted = true,
  ): Promise<number> {
    const accepted = await dispatchOrReuse({
      type: 'topsql_analysis',
      cacheKey: `topsql:${slowQuery.sql_hash || 'no-hash'}:${instanceId}`,
      instanceId,
      sessionKey: 'topsql', triggerType: trigger, actor, retryOf, reuseCompleted, relatedId: slowQuery.id,
      evidenceData: await collectTopSqlEvidence(instanceId, slowQuery, actor, trigger),
      userMessage: '分析 supplied frozenEvidence 中的慢查询、Schema、索引和只读 EXPLAIN。缺口必须说明未知，不得虚构执行计划或承诺优化收益。唯一可用工具是 slide_complete_analysis。',
    });
    if (accepted.success === false) throw new Error('ANALYSIS_PROVIDER_RESULT_UNKNOWN：重试可能再次计费，需要明确确认');
    return accepted.analysisId;
  }

  /**
   * 获取表索引信息
   */
  private async _getIndexInfo(
    instanceId: number,
    slowQuery: SlowQueryRecord
  ): Promise<string> {
    const tables = this._extractTableNames(slowQuery.sql_text);
    if (tables.length === 0) {
      return '未识别到表名';
    }

    const pool = (await import('./db-connection.js')).dbConnection.getPool();
    if (!pool) return '数据库未连接';

    let output = '';
    for (const table of tables) {
      try {
        const [rows] = await pool.execute(
          `SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, SEQ_IN_INDEX, NON_UNIQUE, INDEX_TYPE
           FROM index_info
           WHERE instance_id = ? AND TABLE_NAME = ?
           ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
          [instanceId, table]
        ) as any;

        if (Array.isArray(rows) && rows.length > 0) {
          output += `\n表: ${table}\n`;
          let currentIndex: string | null = null;
          let columns: string[] = [];
          let indexType = '';
          let nonUnique = false;

          for (const row of rows) {
            if (row.INDEX_NAME !== currentIndex && currentIndex !== null) {
              output += `  ${currentIndex} (${columns.join(', ')})${nonUnique ? '' : ' [UNIQUE]'} ${indexType}\n`;
              columns = [];
            }
            currentIndex = row.INDEX_NAME;
            columns.push(row.COLUMN_NAME);
            indexType = row.INDEX_TYPE || '';
            nonUnique = row.NON_UNIQUE === 1;
          }
          if (currentIndex) {
            output += `  ${currentIndex} (${columns.join(', ')})${nonUnique ? '' : ' [UNIQUE]'} ${indexType}\n`;
          }
        } else {
          output += `表: ${table} - 无索引信息（可能未被采集）\n`;
        }
      } catch {
        output += `表: ${table} - 索引查询失败\n`;
      }
    }

    return output || '无索引信息';
  }

  /**
   * 获取表统计信息
   */
  private async _getTableStats(
    instanceId: number,
    slowQuery: SlowQueryRecord
  ): Promise<string> {
    if (!slowQuery.schema_name) {
      return '无 schema 信息';
    }

    const tables = this._extractTableNames(slowQuery.sql_text);
    if (tables.length === 0) {
      return '未识别到表名';
    }

    try {
      const output = await withOnDemandDatabaseConnection(instanceId, async (conn) => {
        if (!conn.connected || !conn.pool) {
          return '数据库实例未连接';
        }

        const placeholders = tables.map(() => '?').join(', ');
        const [rows] = await conn.pool.execute(
          `SELECT TABLE_NAME, TABLE_ROWS, AVG_ROW_LENGTH, DATA_LENGTH, INDEX_LENGTH,
                  DATA_FREE, CREATE_TIME, UPDATE_TIME
           FROM information_schema.TABLES
           WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (${placeholders})`,
          [slowQuery.schema_name, ...tables]
        ) as any;

        if (!Array.isArray(rows) || rows.length === 0) {
          return '未找到表统计信息';
        }

        let text = '';
        for (const row of rows) {
          text += `\n表: ${row.TABLE_NAME}\n`;
          text += `  行数: ${row.TABLE_ROWS ?? 'N/A'}\n`;
          text += `  平均行大小: ${row.AVG_ROW_LENGTH ? row.AVG_ROW_LENGTH + ' bytes' : 'N/A'}\n`;
          text += `  数据大小: ${row.DATA_LENGTH ? this._formatBytes(row.DATA_LENGTH) : 'N/A'}\n`;
          text += `  索引大小: ${row.INDEX_LENGTH ? this._formatBytes(row.INDEX_LENGTH) : 'N/A'}\n`;
          text += `  碎片: ${row.DATA_FREE ? this._formatBytes(row.DATA_FREE) : 'N/A'}\n`;
        }

        return text;
      }, { destroyOnError: true });
      return output ?? '数据库实例未连接';
    } catch {
      return '表统计信息查询失败';
    }
  }

  /**
   * 从 SQL 中提取表名（简单解析）
   */
  private _extractTableNames(sql: string): string[] {
    const tables = new Set<string>();
    const normalized = sql.replace(/\s+/g, ' ').trim();

    // FROM table_name
    const fromMatches = normalized.match(/FROM\s+`?(\w+)`?/gi);
    fromMatches?.forEach((m) => {
      const name = m.replace(/FROM\s+`?/i, '').replace(/`$/, '');
      if (name && !['SELECT', 'WHERE', 'JOIN', 'ON', 'GROUP', 'ORDER', 'LIMIT', 'HAVING', 'INTO'].includes(name.toUpperCase())) {
        tables.add(name);
      }
    });

    // JOIN table_name
    const joinMatches = normalized.match(/JOIN\s+`?(\w+)`?/gi);
    joinMatches?.forEach((m) => {
      const name = m.replace(/JOIN\s+`?/i, '').replace(/`$/, '');
      if (name) tables.add(name);
    });

    // INSERT INTO table_name / UPDATE table_name
    const insertMatch = normalized.match(/INSERT\s+INTO\s+`?(\w+)`?/i);
    if (insertMatch) tables.add(insertMatch[1]);

    const updateMatch = normalized.match(/^UPDATE\s+`?(\w+)`?/i);
    if (updateMatch) tables.add(updateMatch[1]);

    return Array.from(tables);
  }

  /**
   * 格式化字节数
   */
  private _formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }

  /**
   * 构建 TopSQL 分析 prompt
   */
  private _buildTopSQLPrompt(
    slowQuery: SlowQueryRecord,
    explainPlan: string,
    indexInfo: string,
    tableStats: string
  ): string {
    return `请分析以下慢查询并提供优化建议：

## SQL 语句
\`\`\`sql
${slowQuery.sql_text}
\`\`\`

## 执行统计
- 平均执行时间: ${slowQuery.avg_time_ms}ms
- 最大执行时间: ${slowQuery.max_time_ms == null ? '未知' : `${slowQuery.max_time_ms}ms`}
- 最小执行时间: ${slowQuery.min_time_ms == null ? '未知' : `${slowQuery.min_time_ms}ms`}
- 扫描行数: ${slowQuery.rows_examined}
- 返回行数: ${slowQuery.rows_sent}
- 执行次数: ${slowQuery.execution_count}
- 总执行时间: ${slowQuery.total_time_ms}ms
- 所属数据库: ${slowQuery.schema_name || 'N/A'}

## EXPLAIN 执行计划
${explainPlan}

## 相关表索引
${indexInfo}

## 表统计信息
${tableStats}

请从以下角度分析：
1. 执行计划解读（全表扫描/索引扫描/临时表/文件排序）
2. 索引优化建议（推荐新增索引、现有索引未命中原因）
3. SQL 改写建议（如果适用）
4. 风险等级评估（P0=严重影响性能，P1=中等影响，P2=轻微影响）`;
  }

  /**
   * 构建 system prompt
   */
  private _buildSystemPrompt(): string {
    return `你是一位资深数据库专家，专门分析 MySQL 慢查询。请用中文回复。
请以结构化的 JSON 格式返回分析结果，包含以下字段：
- execution_plan_interpretation: 执行计划解读（字符串）
- index_recommendations: 索引优化建议（数组，每项包含 table, recommendation, reason）
- sql_rewrite_suggestions: SQL 改写建议（字符串，如无需改写则说明原因）
- risk_level: 风险等级（P0/P1/P2）
- summary: 简要总结（字符串）`;
  }
}

/**
 * Parse LLM output, extracting JSON from potential markdown wrapping
 */
function parseLlmOutput(content: string): any {
  const jsonMatch = content.match(/```(?:json)?\n?([\s\S]*?)```/);
  if (jsonMatch) {
    content = jsonMatch[1].trim();
  }
  try {
    return JSON.parse(content);
  } catch {
    return { raw: content, parse_error: true };
  }
}

export const topsqlAnalysisService = new TopSQLAnalysisService();
