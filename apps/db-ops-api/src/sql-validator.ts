/**
 * SQL 白名单验证器 - 使用 node-sql-parser AST 检查仅允许 SELECT 查询
 *
 * Phase 106: 指标采集可配置化 — 确保自定义采集 SQL 安全
 */
import pkg from 'node-sql-parser';
const { Parser } = pkg;

export interface ValidationResult {
  valid: boolean;
  error?: string;
}

export type SqlCommandType = 'read' | 'write' | 'ddl' | 'transaction' | 'session' | 'procedure' | 'unknown';
export type SqlReasonCode = 'READ_ONLY' | 'MULTI_STATEMENT' | 'LOCKING_READ' | 'SELECT_INTO' | 'DANGEROUS_FUNCTION' | 'SQL_TOO_LARGE' | 'UNSUPPORTED_DIALECT' | 'UNCLASSIFIED';

export interface SqlClassification {
  commandType: SqlCommandType;
  reasonCode: SqlReasonCode;
  dialect: string;
  ast?: unknown;
}

const DIALECTS = new Set<SqlClassification['dialect']>(['mysql', 'postgresql', 'oracle', 'dameng']);
const TYPE_MAP: Record<string, SqlCommandType> = {
  select: 'read', show: 'read', describe: 'read', desc: 'read', explain: 'read',
  insert: 'write', update: 'write', delete: 'write', replace: 'write', merge: 'write',
  create: 'ddl', alter: 'ddl', drop: 'ddl', truncate: 'ddl', rename: 'ddl', grant: 'ddl', revoke: 'ddl',
  begin: 'transaction', start: 'transaction', commit: 'transaction', rollback: 'transaction', savepoint: 'transaction',
  set: 'session', use: 'session', pragma: 'session',
  call: 'procedure', execute: 'procedure',
};

function isSqlWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\f' || ch === '\v';
}

function isPgIdentStart(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z_\u0080-\uFFFF]/.test(ch));
}

function isPgIdentCont(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_\u0080-\uFFFF]/.test(ch));
}

function isPgEscapeStringPrefix(sql: string, quoteIndex: number): boolean {
  const prev = quoteIndex - 1;
  if (prev < 0) return false;
  if (sql[prev] === 'E' || sql[prev] === 'e') {
    const before = prev - 1;
    return before < 0 || !isPgIdentCont(sql[before]);
  }
  return false;
}

/**
 * Locate a trailing semicolon outside PostgreSQL strings (standard `'...'`,
 * `E'...'`, `U&'...'`, `"..."`, `$tag$...$tag$`) and comments (`--` ending on CR
 * or LF, nested `/* /* ... *\/ *\/`).
 */
export function postgresTrailingTerminator(sql: string): { cut: number | null; lineComment: boolean; multiple: boolean } {
  let index = 0;
  let mode: 'code' | 'line' | 'block' | 'quote' | 'ident' | 'dollar' = 'code';
  let blockDepth = 0;
  let quoteEscapes = false;
  let dollarTag = '';
  let cut: number | null = null;
  let codeAfterCut = false;

  while (index < sql.length) {
    if (mode === 'line') {
      if (sql[index] === '\n' || sql[index] === '\r') mode = 'code';
      index += 1;
      continue;
    }
    if (mode === 'block') {
      if (sql.startsWith('/*', index)) {
        blockDepth += 1;
        index += 2;
        continue;
      }
      if (sql.startsWith('*/', index)) {
        blockDepth -= 1;
        index += 2;
        if (blockDepth === 0) mode = 'code';
        continue;
      }
      index += 1;
      continue;
    }
    if (mode === 'quote') {
      if (quoteEscapes && sql[index] === '\\') {
        index += index + 1 < sql.length ? 2 : 1;
        continue;
      }
      if (sql[index] === '\'') {
        if (sql[index + 1] === '\'') {
          index += 2;
          continue;
        }
        mode = 'code';
        index += 1;
        continue;
      }
      index += 1;
      continue;
    }
    if (mode === 'ident') {
      if (sql[index] === '"') {
        if (sql[index + 1] === '"') {
          index += 2;
          continue;
        }
        mode = 'code';
        index += 1;
        continue;
      }
      index += 1;
      continue;
    }
    if (mode === 'dollar') {
      if (sql.startsWith(dollarTag, index)) {
        index += dollarTag.length;
        mode = 'code';
        continue;
      }
      index += 1;
      continue;
    }

    if (sql[index] === '$') {
      if (sql[index + 1] === '$') {
        dollarTag = '$$';
        mode = 'dollar';
        index += 2;
        continue;
      }
      if (isPgIdentStart(sql[index + 1])) {
        let cursor = index + 2;
        while (cursor < sql.length && isPgIdentCont(sql[cursor])) cursor += 1;
        if (sql[cursor] === '$') {
          dollarTag = sql.slice(index, cursor + 1);
          mode = 'dollar';
          index = cursor + 1;
          continue;
        }
      }
    }
    if (sql.startsWith('--', index)) {
      mode = 'line';
      index += 2;
      continue;
    }
    if (sql.startsWith('/*', index)) {
      mode = 'block';
      blockDepth = 1;
      index += 2;
      continue;
    }
    if (sql[index] === '\'') {
      const prev = index - 1;
      const uEscape = prev >= 1 && sql[prev] === '&' && (sql[prev - 1] === 'U' || sql[prev - 1] === 'u')
        && (prev - 2 < 0 || !isPgIdentCont(sql[prev - 2]));
      quoteEscapes = isPgEscapeStringPrefix(sql, index) || uEscape;
      mode = 'quote';
      index += 1;
      continue;
    }
    if (sql[index] === '"') {
      mode = 'ident';
      index += 1;
      continue;
    }
    if (sql[index] === ';') {
      if (cut === null) cut = index;
      index += 1;
      continue;
    }
    if (!/\s/.test(sql[index]!)) {
      if (cut !== null) codeAfterCut = true;
    }
    index += 1;
  }

  return {
    cut: cut !== null && !codeAfterCut ? cut : null,
    lineComment: mode === 'line',
    multiple: codeAfterCut,
  };
}

export function stripPostgresTrailingTerminator(sql: string): { sql: string; multiple: boolean } {
  const body = sql.trim();
  const terminator = postgresTrailingTerminator(body);
  if (terminator.multiple) return { sql: body, multiple: true };
  const kept = terminator.cut === null ? body : body.slice(0, terminator.cut);
  const openLineComment = terminator.cut === null
    ? terminator.lineComment
    : postgresTrailingTerminator(kept).lineComment;
  return { sql: openLineComment ? `${kept}\n` : kept, multiple: false };
}

interface ScannedSql {
  expanded: string;
  skeleton: string;
  /** Parser input whose literals cannot be re-tokenized by default escapes. */
  canonical: string;
}

/**
 * Separate executable MySQL comments from text that cannot change statement
 * shape. Versioned comments are always inlined: the classifier does not know
 * the server version, and dropping a future-version body would hide the
 * statement a newer server would run. `backslashEscapes` follows one sql_mode
 * interpretation; callers scan each closed interpretation. Returns null when a
 * comment or literal is unclosed in that interpretation.
 *
 * `canonical` keeps keywords, operators and quoted identifiers, replaces
 * string bodies with `''`, and drops ordinary comments. The parser always
 * uses its own default escape rules, so it must not see the original literal
 * text or it will reassemble a different statement than this mode executes.
 */
function isOracleAltQuotePrefix(sql: string, quoteIndex: number): { prefixLen: 1 | 2 } | null {
  const prev = quoteIndex - 1;
  if (prev < 0) return null;
  if (sql[prev] !== 'q' && sql[prev] !== 'Q') return null;
  const beforeQ = prev - 1;
  if (beforeQ < 0 || !/[A-Za-z0-9_$#]/.test(sql[beforeQ]!)) return { prefixLen: 1 };
  if (sql[beforeQ] === 'n' || sql[beforeQ] === 'N') {
    const beforeN = beforeQ - 1;
    if (beforeN < 0 || !/[A-Za-z0-9_$#]/.test(sql[beforeN]!)) return { prefixLen: 2 };
  }
  return null;
}

function oracleAltQuoteCloser(openDelim: string): string {
  if (openDelim === '[') return ']';
  if (openDelim === '(') return ')';
  if (openDelim === '{') return '}';
  if (openDelim === '<') return '>';
  return openDelim;
}

function scanSqlTokens(
  sql: string,
  dialect: string,
  backslashEscapes = true,
  stopOnCr = dialect === 'postgresql' || dialect === 'dameng',
): ScannedSql | null {
  const mysql = dialect === 'mysql';
  const expanded: string[] = [];
  const skeleton: string[] = [];
  const canonical: string[] = [];
  let index = 0;
  let inliningExecutable = false;

  const pushCode = (text: string) => {
    expanded.push(text);
    skeleton.push(text);
    canonical.push(text);
  };
  const pushMasked = (original: string, skeletonMask: string, canonicalMask: string) => {
    expanded.push(original);
    skeleton.push(skeletonMask);
    canonical.push(canonicalMask);
  };

  while (index < sql.length) {
    const current = sql[index];
    const next = sql[index + 1];

    if (current === '\'' || current === '"') {
      const isPg = dialect === 'postgresql';
      const isOracleLike = dialect === 'oracle' || dialect === 'dameng';
      if (current === '\'' && isOracleLike) {
        const altPrefix = isOracleAltQuotePrefix(sql, index);
        if (altPrefix) {
          const openDelim = sql[index + 1];
          if (!openDelim || isSqlWhitespace(openDelim)) return null;
          const closeDelim = oracleAltQuoteCloser(openDelim);
          let cursor = index + 2;
          let closed = false;
          while (cursor < sql.length) {
            if (sql[cursor] === closeDelim && sql[cursor + 1] === '\'') {
              cursor += 2;
              closed = true;
              break;
            }
            cursor += 1;
          }
          if (!closed) return null;
          for (let pop = 0; pop < altPrefix.prefixLen; pop += 1) {
            skeleton.pop();
            canonical.pop();
          }
          pushMasked(sql.slice(index, cursor), "''", "''");
          index = cursor;
          continue;
        }
      }
      const isDoubleIdent = current === '"' && !mysql;
      const pgEscapeString = current === '\'' && isPg && isPgEscapeStringPrefix(sql, index);
      const escapeWithBackslash = isDoubleIdent
        ? false
        : (pgEscapeString || backslashEscapes);
      let cursor = index + 1;
      let closed = false;
      while (cursor < sql.length) {
        if (escapeWithBackslash && sql[cursor] === '\\') {
          cursor += 2;
          continue;
        }
        if (sql[cursor] === current) {
          if (sql[cursor + 1] === current) {
            cursor += 2;
            continue;
          }
          cursor += 1;
          closed = true;
          break;
        }
        cursor += 1;
      }
      if (!closed) return null;
      const original = sql.slice(index, cursor);
      if (pgEscapeString && canonical.length > 0 && (canonical[canonical.length - 1] === 'E' || canonical[canonical.length - 1] === 'e')) {
        // Normalize PostgreSQL E'...' to plain '' in canonical parser input.
        canonical.pop();
      }
      pushMasked(original, current === '\'' ? "''" : '""', isDoubleIdent ? original : "''");
      index = cursor;
      continue;
    }

    if (current === '`') {
      let cursor = index + 1;
      let closed = false;
      while (cursor < sql.length) {
        if (sql[cursor] === '`' && sql[cursor + 1] === '`') {
          cursor += 2;
          continue;
        }
        if (sql[cursor] === '`') {
          cursor += 1;
          closed = true;
          break;
        }
        cursor += 1;
      }
      if (!closed) return null;
      // Keep the identifier in the parser input. Masking it in the skeleton
      // avoids keyword false positives; the function whitelist reads the AST.
      pushMasked(sql.slice(index, cursor), '``', sql.slice(index, cursor));
      index = cursor;
      continue;
    }

    if (current === '$' && (dialect === 'postgresql' || mysql)) {
      // Only PostgreSQL supports $tag$...$tag$ quoting (and tags cannot start
      // with a digit or attach to a preceding identifier). MySQL keeps raw text
      // in canonical so `SELECT $$sleep(0)$$` still fails closed as UNCLASSIFIED
      // without being reclassified by the skeleton regex. Oracle and Dameng
      // allow `$` inside unquoted identifiers (e.g. `col$a$`) and never quote
      // with `$...$`.
      const dollar = dialect === 'postgresql'
        ? ((index === 0 || !isPgIdentCont(sql[index - 1]))
          ? /^\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/.exec(sql.slice(index))
          : null)
        : /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(index));
      if (dollar) {
        const closer = sql.indexOf(dollar[0], index + dollar[0].length);
        if (closer < 0) return null;
        const end = closer + dollar[0].length;
        pushMasked(sql.slice(index, end), "''", mysql ? sql.slice(index, end) : "''");
        index = end;
        continue;
      }
    }

    if (inliningExecutable && current === '*' && next === '/') {
      inliningExecutable = false;
      pushCode(' ');
      index += 2;
      continue;
    }

    const afterDash = sql[index + 2];
    const lineComment = (sql.startsWith('--', index) && (!mysql || afterDash === undefined || isSqlWhitespace(afterDash)))
      || (mysql && current === '#');
    if (lineComment) {
      let cursor = index;
      while (cursor < sql.length && sql[cursor] !== '\n' && (!stopOnCr || sql[cursor] !== '\r')) cursor += 1;
      if (sql[cursor] === '\r' && sql[cursor + 1] === '\n') cursor += 2;
      else if (sql[cursor] === '\n' || (stopOnCr && sql[cursor] === '\r')) cursor += 1;
      pushMasked(sql.slice(index, cursor), ' ', ' ');
      index = cursor;
      continue;
    }

    if (current === '/' && next === '*') {
      const executable = mysql && sql[index + 2] === '!' && !inliningExecutable;
      if (executable) {
        let cursor = index + 3;
        if (/^\d{5}/.test(sql.slice(cursor))) {
          const sixth = sql[cursor + 5];
          const seventh = sql[cursor + 6];
          cursor += sixth !== undefined && sixth >= '0' && sixth <= '9' && isSqlWhitespace(seventh) ? 6 : 5;
        }
        inliningExecutable = true;
        pushCode(' ');
        index = cursor;
        continue;
      }
      let cursor = index + 2;
      let depth = 1;
      const allowNested = dialect === 'postgresql';
      while (cursor < sql.length && depth > 0) {
        if (allowNested && sql[cursor] === '/' && sql[cursor + 1] === '*') {
          depth += 1;
          cursor += 2;
          continue;
        }
        if (sql[cursor] === '*' && sql[cursor + 1] === '/') {
          depth -= 1;
          cursor += 2;
          continue;
        }
        cursor += 1;
      }
      if (depth !== 0) return null;
      pushMasked(sql.slice(index, cursor), ' ', ' ');
      index = cursor;
      continue;
    }

    pushCode(current);
    index += 1;
  }

  if (inliningExecutable) return null;
  return {
    expanded: expanded.join(''),
    skeleton: skeleton.join(''),
    canonical: canonical.join(''),
  };
}

function dangerousSelectText(skeleton: string): SqlReasonCode | null {
  const normalized = skeleton.toLowerCase();
  if (/\bfor\s+(?:update|share|no\s+key\s+update|key\s+share)\b/.test(normalized)) return 'LOCKING_READ';
  if (/\block\s+in\s+share\s+mode\b/.test(normalized)) return 'LOCKING_READ';
  if (/\binto\s+(?:outfile|dumpfile)\b/.test(normalized) || /\bselect\b[\s\S]*\binto\b/.test(normalized)) return 'SELECT_INTO';
  if (/(?:^|[^a-z0-9_])(?:load_file|benchmark|get_lock|release_lock|sleep)\s*\(/.test(normalized)) return 'DANGEROUS_FUNCTION';
  return null;
}

function astHasLockingRead(node: any, seen = new WeakSet<object>()): boolean {
  if (!node || typeof node !== 'object' || seen.has(node)) return false;
  seen.add(node);
  if (node.locking_read) return true;
  for (const value of Object.values(node)) {
    if (astHasLockingRead(value, seen)) return true;
  }
  return false;
}

const CHANGING_STATEMENT_TYPES = new Set([
  'insert', 'update', 'delete', 'replace', 'merge',
  'create', 'alter', 'drop', 'truncate', 'rename', 'grant', 'revoke',
  'call', 'execute',
  'begin', 'start', 'commit', 'rollback', 'savepoint',
  'set', 'use', 'pragma',
]);

function nestedChangingStatement(node: any, seen = new WeakSet<object>()): boolean {
  if (!node || typeof node !== 'object' || seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node)) return node.some((item) => nestedChangingStatement(item, seen));
  const type = String(node.type ?? '').toLowerCase();
  if (type !== 'select' && CHANGING_STATEMENT_TYPES.has(type)) return true;
  return Object.values(node).some((value) => nestedChangingStatement(value, seen));
}

function astHasSelectInto(node: any, seen = new WeakSet<object>()): boolean {
  if (!node || typeof node !== 'object' || seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node)) return node.some((item) => astHasSelectInto(item, seen));
  if (node.into && (
    typeof node.into === 'string'
    || (typeof node.into === 'object' && (node.into.expr || node.into.position || node.into.table))
  )) {
    return true;
  }
  return Object.values(node).some((value) => astHasSelectInto(value, seen));
}

function hasDangerousSelectShape(node: any, skeleton: string): SqlReasonCode | null {
  const fromText = dangerousSelectText(skeleton);
  if (fromText) return fromText;
  if (astHasSelectInto(node)) return 'SELECT_INTO';
  if (astHasLockingRead(node)) return 'LOCKING_READ';
  if (nestedChangingStatement(node)) return 'UNCLASSIFIED';
  return checkUnsafeFunctions(node) ? 'DANGEROUS_FUNCTION' : null;
}

function unclassified(dialect: string): SqlClassification {
  return { commandType: 'unknown', reasonCode: 'UNCLASSIFIED', dialect };
}

function classifyScanned(_sql: string, dialect: string, scanned: ScannedSql): SqlClassification {
  // Always parse `scanned.canonical` (masked string literals, stripped ordinary
  // comments) so node-sql-parser's hardcoded backslash-escape rules can never
  // diverge from real PostgreSQL, Oracle, Dameng, or NO_BACKSLASH_ESCAPES MySQL.
  const source = scanned.canonical;
  const parser = new Parser();
  let ast: any;
  try {
    // node-sql-parser does not fully model Dameng, so try its Oracle grammar
    // first and fall back to the shared MySQL subset below when unavailable.
    const parserDialect = dialect === 'dameng' ? 'oracle' : dialect;
    ast = parser.astify(source, { database: parserDialect });
  } catch {
    const dangerous = dangerousSelectText(scanned.skeleton);
    if (dangerous) return { commandType: 'unknown', reasonCode: dangerous, dialect };
    if (dialect !== 'oracle' && dialect !== 'dameng') return unclassified(dialect);
    try {
      ast = parser.astify(source, { database: 'mysql' });
    } catch {
      // Oracle/Dameng DDL frequently uses types (NUMBER, VARCHAR2, NVARCHAR2, CLOB)
      // that node-sql-parser's MySQL fallback rejects. Normalize those type tokens
      // strictly for single-statement DDL classification; never allow read classification.
      const skeletonTrimmed = scanned.skeleton.trim().replace(/;+\s*$/, '');
      if (skeletonTrimmed.includes(';')) {
        return { commandType: 'unknown', reasonCode: 'MULTI_STATEMENT', dialect };
      }
      if (!/^(?:CREATE|ALTER|DROP|TRUNCATE)\b/i.test(skeletonTrimmed)) {
        return unclassified(dialect);
      }
      const ddlNormalized = source
        .replace(/\bNUMBER\b/gi, 'DECIMAL')
        .replace(/\bNVARCHAR2\b/gi, 'NVARCHAR')
        .replace(/\bVARCHAR2\b/gi, 'VARCHAR')
        .replace(/\bCLOB\b/gi, 'TEXT')
        .replace(/\bRAW\s*\(\s*\d+\s*\)/gi, 'VARBINARY(255)');
      try {
        const parsed = parser.astify(ddlNormalized, { database: 'mysql' });
        const stmts = Array.isArray(parsed) ? parsed : [parsed];
        const ddlType = String(stmts[0]?.type ?? '').toLowerCase();
        if (stmts.length === 1 && TYPE_MAP[ddlType] === 'ddl') {
          return { commandType: 'ddl', reasonCode: 'UNCLASSIFIED', dialect, ast: parsed };
        }
      } catch { /* remain unclassified */ }
      return unclassified(dialect);
    }
  }
  const statements = Array.isArray(ast) ? ast : [ast];
  if (statements.length === 0) return unclassified(dialect);
  if (statements.length > 1) return { commandType: 'unknown', reasonCode: 'MULTI_STATEMENT', dialect, ast };
  const rawType = String(statements[0]?.type ?? '').toLowerCase();
  const firstKeyword = scanned.skeleton.trim().split(/\s+/)[0]?.toLowerCase();
  const type = TYPE_MAP[rawType] ?? TYPE_MAP[firstKeyword] ?? 'unknown';
  // User-submitted read paths deliberately accept SELECT only. SHOW,
  // DESCRIBE and EXPLAIN have separate application-owned implementations.
  if (type === 'read' && rawType !== 'select') return { commandType: 'unknown', reasonCode: 'UNCLASSIFIED', dialect, ast };
  if (type === 'read') {
    const dangerous = hasDangerousSelectShape(statements[0], scanned.skeleton);
    if (dangerous) return { commandType: 'unknown', reasonCode: dangerous, dialect, ast };
  }
  return { commandType: type, reasonCode: type === 'read' ? 'READ_ONLY' : 'UNCLASSIFIED', dialect, ast };
}

function normalizeCanonicalSql(canonical: string): string {
  return canonical.trim().replace(/\s+/g, ' ');
}

interface CrModeEvaluation {
  classification: SqlClassification;
  closed: boolean;
  canonicals: string[];
}

function divergentClassification(dialect: string, ...results: SqlClassification[]): SqlClassification {
  const specificReason = results
    .map((r) => r.reasonCode)
    .find((code) => code !== 'READ_ONLY' && code !== 'UNCLASSIFIED');
  return { commandType: 'unknown', reasonCode: specificReason ?? 'UNCLASSIFIED', dialect };
}

function evaluateCrMode(sql: string, dialect: string, stopOnCr: boolean): CrModeEvaluation {
  if (dialect === 'oracle' || dialect === 'dameng') {
    // Standard SQL single-quoted strings in Oracle and Dameng do not treat \ as a quote escape.
    const standard = scanSqlTokens(sql, dialect, false, stopOnCr);
    if (!standard) return { classification: unclassified(dialect), closed: false, canonicals: [] };
    return {
      classification: classifyScanned(sql, dialect, standard),
      closed: true,
      canonicals: [normalizeCanonicalSql(standard.canonical)],
    };
  }
  if (dialect === 'postgresql') {
    // PostgreSQL defaults to standard_conforming_strings=on (only E'...' escapes with \),
    // but legacy servers may toggle it off. Fail closed if standard tokenization is unclosed,
    // or if a closed legacy backslash-escape scan tokenizes different SQL.
    const standard = scanSqlTokens(sql, dialect, false, stopOnCr);
    if (!standard) return { classification: unclassified(dialect), closed: false, canonicals: [] };
    const stdResult = classifyScanned(sql, dialect, standard);
    const stdCanonical = normalizeCanonicalSql(standard.canonical);
    const legacy = scanSqlTokens(sql, dialect, true, stopOnCr);
    if (legacy) {
      const legacyCanonical = normalizeCanonicalSql(legacy.canonical);
      if (legacyCanonical !== stdCanonical) {
        const legacyResult = classifyScanned(sql, dialect, legacy);
        return {
          classification: divergentClassification(dialect, stdResult, legacyResult),
          closed: true,
          canonicals: [stdCanonical, legacyCanonical],
        };
      }
    }
    return { classification: stdResult, closed: true, canonicals: [stdCanonical] };
  }
  // MySQL: the session sql_mode is not known here. An unclosed literal cannot run.
  // If both BACKSLASH_ESCAPES and NO_BACKSLASH_ESCAPES close and tokenize different
  // SQL (whether read or write/DDL), fail closed with no AST.
  const escaped = scanSqlTokens(sql, dialect, true, stopOnCr);
  const literal = scanSqlTokens(sql, dialect, false, stopOnCr);
  const closed = [escaped, literal].filter((scan): scan is ScannedSql => scan !== null);
  if (closed.length === 0) return { classification: unclassified(dialect), closed: false, canonicals: [] };
  const canonicals = closed.map((scan) => normalizeCanonicalSql(scan.canonical));
  const firstResult = classifyScanned(sql, dialect, closed[0]);
  if (closed.length > 1 && canonicals[1] !== canonicals[0]) {
    const secondResult = classifyScanned(sql, dialect, closed[1]);
    return {
      classification: divergentClassification(dialect, firstResult, secondResult),
      closed: true,
      canonicals,
    };
  }
  return { classification: firstResult, closed: true, canonicals: [canonicals[0]] };
}

/** AST-first classifier. Parser failure is deliberately unknown rather than a heuristic allow. */
export function classifySql(sql: string, dialect: string = 'mysql'): SqlClassification {
  if (!DIALECTS.has(dialect) || !sql.trim()) return unclassified(dialect);
  if (Buffer.byteLength(sql, 'utf8') > 64 * 1024) return { commandType: 'unknown', reasonCode: 'SQL_TOO_LARGE', dialect };
  // PostgreSQL and Dameng treat bare CR (\r not followed by \n) as terminating `--`
  // line comments, whereas Oracle and MySQL do not. When bare CR is present, evaluate
  // both interpretations and fail closed whenever either is unclosed or the two
  // interpretations tokenize different SQL (including write/DDL ambiguity).
  const primaryStopOnCr = dialect === 'postgresql' || dialect === 'dameng';
  const primary = evaluateCrMode(sql, dialect, primaryStopOnCr);
  if (!/\r(?!\n)/.test(sql)) return primary.classification;
  const alternate = evaluateCrMode(sql, dialect, !primaryStopOnCr);
  const sameCanonical = primary.closed
    && alternate.closed
    && primary.canonicals.length === alternate.canonicals.length
    && primary.canonicals.every((c, i) => c === alternate.canonicals[i]);
  // If both CR interpretations are closed safe single-SELECT reads (e.g. PG
  // `SELECT 1 -- note\r;` or `SELECT 1 -- note\r, 2`), keep the engine's primary
  // read classification. Any non-read / write / DDL / unclosed divergence fails closed.
  const bothSafeRead = primary.closed
    && alternate.closed
    && primary.classification.commandType === 'read' && primary.classification.reasonCode === 'READ_ONLY'
    && alternate.classification.commandType === 'read' && alternate.classification.reasonCode === 'READ_ONLY';
  if (sameCanonical || bothSafeRead) return primary.classification;
  return divergentClassification(dialect, primary.classification, alternate.classification);
}

export function isSingleReadOnlySql(sql: string, dialect?: string): SqlClassification {
  return classifySql(sql, dialect);
}

/**
 * Checks whether a write statement AST or SQL skeleton contains dangerous clauses or
 * unapproved SQL functions (e.g. LOAD_FILE, SLEEP, BENCHMARK, INTO OUTFILE, FOR UPDATE).
 */
export function hasUnsafeWriteFeatures(astNode: unknown, sql: string, dialect: string = 'mysql'): SqlReasonCode | null {
  if (!DIALECTS.has(dialect) || !sql.trim()) return 'UNCLASSIFIED';
  const primaryStopOnCr = dialect === 'postgresql' || dialect === 'dameng';
  const hasBareCr = /\r(?!\n)/.test(sql);
  const crModes = hasBareCr ? [primaryStopOnCr, !primaryStopOnCr] : [primaryStopOnCr];
  const backslashModes = dialect === 'mysql' ? [true, false] : dialect === 'postgresql' ? [false, true] : [false];
  const scans: ScannedSql[] = [];
  const canonicalsByCrMode: string[][] = [];
  let backslashDiverged = false;

  for (const stopOnCr of crModes) {
    const modeScans: ScannedSql[] = [];
    for (const backslashEscapes of backslashModes) {
      const s = scanSqlTokens(sql, dialect, backslashEscapes, stopOnCr);
      if (s) {
        modeScans.push(s);
        scans.push(s);
      } else if (dialect === 'postgresql' && !backslashEscapes) {
        return 'UNCLASSIFIED';
      }
    }
    if (modeScans.length === 0) return 'UNCLASSIFIED';
    const modeCanonicals = modeScans.map((s) => normalizeCanonicalSql(s.canonical));
    if (new Set(modeCanonicals).size > 1) backslashDiverged = true;
    canonicalsByCrMode.push(modeCanonicals);
  }

  for (const scan of scans) {
    const fromText = dangerousSelectText(scan.skeleton);
    if (fromText) return fromText;
  }
  if (backslashDiverged) return 'UNCLASSIFIED';
  if (hasBareCr && canonicalsByCrMode.length === 2) {
    const [a, b] = canonicalsByCrMode;
    const same = a.length === b.length && a.every((c, i) => c === b[i]);
    if (!same) return 'UNCLASSIFIED';
  }
  if (astHasSelectInto(astNode)) return 'SELECT_INTO';
  if (astHasLockingRead(astNode)) return 'LOCKING_READ';
  if (checkUnsafeFunctions(astNode)) return 'DANGEROUS_FUNCTION';
  return null;
}

/**
 * 验证 SQL 是否为纯 SELECT 查询。
 * 省略方言时保持 MySQL，与既有调用方兼容。显式传入未知方言时拒绝，而不是退回 MySQL。
 * @param sql 用户输入的 SQL 语句
 * @param dialect 实例 db_type；仅 mysql、postgresql、oracle、dameng 可被分类
 * @returns { valid: true } 或 { valid: false, error: string }
 */
export function validateSqlIsSelectOnly(sql: string, dialect: string = 'mysql'): ValidationResult {
  const classification = classifySql(sql, dialect);
  return classification.commandType === 'read'
    ? { valid: true }
    : { valid: false, error: `仅允许单条只读 SQL（${classification.reasonCode}）` };
}

// SQL functions can perform writes, alter server state, open network
// connections, acquire locks or deliberately consume resources while still
// appearing inside a SELECT. Keep this list intentionally conservative:
// extension and user-defined functions are denied until reviewed explicitly.
const SAFE_READ_FUNCTIONS = new Set([
  // Aggregates and window functions
  'avg', 'bit_and', 'bit_or', 'bool_and', 'bool_or', 'count', 'cume_dist',
  'dense_rank', 'first_value', 'group_concat', 'json_agg', 'json_arrayagg',
  'json_objectagg', 'lag', 'last_value', 'lead', 'max', 'min', 'nth_value',
  'ntile', 'percent_rank', 'rank', 'row_number', 'stddev', 'stddev_pop',
  'stddev_samp', 'string_agg', 'sum', 'variance', 'var_pop', 'var_samp',
  // Null, comparison and conditional helpers
  'coalesce', 'decode', 'greatest', 'if', 'ifnull', 'least', 'nullif', 'nvl',
  'nvl2',
  // String helpers
  'ascii', 'btrim', 'char', 'char_length', 'character_length', 'concat',
  'concat_ws', 'format', 'initcap', 'instr', 'left', 'length', 'lower',
  'lpad', 'ltrim', 'octet_length', 'position', 'regexp_instr', 'regexp_like',
  'regexp_replace', 'regexp_substr', 'repeat', 'replace', 'reverse', 'right',
  'rpad', 'rtrim', 'split_part', 'strpos', 'substr', 'substring', 'to_char',
  'translate', 'trim', 'upper',
  // Numeric helpers
  'abs', 'acos', 'asin', 'atan', 'atan2', 'ceil', 'ceiling', 'cos', 'cot',
  'degrees', 'exp', 'floor', 'ln', 'log', 'log10', 'mod', 'pi', 'power',
  'radians', 'round', 'sign', 'sin', 'sqrt', 'tan', 'trunc', 'truncate',
  // Date/time conversion and extraction
  'add_months', 'age', 'convert_tz', 'date', 'date_add', 'date_format',
  'date_part', 'date_sub', 'datediff', 'day', 'dayofmonth', 'dayofweek',
  'dayofyear', 'extract', 'from_unixtime', 'hour', 'last_day', 'make_date',
  'minute', 'month', 'months_between', 'next_day', 'now', 'second',
  'str_to_date', 'sysdate', 'timestampdiff', 'to_date', 'to_timestamp',
  'unix_timestamp', 'week', 'year',
  // Read-only JSON and type conversion helpers
  'cast', 'convert', 'json_array', 'json_array_length', 'json_extract',
  'json_object', 'json_query', 'json_type', 'json_unquote', 'json_value',
  'to_number',
  // Constants represented as functions by node-sql-parser
  'current_date', 'current_time', 'current_timestamp', 'localtime',
  'localtimestamp',
]);

function getFunctionName(node: any): string | null {
  if (typeof node?.name === 'string') return node.name.toLowerCase();
  const parts = node?.name?.name;
  if (!Array.isArray(parts) || parts.length === 0) return null;
  const value = parts[parts.length - 1]?.value;
  return typeof value === 'string' ? value.toLowerCase() : null;
}

function checkUnsafeFunctions(node: any): string | null {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'function' || node.type === 'aggr_func') {
    const functionName = getFunctionName(node);
    if (!functionName || !SAFE_READ_FUNCTIONS.has(functionName)) {
      return `未批准的 SQL 函数: ${functionName || 'unknown'}`;
    }
  }
  for (const key of Object.keys(node)) {
    const result = checkUnsafeFunctions(node[key]);
    if (result) return result;
  }
  return null;
}

function unquoteSqlIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if ((trimmed.startsWith('`') && trimmed.endsWith('`')) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
      return trimmed.slice(1, -1).replace(/``/g, '`').replace(/""/g, '"').trim();
    }
  }
  return trimmed;
}

function collectAstDatabases(node: any, out: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectAstDatabases(item, out);
    return;
  }
  if (typeof node.db === 'string' && node.db.trim() && (typeof node.table === 'string' || typeof node.view === 'string' || node.type === 'table')) {
    const clean = unquoteSqlIdentifier(node.db);
    if (clean) out.add(clean);
  }
  for (const key of Object.keys(node)) {
    if (key === 'db') continue;
    collectAstDatabases(node[key], out);
  }
}

const QUALIFIED_TARGET_CLAUSE_RE = /\b(?:INSERT\s+(?:IGNORE\s+)?INTO|REPLACE\s+INTO|UPDATE(?:\s+LOW_PRIORITY)?(?:\s+IGNORE)?|DELETE\s+FROM|TRUNCATE\s+(?:TABLE\s+)?|DROP\s+(?:TEMPORARY\s+)?(?:TABLE|VIEW|INDEX|TRIGGER|PROCEDURE|FUNCTION)\s+(?:IF\s+EXISTS\s+)?|ALTER\s+(?:TABLE|VIEW)\s+|CREATE\s+(?:TEMPORARY\s+)?(?:TABLE|VIEW|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?|MERGE\s+INTO|RENAME\s+TABLE|FROM|JOIN)\s+((?:`(?:[^`]|``)+`|"(?:[^"]|"")+"|[A-Za-z_][\w$]*))\s*\.\s*(?:`(?:[^`]|``)+`|"(?:[^"]|"")+"|[A-Za-z_][\w$]*)/gi;
const THREE_PART_TARGET_CLAUSE_RE = /\b(?:INSERT\s+(?:IGNORE\s+)?INTO|REPLACE\s+INTO|UPDATE(?:\s+LOW_PRIORITY)?(?:\s+IGNORE)?|DELETE\s+FROM|TRUNCATE\s+(?:TABLE\s+)?|DROP\s+(?:TEMPORARY\s+)?(?:TABLE|VIEW|INDEX|TRIGGER|PROCEDURE|FUNCTION)\s+(?:IF\s+EXISTS\s+)?|ALTER\s+(?:TABLE|VIEW)\s+|CREATE\s+(?:TEMPORARY\s+)?(?:TABLE|VIEW|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?|MERGE\s+INTO|RENAME\s+TABLE|FROM|JOIN)\s+((?:`(?:[^`]|``)+`|"(?:[^"]|"")+"|[A-Za-z_][\w$]*))\s*\.\s*(?:`(?:[^`]|``)+`|"(?:[^"]|"")+"|[A-Za-z_][\w$]*)\s*\.\s*(?:`(?:[^`]|``)+`|"(?:[^"]|"")+"|[A-Za-z_][\w$]*)/gi;

/**
 * Extract all explicit cross-database (or schema for single-namespace engines)
 * qualifiers referenced by a SQL statement.
 * - For PostgreSQL, 2-part `schema.table` (e.g. `public.orders`) lives inside
 *   the connection's bound database, so only 3-part `database.schema.table`
 *   qualifiers denote a database target (S3-PG-01).
 * - Preserves exact identifier case so case-sensitive engines (MySQL
 *   lower_case_table_names=0) never conflate `review_a` and `Review_A` (§6.2–6.3).
 */
/**
 * Mask SQL comments and single-quoted string literals while keeping quoted
 * identifiers (`"..."` in ANSI/PostgreSQL/Oracle/Dameng, `` `...` `` in MySQL)
 * intact for exact target qualifier extraction.
 */
function stripCommentsAndStringLiterals(
  sql: string,
  dialect: string,
  stopOnCr = dialect === 'postgresql' || dialect === 'dameng',
): string {
  const mysql = dialect === 'mysql';
  const isPg = dialect === 'postgresql';
  const isOracleLike = dialect === 'oracle' || dialect === 'dameng';
  const out: string[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '\'') {
      if (isOracleLike) {
        const altPrefix = isOracleAltQuotePrefix(sql, i);
        if (altPrefix) {
          const openDelim = sql[i + 1];
          if (openDelim && !isSqlWhitespace(openDelim)) {
            const closeDelim = oracleAltQuoteCloser(openDelim);
            let c = i + 2;
            while (c < sql.length) {
              if (sql[c] === closeDelim && sql[c + 1] === '\'') {
                c += 2;
                break;
              }
              c += 1;
            }
            for (let pop = 0; pop < altPrefix.prefixLen; pop += 1) out.pop();
            out.push("''");
            i = c;
            continue;
          }
        }
      }
      const escapeWithBackslash = mysql || (isPg && isPgEscapeStringPrefix(sql, i));
      let c = i + 1;
      while (c < sql.length) {
        if (escapeWithBackslash && sql[c] === '\\') { c += 2; continue; }
        if (sql[c] === '\'') {
          if (sql[c + 1] === '\'') { c += 2; continue; }
          c += 1;
          break;
        }
        c += 1;
      }
      out.push("''");
      i = c;
      continue;
    }
    if (ch === '"' || ch === '`') {
      let c = i + 1;
      while (c < sql.length) {
        if (sql[c] === ch) {
          if (sql[c + 1] === ch) { c += 2; continue; }
          c += 1;
          break;
        }
        c += 1;
      }
      out.push(sql.slice(i, c));
      i = c;
      continue;
    }
    const afterDash = sql[i + 2];
    const lineComment = (sql.startsWith('--', i) && (!mysql || afterDash === undefined || isSqlWhitespace(afterDash)))
      || (mysql && ch === '#');
    if (lineComment) {
      let c = i;
      while (c < sql.length && sql[c] !== '\n' && (!stopOnCr || sql[c] !== '\r')) c += 1;
      if (sql[c] === '\r' && sql[c + 1] === '\n') c += 2;
      else if (sql[c] === '\n' || (stopOnCr && sql[c] === '\r')) c += 1;
      out.push(' ');
      i = c;
      continue;
    }
    if (ch === '/' && next === '*') {
      let c = i + 2;
      let depth = 1;
      while (c < sql.length && depth > 0) {
        if (isPg && sql[c] === '/' && sql[c + 1] === '*') { depth += 1; c += 2; continue; }
        if (sql[c] === '*' && sql[c + 1] === '/') { depth -= 1; c += 2; continue; }
        c += 1;
      }
      out.push(' ');
      i = depth === 0 ? c : sql.length;
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

export function extractSqlReferencedDatabases(sql: string, dialect = 'mysql'): string[] {
  const found = new Set<string>();
  const primaryStopOnCr = dialect === 'postgresql' || dialect === 'dameng';
  const crModes = /\r(?!\n)/.test(sql) ? [primaryStopOnCr, !primaryStopOnCr] : [primaryStopOnCr];
  const backslashModes = dialect === 'mysql' ? [true, false] : dialect === 'postgresql' ? [false, true] : [false];
  const targetRe = dialect === 'postgresql' ? THREE_PART_TARGET_CLAUSE_RE : QUALIFIED_TARGET_CLAUSE_RE;

  const collectFromText = (text: string) => {
    targetRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = targetRe.exec(text)) !== null) {
      const clean = unquoteSqlIdentifier(match[1] ?? '');
      if (clean) found.add(clean);
    }
  };

  for (const stopOnCr of crModes) {
    let anyClosed = false;
    for (const backslashEscapes of backslashModes) {
      const scanned = scanSqlTokens(sql, dialect, backslashEscapes, stopOnCr);
      if (!scanned) continue;
      anyClosed = true;
      // Reuse scanSqlTokens().canonical so PG $tag$...$tag$, E'...', nested /* */,
      // MySQL /*!...*/ executable comments, NO_BACKSLASH_ESCAPES, and Oracle/Dameng
      // q'[...]' stay 100% in sync with the primary SQL lexer.
      collectFromText(scanned.canonical);
      if (dialect !== 'postgresql') {
        const cls = classifyScanned(sql, dialect, scanned);
        if (cls.ast) collectAstDatabases(cls.ast, found);
      }
    }
    if (!anyClosed) {
      collectFromText(stripCommentsAndStringLiterals(sql, dialect, stopOnCr));
    }
  }
  return [...found];
}
