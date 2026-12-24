/**
 * Dameng Agent Tools -- source structure tests
 *
 * Verifies:
 * - instance-database-service.ts: testConnection dameng branch uses dmdb dynamic import
 * - database-service.ts: getSchemaObjects dameng branch queries ALL_TAB_COLUMNS
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const DB_SERVICE_PATH = path.resolve(__dirname, '../database-service.ts');
const INSTANCE_DB_SERVICE_PATH = path.resolve(__dirname, '../instance-database-service.ts');

const dbServiceSource = fs.readFileSync(DB_SERVICE_PATH, 'utf-8');
const instanceDbServiceSource = fs.readFileSync(INSTANCE_DB_SERVICE_PATH, 'utf-8');

describe('instance-database-service.ts: testConnection dameng branch', () => {
  it('terConnection dameng 分支应动态导入 dmdb', () => {
    expect(instanceDbServiceSource).toContain("const dmdb = (await import('dmdb')).default");
  });

  it('testConnection dameng 分支使用 dmdb.getConnection()', () => {
    expect(instanceDbServiceSource).toMatch(/dmdb\.getConnection\(\{[\s\S]*?connectString:/);
  });

  it('testConnection dameng 分支使用 connectTimeout: 5000', () => {
    const damengBranch = instanceDbServiceSource.match(/if \(config\.db_type === 'dameng'\)[\s\S]*?\n      \}/);
    expect(damengBranch).not.toBeNull();
    expect(damengBranch![0]).toContain('connectTimeout: 5000');
  });
});

describe('database-service.ts: getSchemaObjects dameng branch', () => {
  it('getSchemaObjects dameng 分支使用 conn.dmConnection', () => {
    // Ensure the dameng branch exists in getSchemaObjects
    expect(dbServiceSource).toMatch(/getSchemaObjects[\s\S]*?conn\.db_type\s*===\s*'dameng'\s*&&\s*conn\.dmConnection/);
  });

  it('getSchemaObjects dameng 分支查询 ALL_TAB_COLUMNS', () => {
    expect(dbServiceSource).toMatch(/ALL_TAB_COLUMNS[\s\S]*?WHERE owner NOT IN \('SYS', 'SYSDBA', 'SYSAUDITOR'/);
  });

  it('getSchemaObjects dameng 分支使用 row[0]..row[4] 构建 schemaMap', () => {
    const methodSection = dbServiceSource.match(/getSchemaObjects[\s\S]*?\n  \}\n\n/s);
    const damengSection = methodSection![0].match(/conn\.db_type\s*===\s*'dameng'[\s\S]*?ALL_TAB_COLUMNS[\s\S]*?return buildSchemaTree\([\s\S]*?\);/);
    expect(damengSection).not.toBeNull();
    expect(damengSection![0]).toContain('row[0]');
    expect(damengSection![0]).toContain('row[4]');
    expect(dbServiceSource).toContain('return [...schemaMap]');
  });
});
