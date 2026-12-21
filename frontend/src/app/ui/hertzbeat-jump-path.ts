export const HERTZBEAT_JUMP_PATH = '/hertzbeat-jump';

export function normalizeJumpBasePath(raw?: string): string {
  if (!raw) return '';
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, '');
  return trimmed ? `/${trimmed}` : '';
}

export function isHertzBeatJumpPath(pathname: string, basePath?: string): boolean {
  const normalized = (pathname.trim() || '/').replace(/\/+$/, '') || '/';
  const base = normalizeJumpBasePath(basePath);
  const expected = base ? `${base}${HERTZBEAT_JUMP_PATH}` : HERTZBEAT_JUMP_PATH;
  return normalized.toLowerCase() === expected.toLowerCase();
}

export function parseHertzBeatMonitorId(raw: string | null): number | null {
  if (!raw || !/^[1-9]\d{0,15}$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function buildHertzBeatJumpPath(
  monitorId: number,
  expectedOrigin?: string | null,
  basePath?: string,
): string {
  const base = normalizeJumpBasePath(basePath);
  const path = base ? `${base}${HERTZBEAT_JUMP_PATH}` : HERTZBEAT_JUMP_PATH;
  const params = new URLSearchParams({ monitorId: String(monitorId) });
  if (expectedOrigin) {
    try {
      const parsed = new URL(expectedOrigin.trim());
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password && parsed.origin !== 'null') {
        params.set('expectedOrigin', parsed.origin);
      }
    } catch {
      // Omit invalid origin; the jump route always resolves the target origin from the server.
    }
  }
  return `${path}?${params.toString()}`;
}

export type HertzBeatJumpTarget = 'monitors';

export function parseHertzBeatJumpTarget(raw: string | null): HertzBeatJumpTarget | null {
  return raw === 'monitors' ? 'monitors' : null;
}

export function buildHertzBeatTargetJumpPath(
  target: HertzBeatJumpTarget,
  expectedOrigin?: string | null,
  basePath?: string,
): string {
  const base = normalizeJumpBasePath(basePath);
  const path = base ? `${base}${HERTZBEAT_JUMP_PATH}` : HERTZBEAT_JUMP_PATH;
  const params = new URLSearchParams({ target });
  if (expectedOrigin) {
    try {
      const parsed = new URL(expectedOrigin.trim());
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password && parsed.origin !== 'null') {
        params.set('expectedOrigin', parsed.origin);
      }
    } catch {
      // Omit invalid origin; the jump route always resolves the target origin from the server.
    }
  }
  return `${path}?${params.toString()}`;
}
