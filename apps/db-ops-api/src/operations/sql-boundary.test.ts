import { describe, expect, it } from 'vitest';
import { classifySql } from '../sql-validator.js';

describe('SQL read-only boundary', () => {
  it('classifies dialects, safe functions, malformed/oversized SQL, and MySQL/non-MySQL bypass vectors', () => {
    for (const [dialect, sql, commandType, reasonCode] of [
      ['mysql', 'SELECT id FROM users', 'read', 'READ_ONLY'], ['postgresql', 'WITH x AS (SELECT 1) SELECT * FROM x', 'read', 'READ_ONLY'],
      ['oracle', 'SELECT 1 FROM DUAL', 'read', 'READ_ONLY'], ['dameng', 'SELECT 1 FROM DUAL', 'read', 'READ_ONLY'],
      ['oracle', 'UPDATE users SET username = username', 'write', 'UNCLASSIFIED'], ['dameng', 'DROP TABLE users', 'ddl', 'UNCLASSIFIED'],
      ['mysql', 'UPDATE users SET username = username', 'write', 'UNCLASSIFIED'], ['mysql', 'CREATE TABLE test (id INT)', 'ddl', 'UNCLASSIFIED'],
      ['mysql', 'BEGIN', 'transaction', 'UNCLASSIFIED'], ['mysql', 'SET @x = 1', 'session', 'UNCLASSIFIED'],
      ['mysql', 'SELECT 1; SELECT 2', 'unknown', 'MULTI_STATEMENT'], ['mysql', 'SELECT * FROM users FOR UPDATE', 'unknown', 'LOCKING_READ'],
      ['mysql', 'SELECT SLEEP(1)', 'unknown', 'DANGEROUS_FUNCTION'], ['postgresql', "SELECT nextval('audit_seq')", 'unknown', 'DANGEROUS_FUNCTION'],
      ['postgresql', "SELECT setval('audit_seq', 1)", 'unknown', 'DANGEROUS_FUNCTION'], ['postgresql', 'SELECT pg_terminate_backend(123)', 'unknown', 'DANGEROUS_FUNCTION'],
      ['postgresql', "SELECT dblink_connect('x', 'host=169.254.169.254')", 'unknown', 'DANGEROUS_FUNCTION'], ['postgresql', 'SELECT pg_advisory_lock(1)', 'unknown', 'DANGEROUS_FUNCTION'],
      ['postgresql', 'SELECT pg_sleep(1)', 'unknown', 'DANGEROUS_FUNCTION'], ['postgresql', 'SELECT unreviewed_extension_function(1)', 'unknown', 'DANGEROUS_FUNCTION'],
      ['mysql', 'SELECT COUNT(*), MAX(id), LOWER(name) FROM users', 'read', 'READ_ONLY'],
      ['postgresql', "SELECT COUNT(*), COALESCE(name, ''), CURRENT_DATE FROM users", 'read', 'READ_ONLY'],
      ['oracle', 'SELECT COUNT(*), UPPER(name), SYSDATE FROM users', 'read', 'READ_ONLY'],
      ['dameng', 'SELECT COUNT(*), UPPER(name), SYSDATE FROM users', 'read', 'READ_ONLY'],
      ['mysql', 'SELECT $$sleep(0)$$', 'unknown', 'UNCLASSIFIED'],
      ['postgresql', 'SELECT 1 /*! FOR UPDATE */', 'read', 'READ_ONLY'],
      ['postgresql', 'SELECT $body$ for update $body$', 'read', 'READ_ONLY'],
      ['postgresql', 'SELECT "id", "name" FROM "users" WHERE "name" LIKE \'a%\'', 'read', 'READ_ONLY'],
      ['postgresql', "SELECT E'it\\'s ok' AS msg", 'read', 'READ_ONLY'],
    ] as const) expect(classifySql(sql, dialect), `${dialect}: ${sql}`).toMatchObject({ commandType, reasonCode });

    expect(classifySql('SELECT /*+ malformed', 'oracle')).toMatchObject({ commandType: 'unknown' });
    expect(classifySql('not sql', 'dameng')).toMatchObject({ commandType: 'unknown' });
    expect(classifySql(`SELECT '${'x'.repeat(70_000)}'`, 'postgresql')).toMatchObject({ commandType: 'unknown', reasonCode: 'SQL_TOO_LARGE' });

    for (const [sql, reasonCode] of [
      ['SELECT * FROM t LOCK IN SHARE MODE', 'LOCKING_READ'], ['select * from t lock in share mode', 'LOCKING_READ'],
      ['SELECT * FROM t LOCK\nIN\tSHARE MODE', 'LOCKING_READ'], ['SELECT * FROM t LOCK/**/IN/**/SHARE/**/MODE', 'LOCKING_READ'],
      ['SELECT * FROM t LOCK IN SHARE MODE NOWAIT', 'LOCKING_READ'], ['SELECT * FROM t FOR SHARE', 'LOCKING_READ'],
      ['SELECT * FROM t FOR/**/UPDATE', 'LOCKING_READ'], ['SELECT * FROM t FOR UPDATE NOWAIT', 'LOCKING_READ'],
      ['SELECT * FROM t FOR UPDATE OF t SKIP LOCKED', 'LOCKING_READ'], ['SELECT * FROM (SELECT id FROM t FOR UPDATE) nested', 'LOCKING_READ'],
      ['SELECT 1 /*! LOCK IN SHARE MODE */', 'LOCKING_READ'], ['SELECT 1 /*!50110 FOR UPDATE */', 'LOCKING_READ'],
      ['SELECT 1 /*!99999 LOCK IN SHARE MODE */', 'LOCKING_READ'], ["SELECT 1 /*! INTO OUTFILE '/tmp/x' */", 'SELECT_INTO'],
      ["SELECT 1 /*!50110 INTO DUMPFILE '/tmp/x' */", 'SELECT_INTO'], ["SELECT 1 INTO/**/OUTFILE '/tmp/x'", 'SELECT_INTO'],
      ['SELECT id INTO @bucket FROM t', 'SELECT_INTO'], ['SELECT SLEEP(1)', 'DANGEROUS_FUNCTION'],
      ['SELECT 1 /*! SLEEP(1) */', 'DANGEROUS_FUNCTION'], ['SELECT BENCHMARK(1, 1)', 'DANGEROUS_FUNCTION'],
      ['SELECT 1 /*!; DROP TABLE t */', 'MULTI_STATEMENT'], ["SELECT 'a\\' , SLEEP(0) AS executed -- '", 'DANGEROUS_FUNCTION'],
      ["SELECT 'a\\' FROM t FOR UPDATE -- '", 'LOCKING_READ'], ["SELECT 'a\\' FROM t LOCK IN SHARE MODE -- '", 'LOCKING_READ'],
      ["SELECT 'a\\' INTO OUTFILE '/tmp/x' -- '", 'SELECT_INTO'], ["SELECT 'a\\' FROM t /*!50110 FOR UPDATE */ -- '", 'LOCKING_READ'],
      ["SELECT 'a\\' /*! , SLEEP(0) AS executed */ -- '", 'DANGEROUS_FUNCTION'], ["SELECT 'a\\', SLEEP(0)", 'DANGEROUS_FUNCTION'],
      ['SELECT "a\\" , SLEEP(0) AS executed -- "', 'DANGEROUS_FUNCTION'], ['SELECT "a\\" FROM t FOR UPDATE -- "', 'LOCKING_READ'],
      ["SELECT 'a\\' , `SLEEP`(0) AS executed -- '", 'DANGEROUS_FUNCTION'], ["SELECT 'a\\' , `UUID`() AS executed -- '", 'DANGEROUS_FUNCTION'],
      ["SELECT 'a\\' , UUID() AS executed -- '", 'DANGEROUS_FUNCTION'], ["SELECT 'a\\' , CONNECTION_ID() AS executed -- '", 'DANGEROUS_FUNCTION'],
      ["SELECT 'a\\' , not_a_real_function(0) AS executed -- '", 'DANGEROUS_FUNCTION'], ["SELECT 'a\\' , UUID() AS executed # '", 'DANGEROUS_FUNCTION'],
      ["SELECT 'a\\' , /* mode */ CONNECTION_ID() AS executed -- '", 'DANGEROUS_FUNCTION'], ["SELECT 'a\\' /*! , `SLEEP`(0) */ -- '", 'DANGEROUS_FUNCTION'],
      ["SELECT 'a\\' , BENCHMARK(1, 1) /* ' */", 'DANGEROUS_FUNCTION'],
    ] as const) expect(classifySql(sql, 'mysql'), sql).toMatchObject({ commandType: 'unknown', reasonCode });

    for (const sql of [
      "SELECT msg FROM t WHERE msg = 'please for update now'", "SELECT msg FROM t WHERE msg LIKE '%into%'",
      "SELECT msg FROM t WHERE msg = 'sleep('", "SELECT msg FROM t WHERE msg = 'lock in share mode'",
      "SELECT msg FROM t WHERE msg = '/*! INTO OUTFILE \"/tmp/x\" */'", "SELECT msg FROM t WHERE msg = 'it\\'s for update now'",
      'SELECT msg FROM t WHERE msg = "for update"', 'SELECT `for update` FROM t', 'SELECT 1 /* FOR UPDATE */',
      'SELECT 1 /*+ FOR UPDATE */', 'SELECT 1 -- FOR UPDATE\n', 'SELECT 1 # LOCK IN SHARE MODE\n', 'SELECT 1 /*! + 1 */',
      "SELECT 'a\\\\', 1 AS n -- '", "SELECT 'a\\', 1 AS still_text'", 'SELECT `uuid` FROM t', 'SELECT `sleep` FROM t',
      "SELECT msg FROM t WHERE msg = 'uuid()'", "SELECT msg FROM t WHERE msg = '`SLEEP`(0)'",
    ]) expect(classifySql(sql, 'mysql'), sql).toMatchObject({ commandType: 'read', reasonCode: 'READ_ONLY' });

    for (const [dialect, sql] of [
      ['postgresql', "SELECT 'x\\'; COMMIT; DROP TABLE users; --'"], ['postgresql', "SELECT 'x\\' || pg_read_file(chr(47)) --'"],
      ['postgresql', "SELECT 'x\\' || pg_sleep(10)::text --'"], ['postgresql', "SELECT * FROM users WHERE name = 'x\\' FOR UPDATE --'"],
      ['postgresql', 'SELECT id -- x\r INTO evil_table FROM users'], ['postgresql', 'SELECT 1 /* /* */ */ ; DROP TABLE users'],
      ['postgresql', 'SELECT 1 /* /* */'], ['oracle', "SELECT 'x\\'; DROP TABLE users; --' FROM DUAL"],
      ['oracle', "SELECT 'x\\' || UTL_HTTP.REQUEST(CHR(104)) FROM DUAL --'"], ['oracle', "SELECT id FROM users WHERE name = 'x\\' FOR UPDATE --'"],
      ['dameng', "SELECT 'x\\'; DROP TABLE users; --' FROM DUAL"], ['dameng', "SELECT 'x\\' || UTL_HTTP.REQUEST(CHR(104)) FROM DUAL --'"],
      ['dameng', "SELECT id FROM users WHERE name = 'x\\' FOR UPDATE --'"],
    ] as const) expect(classifySql(sql, dialect).commandType, `${dialect}: ${sql}`).not.toBe('read');
  });
});
