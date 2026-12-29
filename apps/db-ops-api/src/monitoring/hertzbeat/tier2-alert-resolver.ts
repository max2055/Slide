import { ALLOWED_HERTZBEAT_APP_SET } from './app-profiles.js';
import { isSafeHertzBeatAppName, type HertzBeatClient } from './client.js';
import { getCachedMonitorDetail, type DirectHertzBeatReaderCache } from './direct-reader.js';

export const TIER2_ALERT_RESOLVE_MAX_SCAN_PAGES = 20;
export const TIER2_ALERT_RESOLVE_MAX_TOTAL_SCAN_PAGES = 40;
export const TIER2_ALERT_RESOLVE_MAX_RULE_FETCHES = 20;
export const TIER2_ALERT_RESOLVE_MAX_MONITOR_FETCHES = 40;
export const TIER2_ALERT_RESOLVE_PAGE_SIZE = 100;
export const MAX_ALERT_RULE_EXPR_LENGTH = 4096;

const RESERVED_RULE_LABEL_KEYS: ReadonlySet<string> = new Set(['defineid', 'instance', '__instance__', '__monitor_id__', '__app__', '__source__', 'slide_owner']);
const FORBIDDEN_JEXL_KEYWORDS: ReadonlySet<string> = new Set(['if', 'else', 'for', 'while', 'do', 'return', 'var', 'let', 'const', 'function', 'try', 'catch', 'finally', 'throw', 'new', 'break', 'continue', 'switch', 'case']);
const DISALLOWED_CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const DISALLOWED_EQ_PREV_RE = /[+\-*/%&|^!<>~=]/u;
const EXACT_APP_CLAUSE_RE = /^equals\(\s*__app__\s*,\s*(?:"([^"\\]{1,64})"|'([^'\\]{1,64})')\s*\)$/u;
const EXACT_INSTANCE_CLAUSE_RE = /^equals\(\s*__instance__\s*,\s*(?:"([1-9]\d{0,15})"|'([1-9]\d{0,15})')\s*\)$/u;
const IDENTITY_VAR_RE = /__app__|__instance__/u;
const IDENT_CHAR_RE = /[A-Za-z0-9_$]/u;
const IDENT_START_RE = /[A-Za-z_$]/u;

export interface ParsedTier2AlertRule { app: string; monitorId: number | null; }
export interface Tier2AlertTargetInput { ruleId: number | null; instance: string | null; app: string | null; }
export interface Tier2AlertTarget { monitorId: number; app: string; }
export interface Tier2AlertTargetResolverOptions {
  client: Pick<HertzBeatClient, 'getAlertRule' | 'getMonitor' | 'listMonitorsPage'>;
  readCache?: DirectHertzBeatReaderCache; signal?: AbortSignal;
  maxScanPages?: number; maxTotalScanPages?: number; maxRuleFetches?: number; maxMonitorFetches?: number;
}

const isSafeLabelKey = (v: unknown): boolean => typeof v === 'string' && !RESERVED_RULE_LABEL_KEYS.has(v.trim().toLowerCase());

export function hasSafeAlertRuleLabels(raw: unknown): boolean {
  if (raw == null) return true;
  if (Array.isArray(raw)) {
    return raw.every((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
      const rec = entry as Record<string, unknown>;
      return (rec.name !== undefined || rec.key !== undefined) && (rec.name === undefined || isSafeLabelKey(rec.name)) && (rec.key === undefined || isSafeLabelKey(rec.key));
    });
  }
  return typeof raw === 'object' && Object.keys(raw as Record<string, unknown>).every(isSafeLabelKey);
}

export function splitTopLevelConjunction(expr: string): string[] | null {
  if (DISALLOWED_CONTROL_CHARS_RE.test(expr)) return null;
  const clauses: string[] = [];
  let parenDepth = 0, bracketDepth = 0, quote: '"' | "'" | null = null, clauseStart = 0;

  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote !== null) {
      if (ch === '\r' || ch === '\n') return null;
      if (ch === '\\') { if (++i >= expr.length) return null; }
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if ('`\\#@{};'.includes(ch) || (ch === '/' && (expr[i + 1] === '*' || expr[i + 1] === '/')) || (ch === '*' && expr[i + 1] === '/') || (ch === '-' && expr[i + 1] === '>')) return null;

    if (ch === '=') {
      const prev = i > 0 ? expr[i - 1] : '', next = i + 1 < expr.length ? expr[i + 1] : '';
      if (next === '=') { if (DISALLOWED_EQ_PREV_RE.test(prev) || expr[i + 2] === '=') return null; i++; continue; }
      if (next === '~' || next === '^' || next === '$') { if (DISALLOWED_EQ_PREV_RE.test(prev)) return null; i++; continue; }
      const prev2 = i > 1 ? expr[i - 2] : '';
      if (prev === '!' || (prev === '<' && prev2 !== '<') || (prev === '>' && prev2 !== '>')) continue;
      return null;
    }
    if (ch === '(') { parenDepth++; continue; }
    if (ch === ')') { if (--parenDepth < 0) return null; continue; }
    if (ch === '[') { bracketDepth++; continue; }
    if (ch === ']') { if (--bracketDepth < 0) return null; continue; }

    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < expr.length && expr[i + 1] >= '0' && expr[i + 1] <= '9')) {
      let end = i;
      if (ch === '0' && (expr[i + 1] === 'x' || expr[i + 1] === 'X')) {
        end = i + 2;
        const hexStart = end;
        while (end < expr.length && /[0-9a-fA-F]/u.test(expr[end])) end++;
        if (end === hexStart) return null;
        if (end < expr.length && /[lLhH]/u.test(expr[end])) end++;
      } else {
        if (ch === '.') { end = i + 1; while (end < expr.length && expr[end] >= '0' && expr[end] <= '9') end++; }
        else {
          while (end < expr.length && expr[end] >= '0' && expr[end] <= '9') end++;
          if (expr[end] === '.' && end + 1 < expr.length && expr[end + 1] >= '0' && expr[end + 1] <= '9') {
            end++; while (end < expr.length && expr[end] >= '0' && expr[end] <= '9') end++;
          }
        }
        if (end < expr.length && (expr[end] === 'e' || expr[end] === 'E')) {
          let expEnd = end + 1;
          if (expEnd < expr.length && (expr[expEnd] === '+' || expr[expEnd] === '-')) expEnd++;
          const digitsStart = expEnd;
          while (expEnd < expr.length && expr[expEnd] >= '0' && expr[expEnd] <= '9') expEnd++;
          if (expEnd > digitsStart) end = expEnd;
        }
        if (end < expr.length && /[lLhHfFdDbB]/u.test(expr[end])) end++;
      }
      if (end < expr.length && IDENT_CHAR_RE.test(expr[end])) return null;
      i = end - 1;
      continue;
    }

    if (IDENT_START_RE.test(ch)) {
      let end = i + 1;
      while (end < expr.length && IDENT_CHAR_RE.test(expr[end])) end++;
      const ident = expr.slice(i, end).toLowerCase();
      if (FORBIDDEN_JEXL_KEYWORDS.has(ident) || (parenDepth === 0 && bracketDepth === 0 && ident === 'or')) return null;
      i = end - 1;
      continue;
    }

    if (parenDepth === 0 && bracketDepth === 0) {
      if ((ch === '|' && expr[i + 1] === '|') || ch === '?' || ch === ',') return null;
      if (ch === '&' && expr[i + 1] === '&') {
        const piece = expr.slice(clauseStart, i).trim();
        if (!piece) return null;
        clauses.push(piece); i++; clauseStart = i + 1;
      }
    }
  }
  if (quote !== null || parenDepth !== 0 || bracketDepth !== 0) return null;
  const tail = expr.slice(clauseStart).trim();
  if (!tail) return null;
  clauses.push(tail);
  return clauses;
}

export function parseTier2AlertRuleExpr(expr: unknown): ParsedTier2AlertRule | null {
  if (typeof expr !== 'string' || !expr.length || expr.length > MAX_ALERT_RULE_EXPR_LENGTH) return null;
  const clauses = splitTopLevelConjunction(expr);
  if (!clauses) return null;
  const matchedApps: string[] = [], matchedMonitorIds: number[] = [];
  for (const clause of clauses) {
    const appMatch = EXACT_APP_CLAUSE_RE.exec(clause);
    if (appMatch) {
      const candidate = (appMatch[1] ?? appMatch[2] ?? '').trim().toLowerCase();
      if (!isSafeHertzBeatAppName(candidate) || ALLOWED_HERTZBEAT_APP_SET.has(candidate)) return null;
      matchedApps.push(candidate); continue;
    }
    const instMatch = EXACT_INSTANCE_CLAUSE_RE.exec(clause);
    if (instMatch) {
      const num = Number(instMatch[1] ?? instMatch[2]);
      if (!Number.isSafeInteger(num) || num <= 0) return null;
      matchedMonitorIds.push(num); continue;
    }
    if (IDENTITY_VAR_RE.test(clause)) return null;
  }
  return matchedApps.length === 1 && matchedMonitorIds.length <= 1 ? { app: matchedApps[0], monitorId: matchedMonitorIds[0] ?? null } : null;
}

export function createTier2AlertTargetResolver(
  options: Tier2AlertTargetResolverOptions,
): (alert: Tier2AlertTargetInput, excludedMonitorIds: ReadonlySet<number>) => Promise<Tier2AlertTarget | null> {
  const { client, readCache, signal, maxScanPages = TIER2_ALERT_RESOLVE_MAX_SCAN_PAGES, maxTotalScanPages = TIER2_ALERT_RESOLVE_MAX_TOTAL_SCAN_PAGES, maxRuleFetches = TIER2_ALERT_RESOLVE_MAX_RULE_FETCHES, maxMonitorFetches = TIER2_ALERT_RESOLVE_MAX_MONITOR_FETCHES } = options;
  const ruleCache = new Map<number, Promise<ParsedTier2AlertRule | null>>();
  const monitorCache = new Map<number, Promise<{ id: number; app: string; instance: string } | null>>();
  const appInstanceIndexCache = new Map<string, Promise<Map<string, number | 'ambiguous'> | null>>();
  let ruleFetches = 0, monitorFetches = 0, totalScanPages = 0;

  const loadParsedRule = (ruleId: number) => {
    let pending = ruleCache.get(ruleId);
    if (!pending) {
      if (ruleFetches >= maxRuleFetches) return Promise.resolve(null);
      ruleFetches += 1;
      pending = (async () => {
        const res = await client.getAlertRule(ruleId, signal);
        if (res.kind !== 'found' || !res.data || typeof res.data !== 'object' || Array.isArray(res.data)) return null;
        const n = res.data as Record<string, unknown>;
        return n.id === ruleId && n.type === 'realtime_metric' && hasSafeAlertRuleLabels(n.labels) ? parseTier2AlertRuleExpr(n.expr) : null;
      })().catch(() => null);
      ruleCache.set(ruleId, pending);
    }
    return pending;
  };

  const loadMonitorIdentity = (monitorId: number) => {
    let pending = monitorCache.get(monitorId);
    if (!pending) {
      if (monitorFetches >= maxMonitorFetches) return Promise.resolve(null);
      monitorFetches += 1;
      pending = (async () => {
        const detailRes = readCache ? await getCachedMonitorDetail(client as HertzBeatClient, monitorId, { cache: readCache, signal }) : await client.getMonitor(monitorId, signal);
        if (detailRes.kind !== 'found') return null;
        const m = detailRes.data.monitor;
        if (!m || m.id !== monitorId || typeof m.app !== 'string' || typeof m.instance !== 'string') return null;
        const app = m.app.trim().toLowerCase(), instance = m.instance.trim().toLowerCase();
        return app && instance ? { id: m.id, app, instance } : null;
      })().catch(() => null);
      monitorCache.set(monitorId, pending);
    }
    return pending;
  };

  const loadAppInstanceIndex = (app: string) => {
    let pending = appInstanceIndexCache.get(app);
    if (!pending) {
      pending = (async () => {
        const index = new Map<string, number | 'ambiguous'>(), seenIds = new Set<number>();
        let expectedTotal: number | null = null, completed = false;
        for (let pageIndex = 0; pageIndex < maxScanPages; pageIndex++) {
          if (totalScanPages >= maxTotalScanPages) return null;
          totalScanPages += 1;
          const res = await client.listMonitorsPage({ app, pageIndex, pageSize: TIER2_ALERT_RESOLVE_PAGE_SIZE }, signal);
          if (res.kind !== 'found') return null;
          const page = res.data;
          if (page.number !== pageIndex) return null;
          if (expectedTotal === null) expectedTotal = page.totalElements;
          else if (page.totalElements !== expectedTotal) return null;
          for (const entry of page.content) {
            if (typeof entry.id !== 'number' || !Number.isSafeInteger(entry.id) || entry.id <= 0 || typeof entry.app !== 'string' || entry.app.trim().toLowerCase() !== app || seenIds.has(entry.id)) return null;
            seenIds.add(entry.id);
            const inst = typeof entry.instance === 'string' ? entry.instance.trim().toLowerCase() : '';
            if (inst) index.set(inst, index.has(inst) ? 'ambiguous' : entry.id);
          }
          if (page.last) { completed = true; break; }
        }
        return completed && expectedTotal !== null && seenIds.size === expectedTotal ? index : null;
      })().catch(() => null);
      appInstanceIndexCache.set(app, pending);
    }
    return pending;
  };

  return async (alert, excludedMonitorIds) => {
    if (typeof alert.ruleId !== 'number' || !Number.isSafeInteger(alert.ruleId) || alert.ruleId <= 0) return null;
    const normalizedInstance = typeof alert.instance === 'string' ? alert.instance.trim().toLowerCase() : '';
    if (!normalizedInstance) return null;
    const parsed = await loadParsedRule(alert.ruleId);
    if (!parsed || (alert.app !== null && alert.app !== parsed.app)) return null;
    if (parsed.monitorId !== null) {
      if (excludedMonitorIds.has(parsed.monitorId)) return null;
      const monitor = await loadMonitorIdentity(parsed.monitorId);
      return monitor && monitor.app === parsed.app && monitor.instance === normalizedInstance ? { monitorId: parsed.monitorId, app: parsed.app } : null;
    }
    const matched = (await loadAppInstanceIndex(parsed.app))?.get(normalizedInstance);
    return typeof matched === 'number' && !excludedMonitorIds.has(matched) ? { monitorId: matched, app: parsed.app } : null;
  };
}
