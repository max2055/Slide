/** Oracle 表空间详情工具 */
import type { AnyAgentTool, ToolResult } from '../../types.js';
import { toolCatalog } from '../../catalog.js';
import { isPositiveInt, toolError, withOracleToolConnection } from './crud-tool-helpers.js';

const CONNECTION_ERROR_CODES = new Set([
  'ORA-01012', 'ORA-03113', 'ORA-03114', 'ORA-03135', 'ORA-12170', 'NJS-003', 'NJS-500', 'NJS-501',
  'NJS-510', 'NJS-511', 'NJS-518', 'DPI-1010', 'DPI-1080', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND',
]);

function tablespaceFailure(error: unknown, phase: string): ToolResult {
  const src = error && typeof error === 'object' ? error as { code?: unknown; errorNum?: unknown; message?: unknown } : {};
  const cand = typeof src.code === 'string' ? src.code
    : Number.isInteger(src.errorNum) && (src.errorNum as number) > 0 && (src.errorNum as number) <= 99999 ? `ORA-${String(src.errorNum).padStart(5, '0')}`
      : typeof src.message === 'string' ? src.message.match(/^(ORA-\d{5}|NJS-\d{3}|DPI-\d{4})\b/)?.[1] : undefined;
  const code = cand && /^(ORA-\d{5}|NJS-\d{3}|DPI-\d{4}|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND)$/.test(cand) ? cand : 'UNKNOWN';
  console.warn('[oracle_tablespace_detail] query failed', { phase, code });
  if (code === 'ORA-01031' || code === 'ORA-00942') return toolError('无法读取表空间数据字典，请由管理员核对当前用户对 DBA_TABLESPACES、DBA_DATA_FILES、DBA_FREE_SPACE、DBA_SEGMENTS 的 SELECT 权限。', 'DBA_PRIVILEGE_REQUIRED');
  if (CONNECTION_ERROR_CODES.has(code) || /^ORA-125\d{2}$/.test(code)) return toolError('表空间查询连接失败，请检查 Oracle 连接状态和网络。', 'TABLESPACE_CONNECTION_FAILED');
  if (code.startsWith('ORA-')) return toolError('Oracle 表空间查询失败，请联系管理员根据日志中的错误码排查。', 'TABLESPACE_QUERY_FAILED');
  return toolError('获取表空间详情失败，请根据服务端日志排查。', 'TABLESPACE_DETAIL_FAILED');
}

export const oracleTablespaceDetailTool: AnyAgentTool = {
  name: 'slide_oracle_tablespace_detail',
  description: '获取 Oracle 表空间使用详情，包括大小、使用率、自动扩展状态、Top 段信息；自动扩展 YES 表示任一数据文件可扩展，NO 表示全部不可扩展',
  parameters: {
    type: 'object',
    properties: {
      instance_id: { type: 'number', description: 'Oracle 数据库实例 ID' },
      tablespace_name: { type: 'string', description: '表空间名称（可选，不传则返回全部表空间）' },
    },
    required: ['instance_id'],
  },
  group: 'db_ops',
  handler: async (args) => {
    const a = args as unknown as { instance_id: number; tablespace_name?: string };
    if (!isPositiveInt(a.instance_id)) return { success: false, error: '请提供实例 ID (instance_id)', errorCode: 'MISSING_ARGUMENTS' };
    if (a.tablespace_name !== undefined && (typeof a.tablespace_name !== 'string' || !a.tablespace_name.trim())) return toolError('tablespace_name 不能为空', 'INVALID_ARGUMENTS');
    try {
      return await withOracleToolConnection(a.instance_id, async (conn) => {
        const tsName = a.tablespace_name;
        let tsRows: any[];
        try {
          tsRows = (await conn.execute(
            `SELECT t.tablespace_name as name, t.status, t.contents, t.extent_management, t.allocation_type,
              ROUND(NVL(d.total_bytes, 0) / 1024 / 1024 / 1024, 2) as total_gb,
              ROUND(NVL(d.used_bytes, 0) / 1024 / 1024 / 1024, 2) as used_gb,
              ROUND((NVL(d.used_bytes, 0) / NULLIF(NVL(d.total_bytes, 1), 0)) * 100, 2) as usage_percent,
              ROUND(NVL(d.max_bytes, 0) / 1024 / 1024 / 1024, 2) as max_gb, d.autoextensible, NVL(s.segment_count, 0) as segment_count
            FROM dba_tablespaces t
            LEFT JOIN (
              SELECT tablespace_name, CASE WHEN MAX(CASE WHEN autoextensible = 'YES' THEN 1 ELSE 0 END) = 1 THEN 'YES' ELSE 'NO' END as autoextensible,
                SUM(bytes) as total_bytes, SUM(CASE WHEN autoextensible = 'YES' THEN maxbytes ELSE bytes END) as max_bytes,
                SUM(CASE WHEN autoextensible = 'YES' THEN maxbytes ELSE bytes END) - SUM(bytes) as free_bytes,
                SUM(bytes) - NVL((SELECT SUM(bytes) FROM dba_free_space f WHERE f.tablespace_name = d.tablespace_name), 0) as used_bytes
              FROM dba_data_files d GROUP BY tablespace_name
            ) d ON t.tablespace_name = d.tablespace_name
            LEFT JOIN (SELECT tablespace_name, COUNT(*) as segment_count FROM dba_segments GROUP BY tablespace_name) s ON t.tablespace_name = s.tablespace_name
            WHERE t.contents != 'UNDO' ${tsName !== undefined ? 'AND t.tablespace_name = :ts_name' : ''}
            ORDER BY d.total_bytes DESC NULLS LAST`,
            tsName !== undefined ? { ts_name: tsName } : {},
          )).rows || [];
        } catch (error) { return tablespaceFailure(error, 'overview'); }

        let topSegments: any[] = [], topSegmentsError: ToolResult | undefined;
        try {
          const seg = await conn.execute(
            `SELECT * FROM (SELECT s.tablespace_name, s.segment_name, s.owner, s.segment_type, ROUND(s.bytes / 1024 / 1024, 2) as size_mb,
              RANK() OVER (PARTITION BY s.tablespace_name ORDER BY s.bytes DESC) as rnk FROM dba_segments s
              WHERE s.segment_type IN ('TABLE', 'INDEX', 'TABLE PARTITION', 'INDEX PARTITION') ${tsName ? 'AND s.tablespace_name = :ts_name2' : ''}
            ) WHERE rnk <= 10 ORDER BY tablespace_name, rnk`, tsName ? { ts_name2: tsName } : {},
          );
          topSegments = (seg.rows || []).map((r: any) => ({ tablespace: r[0], segment_name: r[1], owner: r[2], segment_type: r[3], size_mb: Number(r[4]) }));
        } catch (error) { topSegmentsError = tablespaceFailure(error, 'top_segments'); }

        const tablespaces = tsRows.map((r: any) => ({
          name: r[0], status: r[1], contents: r[2], extent_management: r[3], allocation_type: r[4],
          total_gb: Number(r[5] || 0), used_gb: Number(r[6] || 0), usage_percent: Number(r[7] || 0),
          max_gb: r[8] != null ? Number(r[8]) : null, autoextensible: r[9], segment_count: Number(r[10] || 0),
          free_gb: r[8] != null ? Math.round((Number(r[8]) - Number(r[6] || 0)) * 100) / 100 : null,
        }));
        const totalSize = tablespaces.reduce((s: number, ts: any) => s + ts.total_gb, 0);
        const totalUsed = tablespaces.reduce((s: number, ts: any) => s + ts.used_gb, 0);
        return {
          success: true, status: !tablespaces.length || topSegmentsError ? 'warning' : 'success',
          ...(topSegmentsError ? { details: { top_segments_error: topSegmentsError } } : {}),
          data: {
            tablespaces, top_segments: topSegments,
            summary: { total_tablespaces: tablespaces.length, total_size_gb: Math.round(totalSize * 100) / 100, total_used_gb: Math.round(totalUsed * 100) / 100, overall_usage_percent: totalSize > 0 ? Math.round((totalUsed / totalSize) * 10000) / 100 : 0 },
          },
          summary: `✅ 获取到 ${tablespaces.length} 个表空间信息，总大小 ${Math.round(totalSize * 100) / 100} GB，已用 ${Math.round(totalUsed * 100) / 100} GB`,
          next_actions: !tablespaces.length ? ['确认表空间名称和数据库用户权限'] : [],
        };
      });
    } catch (error) { return tablespaceFailure(error, 'handler'); }
  },
};

toolCatalog.register(oracleTablespaceDetailTool);
