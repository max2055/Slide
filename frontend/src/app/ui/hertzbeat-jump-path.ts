export const HERTZBEAT_JUMP_PATH = '/hertzbeat-jump';
export type HertzBeatJumpTarget = 'monitors';

export function normalizeJumpBasePath(raw?: string): string {
  const trimmed = raw?.trim().replace(/^\/+|\/+$/g, '') ?? '';
  return trimmed ? `/${trimmed}` : '';
}

export function isHertzBeatJumpPath(pathname: string, basePath?: string): boolean {
  const normalized = (pathname.trim() || '/').replace(/\/+$/, '') || '/';
  const base = normalizeJumpBasePath(basePath);
  return normalized.toLowerCase() === (base ? `${base}${HERTZBEAT_JUMP_PATH}` : HERTZBEAT_JUMP_PATH).toLowerCase();
}

export function parseHertzBeatMonitorId(raw: string | null): number | null {
  if (!raw || !/^[1-9]\d{0,15}$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export const parseHertzBeatJumpTarget = (raw: string | null): HertzBeatJumpTarget | null => (raw === 'monitors' ? 'monitors' : null);

function buildJumpUrl(params: Record<string, string>, expectedOrigin?: string | null, basePath?: string): string {
  const base = normalizeJumpBasePath(basePath);
  const query = new URLSearchParams(params);
  if (expectedOrigin) {
    try {
      const parsed = new URL(expectedOrigin.trim());
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password && parsed.origin !== 'null') {
        query.set('expectedOrigin', parsed.origin);
      }
    } catch { /* jump route resolves origin from server */ }
  }
  return `${base ? `${base}${HERTZBEAT_JUMP_PATH}` : HERTZBEAT_JUMP_PATH}?${query.toString()}`;
}

export const buildHertzBeatJumpPath = (monitorId: number, expectedOrigin?: string | null, basePath?: string): string =>
  buildJumpUrl({ monitorId: String(monitorId) }, expectedOrigin, basePath);

export const buildHertzBeatTargetJumpPath = (target: HertzBeatJumpTarget, expectedOrigin?: string | null, basePath?: string): string =>
  buildJumpUrl({ target }, expectedOrigin, basePath);
