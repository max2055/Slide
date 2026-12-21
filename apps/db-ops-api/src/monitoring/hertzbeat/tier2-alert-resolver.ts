import { ALLOWED_HERTZBEAT_APP_SET } from './app-profiles.js';
import { isSafeHertzBeatAppName, type HertzBeatClient } from './client.js';
import { getCachedMonitorDetail, type DirectHertzBeatReaderCache } from './direct-reader.js';

export const TIER2_ALERT_RESOLVE_MAX_SCAN_PAGES = 20;
export const TIER2_ALERT_RESOLVE_MAX_TOTAL_SCAN_PAGES = 40;
export const TIER2_ALERT_RESOLVE_MAX_RULE_FETCHES = 20;
export const TIER2_ALERT_RESOLVE_MAX_MONITOR_FETCHES = 40;
export const TIER2_ALERT_RESOLVE_PAGE_SIZE = 100;
export const MAX_ALERT_RULE_EXPR_LENGTH = 4096;

const RESERVED_RULE_LABEL_KEYS: ReadonlySet<string> = new Set([
  'defineid',
  'instance',
  '__instance__',
  '__monitor_id__',
  '__app__',
  '__source__',
]);

const FORBIDDEN_JEXL_KEYWORDS: ReadonlySet<string> = new Set([
  'if',
  'else',
  'for',
  'while',
  'do',
  'return',
  'var',
  'let',
  'const',
  'function',
  'try',
  'catch',
  'finally',
  'throw',
  'new',
  'break',
  'continue',
  'switch',
  'case',
]);

const DISALLOWED_CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const DISALLOWED_EQ_PREV_RE = /[+\-*/%&|^!<>~=]/u;
const HEX_DIGIT_RE = /[0-9a-fA-F]/u;
const HEX_SUFFIX_RE = /[lLhH]/u;
const NUM_SUFFIX_RE = /[lLhHfFdDbB]/u;
const EXACT_APP_CLAUSE_RE = /^equals\(\s*__app__\s*,\s*(?:"([^"\\]{1,64})"|'([^'\\]{1,64})')\s*\)$/u;
const EXACT_INSTANCE_CLAUSE_RE = /^equals\(\s*__instance__\s*,\s*(?:"([1-9]\d{0,15})"|'([1-9]\d{0,15})')\s*\)$/u;
const IDENTITY_VAR_RE = /__app__|__instance__/u;
const IDENT_CHAR_RE = /[A-Za-z0-9_$]/u;
const IDENT_START_RE = /[A-Za-z_$]/u;

export interface ParsedTier2AlertRule {
  app: string;
  monitorId: number | null;
}

export interface Tier2AlertTargetInput {
  ruleId: number | null;
  instance: string | null;
  app: string | null;
}

export interface Tier2AlertTarget {
  monitorId: number;
  app: string;
}

export interface Tier2AlertTargetResolverOptions {
  client: Pick<HertzBeatClient, 'getAlertRule' | 'getMonitor' | 'listMonitorsPage'>;
  readCache?: DirectHertzBeatReaderCache;
  signal?: AbortSignal;
  maxScanPages?: number;
  maxTotalScanPages?: number;
  maxRuleFetches?: number;
  maxMonitorFetches?: number;
}

function isSafeLabelKey(value: unknown): boolean {
  return typeof value === 'string' && !RESERVED_RULE_LABEL_KEYS.has(value.trim().toLowerCase());
}

export function hasSafeAlertRuleLabels(raw: unknown): boolean {
  if (raw == null) return true;
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
      const rec = entry as Record<string, unknown>;
      const hasName = rec.name !== undefined;
      const hasKey = rec.key !== undefined;
      if (!hasName && !hasKey) return false;
      if (hasName && !isSafeLabelKey(rec.name)) return false;
      if (hasKey && !isSafeLabelKey(rec.key)) return false;
    }
    return true;
  }
  if (typeof raw === 'object') {
    for (const key of Object.keys(raw as Record<string, unknown>)) {
      if (!isSafeLabelKey(key)) return false;
    }
    return true;
  }
  return false;
}

function splitTopLevelConjunction(expr: string): string[] | null {
  if (DISALLOWED_CONTROL_CHARS_RE.test(expr)) return null;

  const clauses: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: '"' | "'" | null = null;
  let clauseStart = 0;

  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote !== null) {
      if (ch === '\r' || ch === '\n') return null;
      if (ch === '\\') {
        i++;
        if (i >= expr.length) return null;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }

    // Fail closed on JEXL comments (/* */, //, ##), #pragma directives (#),
    // annotations (@), JXLT backtick templates (`), blocks ({ }), statement
    // separators (;), escapes (\), and lambdas (->).
    if (
      ch === '`'
      || ch === '\\'
      || ch === '#'
      || ch === '@'
      || ch === '{'
      || ch === '}'
      || ch === ';'
      || (ch === '/' && (expr[i + 1] === '*' || expr[i + 1] === '/'))
      || (ch === '*' && expr[i + 1] === '/')
      || (ch === '-' && expr[i + 1] === '>')
    ) {
      return null;
    }

    // Reject assignment operators (=, +=, -=, *=, /=, %=, &=, |=, ^=, <<=, >>=) at any depth,
    // including compound-assignment + unary bitwise-not forms (|=~, +=~, etc.),
    // while allowing JEXL comparison operators (==, !=, <=, >=, =~, =^, =$).
    if (ch === '=') {
      const prev = i > 0 ? expr[i - 1] : '';
      const next = i + 1 < expr.length ? expr[i + 1] : '';
      if (next === '=') {
        if (DISALLOWED_EQ_PREV_RE.test(prev) || expr[i + 2] === '=') {
          return null;
        }
        i++;
        continue;
      }
      if (next === '~' || next === '^' || next === '$') {
        if (DISALLOWED_EQ_PREV_RE.test(prev)) {
          return null;
        }
        i++;
        continue;
      }
      const prev2 = i > 1 ? expr[i - 2] : '';
      if (
        prev === '!'
        || (prev === '<' && prev2 !== '<')
        || (prev === '>' && prev2 !== '>')
      ) {
        continue;
      }
      return null;
    }

    if (ch === '(') {
      parenDepth++;
      continue;
    }
    if (ch === ')') {
      if (--parenDepth < 0) return null;
      continue;
    }
    if (ch === '[') {
      bracketDepth++;
      continue;
    }
    if (ch === ']') {
      if (--bracketDepth < 0) return null;
      continue;
    }

    // Scan numeric literals before identifiers so adjacent keywords like `0or`, `0Lor`,
    // `0x1for`, `1.0for`, `.5or`, or `0if` cannot hide behind a preceding digit.
    if (
      (ch >= '0' && ch <= '9')
      || (ch === '.' && i + 1 < expr.length && expr[i + 1] >= '0' && expr[i + 1] <= '9')
    ) {
      let end = i;
      if (ch === '0' && (expr[i + 1] === 'x' || expr[i + 1] === 'X')) {
        end = i + 2;
        const hexStart = end;
        while (end < expr.length && HEX_DIGIT_RE.test(expr[end])) end++;
        if (end === hexStart) return null;
        if (end < expr.length && HEX_SUFFIX_RE.test(expr[end])) end++;
      } else {
        if (ch === '.') {
          end = i + 1;
          while (end < expr.length && expr[end] >= '0' && expr[end] <= '9') end++;
        } else {
          while (end < expr.length && expr[end] >= '0' && expr[end] <= '9') end++;
          if (expr[end] === '.' && end + 1 < expr.length && expr[end + 1] >= '0' && expr[end + 1] <= '9') {
            end++;
            while (end < expr.length && expr[end] >= '0' && expr[end] <= '9') end++;
          }
        }
        if (end < expr.length && (expr[end] === 'e' || expr[end] === 'E')) {
          let expEnd = end + 1;
          if (expEnd < expr.length && (expr[expEnd] === '+' || expr[expEnd] === '-')) expEnd++;
          const digitsStart = expEnd;
          while (expEnd < expr.length && expr[expEnd] >= '0' && expr[expEnd] <= '9') expEnd++;
          if (expEnd > digitsStart) end = expEnd;
        }
        if (end < expr.length && NUM_SUFFIX_RE.test(expr[end])) end++;
      }
      if (end < expr.length && IDENT_CHAR_RE.test(expr[end])) {
        return null;
      }
      i = end - 1;
      continue;
    }

    // Scan complete identifier tokens to reject JEXL control-flow/declaration keywords
    // at any depth and top-level `or` disjunctions.
    if (IDENT_START_RE.test(ch)) {
      let end = i + 1;
      while (end < expr.length && IDENT_CHAR_RE.test(expr[end])) end++;
      const ident = expr.slice(i, end).toLowerCase();
      if (FORBIDDEN_JEXL_KEYWORDS.has(ident)) {
        return null;
      }
      if (parenDepth === 0 && bracketDepth === 0 && ident === 'or') {
        return null;
      }
      i = end - 1;
      continue;
    }

    if (parenDepth === 0 && bracketDepth === 0) {
      // Any top-level disjunction, ternary/Elvis, or comma operator invalidates conjunction guarantees.
      if (
        (ch === '|' && expr[i + 1] === '|')
        || ch === '?'
        || ch === ','
      ) {
        return null;
      }
      if (ch === '&' && expr[i + 1] === '&') {
        const piece = expr.slice(clauseStart, i).trim();
        if (!piece) return null;
        clauses.push(piece);
        i++;
        clauseStart = i + 1;
      }
    }
  }

  if (quote !== null || parenDepth !== 0 || bracketDepth !== 0) {
    return null;
  }
  const tail = expr.slice(clauseStart).trim();
  if (!tail) return null;
  clauses.push(tail);
  return clauses;
}

/**
 * Parses a HertzBeat `realtime_metric` alert rule expression fail-closed to extract
 * a single unambiguous Tier 2 `app` and optional `monitorId` (`equals(__instance__,"<id>")`).
 */
export function parseTier2AlertRuleExpr(expr: unknown): ParsedTier2AlertRule | null {
  if (typeof expr !== 'string' || expr.length === 0 || expr.length > MAX_ALERT_RULE_EXPR_LENGTH) {
    return null;
  }
  const clauses = splitTopLevelConjunction(expr);
  if (!clauses) return null;

  const matchedApps: string[] = [];
  const matchedMonitorIds: number[] = [];

  for (const clause of clauses) {
    const appMatch = EXACT_APP_CLAUSE_RE.exec(clause);
    if (appMatch) {
      const candidate = (appMatch[1] ?? appMatch[2] ?? '').trim().toLowerCase();
      if (!isSafeHertzBeatAppName(candidate) || ALLOWED_HERTZBEAT_APP_SET.has(candidate)) {
        return null;
      }
      matchedApps.push(candidate);
      continue;
    }

    const instanceMatch = EXACT_INSTANCE_CLAUSE_RE.exec(clause);
    if (instanceMatch) {
      const num = Number(instanceMatch[1] ?? instanceMatch[2]);
      if (!Number.isSafeInteger(num) || num <= 0) return null;
      matchedMonitorIds.push(num);
      continue;
    }

    // Reject negated, nested, or non-equality uses of __app__ or __instance__.
    if (IDENTITY_VAR_RE.test(clause)) {
      return null;
    }
  }

  if (matchedApps.length !== 1 || matchedMonitorIds.length > 1) {
    return null;
  }
  return {
    app: matchedApps[0],
    monitorId: matchedMonitorIds[0] ?? null,
  };
}

/**
 * Resolves `(monitorId, app)` for real Apache HertzBeat 1.8+/2.0 Tier 2 alerts that
 * omit `__monitor_id__` and `__app__` labels, using `GET /api/alert/define/:ruleId`
 * plus monitor/instance verification. Caches rule, monitor, and per-app scans for the
 * lifetime of the resolver (intended to be created per sync poll tick) with strict
 * upstream HTTP budgets.
 */
export function createTier2AlertTargetResolver(
  options: Tier2AlertTargetResolverOptions,
): (alert: Tier2AlertTargetInput, excludedMonitorIds: ReadonlySet<number>) => Promise<Tier2AlertTarget | null> {
  const {
    client,
    readCache,
    signal,
    maxScanPages = TIER2_ALERT_RESOLVE_MAX_SCAN_PAGES,
    maxTotalScanPages = TIER2_ALERT_RESOLVE_MAX_TOTAL_SCAN_PAGES,
    maxRuleFetches = TIER2_ALERT_RESOLVE_MAX_RULE_FETCHES,
    maxMonitorFetches = TIER2_ALERT_RESOLVE_MAX_MONITOR_FETCHES,
  } = options;
  const ruleCache = new Map<number, Promise<ParsedTier2AlertRule | null>>();
  const monitorCache = new Map<number, Promise<{ id: number; app: string; instance: string } | null>>();
  const appInstanceIndexCache = new Map<string, Promise<Map<string, number | 'ambiguous'> | null>>();
  let ruleFetches = 0;
  let monitorFetches = 0;
  let totalScanPages = 0;

  function loadParsedRule(ruleId: number): Promise<ParsedTier2AlertRule | null> {
    let pending = ruleCache.get(ruleId);
    if (!pending) {
      if (ruleFetches >= maxRuleFetches) {
        return Promise.resolve(null);
      }
      ruleFetches += 1;
      pending = (async () => {
        const res = await client.getAlertRule(ruleId, signal);
        if (res.kind !== 'found' || !res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
          return null;
        }
        const native = res.data as Record<string, unknown>;
        if (
          native.id !== ruleId
          || native.type !== 'realtime_metric'
          || !hasSafeAlertRuleLabels(native.labels)
        ) {
          return null;
        }
        return parseTier2AlertRuleExpr(native.expr);
      })().catch(() => null);
      ruleCache.set(ruleId, pending);
    }
    return pending;
  }

  function loadMonitorIdentity(monitorId: number): Promise<{ id: number; app: string; instance: string } | null> {
    let pending = monitorCache.get(monitorId);
    if (!pending) {
      if (monitorFetches >= maxMonitorFetches) {
        return Promise.resolve(null);
      }
      monitorFetches += 1;
      pending = (async () => {
        const detailRes = readCache
          ? await getCachedMonitorDetail(client as HertzBeatClient, monitorId, { cache: readCache, signal })
          : await client.getMonitor(monitorId, signal);
        if (detailRes.kind !== 'found') return null;
        const monitor = detailRes.data.monitor;
        if (
          !monitor
          || monitor.id !== monitorId
          || typeof monitor.app !== 'string'
          || typeof monitor.instance !== 'string'
        ) {
          return null;
        }
        const app = monitor.app.trim().toLowerCase();
        const instance = monitor.instance.trim().toLowerCase();
        if (!app || !instance) return null;
        return { id: monitor.id, app, instance };
      })().catch(() => null);
      monitorCache.set(monitorId, pending);
    }
    return pending;
  }

  function loadAppInstanceIndex(app: string): Promise<Map<string, number | 'ambiguous'> | null> {
    let pending = appInstanceIndexCache.get(app);
    if (!pending) {
      pending = (async () => {
        const index = new Map<string, number | 'ambiguous'>();
        const seenIds = new Set<number>();
        let expectedTotal: number | null = null;
        let completed = false;
        for (let pageIndex = 0; pageIndex < maxScanPages; pageIndex++) {
          if (totalScanPages >= maxTotalScanPages) return null;
          totalScanPages += 1;
          const res = await client.listMonitorsPage(
            { app, pageIndex, pageSize: TIER2_ALERT_RESOLVE_PAGE_SIZE },
            signal,
          );
          if (res.kind !== 'found') return null;
          const page = res.data;
          if (page.number !== pageIndex) return null;
          if (expectedTotal === null) {
            expectedTotal = page.totalElements;
          } else if (page.totalElements !== expectedTotal) {
            // Pagination total shifted mid-scan: fail closed to avoid missing a colliding monitor.
            return null;
          }
          for (const entry of page.content) {
            if (
              typeof entry.id !== 'number'
              || !Number.isSafeInteger(entry.id)
              || entry.id <= 0
              || typeof entry.app !== 'string'
              || entry.app.trim().toLowerCase() !== app
            ) {
              return null;
            }
            if (seenIds.has(entry.id)) {
              // Duplicate ID across pages indicates pagination drift: fail closed.
              return null;
            }
            seenIds.add(entry.id);
            const inst = typeof entry.instance === 'string' ? entry.instance.trim().toLowerCase() : '';
            if (!inst) continue;
            if (index.has(inst)) {
              index.set(inst, 'ambiguous');
            } else {
              index.set(inst, entry.id);
            }
          }
          if (page.last) {
            completed = true;
            break;
          }
        }
        if (!completed || expectedTotal === null || seenIds.size !== expectedTotal) {
          return null;
        }
        return index;
      })().catch(() => null);
      appInstanceIndexCache.set(app, pending);
    }
    return pending;
  }

  return async (
    alert: Tier2AlertTargetInput,
    excludedMonitorIds: ReadonlySet<number>,
  ): Promise<Tier2AlertTarget | null> => {
    if (
      typeof alert.ruleId !== 'number'
      || !Number.isSafeInteger(alert.ruleId)
      || alert.ruleId <= 0
    ) {
      return null;
    }
    const normalizedInstance = typeof alert.instance === 'string' ? alert.instance.trim().toLowerCase() : '';
    if (!normalizedInstance) return null;

    const parsed = await loadParsedRule(alert.ruleId);
    if (!parsed) return null;
    if (alert.app !== null && alert.app !== parsed.app) return null;

    // Case 1: Monitor-scoped rule (equals(__instance__, "<monitorId>"))
    if (parsed.monitorId !== null) {
      if (excludedMonitorIds.has(parsed.monitorId)) return null;
      const monitor = await loadMonitorIdentity(parsed.monitorId);
      if (!monitor || monitor.app !== parsed.app || monitor.instance !== normalizedInstance) {
        return null;
      }
      return { monitorId: parsed.monitorId, app: parsed.app };
    }

    // Case 2: App-scoped rule (no __instance__ clause) — resolve only on unique instance match
    const index = await loadAppInstanceIndex(parsed.app);
    if (!index) return null;
    const matched = index.get(normalizedInstance);
    if (typeof matched !== 'number' || excludedMonitorIds.has(matched)) {
      return null;
    }
    return { monitorId: matched, app: parsed.app };
  };
}
