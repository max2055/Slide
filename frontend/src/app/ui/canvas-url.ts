const A2UI_PATH = "/__slide__/a2ui";
const CANVAS_HOST_PATH = "/__slide__/canvas";
const CANVAS_CAPABILITY_PATH_PREFIX = "/__slide__/cap";

const isCanvasHttpPath = (pathname: string): boolean =>
  pathname === CANVAS_HOST_PATH || pathname.startsWith(`${CANVAS_HOST_PATH}/`) || pathname === A2UI_PATH || pathname.startsWith(`${A2UI_PATH}/`);

function sanitizeCanvasEntryUrl(rawEntryUrl: string, allowExternalEmbedUrls = false): string | undefined {
  try {
    const entry = new URL(rawEntryUrl, "http://localhost");
    if (entry.origin !== "http://localhost") {
      return allowExternalEmbedUrls && (entry.protocol === "http:" || entry.protocol === "https:") ? entry.toString() : undefined;
    }
    return isCanvasHttpPath(entry.pathname) ? `${entry.pathname}${entry.search}${entry.hash}` : undefined;
  } catch { return undefined; }
}

export function resolveCanvasIframeUrl(entryUrl: string | undefined, canvasHostUrl?: string | null, allowExternalEmbedUrls = false): string | undefined {
  const rawEntryUrl = entryUrl?.trim();
  if (!rawEntryUrl) return undefined;
  const safeEntryUrl = sanitizeCanvasEntryUrl(rawEntryUrl, allowExternalEmbedUrls);
  if (!safeEntryUrl || !canvasHostUrl?.trim()) return safeEntryUrl;
  try {
    const scopedHostUrl = new URL(canvasHostUrl);
    const scopedPrefix = scopedHostUrl.pathname.replace(/\/+$/, "");
    if (!scopedPrefix.startsWith(CANVAS_CAPABILITY_PATH_PREFIX)) return safeEntryUrl;
    const entry = new URL(safeEntryUrl, scopedHostUrl.origin);
    if (!isCanvasHttpPath(entry.pathname)) return safeEntryUrl;
    Object.assign(entry, { protocol: scopedHostUrl.protocol, username: scopedHostUrl.username, password: scopedHostUrl.password, host: scopedHostUrl.host, pathname: `${scopedPrefix}${entry.pathname}` });
    return entry.toString();
  } catch { return safeEntryUrl; }
}
