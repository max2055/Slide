import {
  extractActionCheckPathAndQuery,
  isQualifiedActionCheckEndpoint,
  normalizeActionCheckEndpoint,
  reconcileActionCheckEndpoints,
} from '../operations/actions/evidence-adapter.js';

export const FAILED_RAW_TEXT = /^(?:Error:|.*(?:ER_LOCK_NOWAIT|ER_LOCK_WAIT_TIMEOUT|ER_LOCK_DEADLOCK|ETIMEDOUT|ECONNREFUSED|ENOENT|EACCES|ENOSPC|EPERM|EROFS|EIO))/i;
export const FAILED_OUTCOME_CODE = /^(?:ER_[A-Z0-9_]+|fail(?:ed|ure)?|error|aborted|rejected|denied|blocked|timeout|timed_out|rollback(?:ed)?|lock_timeout|conflict)$/i;

export interface OperationIdentity {
  resourceId: string | null;
  operation: string | null;
  schema: string | null;
  table: string | null;
  rowId: string | null;
  targetKey: string | null;
  endpoint: string | null;
  endpointExact?: true;
  checkEndpointConflict?: true;
}

export function normalizeLower(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim().replace(/\s+/g, ' ').toLowerCase();
  return text ? text : null;
}

export function normalizeExact(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text ? text : null;
}

function normalizeRawKey(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value);
  return text.length > 0 ? text : null;
}

function extractResourceIdFromObject(obj: Record<string, unknown> | null): string | null {
  if (!obj) return null;
  const rawResource = obj.resource;
  if (rawResource && typeof rawResource === 'object' && !Array.isArray(rawResource)) {
    const res = rawResource as Record<string, unknown>;
    const type = normalizeLower(res.type);
    const id = normalizeExact(res.id);
    if (type && id) return `${type}:${id}`;
  }
  const instanceId = normalizeExact(obj.instanceId ?? obj.instance_id);
  if (instanceId) return `instance:${instanceId}`;
  const serverId = normalizeExact(obj.serverId ?? obj.server_id);
  if (serverId) return `server:${serverId}`;
  const deviceId = normalizeExact(obj.networkDeviceId ?? obj.network_device_id);
  if (deviceId) return `network_device:${deviceId}`;
  return null;
}

function parsePlaintextIdentity(text: string): OperationIdentity {
  let resourceId: string | null = null;
  const instMatch = /\binstance(?:_?id)?\s*[:=]\s*([A-Za-z0-9_-]+)/i.exec(text);
  const srvMatch = /\bserver(?:_?id)?\s*[:=]\s*([A-Za-z0-9_-]+)/i.exec(text);
  const devMatch = /\bnetwork_?device(?:_?id)?\s*[:=]\s*([A-Za-z0-9_-]+)/i.exec(text);
  if (instMatch) resourceId = `instance:${instMatch[1]}`;
  else if (srvMatch) resourceId = `server:${srvMatch[1]}`;
  else if (devMatch) resourceId = `network_device:${devMatch[1]}`;

  let schema: string | null = null;
  let table: string | null = null;
  let rowId: string | null = null;
  let targetKey: string | null = null;
  const targetMatch = /\btarget\s*[:=]\s*([^\s;,]+)/i.exec(text);
  if (targetMatch) {
    const rawTarget = targetMatch[1].trim();
    const colonIdx = rawTarget.lastIndexOf(':');
    if (colonIdx > 0 && colonIdx < rawTarget.length - 1) {
      const lhs = rawTarget.slice(0, colonIdx).trim();
      rowId = rawTarget.slice(colonIdx + 1).trim() || null;
      const dotIdx = lhs.lastIndexOf('.');
      if (dotIdx > 0 && dotIdx < lhs.length - 1) {
        schema = lhs.slice(0, dotIdx).trim() || null;
        table = lhs.slice(dotIdx + 1).trim() || null;
      } else {
        table = lhs || null;
      }
    }
    targetKey = rawTarget;
  }

  const endpointMatch = /\b(?:endpoint|path|url)\s*[:=]\s*([^\s;,]+)/i.exec(text);
  const endpoint = endpointMatch?.[1]?.trim() ? normalizeActionCheckEndpoint(endpointMatch[1].trim()) : null;

  let operation: string | null = null;
  const opMatch = /\b(?:operation|action)\s*[:=]\s*((?:(?![;\n]|\s+[a-zA-Z_][a-zA-Z0-9_]*\s*[:=]).)+)/i.exec(text);
  if (opMatch) {
    operation = normalizeLower(opMatch[1]);
  } else {
    // Parse semicolon-delimited diagnostic receipts such as:
    // "Error: ER_LOCK_NOWAIT; instance=101; settle order 1; target=db.orders:1; state=pending"
    const segments = text.split(';').map(s => s.trim()).filter(Boolean);
    for (const seg of segments) {
      if (/^(?:error|err)\s*:/i.test(seg)) continue;
      if (/^[a-zA-Z_][a-zA-Z0-9_]*\s*[:=]/.test(seg)) continue;
      if (/[a-zA-Z\u4e00-\u9fff]/.test(seg)) {
        operation = normalizeLower(seg);
        break;
      }
    }
  }
  return { resourceId, operation, schema, table, rowId, targetKey, endpoint };
}

export function extractOperationIdentity(raw: unknown): OperationIdentity {
  if (typeof raw === 'string') return parsePlaintextIdentity(raw);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { resourceId: null, operation: null, schema: null, table: null, rowId: null, targetKey: null, endpoint: null };
  }
  const obj = raw as Record<string, unknown>;
  const dataObj = (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data))
    ? obj.data as Record<string, unknown> : null;
  const rawTarget = obj.target ?? dataObj?.target;
  const targetObj = (rawTarget && typeof rawTarget === 'object' && !Array.isArray(rawTarget))
    ? rawTarget as Record<string, unknown> : null;
  const resourceId = extractResourceIdFromObject(obj)
    ?? extractResourceIdFromObject(dataObj)
    ?? extractResourceIdFromObject(targetObj);
  const rawOperation = obj.operation ?? dataObj?.operation
    ?? (typeof obj.check === 'string' ? obj.check : undefined)
    ?? (typeof obj.probe === 'string' ? obj.probe : undefined);
  const operation = normalizeLower(rawOperation);
  const unit = normalizeExact(targetObj?.unit ?? obj.unit ?? dataObj?.unit ?? targetObj?.service ?? obj.service ?? dataObj?.service);
  const rawPort = targetObj?.port ?? obj.port ?? dataObj?.port;
  const portNum = typeof rawPort === 'number' ? rawPort : typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim()) ? Number(rawPort.trim()) : NaN;
  const rawHost = normalizeLower(targetObj?.host ?? obj.host ?? dataObj?.host);
  const rawScheme = normalizeLower(targetObj?.scheme ?? obj.scheme ?? dataObj?.scheme ?? targetObj?.protocol ?? obj.protocol ?? dataObj?.protocol) ?? 'http';
  const endpointCandidates = new Set<string>();
  const qualifyCandidate = (rawVal: unknown): void => {
    const exact = normalizeExact(rawVal);
    if (!exact) return;
    let norm = normalizeActionCheckEndpoint(exact);
    if (norm.startsWith('/') && Number.isSafeInteger(portNum) && portNum > 0 && portNum <= 65535) {
      norm = rawHost
        ? normalizeActionCheckEndpoint(`${rawScheme}://${rawHost}:${portNum}${norm}`)
        : `:${portNum}${norm}`;
    }
    endpointCandidates.add(norm);
  };
  for (const container of [targetObj, obj, dataObj]) {
    if (!container) continue;
    for (const key of ['url', 'probeUrl', 'checkUrl', 'healthUrl', 'endpoint', 'path', 'route']) {
      qualifyCandidate(container[key]);
    }
  }
  const reconciledEndpoint = reconcileActionCheckEndpoints(endpointCandidates);
  let endpoint = reconciledEndpoint.conflict ? null : (reconciledEndpoint.endpoint ?? null);
  let schema = normalizeExact(targetObj?.schema ?? obj.schema ?? dataObj?.schema);
  let table = normalizeExact(targetObj?.table ?? obj.table ?? dataObj?.table);
  if (table && !schema && table.includes('.')) {
    const dotIdx = table.lastIndexOf('.');
    schema = table.slice(0, dotIdx).trim() || null;
    table = table.slice(dotIdx + 1).trim() || null;
  }
  // Preserve exact case and leading/trailing spaces for structured primary keys (e.g., "B17" vs " B17").
  let rowId = normalizeRawKey(targetObj?.id ?? targetObj?.rowId ?? obj.rowId ?? dataObj?.rowId);
  let targetKey: string | null = null;
  if (typeof rawTarget === 'string' && rawTarget.trim()) {
    const colonIdx = rawTarget.lastIndexOf(':');
    if (colonIdx > 0 && colonIdx < rawTarget.length - 1 && !table && !rowId && !/^https?:\/\//i.test(rawTarget)) {
      const lhs = rawTarget.slice(0, colonIdx).trim();
      rowId = normalizeRawKey(rawTarget.slice(colonIdx + 1));
      const dotIdx = lhs.lastIndexOf('.');
      if (dotIdx > 0 && dotIdx < lhs.length - 1) {
        schema = lhs.slice(0, dotIdx).trim() || null;
        table = lhs.slice(dotIdx + 1).trim() || null;
      } else {
        table = lhs || null;
      }
      targetKey = rawTarget;
    } else {
      targetKey = rawTarget.trim();
      if ((targetKey.startsWith('/') || /^https?:\/\//i.test(targetKey)) && !endpoint) {
        endpoint = normalizeActionCheckEndpoint(targetKey);
      }
    }
  }
  if (!targetKey && unit) {
    targetKey = unit;
  }
  if (!targetKey) {
    const qualifiedTable = schema && table ? `${schema}.${table}` : table;
    if (qualifiedTable && rowId) targetKey = `${qualifiedTable}:${rowId}`;
    else if (qualifiedTable) targetKey = `table:${qualifiedTable}`;
    else if (rowId) targetKey = `row:${rowId}`;
  }
  return { resourceId, operation, schema, table, rowId, targetKey, endpoint };
}

function extractEndpointContext(obj: Record<string, unknown>): { portNum: number; host: string | null; scheme: string } | null {
  const rawPort = obj.port;
  const portNum = typeof rawPort === 'number'
    ? rawPort
    : typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim())
      ? Number(rawPort.trim())
      : NaN;
  if (!Number.isSafeInteger(portNum) || portNum <= 0 || portNum > 65535) return null;
  const host = normalizeLower(obj.host);
  const scheme = normalizeLower(obj.scheme ?? obj.protocol) ?? 'http';
  return { portNum, host, scheme };
}
export function extractRawEndpointPaths(
  value: unknown,
  depth = 0,
  out: string[] = [],
  inheritedCtx: { portNum: number; host: string | null; scheme: string } | null = null,
): string[] {
  if (depth > 4 || !value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) extractRawEndpointPaths(item, depth + 1, out, inheritedCtx);
    return out;
  }
  const obj = value as Record<string, unknown>;
  const targetObj = obj.target && typeof obj.target === 'object' && !Array.isArray(obj.target)
    ? obj.target as Record<string, unknown>
    : null;
  const effectiveCtx = extractEndpointContext(obj)
    ?? (targetObj ? extractEndpointContext(targetObj) : null)
    ?? inheritedCtx;
  for (const key of ['endpoint', 'path', 'route', 'url', 'probeUrl', 'checkUrl', 'healthUrl']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      let norm = normalizeActionCheckEndpoint(val);
      if (norm.startsWith('/') && effectiveCtx) {
        norm = effectiveCtx.host
          ? normalizeActionCheckEndpoint(`${effectiveCtx.scheme}://${effectiveCtx.host}:${effectiveCtx.portNum}${norm}`)
          : `:${effectiveCtx.portNum}${norm}`;
      }
      out.push(norm);
    }
  }
  for (const nestedKey of ['target', 'data', 'result', 'output', 'receipt', 'detail', 'check']) {
    if (nestedKey in obj) extractRawEndpointPaths(obj[nestedKey], depth + 1, out, effectiveCtx);
  }
  return out;
}
function withoutTerminalSlashes(endpoint: string): string {
  const queryAt = endpoint.indexOf('?');
  const path = queryAt === -1 ? endpoint : endpoint.slice(0, queryAt);
  return path.replace(/\/+$/, '') + (queryAt === -1 ? '' : endpoint.slice(queryAt));
}

export function reconcileEvidenceCheckEndpoint(
  identity: OperationIdentity,
  raw: unknown,
  storedEndpoint?: unknown,
  relatedEndpoints: readonly string[] = [],
): { endpoint?: string; conflict: boolean; legacyEndpointUnresolved?: true } {
  if (identity.checkEndpointConflict) return { conflict: true };
  const legacyEndpoint = raw == null && !identity.endpointExact ? identity.endpoint : null;
  const candidates = [...extractRawEndpointPaths(raw), ...relatedEndpoints];
  if (identity.endpoint && !legacyEndpoint) candidates.push(identity.endpoint);
  const target = identity.targetKey;
  if (target && (isQualifiedActionCheckEndpoint(target) || (!legacyEndpoint && target.startsWith('/')))) candidates.push(target);
  if (typeof storedEndpoint === 'string') candidates.push(storedEndpoint);
  const check = reconcileActionCheckEndpoints(candidates);
  if (!legacyEndpoint || check.conflict) return check;
  // Older normalized-only values may have lost the terminal slash. Use them
  // to check retained provenance, never to choose an exact endpoint.
  if (!check.endpoint) return { conflict: true, legacyEndpointUnresolved: true };
  if (isQualifiedActionCheckEndpoint(legacyEndpoint) && !isQualifiedActionCheckEndpoint(check.endpoint)) {
    return withoutTerminalSlashes(extractActionCheckPathAndQuery(legacyEndpoint)) === withoutTerminalSlashes(check.endpoint)
      ? { conflict: true, legacyEndpointUnresolved: true }
      : { conflict: true };
  }
  const candidate = isQualifiedActionCheckEndpoint(legacyEndpoint) ? check.endpoint : extractActionCheckPathAndQuery(check.endpoint);
  return withoutTerminalSlashes(legacyEndpoint) === withoutTerminalSlashes(candidate) ? check : { conflict: true };
}

export function extractStoredFaultIdentity(raw: unknown, meta?: any): OperationIdentity | null {
  const identity = extractOperationIdentity(raw);
  const check = reconcileEvidenceCheckEndpoint(identity, raw, meta?.endpoint);
  identity.endpoint = check.endpoint ?? null;
  if (check.endpoint) identity.endpointExact = true;
  if (check.conflict) identity.checkEndpointConflict = true;
  if (
    identity.resourceId === null
    && identity.operation === null
    && identity.schema === null
    && identity.table === null
    && identity.rowId === null
    && identity.targetKey === null
    && identity.endpoint === null
    && !identity.checkEndpointConflict
  ) {
    return null;
  }
  return identity;
}

export function normalizeStoredFaultIdentity(value: unknown): OperationIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { resourceId: null, operation: null, schema: null, table: null, rowId: null, targetKey: null, endpoint: null };
  }
  const obj = value as Record<string, unknown>;
  const rawEndpoint = typeof obj.endpoint === 'string' && obj.endpoint.trim() ? obj.endpoint : null;
  return {
    resourceId: typeof obj.resourceId === 'string' && obj.resourceId.trim() ? obj.resourceId : null,
    operation: normalizeLower(obj.operation),
    schema: normalizeExact(obj.schema),
    table: normalizeExact(obj.table),
    rowId: normalizeRawKey(obj.rowId),
    targetKey: normalizeExact(obj.targetKey),
    endpoint: rawEndpoint ? normalizeActionCheckEndpoint(rawEndpoint) : null,
    ...(rawEndpoint && obj.endpointExact === true ? { endpointExact: true } : {}),
    ...(obj.checkEndpointConflict === true ? { checkEndpointConflict: true } : {}),
  };
}

export function decodeRawDocument(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function hasFailureSignal(value: unknown, depth = 0): boolean {
  if (depth > 4 || value === null || value === undefined) return false;
  if (typeof value === 'string') return FAILED_RAW_TEXT.test(value.trim());
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(item => hasFailureSignal(item, depth + 1));
  const obj = value as Record<string, unknown>;
  if (obj.success === false || obj.ok === false) return true;
  if (typeof obj.status === 'string' && /^(?:error|failed|failure|rejected|aborted|timeout|timed_out)$/i.test(obj.status.trim())) return true;
  if (typeof obj.error === 'string' && obj.error.trim().length > 0) return true;
  if (obj.error && typeof obj.error === 'object') return true;
  if (typeof obj.outcome === 'string' && FAILED_OUTCOME_CODE.test(obj.outcome.trim())) return true;
  if (typeof obj.errorCode === 'string' && obj.errorCode.trim().length > 0) return true;
  if (typeof obj.code === 'string' && /^(?:ER_[A-Z0-9_]+|ENOENT|EACCES|EPERM|ENOSPC|EROFS|EIO|ECONNREFUSED|ECONNRESET|ETIMEDOUT)$/i.test(obj.code.trim())) return true;
  if (typeof obj.httpStatus === 'number' && obj.httpStatus >= 400) return true;
  for (const key of ['data', 'result', 'output', 'receipt', 'detail', 'check']) {
    if (key in obj && hasFailureSignal(obj[key], depth + 1)) return true;
  }
  return false;
}

export function isFailedEvidenceReceipt(meta: any, raw: any): boolean {
  if (hasFailureSignal(raw)) return true;
  if ((raw === null || raw === undefined) && meta?.failureReceipt === true) return true;
  if (typeof meta?.summary === 'string' && /(?:失败；工具返回未提供可用观测|失败或被阻止)/.test(meta.summary)) return true;
  return false;
}
