/**
 * MAX-376 dialect gate for custom collection.
 *
 * validateSqlIsSelectOnly callers at the time of this change:
 * - collectors/custom-sql.provider.ts passes the instance db_type
 * - sql-generator.ts and server.ts metric registry routes omit the dialect
 *   and therefore stay on the MySQL default
 * - sql-generator.test.ts and __tests__/sql-validator.test.ts call the default
 */
import { describe, expect, it } from 'vitest';
import { classifySql, extractSqlReferencedDatabases, hasUnsafeWriteFeatures, validateSqlIsSelectOnly } from './sql-validator.js';

const POSTGRES_READS = [
  "SELECT * FROM t WHERE name ILIKE 'a%'",
  "SELECT 'a'::text",
  'SELECT DISTINCT ON (id) id FROM t',
] as const;

describe('MAX-376 validateSqlIsSelectOnly dialect', () => {
  it.each(POSTGRES_READS)('accepts PostgreSQL read %s', (sql) => {
    expect(validateSqlIsSelectOnly(sql, 'postgresql')).toEqual({ valid: true });
    expect(classifySql(sql, 'postgresql')).toMatchObject({ commandType: 'read', reasonCode: 'READ_ONLY' });
  });

  it.each(POSTGRES_READS)('keeps the default and explicit MySQL gate closed for %s', (sql) => {
    expect(validateSqlIsSelectOnly(sql).valid).toBe(false);
    expect(validateSqlIsSelectOnly(sql, 'mysql').valid).toBe(false);
  });

  it('rejects an unknown dialect instead of parsing it as MySQL', () => {
    expect(validateSqlIsSelectOnly('SELECT 1', 'sqlserver')).toMatchObject({ valid: false });
    expect(validateSqlIsSelectOnly('SELECT 1', '')).toMatchObject({ valid: false });
    expect(validateSqlIsSelectOnly('SELECT 1', 'PostgreSQL')).toMatchObject({ valid: false });
    expect(validateSqlIsSelectOnly('SELECT 1').valid).toBe(true);
  });

  it.each([
    'WITH x AS (INSERT INTO t(id) VALUES (1) RETURNING id) SELECT id FROM x',
    'WITH x AS (UPDATE t SET id = id RETURNING id) SELECT id FROM x',
    'WITH x AS (SELECT 1 AS id), y AS (INSERT INTO t(id) VALUES (1) RETURNING id) SELECT id FROM y',
    'WITH x AS (DELETE FROM t RETURNING id) SELECT id FROM x',
    'SELECT 1; DROP TABLE t',
    'SELECT id FROM t FOR UPDATE',
    'SELECT id FROM t FOR SHARE',
    'SELECT id FROM t FOR NO KEY UPDATE',
    'SELECT id FROM t FOR KEY SHARE',
    'SELECT id FROM t FOR/**/UPDATE',
    'SELECT pg_sleep(1)',
    "SELECT pg_read_file('/etc/passwd')",
    "SELECT lo_export(1, '/tmp/x')",
    "SELECT set_config('a', 'b', false)",
    "SELECT nextval('s')",
    'COPY t TO STDOUT',
    'SELECT id INTO dest FROM t',
  ] as const)('rejects PostgreSQL collection bypass %s', (sql) => {
    expect(validateSqlIsSelectOnly(sql, 'postgresql').valid).toBe(false);
    expect(classifySql(sql, 'postgresql').commandType).not.toBe('read');
  });

  it('still allows a PostgreSQL read CTE and quoted lock text', () => {
    expect(validateSqlIsSelectOnly('WITH x AS (SELECT 1 AS id) SELECT id FROM x', 'postgresql').valid).toBe(true);
    expect(validateSqlIsSelectOnly("SELECT msg FROM t WHERE msg = 'for update'", 'postgresql').valid).toBe(true);
    expect(validateSqlIsSelectOnly('SELECT id FROM t /* FOR UPDATE */', 'postgresql').valid).toBe(true);
  });

  it.each([
    ['SELECT 1 /*! FOR UPDATE */', 'LOCKING_READ'],
    ['SELECT * FROM t LOCK IN SHARE MODE', 'LOCKING_READ'],
    ["SELECT 'a\\' , SLEEP(0) AS executed -- '", 'DANGEROUS_FUNCTION'],
    ['SELECT `SLEEP`(0)', 'DANGEROUS_FUNCTION'],
    ['SELECT SLEEP(1)', 'DANGEROUS_FUNCTION'],
    ['SELECT 1; SELECT 2', 'MULTI_STATEMENT'],
  ] as const)('keeps the MySQL read boundary for %s', (sql, reasonCode) => {
    expect(classifySql(sql)).toMatchObject({ commandType: 'unknown', reasonCode });
    expect(validateSqlIsSelectOnly(sql).valid).toBe(false);
  });

  it('still rejects a MySQL write', () => {
    expect(classifySql('INSERT INTO t VALUES (1)')).toMatchObject({ commandType: 'write', reasonCode: 'UNCLASSIFIED' });
    expect(validateSqlIsSelectOnly('INSERT INTO t VALUES (1)').valid).toBe(false);
  });

  it('keeps MySQL string literals and the safe function whitelist readable', () => {
    expect(validateSqlIsSelectOnly("SELECT msg FROM t WHERE msg = 'please for update now'").valid).toBe(true);
    expect(validateSqlIsSelectOnly('SELECT COUNT(*), LOWER(name) FROM t').valid).toBe(true);
    expect(classifySql('SELECT $$sleep(0)$$')).toMatchObject({ commandType: 'unknown', reasonCode: 'UNCLASSIFIED' });
  });

  it.each(['oracle', 'dameng'] as const)('uses the existing %s read capability without admitting PostgreSQL syntax', (dialect) => {
    expect(validateSqlIsSelectOnly('SELECT 1 FROM DUAL', dialect).valid).toBe(true);
    expect(validateSqlIsSelectOnly("SELECT * FROM t WHERE name ILIKE 'a%'", dialect).valid).toBe(false);
    expect(validateSqlIsSelectOnly("SELECT 'a'::text FROM DUAL", dialect).valid).toBe(false);
    expect(validateSqlIsSelectOnly('SELECT DISTINCT ON (id) id FROM t', dialect).valid).toBe(false);
    expect(validateSqlIsSelectOnly('UPDATE t SET id = 1', dialect).valid).toBe(false);
    expect(validateSqlIsSelectOnly('SELECT id FROM t FOR UPDATE', dialect).valid).toBe(false);
  });

  it.each(['mysql', 'postgresql', 'oracle', 'dameng'] as const)(
    'fails closed on bare-CR line comment smuggling in both directions (%s)',
    (dialect) => {
      const suffix = dialect === 'oracle' || dialect === 'dameng' ? ' FROM DUAL' : '';
      // Forward direction (Dameng / PG terminate `--` on bare CR)
      expect(classifySql(`SELECT 1 -- x\r INTO evil_tbl${suffix}`, dialect).commandType).not.toBe('read');
      expect(classifySql(`SELECT id FROM t -- x\r FOR UPDATE`, dialect).commandType).not.toBe('read');
      expect(classifySql(`SELECT 1${suffix} -- x\r ; DROP TABLE t`, dialect).commandType).not.toBe('read');
      // Reverse direction (Oracle / MySQL ignore bare CR inside `--`, exposing the next line)
      expect(classifySql(`SELECT 1${suffix} -- x\r /*\n ; DROP TABLE t; -- */`, dialect).commandType).not.toBe('read');
      expect(classifySql(`SELECT id FROM t -- x\r /*\n FOR UPDATE -- */`, dialect).commandType).not.toBe('read');
      // Normal CRLF (\r\n) line comments remain allowed
      expect(classifySql(`SELECT 1 -- safe crlf\r\n${suffix ? 'FROM DUAL' : ''}`, dialect)).toMatchObject({
        commandType: 'read',
        reasonCode: 'READ_ONLY',
      });
    },
  );

  it('still allows PostgreSQL read queries whose both bare-CR interpretations are safe SELECTs', () => {
    expect(classifySql('SELECT 1 -- note\r;', 'postgresql')).toMatchObject({ commandType: 'read', reasonCode: 'READ_ONLY' });
    expect(classifySql('SELECT 1 -- note\r, 2', 'postgresql')).toMatchObject({ commandType: 'read', reasonCode: 'READ_ONLY' });
  });

  it('extracts cross-database references across both bare-CR directions and lexer edge cases', () => {
    expect(extractSqlReferencedDatabases('SELECT * FROM app_a.t1 -- c\r JOIN secret_b.t2 ON t1.id = t2.id', 'dameng'))
      .toEqual(expect.arrayContaining(['app_a', 'secret_b']));
    // Reverse bare-CR smuggling on Oracle and MySQL (including # comments)
    expect(extractSqlReferencedDatabases('-- c\r /*\nUPDATE secret_b.t1 SET v = 1 WHERE id = 1 -- */', 'oracle'))
      .toContain('secret_b');
    expect(extractSqlReferencedDatabases('-- c\r /*\nDELETE FROM secret_b.users WHERE id = 1 -- */', 'oracle'))
      .toContain('secret_b');
    expect(extractSqlReferencedDatabases('-- c\r /*\nDROP TABLE secret_b.users -- */', 'mysql'))
      .toContain('secret_b');
    expect(extractSqlReferencedDatabases('# c\r /*\nUPDATE secret_b.t1 SET v = 1 WHERE id = 1 -- */', 'mysql'))
      .toContain('secret_b');
    expect(extractSqlReferencedDatabases('SELECT * FROM app_a.t1 -- c\r /*\nJOIN secret_b.t2 ON t1.id = t2.id FOR UPDATE -- */', 'oracle'))
      .toEqual(expect.arrayContaining(['app_a', 'secret_b']));
    expect(extractSqlReferencedDatabases('SELECT * FROM app_a.public.t1 -- c\r /*\nJOIN secret_b.public.t2 ON t1.id = t2.id -- */', 'postgresql'))
      .toEqual(expect.arrayContaining(['app_a', 'secret_b']));
    // PG E'...' escape string, PG $tag$ dollar-quoting, MySQL /*! */ executable comment,
    // MySQL `--` whitespace, and MySQL NO_BACKSLASH_ESCAPES cross-DB extraction
    expect(extractSqlReferencedDatabases("SELECT E'foo\\'', * FROM secret_b.public.t2", 'postgresql'))
      .toContain('secret_b');
    expect(extractSqlReferencedDatabases("UPDATE public.t1 SET note = $$ it's fine $$ WHERE id IN (SELECT id FROM secret_b.public.t2)", 'postgresql'))
      .toContain('secret_b');
    expect(extractSqlReferencedDatabases('UPDATE public.t1 SET note = $$ FROM fake_db.public.t2 $$ WHERE id = 1', 'postgresql'))
      .toEqual([]);
    expect(extractSqlReferencedDatabases('UPDATE app_a.t1 /*!50000 JOIN secret_b.t2 ON app_a.t1.id = secret_b.t2.id */ SET secret_b.t2.v = 1', 'mysql'))
      .toEqual(expect.arrayContaining(['app_a', 'secret_b']));
    expect(extractSqlReferencedDatabases('SELECT 1--1 FROM secret_b.t2', 'mysql'))
      .toContain('secret_b');
    expect(extractSqlReferencedDatabases(
      "INSERT INTO app_a.t1 (s) VALUES ('a\\') ON DUPLICATE KEY UPDATE id = (SELECT id FROM secret_b.t2 LIMIT 1) -- ')",
      'mysql',
    )).toEqual(expect.arrayContaining(['app_a', 'secret_b']));
  });

  it('fails closed on ambiguous bare-CR and backslash-escape write/DDL payloads in classifySql and hasUnsafeWriteFeatures', () => {
    const cases: Array<[string, 'mysql' | 'postgresql' | 'oracle' | 'dameng']> = [
      ['-- c\r /*\nDROP TABLE users -- */ INSERT INTO t (id) VALUES (1)', 'dameng'],
      ['-- c\r /*\nDROP TABLE users -- */ INSERT INTO t (id) VALUES (1)', 'postgresql'],
      ['-- c\r DROP TABLE users /*\nINSERT INTO t (id) VALUES (1) -- */', 'oracle'],
      ['-- c\r DROP TABLE users /*\nINSERT INTO t (id) VALUES (1) -- */', 'mysql'],
      ['INSERT INTO t (id) VALUES (1) -- c\r /*', 'mysql'],
      ['INSERT INTO t (id) VALUES (1) -- c\r /*', 'oracle'],
      ["INSERT INTO t (id) VALUES (1) -- c\r ON DUPLICATE KEY UPDATE role = 'admin'", 'mysql'],
      ['INSERT INTO t (id) VALUES (1) # c\r , (2), (3), (4)', 'mysql'],
      ["INSERT INTO t (id) VALUES (1) -- c\r , (sys_exec('id'))", 'mysql'],
      ["INSERT INTO t (id) VALUES (1) -- c\r /*\nON CONFLICT (id) DO UPDATE SET role = 'admin' -- */", 'postgresql'],
      ["UPDATE t SET name = 'x' WHERE id = 1 -- c\r OR 1=1", 'mysql'],
      ["UPDATE t SET name = 'x' WHERE id = 1 -- c\r OR 1=1", 'oracle'],
      ["UPDATE t SET name = 'x' WHERE id = 1 -- c\r /*\nOR 1=1 -- */", 'dameng'],
      ["UPDATE t SET name = 'x' WHERE id = 1 -- c\r /*\nOR 1=1 -- */", 'postgresql'],
      // Divergent backslash-escape interpretations on MySQL (NO_BACKSLASH_ESCAPES) and PG (standard_conforming_strings=off)
      ["INSERT INTO app_a.t1 (s) VALUES ('a\\') ON DUPLICATE KEY UPDATE id = (SELECT id FROM secret_b.t2 LIMIT 1) -- ')", 'mysql'],
      ["INSERT INTO t (s) VALUES ('a\\'') ON CONFLICT (id) DO UPDATE SET role = 1 -- ')", 'postgresql'],
    ];
    for (const [sql, dialect] of cases) {
      const cls = classifySql(sql, dialect);
      expect(cls.commandType, `${dialect}: ${sql}`).toBe('unknown');
      expect(cls.ast, `${dialect}: ${sql}`).toBeUndefined();
      expect(hasUnsafeWriteFeatures(null, sql, dialect), `${dialect}: ${sql}`).not.toBeNull();
    }
    // Benign trailing bare CR comment without divergence still classifies cleanly
    expect(classifySql('INSERT INTO t (id) VALUES (1) -- ok\r', 'mysql').commandType).toBe('write');
    expect(hasUnsafeWriteFeatures(null, 'INSERT INTO t (id) VALUES (1) -- ok\r', 'mysql')).toBeNull();
    // Comment-only input classifies as UNCLASSIFIED, not MULTI_STATEMENT
    expect(classifySql('-- just a comment', 'mysql')).toMatchObject({ commandType: 'unknown', reasonCode: 'UNCLASSIFIED' });
  });

  it.each(['oracle', 'dameng'] as const)(
    'rejects dollar-identifier and q-quote bypasses while preserving benign q-quotes (%s)',
    (dialect) => {
      expect(classifySql('SELECT col$a$, DBMS_LOCK.SLEEP(5) FROM DUAL -- $a$ FROM DUAL', dialect).commandType).not.toBe('read');
      expect(classifySql("SELECT q'[a' FROM DUAL -- ]' || UTL_HTTP.REQUEST('http://evil') FROM DUAL", dialect).commandType).not.toBe('read');
      expect(classifySql("SELECT q'[a' FROM t -- ]' FROM t FOR UPDATE", dialect).commandType).not.toBe('read');
      expect(classifySql("SELECT NQ'<a' FROM t -- >' FROM t FOR UPDATE", dialect).commandType).not.toBe('read');
      expect(classifySql("SELECT q'[it's ok]' FROM DUAL", dialect)).toMatchObject({ commandType: 'read', reasonCode: 'READ_ONLY' });
    },
  );
});
