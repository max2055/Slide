import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const databaseService = vi.hoisted(() => ({ getConnection: vi.fn() }));
vi.mock('../../../database-service.js', () => ({ databaseService }));
import { oracleAshReportTool as tool } from './oracle_ash_report.js';

const args = { instance_id: 534, start_time: '2026-05-19 10:00:00', end_time: '2026-05-19T11:00:00' };
const identity = [123456, 'ORCL', 2, 'orcl2', 'ORCLPDB1', '+08:00', '+00:00', '+08:00'];
const execute = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  databaseService.getConnection.mockReturnValue({ connected: true, db_type: 'oracle', oracleConnection: { execute } });
  execute.mockResolvedValueOnce({ rows: [identity] }).mockResolvedValue({ rows: [['<html>'], ['original report'], ['</html>']] });
});

describe('MAX-534 / #391 connected Oracle instance identity', () => {
  it('binds connected instance identity, handles empty/concurrent/replaced connections, and rejects malformed identity/overrides/guards', async () => {
    const res = await tool.handler(args);
    expect(res).toMatchObject({ success: true, data: { dbid: 123456, database_name: 'ORCL', instance_number: 2, instance_name: 'orcl2', service_name: 'ORCLPDB1', instance_id: 534, target_strategy: 'connected_instance', html: '<html>\noriginal report\n</html>' } });
    expect(res.summary).toContain('ORCL/orcl2');
    expect(execute.mock.calls[0][0]).toContain('V$INSTANCE');
    const [sql, binds] = execute.mock.calls[1];
    expect(sql).toContain('l_inst_num => :b_instance_number');
    expect(sql).toContain('l_btime => TO_DATE'); expect(sql).toContain('l_etime => TO_DATE'); expect(sql).not.toContain('l_bnstime');
    expect(binds).toEqual({ b_dbid: 123456, b_instance_number: 2, b_start_time: '2026-05-19 10:00:00', b_end_time: '2026-05-19 11:00:00' });

    for (const row of [[], [0, 'ORCL', 2, 'orcl2'], [123, 'ORCL', 0, 'orcl'], [123, 'ORCL', 1.5, 'orcl'], [123, '', 1, 'orcl'], [123, 'ORCL', 1, '']]) {
      execute.mockReset().mockResolvedValue({ rows: [row] });
      expect(await tool.handler(args)).toMatchObject({ success: false, errorCode: 'ASH_IDENTITY_UNAVAILABLE' });
      expect(execute).toHaveBeenCalledTimes(1);
    }

    execute.mockReset().mockResolvedValueOnce({ rows: [identity] }).mockResolvedValueOnce({ rows: [[null], ['']] });
    expect(await tool.handler(args)).toMatchObject({ success: true, status: 'warning', data: { html: '', instance_number: 2, dbid: 123456, time_semantics: 'database_wall_clock' } });

    const otherExec = vi.fn().mockResolvedValueOnce({ rows: [[999, 'OTHERDB', 3, 'other3', 'OTHERPDB', '+00:00', '+00:00', '+00:00']] }).mockResolvedValueOnce({ rows: [['other report']] });
    execute.mockReset().mockResolvedValueOnce({ rows: [identity] }).mockResolvedValueOnce({ rows: [['<html>'], ['original report'], ['</html>']] });
    databaseService.getConnection.mockImplementation(id => ({ connected: true, db_type: 'oracle', oracleConnection: { execute: id === 534 ? execute : otherExec } }));
    const [first, second] = await Promise.all([tool.handler(args), tool.handler({ ...args, instance_id: 535 })]);
    expect([first, second, otherExec.mock.calls[1][1]]).toEqual([
      expect.objectContaining({ success: true, data: expect.objectContaining({ instance_id: 534, instance_number: 2, dbid: 123456 }) }),
      expect.objectContaining({ success: true, data: expect.objectContaining({ instance_id: 535, instance_number: 3, dbid: 999, html: 'other report' }) }),
      expect.objectContaining({ b_dbid: 999, b_instance_number: 3 }),
    ]);

    const replacement = { execute: vi.fn() };
    const conn = { connected: true, db_type: 'oracle', oracleConnection: { execute } };
    databaseService.getConnection.mockReturnValue(conn);
    execute.mockReset().mockImplementationOnce(async () => { conn.oracleConnection = replacement; return { rows: [identity] }; }).mockResolvedValueOnce({ rows: [['same connection']] });
    expect(await tool.handler(args)).toMatchObject({ success: true, data: { instance_number: 2, html: 'same connection' } });
    expect(replacement.execute).not.toHaveBeenCalled();

    databaseService.getConnection.mockClear();
    for (const key of ['instance_number', 'dbid', 'target_instance', 'Instance_Number']) {
      expect(await tool.handler({ ...args, [key]: 1 })).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    }
    expect(databaseService.getConnection).not.toHaveBeenCalled();

    for (const badConn of [undefined, { connected: false }, { connected: true, db_type: 'mysql' }]) {
      execute.mockReset(); databaseService.getConnection.mockReturnValue(badConn);
      expect(await tool.handler(args)).toMatchObject({ success: false, errorCode: badConn?.connected ? 'WRONG_DB_TYPE' : 'NOT_CONNECTED' });
      expect(execute).not.toHaveBeenCalled();
    }
  });
});

describe('MAX-535 / #392 wall-clock contract & MAX-548 / #612 diagnostics', () => {
  const origTz = process.env.TZ;
  afterEach(() => { if (origTz === undefined) delete process.env.TZ; else process.env.TZ = origTz; });

  it('enforces wall-clock, sub-second, offset/Z conversion, mixed ranges, DST fold, and validation guards', async () => {
    for (const tz of ['UTC', 'Asia/Shanghai']) {
      process.env.TZ = tz;
      execute.mockReset().mockResolvedValueOnce({ rows: [identity] }).mockResolvedValueOnce({ rows: [['r']] });
      expect(await tool.handler(args)).toMatchObject({ success: true, data: { start_time: '2026-05-19 10:00:00', end_time: '2026-05-19 11:00:00', time_semantics: 'database_wall_clock', session_timezone: '+08:00', database_timezone: '+00:00', database_host_current_offset: '+08:00' } });
      expect(execute.mock.calls[1][1].b_start_time).toBe('2026-05-19 10:00:00');

      execute.mockReset().mockResolvedValueOnce({ rows: [identity] }).mockResolvedValueOnce({ rows: [['r']] });
      expect(await tool.handler({ ...args, start_time: '2026-05-19T10:00:00.123456789', end_time: '2026-05-19 10:00:00.123456790' }))
        .toMatchObject({ success: true, data: { requested_start_time: '2026-05-19T10:00:00.123456789', converted_start_time: '2026-05-19 10:00:00.123456789', start_time: '2026-05-19 10:00:00', end_time: '2026-05-19 10:00:01', precision_policy: 'outward_to_seconds' } });
      expect(execute.mock.calls[1][1]).toMatchObject({ b_start_time: '2026-05-19 10:00:00', b_end_time: '2026-05-19 10:00:01' });

      for (const st of ['2026-05-19T02:00:00.123Z', '2026-05-19T10:00:00.123+08:00', '2026-05-18T20:00:00.123-0600']) {
        execute.mockReset().mockResolvedValueOnce({ rows: [identity] }).mockResolvedValueOnce({ rows: [['2026-05-19 10:00:00.123000000', '2026-05-19 11:00:00.456000000']] }).mockResolvedValueOnce({ rows: [['native']] });
        expect(await tool.handler({ ...args, start_time: st, end_time: '2026-05-19T03:00:00.456Z' })).toMatchObject({ success: true, data: { start_input_semantics: 'absolute', conversion_time_zone: '+08:00', start_time: '2026-05-19 10:00:00', end_time: '2026-05-19 11:00:01' } });
        expect(execute.mock.calls[1][0]).toContain('AT TIME ZONE (:b_timezone)');
        expect(execute.mock.calls[1][1]).toEqual({ b_start: '2026-05-19 02:00:00.123000000 +00:00', b_end: '2026-05-19 03:00:00.456000000 +00:00', b_timezone: '+08:00' });
      }
    }

    databaseService.getConnection.mockClear();
    for (const start_time of ['2026-05-19T10:00:00+15:00', '2026-05-19T10:00:00+08:60', '2026-05-19T10:00:00.1234567890Z', '2026-02-29 10:00:00', '2026-04-31 10:00:00', '2026-05-19 24:00:00', '2026-05-19 10:60:00', '2026-05-19 10:00:60', '0000-01-01 00:00:00', '', null, 1779184800000, "2026-05-19 10:00:00' OR 1=1"]) {
      expect(await tool.handler({ ...args, start_time })).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    }
    for (const [start_time, end_time, errorCode] of [
      ['2026-05-19 10:00:00', '2026-05-19 10:00:00', 'INVALID_ARGUMENTS'], ['2026-05-19 10:00:00', '2026-05-19 09:00:00', 'INVALID_ARGUMENTS'],
      ['2026-05-19 10:00:00', '2026-05-26 10:00:01', 'TIME_RANGE_TOO_LARGE'], ['2026-05-19T10:00:00+08:00', '2026-05-19T01:00:00Z', 'INVALID_ARGUMENTS'],
      ['2026-05-19T10:00:00+08:00', '2026-05-26T02:00:00.000000001Z', 'TIME_RANGE_TOO_LARGE'],
    ]) expect(await tool.handler({ ...args, start_time, end_time })).toMatchObject({ success: false, errorCode });
    expect(await tool.handler({ ...args, database_time_zone: "UTC') OR 1=1 --" })).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(databaseService.getConnection).not.toHaveBeenCalled();

    for (const [start_time, end_time] of [['2024-02-29 10:00:00', '2024-03-07 10:00:00'], ['2026-03-08 01:00:00', '2026-03-15 01:00:00']]) {
      execute.mockReset().mockResolvedValueOnce({ rows: [identity] }).mockResolvedValueOnce({ rows: [['r']] });
      expect(await tool.handler({ ...args, start_time, end_time })).toMatchObject({ success: true });
    }

    execute.mockReset().mockResolvedValueOnce({ rows: [identity] }).mockResolvedValueOnce({ rows: [['2026-07-19 11:00:00.000000000', '2026-07-19 12:00:00.000000000']] }).mockResolvedValueOnce({ rows: [['report']] });
    expect(await tool.handler({ ...args, start_time: '2026-07-19T10:00:00Z', end_time: '2026-07-19 12:00:00', database_time_zone: 'Europe/London' }))
      .toMatchObject({ success: true, data: { conversion_time_zone_source: 'caller_database_time_zone', end_input_semantics: 'database_wall_clock', start_time: '2026-07-19 11:00:00' } });
    expect(execute.mock.calls[1][1]).toMatchObject({ b_timezone: 'Europe/London', b_end: '2026-07-19 12:00:00.000000000' });
    expect(execute.mock.calls[1][0]).not.toContain('Europe/London');

    for (const [rows, callArgs, errorCode, calls] of [
      [[[identity], [['2026-05-19 12:00:00.000000000', '2026-05-19 11:00:00.000000000']]], { ...args, start_time: '2026-05-19T04:00:00Z' }, 'INVALID_ARGUMENTS', 2],
      [[[[...identity.slice(0, 7), null]]], { ...args, start_time: '2026-05-19T02:00:00Z' }, 'ASH_TIME_ZONE_UNAVAILABLE', 1],
      [[[identity], []], { ...args, start_time: '2026-05-19T02:00:00Z' }, 'ASH_TIME_CONVERSION_FAILED', 2],
      [[[identity], [['2026-11-01 01:45:00.000000000', '2026-11-01 01:15:00.000000000']]], { ...args, start_time: '2026-11-01T05:45:00Z', end_time: '2026-11-01T06:15:00Z', database_time_zone: 'America/New_York' }, 'INVALID_ARGUMENTS', 2],
    ] as const) {
      execute.mockReset(); for (const r of rows) execute.mockResolvedValueOnce({ rows: r });
      expect(await tool.handler(callArgs)).toMatchObject({ success: false, errorCode });
      expect(execute).toHaveBeenCalledTimes(calls);
    }
    execute.mockReset().mockResolvedValueOnce({ rows: [identity] }).mockRejectedValueOnce(new Error('ORA-01882: timezone region not found'));
    expect(await tool.handler({ ...args, start_time: '2026-05-19T02:00:00Z', database_time_zone: 'Invalid/Zone' })).toMatchObject({ success: false, errorCode: 'ORA-01882' });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('preserves Oracle diagnostics without inferring licenses and recovers on explicit retry', async () => {
    for (const [msg, errorCode] of [
      ['ORA-00942: table or view does not exist', 'ORA-00942'], ['ORA-01031: insufficient privileges', 'ORA-01031'],
      ['ORA-06550: line 1\nPLS-00201: identifier DBMS_WORKLOAD_REPOSITORY must be declared', 'ORA-06550'],
      ['ORA-06553: PLS-306: wrong number or types of arguments in call to ASH_REPORT_HTML', 'ORA-06553'],
      ['NJS-098: invalid bind', 'NJS-098'], ['insufficient privileges for DBMS_WORKLOAD_REPOSITORY', 'ASH_REPORT_FAILED'],
      ['DBMS_WORKLOAD_REPOSITORY: unknown failure', 'ASH_REPORT_FAILED'],
    ]) {
      execute.mockReset().mockRejectedValueOnce(new Error(msg));
      expect(await tool.handler(args)).toMatchObject({ success: false, errorCode, error: `获取 ASH 报告失败：${msg}` });
    }
    execute.mockReset().mockResolvedValueOnce({ rows: [identity] }).mockRejectedValueOnce(new Error('ORA-01031: insufficient privileges'));
    expect(await tool.handler(args)).toMatchObject({ success: false, errorCode: 'ORA-01031' });
    expect(execute).toHaveBeenCalledTimes(2);
    execute.mockResolvedValueOnce({ rows: [identity] }).mockResolvedValueOnce({ rows: [['recovered']] });
    expect(await tool.handler(args)).toMatchObject({ success: true, data: { html: 'recovered' } });
  });
});
