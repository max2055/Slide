import { DEFAULT_ACCENT_COLOR } from "./accent-color.ts";
import { isSupportedLocale } from "../i18n/index.ts";
import { getSafeLocalStorage } from "./local-storage.ts";
import { inferBasePathFromPathname, normalizeBasePath } from "./navigation.ts";
import { isLegacyMainSessionKey } from "./session-key.ts";
import { normalizeOptionalString } from "./string-coerce.ts";

export function migrateVisibleTabs(tabs: string[]): string[] {
  return [...new Set(tabs.map(tab => tab === 'attention' ? 'events' : tab === 'operations-actions' ? 'investigations' : tab))];
}

export const UI_SETTINGS_STORAGE_KEY = "slide.control.settings.v1:default";
const LEGACY_SETTINGS_KEY = "slide.control.settings.v1";
const USERNAME_KEY = "slide.control.username.v1";

export const BORDER_RADIUS_STOPS = [0, 25, 50, 75, 100] as const;
export type BorderRadiusStop = (typeof BORDER_RADIUS_STOPS)[number];

export type UiSettings = {
  gatewayUrl: string;
  username: string;
  sessionKey: string;
  lastActiveSessionKey: string;
  theme: string;
  themeMode: "light";
  chatFocusMode: boolean;
  chatShowThinking: boolean;
  chatShowToolCalls: boolean;
  splitRatio: number;
  navCollapsed: boolean;
  navWidth: number;
  navGroupsCollapsed: Record<string, boolean>;
  borderRadius: number;
  locale?: string;
  fontDensity: 'compact' | 'standard' | 'comfortable';
  sidebarPosition: 'left' | 'right';
  reduceAnimations: boolean;
  accentColor: string;
  defaultTab: string;
  visibleTabs: string[];
  visibleTabsConfigured?: boolean;
  defaultPageSize: number;
  dateFormat: 'relative' | 'absolute';
  timezone: string;
  autoRefreshEnabled: boolean;
  autoRefreshInterval: number;
  notificationEnabled: boolean;
  notifySeverity: string[];
  defaultModel: string;
  btnPalette?: Record<string, string>;
  floatingAssistantSkin: string;
  floatingAssistantPosition: { x: number; y: number } | null;
};

const snapBorderRadius = (value: number): BorderRadiusStop =>
  BORDER_RADIUS_STOPS.reduce((best, stop) => Math.abs(value - stop) < Math.abs(value - best) ? stop : best, BORDER_RADIUS_STOPS[0]);
const validateDensity = (v: unknown): v is UiSettings['fontDensity'] => v === 'compact' || v === 'standard' || v === 'comfortable';
const boolOr = (v: unknown, fb: boolean) => typeof v === 'boolean' ? v : fb;
const strOr = (v: unknown, fb: string) => typeof v === 'string' ? v : fb;
const nonEmptyStrOr = (v: unknown, fb: string) => typeof v === 'string' && v ? v : fb;
const posNumOr = (v: unknown, fb: number) => typeof v === 'number' && v > 0 ? v : fb;
const objOr = <T extends Record<string, unknown>>(v: unknown, fb: T) => typeof v === 'object' && v !== null ? v as T : fb;
const normalizePersistedChatSessionKey = (value: unknown) => {
  const key = normalizeOptionalString(value) ?? "";
  return isLegacyMainSessionKey(key) ? "" : key;
};

function deriveDefaultGatewayUrl(): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const configured = typeof window !== "undefined" && normalizeOptionalString(window.__SLIDE_CONTROL_UI_BASE_PATH__);
  const basePath = configured ? normalizeBasePath(configured) : inferBasePathFromPathname(location.pathname);
  return `${proto}://${location.host}${basePath}/agent-ws`;
}

function loadUsername(): string {
  try { return normalizeOptionalString(getSafeLocalStorage()?.getItem(USERNAME_KEY)) ?? ""; } catch { return ""; }
}

function persistUsername(username: string) {
  try {
    const storage = getSafeLocalStorage();
    if (!storage) return;
    const normalized = normalizeOptionalString(username) ?? "";
    if (normalized) storage.setItem(USERNAME_KEY, normalized);
    else storage.removeItem(USERNAME_KEY);
  } catch { /* best-effort */ }
}

function mergeSharedPrefs(raw: Record<string, unknown>, base: UiSettings, strictLocal: boolean): UiSettings {
  const hasVisibleTabs = Array.isArray(raw.visibleTabs);
  return {
    ...base,
    theme: "light",
    themeMode: "light",
    chatFocusMode: boolOr(raw.chatFocusMode, base.chatFocusMode),
    chatShowThinking: boolOr(raw.chatShowThinking, base.chatShowThinking),
    chatShowToolCalls: boolOr(raw.chatShowToolCalls, base.chatShowToolCalls),
    borderRadius: typeof raw.borderRadius === "number"
      ? (strictLocal ? (raw.borderRadius >= 0 && raw.borderRadius <= 100 ? snapBorderRadius(raw.borderRadius) : base.borderRadius) : raw.borderRadius)
      : base.borderRadius,
    locale: strictLocal
      ? (typeof raw.locale === "string" && isSupportedLocale(raw.locale) ? raw.locale : undefined)
      : (typeof raw.locale === "string" && raw.locale ? raw.locale : base.locale),
    fontDensity: validateDensity(raw.fontDensity) ? raw.fontDensity : base.fontDensity,
    sidebarPosition: raw.sidebarPosition === "left" || raw.sidebarPosition === "right" ? raw.sidebarPosition : base.sidebarPosition,
    reduceAnimations: boolOr(raw.reduceAnimations, base.reduceAnimations),
    accentColor: nonEmptyStrOr(raw.accentColor, base.accentColor),
    defaultTab: strOr(raw.defaultTab, base.defaultTab),
    visibleTabsConfigured: strictLocal
      ? raw.visibleTabsConfigured === true
      : (hasVisibleTabs ? raw.visibleTabsConfigured === true : base.visibleTabsConfigured),
    visibleTabs: hasVisibleTabs ? migrateVisibleTabs(raw.visibleTabs as string[]) : base.visibleTabs,
    navWidth: typeof raw.navWidth === "number" && (!strictLocal || (raw.navWidth >= 200 && raw.navWidth <= 400)) ? raw.navWidth : base.navWidth,
    defaultPageSize: posNumOr(raw.defaultPageSize, base.defaultPageSize),
    dateFormat: raw.dateFormat === "relative" || raw.dateFormat === "absolute" ? raw.dateFormat : base.dateFormat,
    timezone: strOr(raw.timezone, base.timezone),
    autoRefreshEnabled: boolOr(raw.autoRefreshEnabled, base.autoRefreshEnabled),
    autoRefreshInterval: strictLocal ? posNumOr(raw.autoRefreshInterval, base.autoRefreshInterval) : (typeof raw.autoRefreshInterval === "number" ? raw.autoRefreshInterval : base.autoRefreshInterval),
    notificationEnabled: boolOr(raw.notificationEnabled, base.notificationEnabled),
    notifySeverity: Array.isArray(raw.notifySeverity) ? raw.notifySeverity as string[] : base.notifySeverity,
    defaultModel: strOr(raw.defaultModel, base.defaultModel),
    btnPalette: typeof raw.btnPalette === "object" && raw.btnPalette !== null ? raw.btnPalette as Record<string, string> : (strictLocal ? undefined : base.btnPalette),
    floatingAssistantSkin: nonEmptyStrOr(raw.floatingAssistantSkin, base.floatingAssistantSkin),
    floatingAssistantPosition: parseFloatingPosition(raw.floatingAssistantPosition, base.floatingAssistantPosition),
  };
}

function parseFloatingPosition(
  raw: unknown,
  fallback: { x: number; y: number } | null,
): { x: number; y: number } | null {
  if (raw === null) return null;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const pos = raw as Record<string, unknown>;
    if (typeof pos.x === "number" && Number.isFinite(pos.x) && typeof pos.y === "number" && Number.isFinite(pos.y)) {
      return { x: pos.x, y: pos.y };
    }
  }
  return fallback;
}

export function loadSettings(): UiSettings {
  const storage = getSafeLocalStorage();
  const defaults: UiSettings = {
    gatewayUrl: deriveDefaultGatewayUrl(), username: loadUsername(), sessionKey: "", lastActiveSessionKey: "",
    theme: "light", themeMode: "light", chatFocusMode: false, chatShowThinking: true, chatShowToolCalls: true,
    splitRatio: 0.6, navCollapsed: false, navWidth: 220, navGroupsCollapsed: {}, borderRadius: 50,
    fontDensity: "standard", sidebarPosition: "left", reduceAnimations: false, accentColor: DEFAULT_ACCENT_COLOR,
    defaultTab: "dashboard", visibleTabs: [], defaultPageSize: 50, dateFormat: "absolute", timezone: "",
    autoRefreshEnabled: true, autoRefreshInterval: 30, notificationEnabled: true, notifySeverity: ["critical", "warning"], defaultModel: "",
    floatingAssistantSkin: "squircle5", floatingAssistantPosition: null,
  };
  try {
    const raw = storage?.getItem(UI_SETTINGS_STORAGE_KEY) ?? storage?.getItem(LEGACY_SETTINGS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      ...mergeSharedPrefs(parsed, defaults, true),
      gatewayUrl: defaults.gatewayUrl,
      username: loadUsername(),
      sessionKey: normalizePersistedChatSessionKey(parsed.sessionKey),
      lastActiveSessionKey: normalizePersistedChatSessionKey(parsed.lastActiveSessionKey),
      splitRatio: typeof parsed.splitRatio === "number" && parsed.splitRatio >= 0.4 && parsed.splitRatio <= 0.7 ? parsed.splitRatio : defaults.splitRatio,
      navCollapsed: boolOr(parsed.navCollapsed, defaults.navCollapsed),
      navGroupsCollapsed: objOr(parsed.navGroupsCollapsed, defaults.navGroupsCollapsed),
    };
  } catch { return defaults; }
}

const SERVER_PREF_KEYS = [
  "theme", "themeMode", "chatFocusMode", "chatShowThinking", "chatShowToolCalls", "borderRadius",
  "fontDensity", "sidebarPosition", "reduceAnimations", "accentColor", "defaultTab", "visibleTabs",
  "navWidth", "defaultPageSize", "dateFormat", "timezone", "autoRefreshEnabled", "autoRefreshInterval",
  "notificationEnabled", "notifySeverity", "defaultModel", "floatingAssistantSkin", "floatingAssistantPosition",
] as const;

function buildServerPrefsPayload(s: UiSettings): Record<string, unknown> {
  const out: Record<string, unknown> = { locale: s.locale ?? "", visibleTabsConfigured: s.visibleTabsConfigured === true };
  for (const k of SERVER_PREF_KEYS) out[k] = s[k];
  if (s.btnPalette) out.btnPalette = s.btnPalette;
  return out;
}

export function saveSettings(next: UiSettings) {
  persistUsername(next.username);
  const storage = getSafeLocalStorage();
  const { username: _u, ...rest } = next;
  const persisted = { ...rest, visibleTabsConfigured: next.visibleTabsConfigured === true };
  if (!next.locale) delete persisted.locale;
  if (!next.btnPalette) delete persisted.btnPalette;
  const serialized = JSON.stringify(persisted);
  try {
    storage?.setItem(UI_SETTINGS_STORAGE_KEY, serialized);
    storage?.setItem(LEGACY_SETTINGS_KEY, serialized);
  } catch { /* best-effort */ }
  void syncPreferencesToServer(next);
}

let pendingPrefSync: Promise<void> = Promise.resolve();
let prefSyncVersion = 0;

function syncPreferencesToServer(settings: UiSettings) {
  const version = ++prefSyncVersion;
  const payload = buildServerPrefsPayload(settings);
  pendingPrefSync = pendingPrefSync
    .catch(() => {})
    .then(async () => {
      // Skip superseded snapshots so rapid edits never overwrite newer state on the server.
      if (version !== prefSyncVersion) return;
      try {
        if (!getSafeLocalStorage()?.getItem('token')) return;
        const { preferencesAPI } = await import('../../api/preferences.ts');
        await preferencesAPI.savePreferences(payload);
      } catch { /* local storage is authoritative for immediate use */ }
    });
}

export async function syncPreferencesFromServer(currentSettings: UiSettings): Promise<UiSettings> {
  try {
    if (!getSafeLocalStorage()?.getItem('token')) return currentSettings;
    const { preferencesAPI } = await import('../../api/preferences.ts');
    const data = await preferencesAPI.getPreferences();
    if (data?.preferences && typeof data.preferences === 'object') {
      return mergeSharedPrefs(data.preferences as Record<string, unknown>, currentSettings, false);
    }
    void syncPreferencesToServer(currentSettings);
    return currentSettings;
  } catch { return currentSettings; }
}
