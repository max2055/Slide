import { canonicalWorkspaceUrl } from "./workbench-routing.ts";
import { DEFAULT_ACCENT_COLOR, accentForeground } from "./accent-color.ts";
import { roleScopesAllow } from "../src/shared/operator-scope-compat.ts";
import { refreshChat } from "./app-chat.ts";
import { scheduleChatScroll } from "./app-scroll.ts";
import { loadAgents, type AgentsState } from "./controllers/agents.ts";
import { loadSessions, type SessionsState } from "./controllers/sessions.ts";
import {
  inferBasePathFromPathname,
  normalizeBasePath,
  normalizePath,
  pathForTab,
  tabFromPath,
  type Tab,
} from "./navigation.ts";
import { applyDensity, type Density } from "./density.ts";
import { setFormatSettings } from "./format-config.ts";
import { applyButtonPalette, primaryFill, type ButtonPalette } from "./btn-palette.ts";
import { getSafeLocalStorage } from "./local-storage.ts";
import { loadSettings, saveSettings, UI_SETTINGS_STORAGE_KEY, type UiSettings } from "./storage.ts";
import { normalizeOptionalString } from "./string-coerce.ts";
import { startThemeTransition, type ThemeTransitionContext } from "./theme-transition.ts";
import { resolveTheme, type ResolvedTheme, type ThemeMode, type ThemeName } from "./theme.ts";
import type { AgentsListResult, AttentionItem } from "./types.ts";
import { resetChatViewState } from "./views/chat.ts";
import { i18n, isSupportedLocale } from "../i18n/index.ts";
import { isSettingsLocation } from "./settings-navigation.ts";

export { setLastActiveSessionKey } from "./app-last-active-session.ts";

type SettingsHost = {
  settings: UiSettings;
  password?: string;
  theme: ThemeName;
  themeMode: ThemeMode;
  themeResolved: ResolvedTheme;
  applySessionKey: string;
  sessionKey: string;
  tab: Tab;
  connected: boolean;
  querySelector?: (selector: string) => Element | null;
  chatHasAutoScrolled: boolean;
  logsAtBottom: boolean;
  eventLog: unknown[];
  eventLogBuffer: unknown[];
  basePath: string;
  agentsList?: AgentsListResult | null;
  agentsSelectedId?: string | null;
  pendingGatewayUrl?: string | null;
  systemThemeCleanup?: (() => void) | null;
  pendingGatewayToken?: string | null;
};

type SettingsAppHost = SettingsHost &
  AgentsState &
  SessionsState & {
    lastError: string | null;
    overviewLogCursor: number | null;
    overviewLogLines: string[];
    attentionItems: AttentionItem[];
    hello: { auth?: { role?: string; scopes?: string[] } } | null;
  };

export function applySettings(host: SettingsHost, next: UiSettings, persist = true) {
  const normalized = {
    ...next,
    lastActiveSessionKey:
      normalizeOptionalString(next.lastActiveSessionKey) ??
      normalizeOptionalString(next.sessionKey) ??
      "",
  };
  host.settings = normalized;
  if (persist) saveSettings(normalized);
  setFormatSettings(normalized);
  if (isSupportedLocale(normalized.locale) && normalized.locale !== i18n.getLocale()) {
    void i18n.setLocale(normalized.locale);
  }
  if (next.theme !== host.theme || next.themeMode !== host.themeMode) {
    host.theme = next.theme;
    host.themeMode = next.themeMode;
  }
  // Startup theme initialization can change the DOM independently of host state.
  // Reassert the loaded preference even when its stored value is unchanged.
  applyResolvedTheme(host, resolveTheme(next.theme, next.themeMode));
  applyBorderRadius(next.borderRadius);
  applyAccentColor(next.accentColor);
  applyDensity(next.fontDensity);
  applySidebarPosition(next.sidebarPosition);
  applyReduceAnimations(next.reduceAnimations);
  applyNavWidth(next.navWidth);
  applyButtonPalette(next.btnPalette as Partial<ButtonPalette> ?? {}, true);
  syncSystemThemeListener(host);
  host.applySessionKey = host.settings.lastActiveSessionKey;
  window.dispatchEvent(new CustomEvent("slide-settings-applied"));
}

function applySessionSelection(host: SettingsHost, session: string) {
  // Keep URL deep-link session selection in memory until history read confirms
  // the session exists; persisting unverified ?session= params poisons future /chat loads.
  host.sessionKey = session;
}

/** Set to true when the token is read from a query string (?token=) instead of a URL fragment. */
export let warnQueryToken = false;

export function applySettingsFromUrl(host: SettingsHost) {
  if (!window.location.search && !window.location.hash) {
    return;
  }
  const url = new URL(window.location.href);
  const params = new URLSearchParams(url.search);
  const hashParams = new URLSearchParams(url.hash.startsWith("#") ? url.hash.slice(1) : url.hash);

  const gatewayUrlRaw = params.get("gatewayUrl") ?? hashParams.get("gatewayUrl");
  const nextGatewayUrl = normalizeOptionalString(gatewayUrlRaw) ?? "";
  const gatewayUrlChanged = Boolean(nextGatewayUrl && nextGatewayUrl !== host.settings.gatewayUrl);
  // Prefer fragment tokens over query tokens. Fragments avoid server-side request
  // logs and referrer leakage; query-param tokens remain a one-time legacy fallback
  // for compatibility with older deep links.
  const queryToken = params.get("token");
  const hashToken = hashParams.get("token");
  const hasTokenParam = hashToken != null || queryToken != null;
  const token = normalizeOptionalString(hashToken ?? queryToken);
  const session = normalizeOptionalString(params.get("session") ?? hashParams.get("session"));
  const shouldResetSessionForToken = Boolean(token && !session && !gatewayUrlChanged);
  let shouldCleanUrl = false;

  if (params.has("token")) {
    params.delete("token");
    shouldCleanUrl = true;
  }

  if (hasTokenParam) {
    if (queryToken != null) {
      warnQueryToken = true;
      console.warn(
        "[slide] Auth token passed as query parameter (?token=). Use URL fragment instead: #token=<token>. Query parameters may appear in server logs.",
      );
    }
    if (token && gatewayUrlChanged) {
      host.pendingGatewayToken = token;
    } else if (token && token !== host.settings.username) {
      applySettings(host, { ...host.settings, username: token });
    }
    hashParams.delete("token");
    shouldCleanUrl = true;
  }

  if (shouldResetSessionForToken) {
    host.sessionKey = "";
    applySettings(host, {
      ...host.settings,
      sessionKey: "",
      lastActiveSessionKey: "",
    });
  }

  if (params.has("password") || hashParams.has("password")) {
    // Never hydrate password from URL params; strip only.
    params.delete("password");
    hashParams.delete("password");
    shouldCleanUrl = true;
  }

  if (session) {
    applySessionSelection(host, session);
  }

  if (gatewayUrlRaw != null) {
    host.pendingGatewayUrl = gatewayUrlChanged ? nextGatewayUrl : null;
    host.pendingGatewayToken = gatewayUrlChanged ? (token ?? null) : null;
    params.delete("gatewayUrl");
    hashParams.delete("gatewayUrl");
    shouldCleanUrl = true;
  }

  if (!shouldCleanUrl) {
    return;
  }
  url.search = params.toString();
  const nextHash = hashParams.toString();
  url.hash = nextHash ? `#${nextHash}` : "";
  updateBrowserHistory(url, true);
}

export function setTab(host: SettingsHost, next: Tab) {
  applyTabSelection(host, next, { refreshPolicy: "always", syncUrl: true });
}

// Count selections rather than comparing tabs: navigating away and back is still intent.
const tabSelectionRevisions = new WeakMap<object, number>();
export function getTabSelectionRevision(host: object): number {
  return tabSelectionRevisions.get(host) ?? 0;
}

function applyThemeTransition(
  host: SettingsHost,
  nextTheme: ResolvedTheme,
  applyTheme: () => void,
  context?: ThemeTransitionContext,
) {
  startThemeTransition({
    nextTheme,
    applyTheme,
    context,
    currentTheme: host.themeResolved,
  });
  syncSystemThemeListener(host);
}

export function setTheme(host: SettingsHost, next: ThemeName, context?: ThemeTransitionContext) {
  applyThemeTransition(
    host,
    resolveTheme(next, host.themeMode),
    () => applySettings(host, { ...host.settings, theme: next }),
    context,
  );
}

export function setThemeMode(
  host: SettingsHost,
  next: ThemeMode,
  context?: ThemeTransitionContext,
) {
  applyThemeTransition(
    host,
    resolveTheme(host.theme, next),
    () => applySettings(host, { ...host.settings, themeMode: next }),
    context,
  );
}

async function refreshAgentsTab(host: SettingsHost, app: SettingsAppHost) {
  await loadAgents(app);
  const agentId =
    host.agentsSelectedId ?? host.agentsList?.defaultId ?? host.agentsList?.agents?.[0]?.id;
  if (!agentId) {
    return;
  }
}

export async function refreshActiveTab(host: SettingsHost) {
  const app = host as unknown as SettingsAppHost;
  switch (host.tab) {
    case "overview":
      await loadOverview(host);
      return;
    case "sessions":
      await loadSessions(app);
      return;
    case "agents":
      await refreshAgentsTab(host, app);
      return;
    case "chat":
      await refreshChat(host as unknown as Parameters<typeof refreshChat>[0]);
      scheduleChatScroll(
        host as unknown as Parameters<typeof scheduleChatScroll>[0],
        !host.chatHasAutoScrolled,
      );
      return;
    case "dashboard":
      // Dashboard subscribes directly to the shared service recovery event.
      return;
    case "instances-db":
    case "servers":
    case "network-devices":
    case "alerts":
    case "reports":
      // Only explicit read refresh entrypoints participate. Never remount a
      // page or replay the failed action; local editors and filters survive.
      const selector = { 'instances-db': 'instances-page', servers: 'servers-page',
        'network-devices': 'network-devices-page', alerts: 'alerts-page', reports: 'reports-page' }[host.tab];
      const page = host.querySelector?.(selector) as (Element & { refreshReadData?: () => Promise<void> }) | null;
      await page?.refreshReadData?.();
      return;
  }
}

export function inferBasePath() {
  if (typeof window === "undefined") {
    return "";
  }
  const configured = window.__SLIDE_CONTROL_UI_BASE_PATH__;
  const normalizedConfigured = normalizeOptionalString(configured);
  if (normalizedConfigured) {
    return normalizeBasePath(normalizedConfigured);
  }
  return inferBasePathFromPathname(window.location.pathname);
}

// One listener per connected app; receiving a storage update must not echo it to
// storage/server, nor replace a tab's active chat/session/navigation state.
const settingsStorageCleanup = new WeakMap<SettingsHost, () => void>();

export function syncThemeWithSettings(host: SettingsHost) {
  settingsStorageCleanup.get(host)?.();
  const onStorage = (event: StorageEvent) => {
    if (event.key !== UI_SETTINGS_STORAGE_KEY || event.storageArea !== window.localStorage) return;
    const next = loadSettings();
    applySettings(host, { ...host.settings,
      theme: next.theme, themeMode: next.themeMode, accentColor: next.accentColor,
      borderRadius: next.borderRadius, fontDensity: next.fontDensity,
      sidebarPosition: next.sidebarPosition, reduceAnimations: next.reduceAnimations,
      navWidth: next.navWidth, locale: next.locale, btnPalette: next.btnPalette,
    }, false);
  };
  window.addEventListener("storage", onStorage);
  settingsStorageCleanup.set(host, () => window.removeEventListener("storage", onStorage));
  host.theme = host.settings.theme ?? "claw";
  host.themeMode = host.settings.themeMode ?? "system";
  applyResolvedTheme(host, resolveTheme(host.theme, host.themeMode));
  applyBorderRadius(host.settings.borderRadius ?? 50);
  applyAccentColor(host.settings.accentColor ?? DEFAULT_ACCENT_COLOR);
  applyDensity(host.settings.fontDensity ?? "standard");
  applySidebarPosition(host.settings.sidebarPosition ?? "left");
  applyReduceAnimations(host.settings.reduceAnimations ?? false);
  applyNavWidth(host.settings.navWidth ?? 258);
  applyButtonPalette(host.settings.btnPalette as Partial<ButtonPalette> ?? {}, true);
  syncSystemThemeListener(host);
}

export function detachThemeListener(host: SettingsHost) {
  settingsStorageCleanup.get(host)?.();
  settingsStorageCleanup.delete(host);
  host.systemThemeCleanup?.();
  host.systemThemeCleanup = null;
}

const BASE_RADII = { sm: 6, md: 10, lg: 14, xl: 20, full: 9999, default: 10 };

export function applyBorderRadius(value: number) {
  if (typeof document === "undefined") {
    return;
  }
  const root = document.documentElement;
  const scale = value / 50;
  root.style.setProperty("--radius-sm", `${Math.round(BASE_RADII.sm * scale)}px`);
  root.style.setProperty("--radius-md", `${Math.round(BASE_RADII.md * scale)}px`);
  root.style.setProperty("--radius-lg", `${Math.round(BASE_RADII.lg * scale)}px`);
  root.style.setProperty("--radius-xl", `${Math.round(BASE_RADII.xl * scale)}px`);
  root.style.setProperty("--radius-full", `${Math.round(BASE_RADII.full * scale)}px`);
  root.style.setProperty("--radius", `${Math.round(BASE_RADII.default * scale)}px`);
}

export function applyResolvedTheme(host: SettingsHost, resolved: ResolvedTheme) {
  host.themeResolved = resolved;
  if (typeof document === "undefined") {
    return;
  }
  const root = document.documentElement;
  const themeMode = resolved.endsWith("light") ? "light" : "dark";
  root.dataset.theme = resolved;
  root.dataset.themeMode = themeMode;
  root.style.colorScheme = themeMode;
  // The legacy entry-point initializer and its system listener still read this
  // key. Keep it aligned so they cannot override an explicit UI preference.
  try {
    const storage = getSafeLocalStorage();
    if (storage?.getItem("app-theme-mode") !== host.themeMode) {
      storage?.setItem("app-theme-mode", host.themeMode);
    }
  } catch { /* blocked storage must not prevent theme application */ }
}

export function applyAccentColor(hex: string) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.style.setProperty("--accent", hex);
  root.style.setProperty("--accent-solid", primaryFill(hex));
  root.style.setProperty("--primary", hex);
  // Preserve existing custom text colors; the new default is already a text blue.
  root.style.setProperty("--accent-text-light", hex.toLowerCase() === DEFAULT_ACCENT_COLOR
    ? DEFAULT_ACCENT_COLOR : "color-mix(in srgb, var(--accent) 60%, black)");
  root.style.setProperty("--accent-foreground", accentForeground(hex));
  root.style.setProperty("--accent-hover", "color-mix(in srgb, var(--accent) 90%, black)");
  root.style.setProperty("--accent-subtle", hex + "26");
  root.style.setProperty("--accent-glow", hex + "40");
  root.style.setProperty("--accent-muted", hex + "cc");
}

export function applySidebarPosition(pos: 'left' | 'right') {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.sidebarPosition = pos;
}

export function applyReduceAnimations(reduce: boolean) {
  if (typeof document === "undefined") return;
  if (reduce) {
    document.documentElement.dataset.reduceAnimations = "";
  } else {
    delete document.documentElement.dataset.reduceAnimations;
  }
}

export function applyNavWidth(width: number) {
  if (typeof document === "undefined") return;
  const clamped = Math.max(200, Math.min(400, width));
  document.documentElement.style.setProperty('--shell-nav-width', `${clamped}px`);
}

function syncSystemThemeListener(host: SettingsHost) {
  // Clean up existing listener if mode is not "system"
  if (host.themeMode !== "system") {
    host.systemThemeCleanup?.();
    host.systemThemeCleanup = null;
    return;
  }

  // Skip if listener already attached for this host
  if (host.systemThemeCleanup) {
    return;
  }

  if (typeof globalThis.matchMedia !== "function") {
    return;
  }

  const mql = globalThis.matchMedia("(prefers-color-scheme: light)");
  const onChange = () => {
    if (host.themeMode !== "system") {
      return;
    }
    applyResolvedTheme(host, resolveTheme(host.theme, "system"));
  };
  if (typeof mql.addEventListener === "function") {
    mql.addEventListener("change", onChange);
    host.systemThemeCleanup = () => mql.removeEventListener("change", onChange);
    return;
  }
  if (typeof mql.addListener === "function") {
    mql.addListener(onChange);
    host.systemThemeCleanup = () => mql.removeListener(onChange);
  }
}

const explicitUrlSessions = new WeakMap<object, boolean>();

export function markSessionFromUrl(host: object, explicit: boolean) {
  explicitUrlSessions.set(host, explicit);
}

export function isSessionFromUrl(host: object): boolean | undefined {
  return explicitUrlSessions.get(host);
}

export function syncTabWithLocation(host: SettingsHost, replace: boolean) {
  if (typeof window === "undefined") {
    return;
  }
  const initialExplicitSession = Boolean(new URL(window.location.href).searchParams.get("session")?.trim());
  markSessionFromUrl(host, initialExplicitSession);
  const canonical = canonicalWorkspaceUrl(new URL(window.location.href), host.basePath);
  if (canonical.href !== window.location.href) window.history.replaceState({}, "", canonical);
  const resolved = tabFromPath(window.location.pathname, host.basePath) ?? "chat";
  setTabFromRoute(host, resolved);
  syncUrlWithTab(host, resolved, replace);
}

export function onPopState(host: SettingsHost) {
  if (typeof window === "undefined") {
    return;
  }
  const canonical = canonicalWorkspaceUrl(new URL(window.location.href), host.basePath);
  if (canonical.href !== window.location.href) window.history.replaceState({}, "", canonical);
  const resolved = tabFromPath(window.location.pathname, host.basePath);
  if (!resolved) {
    return;
  }

  const url = new URL(window.location.href);
  const session = normalizeOptionalString(url.searchParams.get("session"));
  markSessionFromUrl(host, Boolean(session));
  if (session) {
    applySessionSelection(host, session);
  }

  setTabFromRoute(host, resolved);
}

export function setTabFromRoute(host: SettingsHost, next: Tab) {
  applyTabSelection(host, next, { refreshPolicy: "connected" });
}

function updateBrowserHistory(url: URL, replace: boolean) {
  if (replace) {
    return window.history.replaceState(url.href === window.location.href ? window.history.state : {}, "", url.toString());
  }
  return window.history.pushState({}, "", url.toString());
}

function applyTabSelection(
  host: SettingsHost,
  next: Tab,
  options: { refreshPolicy: "always" | "connected"; syncUrl?: boolean },
) {
  if (next === 'attention' || next === 'operations-actions') {
    const u = new URL(window.location.href);
    u.pathname = `${host.basePath}/${next}`;
    const canonical = canonicalWorkspaceUrl(u, host.basePath);
    window.history.replaceState({}, '', canonical);
    next = next === 'attention' ? 'events' : 'investigations';
  }
  tabSelectionRevisions.set(host, getTabSelectionRevision(host) + 1);
  const prev = host.tab;
  host.tab = next;

  // Cleanup chat module state when navigating away from chat
  if (prev === "chat" && next !== "chat") {
    resetChatViewState();
    const deniedHost = host as SettingsHost & { chatAccessDenied?: boolean };
    if (deniedHost.chatAccessDenied) {
      host.sessionKey = "";
      deniedHost.chatAccessDenied = false;
    }
  }

  if (next === "chat") {
    host.chatHasAutoScrolled = false;
  }

  if (options.refreshPolicy === "always" || host.connected) {
    void refreshActiveTab(host);
  }

  if (options.syncUrl) {
    syncUrlWithTab(host, next, false);
  }
}

export function syncUrlWithTab(host: SettingsHost, tab: Tab, replace: boolean) {
  if (typeof window === "undefined") {
    return;
  }
  const targetPath = normalizePath(pathForTab(tab, host.basePath));
  const currentPath = normalizePath(window.location.pathname);
  const url = new URL(window.location.href);
  if (!replace && currentPath !== targetPath && currentPath === normalizePath(pathForTab('health-center', host.basePath))
    && (url.searchParams.get('view') === 'observations' || ['evidence', 'internal-events'].includes(url.searchParams.get('section') ?? ''))) {
    for (const key of ['view', 'section', 'event', 'from', 'to', 'component']) url.searchParams.delete(key);
  }
  const activeEventContext = tab === 'events' && currentPath === targetPath
    && url.searchParams.get('view') === 'aggregate' && url.searchParams.get('eventList') === 'active';
  if (tab !== 'investigations' && !activeEventContext) url.searchParams.delete('investigation');
  if (!replace && url.searchParams.has('resource')) {
    url.searchParams.delete('resource');
    url.searchParams.delete('from');
    url.searchParams.delete('to');
    url.searchParams.delete('returnTo');
    if (url.searchParams.get('view') === 'events') url.searchParams.delete('view');
  }
  if (!replace && tab === 'events' && url.searchParams.get('tab') === 'events') {
    url.searchParams.delete('tab');
  }

  if (tab === "chat" && host.sessionKey) {
    url.searchParams.set("session", host.sessionKey);
  } else {
    url.searchParams.delete("session");
  }

  const keepSettingsChildPath = tab === "settings" && isSettingsLocation(currentPath);
  if (currentPath !== targetPath && !keepSettingsChildPath) {
    url.searchParams.delete("detailTab");
    url.pathname = targetPath;
  }

  updateBrowserHistory(url, replace);
  if (!replace) window.dispatchEvent(new CustomEvent('slide-url-sync'));
}

export function syncUrlWithSessionKey(host: SettingsHost, sessionKey: string, replace: boolean) {
  if (typeof window === "undefined") {
    return;
  }
  const url = new URL(window.location.href);
  url.searchParams.set("session", sessionKey);
  updateBrowserHistory(url, replace);
}

export async function loadOverview(host: SettingsHost) {
  const app = host as SettingsAppHost;
  // DirectAdapter has no raw log stream. Do not retain stale Gateway logs.
  app.overviewLogLines = [];
  app.overviewLogCursor = 0;
  await loadSessions(app);
  buildAttentionItems(app);
}

export function hasOperatorReadAccess(
  auth: { role?: string; scopes?: readonly string[] } | null,
): boolean {
  if (!auth?.scopes) {
    return false;
  }
  return roleScopesAllow({
    role: auth.role ?? "operator",
    requestedScopes: ["operator.read"],
    allowedScopes: auth.scopes,
  });
}

export function hasSlidePermission(
  permissions: Set<string> | null | undefined,
  required: string | undefined,
): boolean {
  if (!required) return true; // No requirement = always visible
  if (!permissions) return false;
  // Wildcard matching
  if (permissions.has('*')) return true;
  if (required === 'view_dashboard') {
    return [
      'view_dashboard',
      '*:view',
      'instance:view',
      'instance:*',
      'servers:view',
      'servers:*',
      'network_devices:view',
      'network_devices:*',
    ].some((permission) => permissions.has(permission));
  }
  if (permissions.has(required)) return true;
  // Resource-level wildcard: instance:view matches permission set containing instance:*
  const colonIdx = required.indexOf(':');
  if (colonIdx !== -1) {
    const resourcePrefix = required.substring(0, colonIdx) + ':*';
    if (permissions.has(resourcePrefix)) return true;
  }
  return false;
}

export function sqlConsoleAccess(permissions: Set<string> | null | undefined) {
  const canViewInstance = hasSlidePermission(permissions, 'instance:view');
  return {
    canQuery: hasSlidePermission(permissions, 'instance:query'),
    canViewAudit: canViewInstance && hasSlidePermission(permissions, 'sql:view'),
    canSubmitAudit: canViewInstance && hasSlidePermission(permissions, 'sql:audit'),
  };
}

function buildAttentionItems(host: SettingsAppHost) {
  const items: AttentionItem[] = [];

  if (host.lastError) {
    items.push({
      severity: "error",
      icon: "x",
      title: "Gateway Error",
      description: host.lastError,
    });
  }

  const hello = host.hello;
  const auth = (hello as { auth?: { role?: string; scopes?: string[] } } | null)?.auth ?? null;
  if (auth?.scopes && !hasOperatorReadAccess(auth)) {
    items.push({
      severity: "warning",
      icon: "key",
      title: "Missing operator.read scope",
      description:
        "This connection does not have the operator.read scope. Some features may be unavailable.",
      href: "https://slide-ops.com/docs",
      external: true,
    });
  }

  host.attentionItems = items;
}
