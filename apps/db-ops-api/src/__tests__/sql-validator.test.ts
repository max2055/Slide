import { describe, it, expect } from 'vitest';
import { classifySql, extractSqlReferencedDatabases, validateSqlIsSelectOnly } from '../sql-validator';

describe('validateSqlIsSelectOnly', () => {
  it.each([
    ['simple SELECT', 'SELECT 1'],
    ['SELECT with FROM clause', 'SELECT * FROM users'],
    ['SELECT with complex WHERE', "SELECT id, name FROM users WHERE status = 'active' ORDER BY name LIMIT 10"],
  ])('allows %s', (_label, sql) => {
    const result = validateSqlIsSelectOnly(sql);
    expect(result.valid).toBe(true); expect(result.error).toBeUndefined();
  });

  it.each([
    ['DROP TABLE', 'DROP TABLE users'], ['INSERT', 'INSERT INTO t VALUES(1)'], ['DELETE', 'DELETE FROM t'],
    ['ALTER TABLE', 'ALTER TABLE t DROP COLUMN c'], ['invalid SQL syntax', 'invalid sql !!!'],
    ['UPDATE', "UPDATE users SET name = 'x'"], ['TRUNCATE', 'TRUNCATE TABLE users'], ['CREATE TABLE', 'CREATE TABLE t (id INT)'],
  ])('rejects %s', (_label, sql) => {
    const result = validateSqlIsSelectOnly(sql);
    expect(result.valid).toBe(false); expect(result.error).toBeDefined();
  });

  it('treats PostgreSQL 2-part schema.table as local and extracts only 3-part db.schema.table (S3-PG-01)', () => {
    expect(extractSqlReferencedDatabases("UPDATE public.tickets SET note = 'ok' WHERE id = 1", 'postgresql')).toEqual([]);
    expect(extractSqlReferencedDatabases('UPDATE "app_schema".tickets SET note = \'ok\' WHERE id = 1', 'postgresql')).toEqual([]);
    expect(extractSqlReferencedDatabases("INSERT INTO app_schema.tickets (id, note) VALUES (1, 'ok')", 'postgresql')).toEqual([]);
    expect(extractSqlReferencedDatabases("UPDATE other_db.public.tickets SET note = 'x' WHERE id = 1", 'postgresql')).toEqual(['other_db']);
    expect(extractSqlReferencedDatabases('UPDATE "other_db"."public"."tickets" SET note = \'x\' WHERE id = 1', 'postgresql')).toEqual(['other_db']);
    expect(extractSqlReferencedDatabases("UPDATE other_db.tickets SET note = 'x' WHERE id = 1", 'mysql')).toEqual(['other_db']);
  });

  it('classifies Oracle NUMBER/VARCHAR2/CLOB single-statement DDL without weakening read/multi guards (S3-ORA-04)', () => {
    expect(classifySql('CREATE TABLE t_ora (ID NUMBER PRIMARY KEY, NAME VARCHAR2(64), BODY CLOB)', 'oracle')).toMatchObject({ commandType: 'ddl' });
    expect(classifySql('CREATE TABLE t1 (ID NUMBER); DROP TABLE t2', 'oracle')).toMatchObject({ reasonCode: 'MULTI_STATEMENT' });
  });
});
