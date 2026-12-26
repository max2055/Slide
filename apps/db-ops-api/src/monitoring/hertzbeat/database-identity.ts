export interface DatabaseIdentityFields { host?: unknown; port?: unknown; database_name?: unknown; db_type?: unknown; }

const normalizeLower = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const n = value.trim().toLowerCase();
  return n.length > 0 ? n : null;
};

export const normalizeDatabaseHostIdentity = normalizeLower;
export const normalizeDatabaseTypeIdentity = normalizeLower;

export function normalizeDatabasePortIdentity(value: unknown): number | null {
  const port = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/u.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

export const normalizeNullableDatabaseName = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value : null;

export function normalizeDatabaseNameIdentity(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isDatabaseIdentityChanged(current: DatabaseIdentityFields, patch: DatabaseIdentityFields): boolean {
  if (patch.host !== undefined) {
    const cur = normalizeDatabaseHostIdentity(current.host), next = normalizeDatabaseHostIdentity(patch.host);
    if (next === null || cur === null || next !== cur) return true;
  }
  if (patch.port !== undefined) {
    const cur = normalizeDatabasePortIdentity(current.port), next = normalizeDatabasePortIdentity(patch.port);
    if (next === null || cur === null || next !== cur) return true;
  }
  if (patch.db_type !== undefined) {
    const cur = normalizeDatabaseTypeIdentity(current.db_type), next = normalizeDatabaseTypeIdentity(patch.db_type);
    if (next === null || cur === null || next !== cur) return true;
  }
  if (patch.database_name !== undefined) {
    if (patch.database_name !== null && typeof patch.database_name !== 'string') return true;
    if (normalizeDatabaseNameIdentity(patch.database_name) !== normalizeDatabaseNameIdentity(current.database_name)) return true;
  }
  return false;
}
