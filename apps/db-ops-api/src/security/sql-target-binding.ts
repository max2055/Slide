/**
 * Canonical target-database resolution and matching rules shared across
 * SQL approval submission, intent locking, and driver execution.
 */

export function resolveEffectiveTargetDatabase(
  dbType: string,
  instanceDefaultDatabase: string | null | undefined,
  username: string | null | undefined,
  explicitTargetDatabase?: string | null,
): string | null {
  const explicit = typeof explicitTargetDatabase === 'string' && explicitTargetDatabase.trim()
    ? explicitTargetDatabase.trim()
    : null;
  if (explicit) return explicit;
  const normalizedType = String(dbType || '').trim().toLowerCase();
  if (normalizedType === 'oracle') {
    return typeof username === 'string' && username.trim() ? username.trim().toUpperCase() : null;
  }
  return typeof instanceDefaultDatabase === 'string' && instanceDefaultDatabase.trim()
    ? instanceDefaultDatabase.trim()
    : null;
}

export function targetDatabaseMatches(dbType: string, left: string, right: string): boolean {
  const normalizedType = String(dbType || '').trim().toLowerCase();
  if (normalizedType === 'oracle') {
    return left.toUpperCase() === right.toUpperCase();
  }
  return left === right;
}
