/** Oracle ASH (Active Session History) 报告工具 */
import type { AnyAgentTool } from '../../types.js';
import { toolCatalog } from '../../catalog.js';
import { collectOracleHtmlLines, isPositiveInt, toolError, withOracleToolConnection } from './crud-tool-helpers.js';

interface AshReportArgs { instance_id: number; start_time: string; end_time: string; database_time_zone?: string; }

export const oracleAshReportTool: AnyAgentTool = {
  name: 'slide_oracle_ash_report',
  description: '获取当前连接实例的 Oracle ASH 活跃会话历史报告，需要 Oracle Enterprise Edition + Diagnostics Pack 许可证。无偏移时间为数据库墙钟；Z/偏移输入为绝对时刻，转换至数据库主机时区。支持小数秒，报告范围向外取整到秒；不支持选择其他 RAC 实例。',
  parameters: {
    type: 'object',
    properties: {
      instance_id: { type: 'number', description: 'Oracle 数据库实例 ID' },
      start_time: { type: 'string', description: '开始时间，例如 2026-05-19 10:00:00、2026-05-19T02:00:00.123Z 或 2026-05-19T10:00:00+08:00；无偏移为数据库墙钟，带偏移为绝对时刻' },
      end_time: { type: 'string', description: '结束时间，格式和语义同 start_time，支持小数秒' },
      database_time_zone: { type: 'string', description: '数据库主机实际时区（如 Asia/Shanghai、Europe/London、+08:00），用于绝对时间转换及历史夏令时规则。省略时使用 SYSTIMESTAMP 当前主机偏移；该默认不代表历史夏令时规则，不使用 SESSIONTIMEZONE 或 DBTIMEZONE 猜测主机时区。' },
    },
    required: ['instance_id', 'start_time', 'end_time'],
  },
  group: 'db_ops',
  handler: async (args) => {
    const a = args as unknown as AshReportArgs;
    if (!isPositiveInt(a.instance_id)) return { success: false, error: '请提供实例 ID (instance_id)', errorCode: 'MISSING_ARGUMENTS' };
    if (Object.keys(args).some((k) => !['instance_id', 'start_time', 'end_time', 'database_time_zone'].includes(k))
      || (a.database_time_zone !== undefined && (typeof a.database_time_zone !== 'string' || !/^(?:[A-Za-z][A-Za-z0-9_+/-]{0,63}|[+-]\d{2}:\d{2})$/.test(a.database_time_zone)))) {
      return toolError('参数或 database_time_zone 无效，仅支持当前连接实例', 'INVALID_ARGUMENTS');
    }
    const start = normalizeOracleTimestamp(a.start_time), end = normalizeOracleTimestamp(a.end_time);
    if (!start || !end) return toolError('start_time/end_time 必须是有效 ISO 日期时间，支持 Z、时区偏移和最多 9 位小数秒', 'INVALID_ARGUMENTS');
    if (start.absolute === end.absolute) { const err = validateRange(start.order, end.order); if (err) return err; }

    try {
      return await withOracleToolConnection(a.instance_id, async (conn) => {
        const idRes = await conn.execute(`SELECT d.dbid, d.name, i.instance_number, i.instance_name, SYS_CONTEXT('USERENV', 'SERVICE_NAME'), SESSIONTIMEZONE, DBTIMEZONE, TO_CHAR(SYSTIMESTAMP, 'TZH:TZM') FROM V$DATABASE d CROSS JOIN V$INSTANCE i`);
        const [dbid, databaseName, instanceNumber, instanceName, serviceName, sessionTimezone, databaseTimezone, databaseHostOffset] = Array.isArray(idRes.rows?.[0]) ? idRes.rows[0] : [];
        if (!isPositiveInt(dbid) || !isPositiveInt(instanceNumber) || typeof databaseName !== 'string' || !databaseName || typeof instanceName !== 'string' || !instanceName) {
          return toolError('无法确认当前连接的 Oracle 数据库与实例身份', 'ASH_IDENTITY_UNAVAILABLE');
        }
        const hasAbsolute = start.absolute || end.absolute, timezone = a.database_time_zone ?? databaseHostOffset;
        let wallStart = start, wallEnd = end;
        if (hasAbsolute) {
          if (typeof timezone !== 'string' || !timezone) return toolError('无法确定数据库主机时区，请提供 database_time_zone', 'ASH_TIME_ZONE_UNAVAILABLE');
          const expr = (abs: boolean, bind: string) => abs ? `TO_CHAR(TO_TIMESTAMP_TZ(:${bind}, 'YYYY-MM-DD HH24:MI:SS.FF9 TZH:TZM') AT TIME ZONE (:b_timezone), 'YYYY-MM-DD HH24:MI:SS.FF9')` : `:${bind}`;
          const conv = await conn.execute(`SELECT ${expr(start.absolute, 'b_start')} AS start_wall, ${expr(end.absolute, 'b_end')} AS end_wall FROM dual`, { b_start: start.value, b_end: end.value, b_timezone: timezone });
          const row = conv.rows?.[0];
          const cs = normalizeOracleTimestamp(Array.isArray(row) ? row[0] : undefined), ce = normalizeOracleTimestamp(Array.isArray(row) ? row[1] : undefined);
          if (!cs || !ce || cs.absolute || ce.absolute) return toolError('数据库时间转换未返回有效墙钟范围', 'ASH_TIME_CONVERSION_FAILED');
          wallStart = cs; wallEnd = ce;
        }
        if (start.absolute !== end.absolute) { const err = validateRange(wallStart.order, wallEnd.order); if (err) return err; }
        if (wallEnd.order <= wallStart.order) return toolError('转换后的数据库墙钟范围不递增；Oracle ASH DATE 接口不能区分夏令时回拨重叠时刻', 'INVALID_ARGUMENTS');

        const effectiveStart = formatWholeSecond(wallStart.order, false), effectiveEnd = formatWholeSecond(wallEnd.order, true);
        const metadata = {
          format: 'html', instance_id: a.instance_id, dbid, database_name: databaseName, instance_number: instanceNumber, instance_name: instanceName, service_name: serviceName,
          target_strategy: 'connected_instance', time_semantics: 'database_wall_clock', session_timezone: sessionTimezone, database_timezone: databaseTimezone,
          database_host_current_offset: databaseHostOffset, conversion_time_zone: hasAbsolute ? timezone : null,
          conversion_time_zone_source: hasAbsolute ? (a.database_time_zone ? 'caller_database_time_zone' : 'database_host_current_offset') : null,
          start_input_semantics: start.absolute ? 'absolute' : 'database_wall_clock', end_input_semantics: end.absolute ? 'absolute' : 'database_wall_clock',
          requested_start_time: a.start_time, requested_end_time: a.end_time, converted_start_time: wallStart.value, converted_end_time: wallEnd.value,
          precision_policy: 'outward_to_seconds', start_time: effectiveStart, end_time: effectiveEnd,
          time_zone_note: hasAbsolute && !a.database_time_zone ? '绝对时刻按数据库主机当前偏移转换；历史范围涉及夏令时或主机时区变更时，请提供实际 database_time_zone 区域名' : null,
        };
        const res = await conn.execute(
          `SELECT * FROM TABLE(DBMS_WORKLOAD_REPOSITORY.ASH_REPORT_HTML(l_dbid => :b_dbid, l_inst_num => :b_instance_number, l_btime => TO_DATE(:b_start_time, 'FXYYYY-MM-DD HH24:MI:SS'), l_etime => TO_DATE(:b_end_time, 'FXYYYY-MM-DD HH24:MI:SS')))`,
          { b_dbid: dbid, b_instance_number: instanceNumber, b_start_time: effectiveStart, b_end_time: effectiveEnd },
        );
        const lines = collectOracleHtmlLines(res.rows);
        if (!lines.length) return { success: true, status: 'warning', data: { ...metadata, html: '' }, summary: 'ASH 报告生成完成，但内容为空（指定时间范围内可能没有活跃会话数据）', next_actions: ['确认时间范围内存在 ASH 数据，或检查实例采集状态'] };
        const html = lines.join('\n');
        return { success: true, status: 'success', data: { ...metadata, html }, summary: `✅ ASH 报告生成完成（${databaseName}/${instanceName}，实例号 ${instanceNumber}；数据库墙钟 ${effectiveStart} ~ ${effectiveEnd}）`, details: { format: 'Oracle 原生 HTML (D-11)', size_bytes: html.length } };
      });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return toolError(`获取 ASH 报告失败：${msg}`, msg.match(/\b(?:ORA|PLS|NJS|DPI)-\d+\b/)?.[0] || 'ASH_REPORT_FAILED');
    }
  },
};

function normalizeOracleTimestamp(value: unknown): { value: string; order: bigint; absolute: boolean } | null {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(value.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map((p) => Number(p ?? 0));
  if (y < 1 || mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return null;
  const cal = new Date(0); cal.setUTCFullYear(y, mo - 1, d); cal.setUTCHours(h, mi, s, 0);
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() !== mo - 1 || cal.getUTCDate() !== d) return null;
  const frac = (m[7] ?? '').padEnd(9, '0'), zone = m[8];
  const off = zone?.toUpperCase() === 'Z' ? '+00:00' : zone?.replace(/^([+-]\d{2})(\d{2})$/, '$1:$2');
  const oh = Number(off?.slice(1, 3) ?? 0), om = Number(off?.slice(4, 6) ?? 0);
  if (oh > 14 || om > 59 || (oh === 14 && om !== 0)) return null;
  const offNs = BigInt((oh * 60 + om) * (off?.[0] === '-' ? -1 : 1)) * 60_000_000_000n;
  const ms = cal.getTime() - Number(offNs / 1_000_000n);
  return { value: `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')}.${frac}${off ? ' +00:00' : ''}`, order: BigInt(ms) * 1_000_000n + BigInt(frac), absolute: Boolean(off) };
}

function validateRange(start: bigint, end: bigint) {
  if (end <= start) return toolError('end_time 必须晚于 start_time', 'INVALID_ARGUMENTS');
  if (end - start > 604_800_000_000_000n) return toolError('ASH 时间范围不能超过 7 天', 'TIME_RANGE_TOO_LARGE');
  return null;
}

function formatWholeSecond(nanos: bigint, roundUp: boolean): string {
  const sec = 1_000_000_000n, floor = nanos / sec - (nanos < 0n && nanos % sec !== 0n ? 1n : 0n);
  return new Date(Number((floor + (roundUp && nanos % sec !== 0n ? 1n : 0n)) * 1000n)).toISOString().slice(0, 19).replace('T', ' ');
}

toolCatalog.register(oracleAshReportTool);
