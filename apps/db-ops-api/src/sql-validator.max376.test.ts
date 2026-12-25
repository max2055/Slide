import { describe, expect, it } from 'vitest';
import { classifySql, extractSqlReferencedDatabases, hasUnsafeWriteFeatures, validateSqlIsSelectOnly } from './sql-validator.js';

const PG_READS = ["SELECT * FROM t WHERE name ILIKE 'a%'", "SELECT 'a'::text", 'SELECT DISTINCT ON (id) id FROM t'] as const;

describe('MAX-376 validateSqlIsSelectOnly dialect & lexer safety', () => {
  it('enforces PostgreSQL, MySQL, Oracle, Dameng and unknown dialect read gates', () => {
    for (const sql of PG_READS) {
      expect(validateSqlIsSelectOnly(sql, 'postgresql')).toEqual({ valid: true });
      expect(classifySql(sql, 'postgresql')).toMatchObject({ commandType: 'read', reasonCode: 'READ_ONLY' });
      expect([validateSqlIsSelectOnly(sql).valid, validateSqlIsSelectOnly(sql, 'mysql').valid]).toEqual([false, false]);
    }
    for (const bad of ['sqlserver', '', 'PostgreSQL']) expect(validateSqlIsSelectOnly('SELECT 1', bad)).toMatchObject({ valid: false });
    expect(validateSqlIsSelectOnly('SELECT 1').valid).toBe(true);

    for (const sql of [
      'WITH x AS (INSERT INTO t(id) VALUES (1) RETURNING id) SELECT id FROM x',
      'WITH x AS (UPDATE t SET id = id RETURNING id) SELECT id FROM x',
      'WITH x AS (SELECT 1 AS id), y AS (INSERT INTO t(id) VALUES (1) RETURNING id) SELECT id FROM y',
      'WITH x AS (DELETE FROM t RETURNING id) SELECT id FROM x',
      'SELECT 1; DROP TABLE t', 'SELECT id FROM t FOR UPDATE', 'SELECT id FROM t FOR SHARE',
      'SELECT id FROM t FOR NO KEY UPDATE', 'SELECT id FROM t FOR KEY SHARE', 'SELECT id FROM t FOR/**/UPDATE',
      'SELECT pg_sleep(1)', "SELECT pg_read_file('/etc/passwd')", "SELECT lo_export(1, '/tmp/x')",
      "SELECT set_config('a', 'b', false)", "SELECT nextval('s')", 'COPY t TO STDOUT', 'SELECT id INTO dest FROM t',
    ]) {
      expect(validateSqlIsSelectOnly(sql, 'postgresql').valid, sql).toBe(false);
      expect(classifySql(sql, 'postgresql').commandType, sql).not.toBe('read');
    }
    for (const sql of ['WITH x AS (SELECT 1 AS id) SELECT id FROM x', "SELECT msg FROM t WHERE msg = 'for update'", 'SELECT id FROM t /* FOR UPDATE */']) {
      expect(validateSqlIsSelectOnly(sql, 'postgresql').valid, sql).toBe(true);
    }

    for (const [sql, reasonCode] of [
      ['SELECT 1 /*! FOR UPDATE */', 'LOCKING_READ'], ['SELECT * FROM t LOCK IN SHARE MODE', 'LOCKING_READ'],
      ["SELECT 'a\\' , SLEEP(0) AS executed -- '", 'DANGEROUS_FUNCTION'], ['SELECT `SLEEP`(0)', 'DANGEROUS_FUNCTION'],
      ['SELECT SLEEP(1)', 'DANGEROUS_FUNCTION'], ['SELECT 1; SELECT 2', 'MULTI_STATEMENT'],
    ] as const) {
      expect(classifySql(sql)).toMatchObject({ commandType: 'unknown', reasonCode });
      expect(validateSqlIsSelectOnly(sql).valid).toBe(false);
    }
    expect(classifySql('INSERT INTO t VALUES (1)')).toMatchObject({ commandType: 'write', reasonCode: 'UNCLASSIFIED' });
    expect(validateSqlIsSelectOnly('INSERT INTO t VALUES (1)').valid).toBe(false);
    expect([validateSqlIsSelectOnly("SELECT msg FROM t WHERE msg = 'please for update now'").valid, validateSqlIsSelectOnly('SELECT COUNT(*), LOWER(name) FROM t').valid]).toEqual([true, true]);
    expect(classifySql('SELECT $$sleep(0)$$')).toMatchObject({ commandType: 'unknown', reasonCode: 'UNCLASSIFIED' });

    for (const dialect of ['oracle', 'dameng'] as const) {
      expect(validateSqlIsSelectOnly('SELECT 1 FROM DUAL', dialect).valid).toBe(true);
      for (const bad of [...PG_READS, 'UPDATE t SET id = 1', 'SELECT id FROM t FOR UPDATE']) {
        expect(validateSqlIsSelectOnly(bad, dialect).valid, `${dialect}: ${bad}`).toBe(false);
      }
      for (const bypass of [
        'SELECT col$a$, DBMS_LOCK.SLEEP(5) FROM DUAL -- $a$ FROM DUAL',
        "SELECT q'[a' FROM DUAL -- ]' || UTL_HTTP.REQUEST('http://evil') FROM DUAL",
        "SELECT q'[a' FROM t -- ]' FROM t FOR UPDATE", "SELECT NQ'<a' FROM t -- >' FROM t FOR UPDATE",
      ]) expect(classifySql(bypass, dialect).commandType, `${dialect}: ${bypass}`).not.toBe('read');
      expect(classifySql("SELECT q'[it's ok]' FROM DUAL", dialect)).toMatchObject({ commandType: 'read', reasonCode: 'READ_ONLY' });
    }
  });

  it('fails closed on bare-CR comment smuggling, extracts cross-DB refs, and rejects ambiguous write/DDL payloads', () => {
    for (const dialect of ['mysql', 'postgresql', 'oracle', 'dameng'] as const) {
      const sfx = dialect === 'oracle' || dialect === 'dameng' ? ' FROM DUAL' : '';
      for (const sql of [
        `SELECT 1 -- x\r INTO evil_tbl${sfx}`, `SELECT id FROM t -- x\r FOR UPDATE`, `SELECT 1${sfx} -- x\r ; DROP TABLE t`,
        `SELECT 1${sfx} -- x\r /*\n ; DROP TABLE t; -- */`, `SELECT id FROM t -- x\r /*\n FOR UPDATE -- */`,
      ]) expect(classifySql(sql, dialect).commandType, `${dialect}: ${sql}`).not.toBe('read');
      expect(classifySql(`SELECT 1 -- safe crlf\r\n${sfx ? 'FROM DUAL' : ''}`, dialect)).toMatchObject({ commandType: 'read', reasonCode: 'READ_ONLY' });
    }
    for (const sql of ['SELECT 1 -- note\r;', 'SELECT 1 -- note\r, 2']) {
      expect(classifySql(sql, 'postgresql')).toMatchObject({ commandType: 'read', reasonCode: 'READ_ONLY' });
    }

    for (const [sql, dialect, expected] of [
      ['SELECT * FROM app_a.t1 -- c\r JOIN secret_b.t2 ON t1.id = t2.id', 'dameng', ['app_a', 'secret_b']],
      ['-- c\r /*\nUPDATE secret_b.t1 SET v = 1 WHERE id = 1 -- */', 'oracle', ['secret_b']],
      ['-- c\r /*\nDELETE FROM secret_b.users WHERE id = 1 -- */', 'oracle', ['secret_b']],
      ['-- c\r /*\nDROP TABLE secret_b.users -- */', 'mysql', ['secret_b']],
      ['# c\r /*\nUPDATE secret_b.t1 SET v = 1 WHERE id = 1 -- */', 'mysql', ['secret_b']],
      ['SELECT * FROM app_a.t1 -- c\r /*\nJOIN secret_b.t2 ON t1.id = t2.id FOR UPDATE -- */', 'oracle', ['app_a', 'secret_b']],
      ['SELECT * FROM app_a.public.t1 -- c\r /*\nJOIN secret_b.public.t2 ON t1.id = t2.id -- */', 'postgresql', ['app_a', 'secret_b']],
      ["SELECT E'foo\\'', * FROM secret_b.public.t2", 'postgresql', ['secret_b']],
      ["UPDATE public.t1 SET note = $$ it's fine $$ WHERE id IN (SELECT id FROM secret_b.public.t2)", 'postgresql', ['secret_b']],
      ['UPDATE app_a.t1 /*!50000 JOIN secret_b.t2 ON app_a.t1.id = secret_b.t2.id */ SET secret_b.t2.v = 1', 'mysql', ['app_a', 'secret_b']],
      ['SELECT 1--1 FROM secret_b.t2', 'mysql', ['secret_b']],
      ["INSERT INTO app_a.t1 (s) VALUES ('a\\') ON DUPLICATE KEY UPDATE id = (SELECT id FROM secret_b.t2 LIMIT 1) -- ')", 'mysql', ['app_a', 'secret_b']],
    ] as const) {
      expect(extractSqlReferencedDatabases(sql, dialect), `${dialect}: ${sql}`).toEqual(expect.arrayContaining([...expected]));
    }
    expect(extractSqlReferencedDatabases('UPDATE public.t1 SET note = $$ FROM fake_db.public.t2 $$ WHERE id = 1', 'postgresql')).toEqual([]);

    for (const [sql, dialect] of [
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
      ["INSERT INTO app_a.t1 (s) VALUES ('a\\') ON DUPLICATE KEY UPDATE id = (SELECT id FROM secret_b.t2 LIMIT 1) -- ')", 'mysql'],
      ["INSERT INTO t (s) VALUES ('a\\'') ON CONFLICT (id) DO UPDATE SET role = 1 -- ')", 'postgresql'],
    ] as const) {
      const cls = classifySql(sql, dialect);
      expect([cls.commandType, cls.ast, hasUnsafeWriteFeatures(null, sql, dialect) !== null], `${dialect}: ${sql}`).toEqual(['unknown', undefined, true]);
    }
    expect(classifySql('INSERT INTO t (id) VALUES (1) -- ok\r', 'mysql').commandType).toBe('write');
    expect(hasUnsafeWriteFeatures(null, 'INSERT INTO t (id) VALUES (1) -- ok\r', 'mysql')).toBeNull();
    expect(classifySql('-- just a comment', 'mysql')).toMatchObject({ commandType: 'unknown', reasonCode: 'UNCLASSIFIED' });
  });
});
