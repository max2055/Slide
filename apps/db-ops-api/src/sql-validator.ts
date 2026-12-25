import pkg from 'node-sql-parser';
const { Parser } = pkg;

export interface ValidationResult { valid: boolean; error?: string; }
export type SqlCommandType = 'read' | 'write' | 'ddl' | 'transaction' | 'session' | 'procedure' | 'unknown';
export type SqlReasonCode = 'READ_ONLY' | 'MULTI_STATEMENT' | 'LOCKING_READ' | 'SELECT_INTO' | 'DANGEROUS_FUNCTION' | 'SQL_TOO_LARGE' | 'UNSUPPORTED_DIALECT' | 'UNCLASSIFIED';
export interface SqlClassification { commandType: SqlCommandType; reasonCode: SqlReasonCode; dialect: string; ast?: unknown; }

const DIALECTS = new Set<string>(['mysql', 'postgresql', 'oracle', 'dameng']);
const TYPE_MAP: Record<string, SqlCommandType> = {
  select: 'read', show: 'read', describe: 'read', desc: 'read', explain: 'read',
  insert: 'write', update: 'write', delete: 'write', replace: 'write', merge: 'write',
  create: 'ddl', alter: 'ddl', drop: 'ddl', truncate: 'ddl', rename: 'ddl', grant: 'ddl', revoke: 'ddl',
  begin: 'transaction', start: 'transaction', commit: 'transaction', rollback: 'transaction', savepoint: 'transaction',
  set: 'session', use: 'session', pragma: 'session', call: 'procedure', execute: 'procedure',
};
const CHANGING_STATEMENT_TYPES = new Set([
  'insert', 'update', 'delete', 'replace', 'merge', 'create', 'alter', 'drop', 'truncate', 'rename', 'grant', 'revoke',
  'call', 'execute', 'begin', 'start', 'commit', 'rollback', 'savepoint', 'set', 'use', 'pragma',
]);

const isWs = (ch: string | undefined) => ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\f' || ch === '\v';
const isPgIdentStart = (ch: string | undefined) => Boolean(ch && /[A-Za-z_\u0080-\uFFFF]/.test(ch));
const isPgIdentCont = (ch: string | undefined) => Boolean(ch && /[A-Za-z0-9_\u0080-\uFFFF]/.test(ch));
const isPgEscapePrefix = (sql: string, i: number) =>
  i > 0 && (sql[i - 1] === 'E' || sql[i - 1] === 'e') && (i < 2 || !isPgIdentCont(sql[i - 2]));

export function postgresTrailingTerminator(sql: string): { cut: number | null; lineComment: boolean; multiple: boolean } {
  let i = 0, mode: 'code' | 'line' | 'block' | 'quote' | 'ident' | 'dollar' = 'code';
  let blockDepth = 0, quoteEscapes = false, dollarTag = '', cut: number | null = null, codeAfterCut = false;
  while (i < sql.length) {
    if (mode === 'line') { if (sql[i] === '\n' || sql[i] === '\r') mode = 'code'; i++; continue; }
    if (mode === 'block') {
      if (sql.startsWith('/*', i)) { blockDepth++; i += 2; continue; }
      if (sql.startsWith('*/', i)) { if (--blockDepth === 0) mode = 'code'; i += 2; continue; }
      i++; continue;
    }
    if (mode === 'quote') {
      if (quoteEscapes && sql[i] === '\\') { i += i + 1 < sql.length ? 2 : 1; continue; }
      if (sql[i] === '\'') { if (sql[i + 1] === '\'') { i += 2; continue; } mode = 'code'; }
      i++; continue;
    }
    if (mode === 'ident') {
      if (sql[i] === '"') { if (sql[i + 1] === '"') { i += 2; continue; } mode = 'code'; }
      i++; continue;
    }
    if (mode === 'dollar') {
      if (sql.startsWith(dollarTag, i)) { i += dollarTag.length; mode = 'code'; continue; }
      i++; continue;
    }
    if (sql[i] === '$') {
      if (sql[i + 1] === '$') { dollarTag = '$$'; mode = 'dollar'; i += 2; continue; }
      if (isPgIdentStart(sql[i + 1])) {
        let c = i + 2;
        while (c < sql.length && isPgIdentCont(sql[c])) c++;
        if (sql[c] === '$') { dollarTag = sql.slice(i, c + 1); mode = 'dollar'; i = c + 1; continue; }
      }
    }
    if (sql.startsWith('--', i)) { mode = 'line'; i += 2; continue; }
    if (sql.startsWith('/*', i)) { mode = 'block'; blockDepth = 1; i += 2; continue; }
    if (sql[i] === '\'') {
      const uEsc = i >= 2 && sql[i - 1] === '&' && (sql[i - 2] === 'U' || sql[i - 2] === 'u') && (i < 3 || !isPgIdentCont(sql[i - 3]));
      quoteEscapes = isPgEscapePrefix(sql, i) || uEsc; mode = 'quote'; i++; continue;
    }
    if (sql[i] === '"') { mode = 'ident'; i++; continue; }
    if (sql[i] === ';') { if (cut === null) cut = i; i++; continue; }
    if (!/\s/.test(sql[i]!) && cut !== null) codeAfterCut = true;
    i++;
  }
  return { cut: cut !== null && !codeAfterCut ? cut : null, lineComment: mode === 'line', multiple: codeAfterCut };
}

export function stripPostgresTrailingTerminator(sql: string): { sql: string; multiple: boolean } {
  const body = sql.trim(), term = postgresTrailingTerminator(body);
  if (term.multiple) return { sql: body, multiple: true };
  const kept = term.cut === null ? body : body.slice(0, term.cut);
  const openLine = term.cut === null ? term.lineComment : postgresTrailingTerminator(kept).lineComment;
  return { sql: openLine ? `${kept}\n` : kept, multiple: false };
}

interface ScannedSql { expanded: string; skeleton: string; canonical: string; }

function oracleAltQuotePrefix(sql: string, i: number): 1 | 2 | 0 {
  const p = i - 1;
  if (p < 0 || (sql[p] !== 'q' && sql[p] !== 'Q')) return 0;
  const bq = p - 1;
  if (bq < 0 || !/[A-Za-z0-9_$#]/.test(sql[bq]!)) return 1;
  if ((sql[bq] === 'n' || sql[bq] === 'N') && (bq - 1 < 0 || !/[A-Za-z0-9_$#]/.test(sql[bq - 1]!))) return 2;
  return 0;
}
const oracleAltCloser = (ch: string) => ({ '[': ']', '(': ')', '{': '}', '<': '>' }[ch] ?? ch);

function scanSqlTokens(sql: string, dialect: string, backslashEscapes = true, stopOnCr = dialect === 'postgresql' || dialect === 'dameng', lenient = false): ScannedSql | null {
  const mysql = dialect === 'mysql', isPg = dialect === 'postgresql', isOracleLike = dialect === 'oracle' || dialect === 'dameng';
  const expanded: string[] = [], skeleton: string[] = [], canonical: string[] = [];
  let i = 0, inliningExec = false;
  const pushCode = (t: string) => { expanded.push(t); skeleton.push(t); canonical.push(t); };
  const pushMask = (orig: string, sk: string, ca: string) => { expanded.push(orig); skeleton.push(sk); canonical.push(ca); };

  while (i < sql.length) {
    const ch = sql[i], next = sql[i + 1];
    if (ch === '\'' || ch === '"') {
      if (ch === '\'' && isOracleLike) {
        const preLen = oracleAltQuotePrefix(sql, i);
        if (preLen) {
          const open = sql[i + 1];
          if (!open || isWs(open)) { if (!lenient) return null; }
          else {
            const close = oracleAltCloser(open);
            let c = i + 2, closed = false;
            while (c < sql.length) {
              if (sql[c] === close && sql[c + 1] === '\'') { c += 2; closed = true; break; }
              c++;
            }
            if (!closed && !lenient) return null;
            for (let pop = 0; pop < preLen; pop++) { skeleton.pop(); canonical.pop(); }
            pushMask(sql.slice(i, c), "''", "''");
            i = c; continue;
          }
        }
      }
      const isDoubleIdent = ch === '"' && (!mysql || lenient);
      const pgEsc = ch === '\'' && isPg && isPgEscapePrefix(sql, i);
      const escBackslash = isDoubleIdent ? false : (pgEsc || backslashEscapes);
      let c = i + 1, closed = false;
      while (c < sql.length) {
        if (escBackslash && sql[c] === '\\') { c += 2; continue; }
        if (sql[c] === ch) { if (sql[c + 1] === ch) { c += 2; continue; } c++; closed = true; break; }
        c++;
      }
      if (!closed && !lenient) return null;
      const orig = sql.slice(i, c);
      if (pgEsc && canonical.length && (canonical.at(-1) === 'E' || canonical.at(-1) === 'e')) canonical.pop();
      pushMask(orig, ch === '\'' ? "''" : '""', isDoubleIdent ? orig : "''");
      i = c; continue;
    }
    if (ch === '`') {
      let c = i + 1, closed = false;
      while (c < sql.length) {
        if (sql[c] === '`' && sql[c + 1] === '`') { c += 2; continue; }
        if (sql[c] === '`') { c++; closed = true; break; }
        c++;
      }
      if (!closed && !lenient) return null;
      pushMask(sql.slice(i, c), '``', sql.slice(i, c));
      i = c; continue;
    }
    if (!lenient && ch === '$' && (isPg || mysql)) {
      const dollar = isPg
        ? ((i === 0 || !isPgIdentCont(sql[i - 1])) ? /^\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/.exec(sql.slice(i)) : null)
        : /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (dollar) {
        const closer = sql.indexOf(dollar[0], i + dollar[0].length);
        if (closer < 0) return null;
        const end = closer + dollar[0].length;
        pushMask(sql.slice(i, end), "''", mysql ? sql.slice(i, end) : "''");
        i = end; continue;
      }
    }
    if (inliningExec && ch === '*' && next === '/') { inliningExec = false; pushCode(' '); i += 2; continue; }
    const afterDash = sql[i + 2];
    if ((sql.startsWith('--', i) && (!mysql || afterDash === undefined || isWs(afterDash))) || (mysql && ch === '#')) {
      let c = i;
      while (c < sql.length && sql[c] !== '\n' && (!stopOnCr || sql[c] !== '\r')) c++;
      if (sql[c] === '\r' && sql[c + 1] === '\n') c += 2;
      else if (sql[c] === '\n' || (stopOnCr && sql[c] === '\r')) c++;
      pushMask(sql.slice(i, c), ' ', ' ');
      i = c; continue;
    }
    if (ch === '/' && next === '*') {
      if (!lenient && mysql && sql[i + 2] === '!' && !inliningExec) {
        let c = i + 3;
        if (/^\d{5}/.test(sql.slice(c))) c += sql[c + 5] !== undefined && sql[c + 5] >= '0' && sql[c + 5] <= '9' && isWs(sql[c + 6]) ? 6 : 5;
        inliningExec = true; pushCode(' '); i = c; continue;
      }
      let c = i + 2, depth = 1;
      while (c < sql.length && depth > 0) {
        if (isPg && sql[c] === '/' && sql[c + 1] === '*') { depth++; c += 2; continue; }
        if (sql[c] === '*' && sql[c + 1] === '/') { depth--; c += 2; continue; }
        c++;
      }
      if (depth !== 0 && !lenient) return null;
      pushMask(sql.slice(i, depth === 0 ? c : sql.length), ' ', ' ');
      i = depth === 0 ? c : sql.length; continue;
    }
    pushCode(ch); i++;
  }
  if (inliningExec && !lenient) return null;
  return { expanded: expanded.join(''), skeleton: skeleton.join(''), canonical: canonical.join('') };
}

function dangerousSelectText(skeleton: string): SqlReasonCode | null {
  const s = skeleton.toLowerCase();
  if (/\bfor\s+(?:update|share|no\s+key\s+update|key\s+share)\b/.test(s) || /\block\s+in\s+share\s+mode\b/.test(s)) return 'LOCKING_READ';
  if (/\binto\s+(?:outfile|dumpfile)\b/.test(s) || /\bselect\b[\s\S]*\binto\b/.test(s)) return 'SELECT_INTO';
  if (/(?:^|[^a-z0-9_])(?:load_file|benchmark|get_lock|release_lock|sleep)\s*\(/.test(s)) return 'DANGEROUS_FUNCTION';
  return null;
}

function walkAst(node: any, pred: (n: any) => boolean, seen = new WeakSet<object>()): boolean {
  if (!node || typeof node !== 'object' || seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node)) return node.some(item => walkAst(item, pred, seen));
  if (pred(node)) return true;
  return Object.values(node).some(v => walkAst(v, pred, seen));
}

const astHasLockingRead = (node: any) => walkAst(node, n => Boolean(n.locking_read));
const nestedChangingStatement = (node: any) => walkAst(node, n => {
  const t = String(n.type ?? '').toLowerCase();
  return t !== 'select' && CHANGING_STATEMENT_TYPES.has(t);
});
const astHasSelectInto = (node: any) => walkAst(node, n => Boolean(
  n.into && (typeof n.into === 'string' || (typeof n.into === 'object' && (n.into.expr || n.into.position || n.into.table))),
));

const unclassified = (dialect: string): SqlClassification => ({ commandType: 'unknown', reasonCode: 'UNCLASSIFIED', dialect });
const normalizeCanonical = (c: string) => c.trim().replace(/\s+/g, ' ');

function classifyScanned(_sql: string, dialect: string, scanned: ScannedSql): SqlClassification {
  const source = scanned.canonical, parser = new Parser();
  let ast: any;
  try {
    ast = parser.astify(source, { database: dialect === 'dameng' ? 'oracle' : dialect });
  } catch {
    const dangerous = dangerousSelectText(scanned.skeleton);
    if (dangerous) return { commandType: 'unknown', reasonCode: dangerous, dialect };
    if (dialect !== 'oracle' && dialect !== 'dameng') return unclassified(dialect);
    try { ast = parser.astify(source, { database: 'mysql' }); }
    catch {
      const skTrim = scanned.skeleton.trim().replace(/;+\s*$/, '');
      if (skTrim.includes(';')) return { commandType: 'unknown', reasonCode: 'MULTI_STATEMENT', dialect };
      if (!/^(?:CREATE|ALTER|DROP|TRUNCATE)\b/i.test(skTrim)) return unclassified(dialect);
      const ddlNorm = source.replace(/\bNUMBER\b/gi, 'DECIMAL').replace(/\bNVARCHAR2\b/gi, 'NVARCHAR')
        .replace(/\bVARCHAR2\b/gi, 'VARCHAR').replace(/\bCLOB\b/gi, 'TEXT').replace(/\bRAW\s*\(\s*\d+\s*\)/gi, 'VARBINARY(255)');
      try {
        const parsed = parser.astify(ddlNorm, { database: 'mysql' }), stmts = Array.isArray(parsed) ? parsed : [parsed];
        if (stmts.length === 1 && TYPE_MAP[String(stmts[0]?.type ?? '').toLowerCase()] === 'ddl')
          return { commandType: 'ddl', reasonCode: 'UNCLASSIFIED', dialect, ast: parsed };
      } catch { /* remain unclassified */ }
      return unclassified(dialect);
    }
  }
  const stmts = Array.isArray(ast) ? ast : [ast];
  if (!stmts.length) return unclassified(dialect);
  if (stmts.length > 1) return { commandType: 'unknown', reasonCode: 'MULTI_STATEMENT', dialect, ast };
  const rawType = String(stmts[0]?.type ?? '').toLowerCase();
  const type = TYPE_MAP[rawType] ?? TYPE_MAP[scanned.skeleton.trim().split(/\s+/)[0]?.toLowerCase()] ?? 'unknown';
  if (type === 'read' && rawType !== 'select') return { commandType: 'unknown', reasonCode: 'UNCLASSIFIED', dialect, ast };
  if (type === 'read') {
    const dangerous = dangerousSelectText(scanned.skeleton) ?? (astHasSelectInto(stmts[0]) ? 'SELECT_INTO'
      : astHasLockingRead(stmts[0]) ? 'LOCKING_READ' : nestedChangingStatement(stmts[0]) ? 'UNCLASSIFIED'
      : checkUnsafeFunctions(stmts[0]) ? 'DANGEROUS_FUNCTION' : null);
    if (dangerous) return { commandType: 'unknown', reasonCode: dangerous, dialect, ast };
  }
  return { commandType: type, reasonCode: type === 'read' ? 'READ_ONLY' : 'UNCLASSIFIED', dialect, ast };
}

function divergentClassification(dialect: string, ...results: SqlClassification[]): SqlClassification {
  const reason = results.map(r => r.reasonCode).find(c => c !== 'READ_ONLY' && c !== 'UNCLASSIFIED');
  return { commandType: 'unknown', reasonCode: reason ?? 'UNCLASSIFIED', dialect };
}

function evaluateCrMode(sql: string, dialect: string, stopOnCr: boolean): { classification: SqlClassification; closed: boolean; canonicals: string[] } {
  if (dialect === 'oracle' || dialect === 'dameng') {
    const std = scanSqlTokens(sql, dialect, false, stopOnCr);
    return std ? { classification: classifyScanned(sql, dialect, std), closed: true, canonicals: [normalizeCanonical(std.canonical)] }
      : { classification: unclassified(dialect), closed: false, canonicals: [] };
  }
  if (dialect === 'postgresql') {
    const std = scanSqlTokens(sql, dialect, false, stopOnCr);
    if (!std) return { classification: unclassified(dialect), closed: false, canonicals: [] };
    const stdRes = classifyScanned(sql, dialect, std), stdCan = normalizeCanonical(std.canonical);
    const leg = scanSqlTokens(sql, dialect, true, stopOnCr);
    if (leg) {
      const legCan = normalizeCanonical(leg.canonical);
      if (legCan !== stdCan) return { classification: divergentClassification(dialect, stdRes, classifyScanned(sql, dialect, leg)), closed: true, canonicals: [stdCan, legCan] };
    }
    return { classification: stdRes, closed: true, canonicals: [stdCan] };
  }
  const closed = [scanSqlTokens(sql, dialect, true, stopOnCr), scanSqlTokens(sql, dialect, false, stopOnCr)].filter((s): s is ScannedSql => s !== null);
  if (!closed.length) return { classification: unclassified(dialect), closed: false, canonicals: [] };
  const canonicals = closed.map(s => normalizeCanonical(s.canonical)), first = classifyScanned(sql, dialect, closed[0]);
  if (closed.length > 1 && canonicals[1] !== canonicals[0])
    return { classification: divergentClassification(dialect, first, classifyScanned(sql, dialect, closed[1])), closed: true, canonicals };
  return { classification: first, closed: true, canonicals: [canonicals[0]] };
}

export function classifySql(sql: string, dialect = 'mysql'): SqlClassification {
  if (!DIALECTS.has(dialect) || !sql.trim()) return unclassified(dialect);
  if (Buffer.byteLength(sql, 'utf8') > 64 * 1024) return { commandType: 'unknown', reasonCode: 'SQL_TOO_LARGE', dialect };
  const primaryCr = dialect === 'postgresql' || dialect === 'dameng';
  const primary = evaluateCrMode(sql, dialect, primaryCr);
  if (!/\r(?!\n)/.test(sql)) return primary.classification;
  const alt = evaluateCrMode(sql, dialect, !primaryCr);
  const sameCan = primary.closed && alt.closed && primary.canonicals.length === alt.canonicals.length && primary.canonicals.every((c, i) => c === alt.canonicals[i]);
  const bothSafeRead = primary.closed && alt.closed
    && primary.classification.commandType === 'read' && primary.classification.reasonCode === 'READ_ONLY'
    && alt.classification.commandType === 'read' && alt.classification.reasonCode === 'READ_ONLY';
  return sameCan || bothSafeRead ? primary.classification : divergentClassification(dialect, primary.classification, alt.classification);
}

export const isSingleReadOnlySql = (sql: string, dialect?: string): SqlClassification => classifySql(sql, dialect);

export function hasUnsafeWriteFeatures(astNode: unknown, sql: string, dialect = 'mysql'): SqlReasonCode | null {
  if (!DIALECTS.has(dialect) || !sql.trim()) return 'UNCLASSIFIED';
  const primaryCr = dialect === 'postgresql' || dialect === 'dameng', hasBareCr = /\r(?!\n)/.test(sql);
  const crModes = hasBareCr ? [primaryCr, !primaryCr] : [primaryCr];
  const bsModes = dialect === 'mysql' ? [true, false] : dialect === 'postgresql' ? [false, true] : [false];
  const scans: ScannedSql[] = [], canonicalsByCr: string[][] = [];
  let bsDiverged = false;
  for (const stopOnCr of crModes) {
    const modeScans: ScannedSql[] = [];
    for (const bs of bsModes) {
      const s = scanSqlTokens(sql, dialect, bs, stopOnCr);
      if (s) { modeScans.push(s); scans.push(s); }
      else if (dialect === 'postgresql' && !bs) return 'UNCLASSIFIED';
    }
    if (!modeScans.length) return 'UNCLASSIFIED';
    const modeCans = modeScans.map(s => normalizeCanonical(s.canonical));
    if (new Set(modeCans).size > 1) bsDiverged = true;
    canonicalsByCr.push(modeCans);
  }
  for (const s of scans) { const t = dangerousSelectText(s.skeleton); if (t) return t; }
  if (bsDiverged) return 'UNCLASSIFIED';
  if (hasBareCr && canonicalsByCr.length === 2) {
    const [a, b] = canonicalsByCr;
    if (a.length !== b.length || a.some((c, i) => c !== b[i])) return 'UNCLASSIFIED';
  }
  if (astHasSelectInto(astNode)) return 'SELECT_INTO';
  if (astHasLockingRead(astNode)) return 'LOCKING_READ';
  return checkUnsafeFunctions(astNode) ? 'DANGEROUS_FUNCTION' : null;
}

export function validateSqlIsSelectOnly(sql: string, dialect = 'mysql'): ValidationResult {
  const c = classifySql(sql, dialect);
  return c.commandType === 'read' ? { valid: true } : { valid: false, error: `仅允许单条只读 SQL（${c.reasonCode}）` };
}

const SAFE_READ_FUNCTIONS = new Set([
  'avg', 'bit_and', 'bit_or', 'bool_and', 'bool_or', 'count', 'cume_dist', 'dense_rank', 'first_value', 'group_concat',
  'json_agg', 'json_arrayagg', 'json_objectagg', 'lag', 'last_value', 'lead', 'max', 'min', 'nth_value', 'ntile',
  'percent_rank', 'rank', 'row_number', 'stddev', 'stddev_pop', 'stddev_samp', 'string_agg', 'sum', 'variance', 'var_pop', 'var_samp',
  'coalesce', 'decode', 'greatest', 'if', 'ifnull', 'least', 'nullif', 'nvl', 'nvl2',
  'ascii', 'btrim', 'char', 'char_length', 'character_length', 'concat', 'concat_ws', 'format', 'initcap', 'instr', 'left',
  'length', 'lower', 'lpad', 'ltrim', 'octet_length', 'position', 'regexp_instr', 'regexp_like', 'regexp_replace', 'regexp_substr',
  'repeat', 'replace', 'reverse', 'right', 'rpad', 'rtrim', 'split_part', 'strpos', 'substr', 'substring', 'to_char', 'translate', 'trim', 'upper',
  'abs', 'acos', 'asin', 'atan', 'atan2', 'ceil', 'ceiling', 'cos', 'cot', 'degrees', 'exp', 'floor', 'ln', 'log', 'log10',
  'mod', 'pi', 'power', 'radians', 'round', 'sign', 'sin', 'sqrt', 'tan', 'trunc', 'truncate',
  'add_months', 'age', 'convert_tz', 'date', 'date_add', 'date_format', 'date_part', 'date_sub', 'datediff', 'day', 'dayofmonth',
  'dayofweek', 'dayofyear', 'extract', 'from_unixtime', 'hour', 'last_day', 'make_date', 'minute', 'month', 'months_between',
  'next_day', 'now', 'second', 'str_to_date', 'sysdate', 'timestampdiff', 'to_date', 'to_timestamp', 'unix_timestamp', 'week', 'year',
  'cast', 'convert', 'json_array', 'json_array_length', 'json_extract', 'json_object', 'json_query', 'json_type', 'json_unquote', 'json_value', 'to_number',
  'current_date', 'current_time', 'current_timestamp', 'localtime', 'localtimestamp',
]);

function getFunctionName(node: any): string | null {
  if (typeof node?.name === 'string') return node.name.toLowerCase();
  const parts = node?.name?.name;
  const val = Array.isArray(parts) && parts.length ? parts[parts.length - 1]?.value : null;
  return typeof val === 'string' ? val.toLowerCase() : null;
}

function checkUnsafeFunctions(node: any): string | null {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'function' || node.type === 'aggr_func') {
    const fn = getFunctionName(node);
    if (!fn || !SAFE_READ_FUNCTIONS.has(fn)) return `未批准的 SQL 函数: ${fn || 'unknown'}`;
  }
  for (const key of Object.keys(node)) {
    const res = checkUnsafeFunctions(node[key]);
    if (res) return res;
  }
  return null;
}

function unquoteSqlIdentifier(raw: string): string {
  const t = raw.trim();
  return t.length >= 2 && ((t.startsWith('`') && t.endsWith('`')) || (t.startsWith('"') && t.endsWith('"')))
    ? t.slice(1, -1).replace(/``/g, '`').replace(/""/g, '"').trim() : t;
}

function collectAstDatabases(node: any, out: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const item of node) collectAstDatabases(item, out); return; }
  if (typeof node.db === 'string' && node.db.trim() && (typeof node.table === 'string' || typeof node.view === 'string' || node.type === 'table')) {
    const clean = unquoteSqlIdentifier(node.db);
    if (clean) out.add(clean);
  }
  for (const key of Object.keys(node)) if (key !== 'db') collectAstDatabases(node[key], out);
}

const IDENT_RE = `(?:` + '`(?:[^`]|``)+`' + `|"(?:[^"]|"")+"|[A-Za-z_][\\w$]*)`;
const CLAUSE_RE = `\\b(?:INSERT\\s+(?:IGNORE\\s+)?INTO|REPLACE\\s+INTO|UPDATE(?:\\s+LOW_PRIORITY)?(?:\\s+IGNORE)?|DELETE\\s+FROM|TRUNCATE\\s+(?:TABLE\\s+)?|DROP\\s+(?:TEMPORARY\\s+)?(?:TABLE|VIEW|INDEX|TRIGGER|PROCEDURE|FUNCTION)\\s+(?:IF\\s+EXISTS\\s+)?|ALTER\\s+(?:TABLE|VIEW)\\s+|CREATE\\s+(?:TEMPORARY\\s+)?(?:TABLE|VIEW|INDEX)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?|MERGE\\s+INTO|RENAME\\s+TABLE|FROM|JOIN)\\s+`;
const QUALIFIED_TARGET_CLAUSE_RE = new RegExp(`${CLAUSE_RE}(${IDENT_RE})\\s*\\.\\s*${IDENT_RE}`, 'gi');
const THREE_PART_TARGET_CLAUSE_RE = new RegExp(`${CLAUSE_RE}(${IDENT_RE})\\s*\\.\\s*${IDENT_RE}\\s*\\.\\s*${IDENT_RE}`, 'gi');

export function extractSqlReferencedDatabases(sql: string, dialect = 'mysql'): string[] {
  const found = new Set<string>();
  const primaryCr = dialect === 'postgresql' || dialect === 'dameng';
  const crModes = /\r(?!\n)/.test(sql) ? [primaryCr, !primaryCr] : [primaryCr];
  const bsModes = dialect === 'mysql' ? [true, false] : dialect === 'postgresql' ? [false, true] : [false];
  const targetRe = dialect === 'postgresql' ? THREE_PART_TARGET_CLAUSE_RE : QUALIFIED_TARGET_CLAUSE_RE;
  const collectFromText = (text: string) => {
    targetRe.lastIndex = 0;
    for (let m = targetRe.exec(text); m !== null; m = targetRe.exec(text)) {
      const clean = unquoteSqlIdentifier(m[1] ?? '');
      if (clean) found.add(clean);
    }
  };
  for (const stopOnCr of crModes) {
    let anyClosed = false;
    for (const bs of bsModes) {
      const scanned = scanSqlTokens(sql, dialect, bs, stopOnCr);
      if (!scanned) continue;
      anyClosed = true;
      collectFromText(scanned.canonical);
      if (dialect !== 'postgresql') {
        const cls = classifyScanned(sql, dialect, scanned);
        if (cls.ast) collectAstDatabases(cls.ast, found);
      }
    }
    if (!anyClosed) {
      const fallback = scanSqlTokens(sql, dialect, dialect === 'mysql', stopOnCr, true);
      if (fallback) collectFromText(fallback.canonical);
    }
  }
  return [...found];
}
