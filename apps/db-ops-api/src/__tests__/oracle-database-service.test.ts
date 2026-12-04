/**
 * Oracle Database Service -- source structure tests
 *
 * GAP-06: Verify checkOracleHealth() has try/catch DBA fallback
 * GAP-07: Verify addConnection uses createPool() with pool defaults, removeConnection closes pool
 *
 * These are source-level checks since we cannot run against a real Oracle database.
 */
import { describe, it, expect, vi } from 'vitest';
import { databaseService } from '../database-service.js';
import fs from 'fs';
import path from 'path';

const DB_SERVICE_PATH = path.resolve(__dirname, '../database-service.ts');
const source = fs.readFileSync(DB_SERVICE_PATH, 'utf-8');

describe('GAP-06 / WR-02: checkOracleHealth() try/catch DBA fallback', () => {
  it('checkOracleHealth 方法应包含 try/catch 包裹的 DBA 表空间查询（带 [OracleHealth] 标记）', () => {
    // Check that DBA_DATA_FILES appears in a try/catch with [OracleHealth] marker
    const oracleHealthTryCatch = source.match(/try\s*\{[\s\S]*?DBA_DATA_FILES[\s\S]*?\}\s*catch[\s\S]*?\[OracleHealth\][\s\S]*?tablespaceUsage\s*=\s*null/);
    expect(oracleHealthTryCatch).not.toBeNull();
  });

  it('checkOracleHealth 降级消息应包含 "DBA 视图权限不足"', () => {
    expect(source).toContain('[OracleHealth] DBA 视图权限不足');
  });

  it('checkOracleHealth 中 tablespaceUsage 在 try/catch 后应赋值为 null', () => {
    // In checkOracleHealth the tablespaceUsage starts as null, and catch also sets null
    const oracleHealthNullCount = (source.match(/tablespaceUsage\s*=\s*null/g) || []).length;
    expect(oracleHealthNullCount).toBeGreaterThanOrEqual(2);
  });
});

describe('GAP-07 / D-14: Oracle pool management', () => {
  it('addConnection Oracle 分支应使用 oracledb.createPool()', () => {
    expect(source).toContain('oracledb.createPool(');
  });

  it('createPool 应包含 poolMax 配置', () => {
    expect(source).toContain('poolMax:');
  });

  it('createPool 应包含 poolMin 配置', () => {
    expect(source).toContain('poolMin:');
  });

  it('createPool 应包含 poolTimeout 配置', () => {
    expect(source).toContain('poolTimeout:');
  });

  it('removeConnection 应先关闭 session 再关闭 pool', async () => {
    const service = new (databaseService.constructor as any)();
    const closed: string[] = [];
    const oracleConnection = { close: vi.fn(async () => { closed.push('session'); }) };
    const oraclePool = { close: vi.fn(async () => { closed.push('pool'); }) };
    service.connections.set(9, { id: 9, oracleConnection, oraclePool, connected: true });
    await service.removeConnection(9);
    expect(closed).toEqual(['session', 'pool']);
    expect(oraclePool.close).toHaveBeenCalledWith(0);
    expect(service.getConnection(9)).toBeNull();
  });
});

describe('Oracle 11g slow query compatibility', () => {
  const methodSource = source.match(
    /private async getOracleSlowQueries[\s\S]*?\n  \}\n\n  \/\*\*\n   \* 获取达梦数据库慢查询/
  )?.[0] || '';

  it('limits the ordered subquery with ROWNUM instead of FETCH FIRST', () => {
    expect(methodSource).toContain('ORDER BY elapsed_time DESC');
    expect(methodSource).toContain(') WHERE ROWNUM <= :limit');
    expect(methodSource).not.toContain('FETCH FIRST');
  });
});
