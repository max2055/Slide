import { canonicalWorkspaceUrl } from "./workbench-routing.ts";
import { DEFAULT_ACCENT_COLOR, accentForeground } from "./accent-color.ts";
import { refreshChat } from "./app-chat.ts";
import { scheduleChatScroll } from "./app-scroll.ts";
import { type AgentsState } from "./controllers/agents.ts";
import { loadSessions, type SessionsState } from "./controllers/sessions.ts";
import { inferBasePathFromPathname, normalizeBasePath, normalizePath, pathForTab, tabFromPath, type Tab } from "./navigation.ts";
import { applyDensity } from "./density.ts";
import { setFormatSettings } from "./format-config.ts";
import { applyButtonPalette, primaryFill, type ButtonPalette } from "./btn-palette.ts";
import { loadSettings, saveSettings, UI_SETTINGS_STORAGE_KEY, type UiSettings } from "./storage.ts";
import { normalizeOptionalString } from "./string-coerce.ts";
import type { AgentsListResult, AttentionItem } from "./types.ts";
import { resetChatViewState } from "./views/chat.ts";
import { i18n, isSupportedLocale } from "../i18n/index.ts";
import { isSettingsLocation } from "./settings-navigation.ts";

export { setLastActiveSessionKey } from "./app-last-active-session.ts";

type SettingsHost = {
  settings: UiSettings; password?: string; applySessionKey: string; sessionKey: string; tab: Tab; connected: boolean;
  querySelector?: (selector: string) => Element | null; chatHasAutoScrolled: boolean; logsAtBottom: boolean;
  eventLog: unknown[]; eventLogBuffer: unknown[]; basePath: string;
  agentsList?: AgentsListResult | null; agentsSelectedId?: string | null;
};
type SettingsAppHost = SettingsHost & AgentsState & SessionsState & {
  lastError: string | null; overviewLogCursor: number | null; overviewLogLines: string[];
  attentionItems: AttentionItem[]; hello: { auth?: { role?: string; scopes?: string[] } } | null;
};

function applyVisualSettings(s: UiSettings) {
  applyResolvedTheme();
  applyBorderRadius(s.borderRadius ?? 50);
  applyAccentColor(s.accentColor ?? DEFAULT_ACCENT_COLOR);
  applyDensity(s.fontDensity ?? "standard");
  applySidebarPosition(s.sidebarPosition ?? "left");
  applyReduceAnimations(s.reduceAnimations ?? false);
  applyNavWidth(s.navWidth ?? 258);
  applyButtonPalette((s.btnPalette as Partial<ButtonPalette>) ?? {}, true);
}

export function applySettings(host: SettingsHost, next: UiSettings, persist = true) {
  const normalized = { ...next, lastActiveSessionKey: normalizeOptionalString(next.lastActiveSessionKey) ?? normalizeOptionalString(next.sessionKey) ?? "" };
  host.settings = normalized;
  if (persist) saveSettings(normalized);
  setFormatSettings(normalized);
  if (isSupportedLocale(normalized.locale) && normalized.locale !== i18n.getLocale()) void i18n.setLocale(normalized.locale);
  applyVisualSettings(next);
  host.applySessionKey = host.settings.lastActiveSessionKey;
  window.dispatchEvent(new CustomEvent("slide-settings-applied"));
}

export let warnQueryToken = false;

export function applySettingsFromUrl(host: SettingsHost) {
  if (!window.location.search && !window.location.hash) return;
  const url = new URL(window.location.href);
  const params = new URLSearchParams(url.search);
  const hashParams = new URLSearchParams(url.hash.startsWith("#") ? url.hash.slice(1) : url.hash);
  const queryToken = params.get("token"), hashToken = hashParams.get("token");
  const token = normalizeOptionalString(hashToken ?? queryToken);
  const session = normalizeOptionalString(params.get("session") ?? hashParams.get("session"));
  let shouldCleanUrl = false;

  if (params.has("token")) { params.delete("token"); shouldCleanUrl = true; }
  if (hashToken != null || queryToken != null) {
    if (queryToken != null) {
      warnQueryToken = true;
      console.warn("[slide] Auth token passed as query parameter (?token=). Use URL fragment instead: #token=<token>. Query parameters may appear in server logs.");
    }
    if (token && token !== host.settings.username) applySettings(host, { ...host.settings, username: token });
    hashParams.delete("token");
    shouldCleanUrl = true;
  }
  if (token && !session) {
    host.sessionKey = "";
    applySettings(host, { ...host.settings, sessionKey: "", lastActiveSessionKey: "" });
  }
  for (const key of ["password", "gatewayUrl"]) {
    if (params.has(key) || hashParams.has(key)) { params.delete(key); hashParams.delete(key); shouldCleanUrl = true; }
  }
  if (session) host.sessionKey = session;
  if (!shouldCleanUrl) return;
  url.search = params.toString();
  const nextHash = hashParams.toString();
  url.hash = nextHash ? `#${nextHash}` : "";
  updateBrowserHistory(url, true);
}

export function setTab(host: SettingsHost, next: Tab) {
  applyTabSelection(host, next, { refreshPolicy: "always", syncUrl: true });
}

const tabSelectionRevisions = new WeakMap<object, number>();
export function getTabSelectionRevision(host: object): number { return tabSelectionRevisions.get(host) ?? 0; }

const REFRESH_SELECTORS: Partial<Record<Tab, string>> = {
  "instances-db": "instances-page", servers: "servers-page", "network-devices": "network-devices-page",
  "more-monitors": "more-monitors-page", alerts: "event-center-page", events: "event-center-page", reports: "reports-page",
};

export async function refreshActiveTab(host: SettingsHost) {
  if (host.tab === "chat") {
    await refreshChat(host as unknown as Parameters<typeof refreshChat>[0]);
    scheduleChatScroll(host as unknown as Parameters<typeof scheduleChatScroll>[0], !host.chatHasAutoScrolled);
    return;
  }
  const selector = REFRESH_SELECTORS[host.tab];
  if (!selector) return;
  const page = host.querySelector?.(selector) as (Element & { refreshReadData?: () => Promise<void> }) | null;
  await page?.refreshReadData?.();
}

export function inferBasePath() {
  if (typeof window === "undefined") return "";
  const configured = normalizeOptionalString(window.__SLIDE_CONTROL_UI_BASE_PATH__);
  return configured ? normalizeBasePath(configured) : inferBasePathFromPathname(window.location.pathname);
}

const settingsStorageCleanup = new WeakMap<SettingsHost, () => void>();

export function syncThemeWithSettings(host: SettingsHost) {
  settingsStorageCleanup.get(host)?.();
  const onStorage = (event: StorageEvent) => {
    if (event.key !== UI_SETTINGS_STORAGE_KEY || event.storageArea !== window.localStorage) return;
    const next = loadSettings();
    applySettings(host, {
      ...host.settings, theme: next.theme, themeMode: next.themeMode, accentColor: next.accentColor,
      borderRadius: next.borderRadius, fontDensity: next.fontDensity, sidebarPosition: next.sidebarPosition,
      reduceAnimations: next.reduceAnimations, navWidth: next.navWidth, locale: next.locale, btnPalette: next.btnPalette,
    }, false);
  };
  window.addEventListener("storage", onStorage);
  settingsStorageCleanup.set(host, () => window.removeEventListener("storage", onStorage));
  applyVisualSettings(host.settings);
}

export function detachThemeListener(host: SettingsHost) {
  settingsStorageCleanup.get(host)?.();
  settingsStorageCleanup.delete(host);
}

const BASE_RADII: ReadonlyArray<[string, number]> = [["--radius-sm", 6], ["--radius-md", 10], ["--radius-lg", 14], ["--radius-xl", 20], ["--radius-full", 9999], ["--radius", 10]];

export function applyBorderRadius(value: number) {
  if (typeof document === "undefined") return;
  const scale = value / 50;
  for (const [prop, base] of BASE_RADII) document.documentElement.style.setProperty(prop, `${Math.round(base * scale)}px`);
}

export function applyResolvedTheme() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = "light"; root.dataset.themeMode = "light"; root.style.colorScheme = "light";
}

export function applyAccentColor(hex: string) {
  if (typeof document === "undefined") return;
  const s = document.documentElement.style;
  s.setProperty("--accent", hex);
  s.setProperty("--accent-solid", primaryFill(hex));
  s.setProperty("--primary", hex);
  s.setProperty("--accent-text-light", hex.toLowerCase() === DEFAULT_ACCENT_COLOR ? DEFAULT_ACCENT_COLOR : "color-mix(in srgb, var(--accent) 60%, black)");
  s.setProperty("--accent-foreground", accentForeground(hex));
  s.setProperty("--accent-hover", "color-mix(in srgb, var(--accent) 90%, black)");
  s.setProperty("--accent-subtle", hex + "26");
  s.setProperty("--accent-glow", hex + "40");
  s.setProperty("--accent-muted", hex + "cc");
}

export function applySidebarPosition(pos: "left" | "right") {
  if (typeof document !== "undefined") document.documentElement.dataset.sidebarPosition = pos;
}

export function applyReduceAnimations(reduce: boolean) {
  if (typeof document === "undefined") return;
  if (reduce) document.documentElement.dataset.reduceAnimations = "";
  else delete document.documentElement.dataset.reduceAnimations;
}

export function applyNavWidth(width: number) {
  if (typeof document !== "undefined") document.documentElement.style.setProperty("--shell-nav-width", `${Math.max(200, Math.min(400, width))}px`);
}

const explicitUrlSessions = new WeakMap<object, boolean>();
export const markSessionFromUrl = (host: object, explicit: boolean) => explicitUrlSessions.set(host, explicit);
export const isSessionFromUrl = (host: object): boolean | undefined => explicitUrlSessions.get(host);

export function syncTabWithLocation(host: SettingsHost, replace: boolean) {
  if (typeof window === "undefined") return;
  markSessionFromUrl(host, Boolean(new URL(window.location.href).searchParams.get("session")?.trim()));
  const canonical = canonicalWorkspaceUrl(new URL(window.location.href), host.basePath);
  if (canonical.href !== window.location.href) window.history.replaceState({}, "", canonical);
  const resolved = tabFromPath(window.location.pathname, host.basePath) ?? "chat";
  setTabFromRoute(host, resolved);
  syncUrlWithTab(host, resolved, replace);
}

export function onPopState(host: SettingsHost) {
  if (typeof window === "undefined") return;
  const canonical = canonicalWorkspaceUrl(new URL(window.location.href), host.basePath);
  if (canonical.href !== window.location.href) window.history.replaceState({}, "", canonical);
  const resolved = tabFromPath(window.location.pathname, host.basePath);
  if (!resolved) return;
  const session = normalizeOptionalString(new URL(window.location.href).searchParams.get("session"));
  markSessionFromUrl(host, Boolean(session));
  if (session) host.sessionKey = session;
  setTabFromRoute(host, resolved);
}

export function setTabFromRoute(host: SettingsHost, next: Tab) {
  applyTabSelection(host, next, { refreshPolicy: "connected" });
}

function updateBrowserHistory(url: URL, replace: boolean) {
  if (replace) return window.history.replaceState(url.href === window.location.href ? window.history.state : {}, "", url.toString());
  return window.history.pushState({}, "", url.toString());
}

function applyTabSelection(host: SettingsHost, next: Tab, options: { refreshPolicy: "always" | "connected"; syncUrl?: boolean }) {
  if (next === 'attention') {
    const u = new URL(window.location.href); u.pathname = `${host.basePath}/${next}`;
    window.history.replaceState({}, '', canonicalWorkspaceUrl(u, host.basePath));
    next = 'events';
  }
  tabSelectionRevisions.set(host, getTabSelectionRevision(host) + 1);
  const prev = host.tab;
  host.tab = next;
  if (prev === "chat" && next !== "chat") {
    resetChatViewState();
    const deniedHost = host as SettingsHost & { chatAccessDenied?: boolean };
    if (deniedHost.chatAccessDenied) { host.sessionKey = ""; deniedHost.chatAccessDenied = false; }
  }
  if (next === "chat") host.chatHasAutoScrolled = false;
  if (options.refreshPolicy === "always" || host.connected) void refreshActiveTab(host);
  if (options.syncUrl) syncUrlWithTab(host, next, false);
}

export function syncUrlWithTab(host: SettingsHost, tab: Tab, replace: boolean) {
  if (typeof window === "undefined") return;
  const targetPath = normalizePath(pathForTab(tab, host.basePath)), currentPath = normalizePath(window.location.pathname);
  const url = new URL(window.location.href);
  if (!replace && currentPath !== targetPath && currentPath === normalizePath(pathForTab('health-center', host.basePath))
    && (url.searchParams.get('view') === 'observations' || ['evidence', 'internal-events'].includes(url.searchParams.get('section') ?? ''))) {
    for (const key of ['view', 'section', 'event', 'from', 'to', 'component']) url.searchParams.delete(key);
  }
  const activeEventContext = tab === 'events' && currentPath === targetPath && url.searchParams.get('view') === 'aggregate' && url.searchParams.get('eventList') === 'active';
  if (tab !== 'investigations' && !activeEventContext) url.searchParams.delete('investigation');
  if (!replace && url.searchParams.has('resource')) {
    for (const key of ['resource', 'from', 'to', 'returnTo']) url.searchParams.delete(key);
    if (url.searchParams.get('view') === 'events') url.searchParams.delete('view');
  }
  if (!replace && tab === 'events' && url.searchParams.get('tab') === 'events') url.searchParams.delete('tab');
  if (tab === "chat" && host.sessionKey) url.searchParams.set("session", host.sessionKey); else url.searchParams.delete("session");
  if (tab !== 'more-monitor-detail') url.searchParams.delete('monitorId');
  if (currentPath !== targetPath && !(tab === "settings" && isSettingsLocation(currentPath))) {
    url.searchParams.delete("detailTab");
    url.pathname = targetPath;
  }
  updateBrowserHistory(url, replace);
  if (!replace) window.dispatchEvent(new CustomEvent('slide-url-sync'));
}

export function syncUrlWithSessionKey(host: SettingsHost, sessionKey: string, replace: boolean) {
  if (typeof window === "undefined") return;
  if (host.tab && host.tab !== "chat") return;
  const url = new URL(window.location.href);
  url.searchParams.set("session", sessionKey);
  updateBrowserHistory(url, replace);
}

export async function loadOverview(host: SettingsHost) {
  const app = host as SettingsAppHost;
  app.overviewLogLines = []; app.overviewLogCursor = 0;
  await loadSessions(app);
  app.attentionItems = app.lastError ? [{ severity: "error", icon: "x", title: "Gateway Error", description: app.lastError }] : [];
}

const DASHBOARD_PERMS = ['view_dashboard', '*:view', 'instance:view', 'instance:*', 'servers:view', 'servers:*', 'network_devices:view', 'network_devices:*'];

export function hasSlidePermission(permissions: Set<string> | null | undefined, required: string | undefined): boolean {
  if (!required) return true;
  if (!permissions) return false;
  if (permissions.has('*')) return true;
  if (required === 'view_dashboard') return DASHBOARD_PERMS.some(p => permissions.has(p));
  if (permissions.has(required)) return true;
  const colonIdx = required.indexOf(':');
  return colonIdx !== -1 && permissions.has(required.substring(0, colonIdx) + ':*');
}

export function hasTier2MonitorPermission(permissions: Set<string> | null | undefined): boolean {
  if (!permissions) return false;
  return permissions.has('*') || permissions.has('*:*') || permissions.has('*:view')
    || hasSlidePermission(permissions, 'metric:view') || hasSlidePermission(permissions, 'config:view') || hasSlidePermission(permissions, 'admin:*');
}

export function sqlConsoleAccess(permissions: Set<string> | null | undefined) {
  return { canQuery: hasSlidePermission(permissions, 'instance:query') };
}
