import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerHttpSecurity } from './security/http-security.js';
import { dbConnection } from './db-connection.js';
import { reportConfigService, ReportConfigCreateOutcomeUnknownError } from './report-config-database-service.js';
import { InvalidReportCronError } from './report-cron.js';
import { getReportAccessScope } from './report-access.js';
import { assertReportTarget } from './report-target.js';

const serverSource = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
const value = { name: 'MAX-615', cron: '@daily', type: 'health', instance_id: 701 };

function compileRoute(startMarker: string, endMarker: string) {
  const start = serverSource.indexOf(startMarker), end = serverSource.indexOf(endMarker, start);
  expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
  return ts.transpileModule(serverSource.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

afterEach(() => vi.restoreAllMocks());

describe('MAX-615 / #361 confirmed creation receipt and reconciliation list', () => {
  it.each(['healthy', 'throws', 'empty'] as const)('does not depend on %s readback', async readback => {
    const execute = vi.fn(async (sql: string) => {
      if (sql.startsWith('INSERT')) return [{ insertId: 42, affectedRows: 1 }];
      if (readback === 'throws') throw Error('read unavailable');
      return [readback === 'empty' ? [] : [{ id: 42 }]];
    });
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    const read = vi.spyOn(reportConfigService, 'getConfigById');
    await expect(reportConfigService.createConfig(value)).resolves.toEqual({ id: 42 });
    expect(execute).toHaveBeenCalledOnce(); expect(read).not.toHaveBeenCalled();
  });

  it.each([
    { reject: true, receipt: null },
    { reject: false, receipt: { insertId: 0, affectedRows: 1 } },
    { reject: false, receipt: { insertId: 9, affectedRows: 0 } },
    { reject: false, receipt: { insertId: Number.MAX_SAFE_INTEGER + 1, affectedRows: 1 } },
  ])('throws unknown outcome without replay for %j', async ({ reject, receipt }) => {
    const execute = reject ? vi.fn().mockRejectedValue(Error('connection lost after send')) : vi.fn().mockResolvedValue([receipt]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    await expect(reportConfigService.createConfig(value)).rejects.toBeInstanceOf(ReportConfigCreateOutcomeUnknownError);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('rejects unavailable pool and failed SELECT while preserving empty list', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(dbConnection, 'getPool').mockReturnValueOnce(null);
    await expect(reportConfigService.getConfigs()).rejects.toThrow('REPORT_CONFIG_LIST_UNAVAILABLE');
    const execute = vi.fn().mockRejectedValueOnce(Error('SELECT unavailable')).mockResolvedValueOnce([[]]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    await expect(reportConfigService.getConfigs()).rejects.toThrow('REPORT_CONFIG_LIST_UNAVAILABLE');
    await expect(reportConfigService.getConfigs()).resolves.toEqual([]);
  });

  it('production POST and GET routes return exact receipts and public errors without SQL details', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = Fastify();
    await registerHttpSecurity(app, { NODE_ENV: 'test' });
    new Function('fastify', 'verifyToken', 'requirePermission', 'hasInstanceAccess', 'reportConfigService', 'notificationDatabaseService', 'InvalidReportCronError', 'ReportConfigCreateOutcomeUnknownError', 'assertReportTarget', 'canReadResource', 'serverDatabaseService',
      compileRoute("  fastify.post('/api/reports/configs'", '  // 更新报表配置'))(
      app, async () => {}, () => async () => {}, () => true, reportConfigService, {}, InvalidReportCronError, ReportConfigCreateOutcomeUnknownError, assertReportTarget, () => true, { getServerById: async () => ({ id: 1 }) });
    new Function('fastify', 'verifyToken', 'requirePermission', 'reportConfigService', 'getReportAccessScope', 'CronJob',
      compileRoute("  fastify.get('/api/reports/configs'", '  // 创建报表配置'))(
      app, async (req: any) => { req.user = { permissions: ['*'] }; }, () => async () => {}, reportConfigService, getReportAccessScope, undefined);
    const execute = vi.fn()
      .mockResolvedValueOnce([{ insertId: 42, affectedRows: 1 }]).mockRejectedValueOnce(Error('unknown write'))
      .mockRejectedValueOnce(Error('SELECT private schema')).mockResolvedValueOnce([[]]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    try {
      const created = await app.inject({ method: 'POST', url: '/api/reports/configs', payload: value });
      expect(created.statusCode).toBe(200); expect(created.json()).toEqual({ id: 42, message: '创建成功' });
      const uncertain = await app.inject({ method: 'POST', url: '/api/reports/configs', payload: value });
      expect(uncertain.statusCode).toBe(409);
      expect(uncertain.json()).toEqual({ code: 'REPORT_CONFIG_CREATE_OUTCOME_UNKNOWN', retryable: false, error: '创建结果未确认，请刷新配置列表核对，勿重复提交' });
      const failed = await app.inject({ method: 'GET', url: '/api/reports/configs' });
      expect(failed.statusCode).toBe(503); expect(failed.json()).toEqual({ error: 'REPORT_CONFIG_LIST_UNAVAILABLE' });
      const recovered = await app.inject({ method: 'GET', url: '/api/reports/configs' });
      expect(recovered.statusCode).toBe(200); expect(recovered.json()).toEqual([]);
      expect(execute).toHaveBeenCalledTimes(4);
    } finally { await app.close(); }
  });
});
