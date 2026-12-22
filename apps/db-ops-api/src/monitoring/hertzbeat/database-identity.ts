export interface DatabaseIdentityFields {
  host?: unknown;
  port?: unknown;
  database_name?: unknown;
  db_type?: unknown;
}

export function normalizeDatabaseHostIdentity(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

export function normalizeDatabasePortIdentity(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && value <= 65535 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/u.test(trimmed)) return null;
    const port = Number(trimmed);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  }
  return null;
}

export function normalizeDatabaseTypeIdentity(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/**
 * Normalize database_name for persistence: null, empty, and whitespace-only
 * values become null (never persisting "" into the nullable column), while
 * non-empty values preserve their characters for physical-occupancy rules.
 */
export function normalizeNullableDatabaseName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.trim().length > 0 ? value : null;
}

/**
 * Normalize database_name for locked-identity equality checks: null, "", and
 * whitespace-only strings all normalize to null; non-empty values are trimmed
 * while preserving case sensitivity.
 */
export function normalizeDatabaseNameIdentity(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Single source of truth for deciding whether an update mutates a database
 * instance's locked monitoring identity (`host`, `port`, `db_type`,
 * `database_name`). Shared by both `instance-database-service` and
 * `inventory-mutations` so both validation layers always agree.
 */
export function isDatabaseIdentityChanged(
  current: DatabaseIdentityFields,
  patch: DatabaseIdentityFields,
): boolean {
  if (patch.host !== undefined) {
    const curHost = normalizeDatabaseHostIdentity(current.host);
    const nextHost = normalizeDatabaseHostIdentity(patch.host);
    if (nextHost === null || curHost === null || nextHost !== curHost) return true;
  }
  if (patch.port !== undefined) {
    const curPort = normalizeDatabasePortIdentity(current.port);
    const nextPort = normalizeDatabasePortIdentity(patch.port);
    if (nextPort === null || curPort === null || nextPort !== curPort) return true;
  }
  if (patch.db_type !== undefined) {
    const curType = normalizeDatabaseTypeIdentity(current.db_type);
    const nextType = normalizeDatabaseTypeIdentity(patch.db_type);
    if (nextType === null || curType === null || nextType !== curType) return true;
  }
  if (patch.database_name !== undefined) {
    if (patch.database_name !== null && typeof patch.database_name !== 'string') return true;
    const curDb = normalizeDatabaseNameIdentity(current.database_name);
    const nextDb = normalizeDatabaseNameIdentity(patch.database_name);
    if (nextDb !== curDb) return true;
  }
  return false;
}
