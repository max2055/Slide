import { extractActionCheckPathAndQuery, isQualifiedActionCheckEndpoint, normalizeActionCheckEndpoint, reconcileActionCheckEndpoints } from './check-endpoint-utils.js';

export const FAILED_RAW_TEXT = /^(?:Error:|.*(?:ER_LOCK_NOWAIT|ER_LOCK_WAIT_TIMEOUT|ER_LOCK_DEADLOCK|ETIMEDOUT|ECONNREFUSED|ENOENT|EACCES|ENOSPC|EPERM|EROFS|EIO))/i;
export const FAILED_OUTCOME_CODE = /^(?:ER_[A-Z0-9_]+|fail(?:ed|ure)?|error|aborted|rejected|denied|blocked|timeout|timed_out|rollback(?:ed)?|lock_timeout|conflict)$/i;

export interface OperationIdentity {
  resourceId: string | null; operation: string | null; schema: string | null; table: string | null;
  rowId: string | null; targetKey: string | null; endpoint: string | null; endpointExact?: true; checkEndpointConflict?: true;
}

const emptyIdentity = (): OperationIdentity => ({ resourceId: null, operation: null, schema: null, table: null, rowId: null, targetKey: null, endpoint: null });
export const normalizeLower = (v: unknown): string | null => v == null ? null : (String(v).trim().replace(/\s+/g, ' ').toLowerCase() || null);
export const normalizeExact = (v: unknown): string | null => v == null ? null : (String(v).trim() || null);
const normalizeRawKey = (v: unknown): string | null => v == null ? null : (String(v).length > 0 ? String(v) : null);

function extractResourceIdFromObject(obj: Record<string, unknown> | null): string | null {
  if (!obj) return null;
  const r = obj.resource;
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    const type = normalizeLower((r as any).type), id = normalizeExact((r as any).id);
    if (type && id) return `${type}:${id}`;
  }
  for (const [prefix, a, b] of [['instance', 'instanceId', 'instance_id'], ['server', 'serverId', 'server_id'], ['network_device', 'networkDeviceId', 'network_device_id']] as const) {
    const id = normalizeExact(obj[a] ?? obj[b]);
    if (id) return `${prefix}:${id}`;
  }
  return null;
}

function splitTableSchema(lhs: string): { schema: string | null; table: string | null } {
  const dot = lhs.lastIndexOf('.');
  return dot > 0 && dot < lhs.length - 1 ? { schema: lhs.slice(0, dot).trim() || null, table: lhs.slice(dot + 1).trim() || null } : { schema: null, table: lhs || null };
}

function parsePlaintextIdentity(text: string): OperationIdentity {
  const inst = /\binstance(?:_?id)?\s*[:=]\s*([A-Za-z0-9_-]+)/i.exec(text), srv = /\bserver(?:_?id)?\s*[:=]\s*([A-Za-z0-9_-]+)/i.exec(text), dev = /\bnetwork_?device(?:_?id)?\s*[:=]\s*([A-Za-z0-9_-]+)/i.exec(text);
  const resourceId = inst ? `instance:${inst[1]}` : srv ? `server:${srv[1]}` : dev ? `network_device:${dev[1]}` : null;
  let schema: string | null = null, table: string | null = null, rowId: string | null = null, targetKey: string | null = null;
  const tm = /\btarget\s*[:=]\s*([^\s;,]+)/i.exec(text);
  if (tm) {
    const raw = tm[1].trim(), col = raw.lastIndexOf(':');
    if (col > 0 && col < raw.length - 1) {
      rowId = raw.slice(col + 1).trim() || null;
      ({ schema, table } = splitTableSchema(raw.slice(0, col).trim()));
    }
    targetKey = raw;
  }
  const ep = /\b(?:endpoint|path|url)\s*[:=]\s*([^\s;,]+)/i.exec(text)?.[1]?.trim();
  const endpoint = ep ? normalizeActionCheckEndpoint(ep) : null;
  const opM = /\b(?:operation|action)\s*[:=]\s*((?:(?![;\n]|\s+[a-zA-Z_][a-zA-Z0-9_]*\s*[:=]).)+)/i.exec(text);
  let operation = opM ? normalizeLower(opM[1]) : null;
  if (!operation) {
    for (const seg of text.split(';').map(s => s.trim()).filter(Boolean)) {
      if (!/^(?:error|err)\s*:/i.test(seg) && !/^[a-zA-Z_][a-zA-Z0-9_]*\s*[:=]/.test(seg) && /[a-zA-Z\u4e00-\u9fff]/.test(seg)) { operation = normalizeLower(seg); break; }
    }
  }
  return { resourceId, operation, schema, table, rowId, targetKey, endpoint };
}

const ENDPOINT_KEYS = ['url', 'probeUrl', 'checkUrl', 'healthUrl', 'endpoint', 'path', 'route'] as const;
const parsePort = (raw: unknown) => typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
const qualifyEndpoint = (val: string, ctx: { portNum: number; host: string | null; scheme: string } | null) => {
  const norm = normalizeActionCheckEndpoint(val);
  if (norm.startsWith('/') && ctx) return ctx.host ? normalizeActionCheckEndpoint(`${ctx.scheme}://${ctx.host}:${ctx.portNum}${norm}`) : `:${ctx.portNum}${norm}`;
  return norm;
};

export function extractOperationIdentity(raw: unknown): OperationIdentity {
  if (typeof raw === 'string') return parsePlaintextIdentity(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyIdentity();
  const obj = raw as Record<string, unknown>;
  const dataObj = obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data) ? obj.data as Record<string, unknown> : null;
  const rawTarget = obj.target ?? dataObj?.target;
  const targetObj = rawTarget && typeof rawTarget === 'object' && !Array.isArray(rawTarget) ? rawTarget as Record<string, unknown> : null;
  const resourceId = extractResourceIdFromObject(obj) ?? extractResourceIdFromObject(dataObj) ?? extractResourceIdFromObject(targetObj);
  const operation = normalizeLower(obj.operation ?? dataObj?.operation ?? (typeof obj.check === 'string' ? obj.check : undefined) ?? (typeof obj.probe === 'string' ? obj.probe : undefined));
  const unit = normalizeExact(targetObj?.unit ?? obj.unit ?? dataObj?.unit ?? targetObj?.service ?? obj.service ?? dataObj?.service);
  const portNum = parsePort(targetObj?.port ?? obj.port ?? dataObj?.port);
  const ctx = Number.isSafeInteger(portNum) && portNum > 0 && portNum <= 65535
    ? { portNum, host: normalizeLower(targetObj?.host ?? obj.host ?? dataObj?.host), scheme: normalizeLower(targetObj?.scheme ?? obj.scheme ?? dataObj?.scheme ?? targetObj?.protocol ?? obj.protocol ?? dataObj?.protocol) ?? 'http' } : null;
  const epCands = new Set<string>();
  for (const c of [targetObj, obj, dataObj]) if (c) for (const k of ENDPOINT_KEYS) { const ex = normalizeExact(c[k]); if (ex) epCands.add(qualifyEndpoint(ex, ctx)); }
  const recEp = reconcileActionCheckEndpoints(epCands);
  let endpoint = recEp.conflict ? null : (recEp.endpoint ?? null);
  let schema = normalizeExact(targetObj?.schema ?? obj.schema ?? dataObj?.schema);
  let table = normalizeExact(targetObj?.table ?? obj.table ?? dataObj?.table);
  if (table && !schema && table.includes('.')) ({ schema, table } = splitTableSchema(table));
  let rowId = normalizeRawKey(targetObj?.id ?? targetObj?.rowId ?? obj.rowId ?? dataObj?.rowId);
  let targetKey: string | null = null;
  if (typeof rawTarget === 'string' && rawTarget.trim()) {
    const col = rawTarget.lastIndexOf(':');
    if (col > 0 && col < rawTarget.length - 1 && !table && !rowId && !/^https?:\/\//i.test(rawTarget)) {
      rowId = normalizeRawKey(rawTarget.slice(col + 1));
      ({ schema, table } = splitTableSchema(rawTarget.slice(0, col).trim()));
      targetKey = rawTarget;
    } else {
      targetKey = rawTarget.trim();
      if ((targetKey.startsWith('/') || /^https?:\/\//i.test(targetKey)) && !endpoint) endpoint = normalizeActionCheckEndpoint(targetKey);
    }
  }
  if (!targetKey && unit) targetKey = unit;
  if (!targetKey) {
    const qt = schema && table ? `${schema}.${table}` : table;
    targetKey = qt && rowId ? `${qt}:${rowId}` : qt ? `table:${qt}` : rowId ? `row:${rowId}` : null;
  }
  return { resourceId, operation, schema, table, rowId, targetKey, endpoint };
}

function extractEndpointContext(obj: Record<string, unknown>) {
  const portNum = parsePort(obj.port);
  return Number.isSafeInteger(portNum) && portNum > 0 && portNum <= 65535
    ? { portNum, host: normalizeLower(obj.host), scheme: normalizeLower(obj.scheme ?? obj.protocol) ?? 'http' } : null;
}

export function extractRawEndpointPaths(value: unknown, depth = 0, out: string[] = [], inheritedCtx: { portNum: number; host: string | null; scheme: string } | null = null): string[] {
  if (depth > 4 || !value || typeof value !== 'object') return out;
  if (Array.isArray(value)) { for (const i of value) extractRawEndpointPaths(i, depth + 1, out, inheritedCtx); return out; }
  const obj = value as Record<string, unknown>;
  const targetObj = obj.target && typeof obj.target === 'object' && !Array.isArray(obj.target) ? obj.target as Record<string, unknown> : null;
  const ctx = extractEndpointContext(obj) ?? (targetObj ? extractEndpointContext(targetObj) : null) ?? inheritedCtx;
  for (const k of ENDPOINT_KEYS) if (typeof obj[k] === 'string' && (obj[k] as string).trim()) out.push(qualifyEndpoint(obj[k] as string, ctx));
  for (const nk of ['target', 'data', 'result', 'output', 'receipt', 'detail', 'check']) if (nk in obj) extractRawEndpointPaths(obj[nk], depth + 1, out, ctx);
  return out;
}

const withoutTerminalSlashes = (ep: string) => { const q = ep.indexOf('?'); return (q === -1 ? ep : ep.slice(0, q)).replace(/\/+$/, '') + (q === -1 ? '' : ep.slice(q)); };

export function reconcileEvidenceCheckEndpoint(identity: OperationIdentity, raw: unknown, storedEndpoint?: unknown, relatedEndpoints: readonly string[] = []): { endpoint?: string; conflict: boolean; legacyEndpointUnresolved?: true } {
  if (identity.checkEndpointConflict) return { conflict: true };
  const legacyEp = raw == null && !identity.endpointExact ? identity.endpoint : null;
  const cands = [...extractRawEndpointPaths(raw), ...relatedEndpoints];
  if (identity.endpoint && !legacyEp) cands.push(identity.endpoint);
  if (identity.targetKey && (isQualifiedActionCheckEndpoint(identity.targetKey) || (!legacyEp && identity.targetKey.startsWith('/')))) cands.push(identity.targetKey);
  if (typeof storedEndpoint === 'string') cands.push(storedEndpoint);
  const check = reconcileActionCheckEndpoints(cands);
  if (!legacyEp || check.conflict) return check;
  if (!check.endpoint) return { conflict: true, legacyEndpointUnresolved: true };
  if (isQualifiedActionCheckEndpoint(legacyEp) && !isQualifiedActionCheckEndpoint(check.endpoint)) {
    return withoutTerminalSlashes(extractActionCheckPathAndQuery(legacyEp)) === withoutTerminalSlashes(check.endpoint) ? { conflict: true, legacyEndpointUnresolved: true } : { conflict: true };
  }
  const cand = isQualifiedActionCheckEndpoint(legacyEp) ? check.endpoint : extractActionCheckPathAndQuery(check.endpoint);
  return withoutTerminalSlashes(legacyEp) === withoutTerminalSlashes(cand) ? check : { conflict: true };
}

export function extractStoredFaultIdentity(raw: unknown, meta?: any): OperationIdentity | null {
  const id = extractOperationIdentity(raw), check = reconcileEvidenceCheckEndpoint(id, raw, meta?.endpoint);
  id.endpoint = check.endpoint ?? null;
  if (check.endpoint) id.endpointExact = true;
  if (check.conflict) id.checkEndpointConflict = true;
  return id.resourceId === null && id.operation === null && id.schema === null && id.table === null && id.rowId === null && id.targetKey === null && id.endpoint === null && !id.checkEndpointConflict ? null : id;
}

export function normalizeStoredFaultIdentity(value: unknown): OperationIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return emptyIdentity();
  const o = value as Record<string, unknown>, rawEp = typeof o.endpoint === 'string' && o.endpoint.trim() ? o.endpoint : null;
  return {
    resourceId: typeof o.resourceId === 'string' && o.resourceId.trim() ? o.resourceId : null,
    operation: normalizeLower(o.operation), schema: normalizeExact(o.schema), table: normalizeExact(o.table),
    rowId: normalizeRawKey(o.rowId), targetKey: normalizeExact(o.targetKey), endpoint: rawEp ? normalizeActionCheckEndpoint(rawEp) : null,
    ...(rawEp && o.endpointExact === true ? { endpointExact: true } : {}), ...(o.checkEndpointConflict === true ? { checkEndpointConflict: true } : {}),
  };
}

export const decodeRawDocument = (value: unknown): unknown => { if (typeof value !== 'string') return value; try { return JSON.parse(value); } catch { return value; } };

export function hasFailureSignal(value: unknown, depth = 0): boolean {
  if (depth > 4 || value == null) return false;
  if (typeof value === 'string') return FAILED_RAW_TEXT.test(value.trim());
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(i => hasFailureSignal(i, depth + 1));
  const o = value as Record<string, unknown>;
  if (o.success === false || o.ok === false
    || (typeof o.status === 'string' && /^(?:error|failed|failure|rejected|aborted|timeout|timed_out)$/i.test(o.status.trim()))
    || (typeof o.error === 'string' && o.error.trim().length > 0) || (o.error && typeof o.error === 'object')
    || (typeof o.outcome === 'string' && FAILED_OUTCOME_CODE.test(o.outcome.trim()))
    || (typeof o.errorCode === 'string' && o.errorCode.trim().length > 0)
    || (typeof o.code === 'string' && /^(?:ER_[A-Z0-9_]+|ENOENT|EACCES|EPERM|ENOSPC|EROFS|EIO|ECONNREFUSED|ECONNRESET|ETIMEDOUT)$/i.test(o.code.trim()))
    || (typeof o.httpStatus === 'number' && o.httpStatus >= 400)) return true;
  return ['data', 'result', 'output', 'receipt', 'detail', 'check'].some(k => k in o && hasFailureSignal(o[k], depth + 1));
}

export const isFailedEvidenceReceipt = (meta: any, raw: any): boolean =>
  hasFailureSignal(raw) || (raw == null && meta?.failureReceipt === true) || (typeof meta?.summary === 'string' && /(?:失败；工具返回未提供可用观测|失败或被阻止)/.test(meta.summary));
