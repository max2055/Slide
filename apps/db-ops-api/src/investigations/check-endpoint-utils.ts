/** Pure URL/endpoint normalization helpers for investigation evidence classification & feedback. */
export function normalizeActionCheckEndpoint(value: string): string {
  const trimmed = value.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return `${parsed.origin.toLowerCase()}${parsed.pathname}${parsed.search}`;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function isQualifiedActionCheckEndpoint(value: string): boolean {
  const normalized = normalizeActionCheckEndpoint(value);
  return /^https?:\/\//i.test(normalized) || /^:\d+\//.test(normalized);
}

export function extractActionCheckPathAndQuery(value: string): string {
  const normalized = normalizeActionCheckEndpoint(value);
  if (/^https?:\/\//i.test(normalized)) {
    try {
      const parsed = new URL(normalized);
      return `${parsed.pathname}${parsed.search}`;
    } catch {
      // fall through
    }
  }
  return /^:\d+(\/.*)$/.exec(normalized)?.[1] ?? normalized;
}

export function reconcileActionCheckEndpoints(
  values: Iterable<string>,
): { endpoint?: string; conflict: boolean } {
  const normalized = [...values].map(v => normalizeActionCheckEndpoint(v)).filter(Boolean);
  const uniqueQualified = new Set(normalized.filter(isQualifiedActionCheckEndpoint));
  const uniqueRelative = new Set(normalized.filter(v => !isQualifiedActionCheckEndpoint(v)));
  if (uniqueQualified.size > 1) return { conflict: true };
  if (uniqueQualified.size === 1) {
    const [onlyQualified] = [...uniqueQualified];
    const expectedPathAndQuery = extractActionCheckPathAndQuery(onlyQualified);
    for (const rel of uniqueRelative) {
      if (rel !== expectedPathAndQuery) return { conflict: true };
    }
    return { endpoint: onlyQualified, conflict: false };
  }
  if (uniqueRelative.size > 1) return { conflict: true };
  return { endpoint: uniqueRelative.size === 1 ? [...uniqueRelative][0] : undefined, conflict: false };
}

export function extractActionCheckPath(value: string): string {
  return extractActionCheckPathAndQuery(value).split('?', 1)[0];
}

export function normalizeActionCheckOperation(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}
