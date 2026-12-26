/** Strict request-body field validators preventing silent dropping of undeclared fields. */
const WARNED = new Set<string>();
const INVALID_BODY = '请求体必须是 JSON 对象，不能为 null、数组或原始值；请提供对象请求体';

function isPlainObject(body: unknown): body is Record<string, unknown> {
  if (body === null || typeof body !== 'object') return false;
  const proto = Object.getPrototypeOf(body);
  return proto === Object.prototype || proto === null;
}

export function warnUnknown(body: unknown, allowedFields: string[], endpoint: string): { error: string } | null {
  if (!isPlainObject(body)) return { error: INVALID_BODY };
  const unknown = Object.keys(body).filter((k) => !allowedFields.includes(k));
  if (unknown.length > 0) {
    const key = `${endpoint}:${unknown.sort().join(',')}`;
    if (!WARNED.has(key)) {
      WARNED.add(key);
      console.warn(`[strict-body] ${endpoint} 收到未知字段: ${unknown.join(', ')}。允许的字段: ${allowedFields.join(', ')}`);
    }
  }
  return null;
}

export type StrictBodyResult<T extends Record<string, unknown>> =
  | { body: T; error: null }
  | { body: null; error: { error: string } };

export function strictBody<T extends Record<string, unknown>>(
  rawBody: unknown, allowedFields: string[], endpoint: string, guidance?: Record<string, string>,
): StrictBodyResult<T> {
  if (!isPlainObject(rawBody)) return { body: null, error: { error: INVALID_BODY } };
  const unknown = Object.keys(rawBody).filter((k) => !allowedFields.includes(k));
  if (unknown.length > 0) {
    const plainFields = unknown.filter((k) => !guidance?.[k]);
    const messages: string[] = [];
    if (plainFields.length > 0) messages.push(`未知字段: ${plainFields.join(', ')}`);
    for (const f of unknown.filter((k) => guidance?.[k])) messages.push(`字段 "${f}" 不被 ${endpoint} 接受。${guidance![f]}`);
    messages.push(`允许的字段: ${allowedFields.join(', ')}`);
    return { body: null, error: { error: messages.join('；') } };
  }
  return { body: rawBody as unknown as T, error: null };
}

export function rejectUnknown(
  body: unknown, allowedFields: string[], endpoint: string, guidance?: Record<string, string>,
): string | null {
  return strictBody(body, allowedFields, endpoint, guidance).error?.error || null;
}
