/**
 * Oracle AWR (Automatic Workload Repository) 报告工具
 *
 * 使用 DBMS_WORKLOAD_REPOSITORY.AWR_REPORT_HTML() 生成 AWR 报告
 * 保留 Oracle 原生 HTML 格式 (D-11)
 */

import type { AnyAgentTool } from '../../types.js';
import { toolCatalog } from '../../catalog.js';
import { collectOracleHtmlLines, isPositiveInt, withOracleToolConnection } from './crud-tool-helpers.js';

interface AwrReportArgs {
  instance_id: number;
  begin_snap_id: number;
  end_snap_id: number;
}

export const oracleAwrReportTool: AnyAgentTool = {
  name: 'slide_oracle_awr_report',
  description: '获取 Oracle AWR (Automatic Workload Repository) 自动工作负载报告，需要 Oracle Enterprise Edition + Diagnostics Pack 许可证。可以通过 DBA_HIST_SNAPSHOT 查询快照 ID',
  parameters: {
    type: 'object',
    properties: {
      instance_id: { type: 'number', description: 'Oracle 数据库实例 ID' },
      begin_snap_id: { type: 'number', description: '开始快照 ID (从 DBA_HIST_SNAPSHOT 获取)' },
      end_snap_id: { type: 'number', description: '结束快照 ID (从 DBA_HIST_SNAPSHOT 获取)' },
    },
    required: ['instance_id', 'begin_snap_id', 'end_snap_id'],
  },
  group: 'db_ops',
  handler: async (args) => {
    const typedArgs = args as unknown as AwrReportArgs;

    if (!isPositiveInt(typedArgs.instance_id)) {
      return { success: false, error: '请提供实例 ID (instance_id)', errorCode: 'MISSING_ARGUMENTS' };
    }
    if (!isPositiveInt(typedArgs.begin_snap_id) || !isPositiveInt(typedArgs.end_snap_id)) {
      return { success: false, error: '请提供开始和结束快照 ID (begin_snap_id, end_snap_id)', errorCode: 'MISSING_ARGUMENTS' };
    }
    if (typedArgs.end_snap_id <= typedArgs.begin_snap_id) {
      return { success: false, status: 'error', error: 'end_snap_id 必须大于 begin_snap_id', errorCode: 'INVALID_ARGUMENTS' };
    }

    try {
      return await withOracleToolConnection(typedArgs.instance_id, async (oracleConnection) => {
        const dbidResult = await oracleConnection.execute('SELECT dbid FROM V$DATABASE');
        const dbid = (dbidResult.rows[0]?.[0] as number) || 0;
        const result = await oracleConnection.execute(
          `SELECT * FROM TABLE(DBMS_WORKLOAD_REPOSITORY.AWR_REPORT_HTML(
            l_dbid => :dbid, l_inst_num => 1, l_bid => :begin, l_eid => :end
          ))`,
          { dbid, begin: typedArgs.begin_snap_id, end: typedArgs.end_snap_id },
        );

        const lines = collectOracleHtmlLines(result.rows);
        if (lines.length === 0) {
          return {
            success: true,
            status: 'warning',
            data: { html: '' },
            summary: 'AWR 报告生成完成，但内容为空（指定快照范围内可能没有数据）',
            next_actions: ['确认快照范围有效且实例已生成 AWR 数据'],
          };
        }
        const htmlContent = lines.join('\n');
        return {
          success: true,
          status: 'success',
          data: {
            html: htmlContent,
            format: 'html',
            instance_id: typedArgs.instance_id,
            begin_snap_id: typedArgs.begin_snap_id,
            end_snap_id: typedArgs.end_snap_id,
          },
          summary: `✅ AWR 报告生成完成（快照 ${typedArgs.begin_snap_id} ~ ${typedArgs.end_snap_id}）`,
          details: { format: 'Oracle 原生 HTML (D-11)', size_bytes: htmlContent.length },
        };
      });
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      if (errMsg.includes('ORA-00942') || errMsg.includes('ORA-01031') || errMsg.includes('insufficient privileges')) {
        return {
          success: false,
          status: 'error',
          error: 'AWR 报告需要 Oracle Enterprise Edition + Diagnostics Pack 许可证。请确认目标实例已安装 Diagnostics Pack，且当前用户有访问 DBMS_WORKLOAD_REPOSITORY 的权限。',
          errorCode: 'DIAGNOSTICS_PACK_REQUIRED',
        };
      }
      return { success: false, status: 'error', error: `获取 AWR 报告失败：${errMsg}`, errorCode: 'AWR_REPORT_FAILED' };
    }
  },
};

toolCatalog.register(oracleAwrReportTool);
