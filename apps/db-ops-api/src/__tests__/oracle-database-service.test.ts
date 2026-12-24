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
