import { t } from "../i18n/index.ts";
import type { IconName } from "../../icons.js";
import { normalizeLowercaseStringOrEmpty } from "./string-coerce.ts";
import { isSettingsPath } from "./settings-navigation.ts";

export const TAB_GROUPS = [
  { label: "workspace", tabs: ["investigations", "chat"] },
  { label: "resources", tabs: ["dashboard", "network-devices", "servers", "instances-db", "more-monitors"] },
  { label: "operations", tabs: ["events", "sql-console", "cron-jobs", "reports", "operations-knowledge"] },
  { label: "securityGovernance", tabs: ["approval", "audit-center"] },
] as const;

export const UTILITY_TABS = ["health-center", "feedback", "settings"] as const;

export type Tab =
  | "operations-knowledge" | "agent-sessions" | "agent-skills" | "agent-tools" | "chat" | "attention"
  | "investigations" | "cron-jobs" | "health-center" | "feedback" | "dashboard" | "docs" | "instances-db"
  | "servers" | "server-detail" | "network-devices" | "network-device-detail" | "more-monitors" | "more-monitor-detail"
  | "alerts" | "indexes" | "reports" | "events" | "users" | "llm-config" | "rbac" | "sql-console" | "approval"
  | "audit-center" | "instance-detail" | "scoring-settings" | "settings";

const TAB_PATHS: Record<Tab, string> = {
  "operations-knowledge": "/operations-knowledge", "agent-sessions": "/agent-sessions", "agent-skills": "/agent-skills",
  "agent-tools": "/agent-tools", "scoring-settings": "/scoring-settings", "server-detail": "/server-detail",
  "network-devices": "/network-devices", "network-device-detail": "/network-device-detail",
  "more-monitors": "/more-monitors", "more-monitor-detail": "/more-monitor-detail", chat: "/chat", attention: "/attention",
  investigations: "/workbench", "cron-jobs": "/cron-jobs", "health-center": "/health", feedback: "/feedback",
  dashboard: "/dashboard", docs: "/docs", "instances-db": "/instances-db", servers: "/servers", alerts: "/alerts",
  indexes: "/indexes", reports: "/reports", events: "/events", users: "/users", "llm-config": "/llm-config",
  rbac: "/rbac", "sql-console": "/sql-console", approval: "/approval", "audit-center": "/audit",
  "instance-detail": "/instance-detail", settings: "/settings",
};

const PATH_TO_TAB = new Map<string, Tab>([
  ["/investigations", "investigations"],
  ...Object.entries(TAB_PATHS).map(([tab, path]) => [path, tab as Tab] as const),
]);

/** Tabs suitable as a default landing page (excludes context-dependent tabs). */
export const DEFAULT_TAB_OPTIONS: Tab[] = [
  "chat", "dashboard", "investigations", "instances-db", "servers", "network-devices", "sql-console",
  "reports", "events", "approval", "audit-center", "cron-jobs", "health-center", "feedback", "settings",
];

/** Slide permission codes required for each tab; unlisted tabs stay visible. */
export const TAB_REQUIRED_PERMISSIONS: Partial<Record<Tab, string>> = {
  chat: "chat:view", "operations-knowledge": "operations:cases:view", users: "admin:*", rbac: "admin:*",
  "llm-config": "llm:view", alerts: "alert:view", reports: "report:view", events: "alert:view",
  "agent-sessions": "ai:view", "agent-skills": "ai:view", "agent-tools": "ai:view", dashboard: "view_dashboard",
  "instances-db": "instance:view", "instance-detail": "instance:view", "server-detail": "servers:view",
  servers: "servers:view", "network-devices": "network_devices:view", "network-device-detail": "network_devices:view",
  "more-monitors": "metric:view", "more-monitor-detail": "metric:view", "sql-console": "instance:query",
  approval: "approval:view", "audit-center": "audit:view", "cron-jobs": "cron:view",
  "health-center": "config:view", "scoring-settings": "scoring:view",
};

const TAB_ICONS: Partial<Record<Tab, IconName>> = {
  "operations-knowledge": "file-code", "agent-sessions": "settings", "agent-skills": "settings", "agent-tools": "settings",
  chat: "message-square", attention: "alert-circle", investigations: "sparkles", "cron-jobs": "loader",
  "health-center": "activity", feedback: "bug", dashboard: "layout-dashboard", docs: "book",
  "instances-db": "database", "instance-detail": "database", servers: "server", "server-detail": "server",
  "network-devices": "globe", "network-device-detail": "globe", "more-monitors": "monitor", "more-monitor-detail": "monitor",
  alerts: "bell", indexes: "search", reports: "file-text", events: "radio", "llm-config": "brain",
  users: "scroll-text", rbac: "shield", "sql-console": "terminal", approval: "check", "audit-center": "eye", settings: "settings",
};

export function normalizeBasePath(basePath: string): string {
  if (!basePath) return "";
  let base = basePath.trim();
  if (!base.startsWith("/")) base = `/${base}`;
  if (base === "/") return "";
  return base.endsWith("/") ? base.slice(0, -1) : base;
}

export function normalizePath(path: string): string {
  if (!path) return "/";
  let normalized = path.trim();
  if (!normalized.startsWith("/")) normalized = `/${normalized}`;
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

export function pathForTab(tab: Tab, basePath = ""): string {
  const base = normalizeBasePath(basePath);
  return base ? `${base}${TAB_PATHS[tab]}` : TAB_PATHS[tab];
}

export function tabFromPath(pathname: string, basePath = ""): Tab | null {
  const base = normalizeBasePath(basePath);
  let path = pathname || "/";
  if (base) {
    if (path === base) path = "/";
    else if (path.startsWith(`${base}/`)) path = path.slice(base.length);
  }
  let normalized = normalizeLowercaseStringOrEmpty(normalizePath(path));
  if (normalized.endsWith("/index.html")) normalized = "/";
  if (normalized === "/") return "dashboard";
  if (isSettingsPath(normalized)) return "settings";
  return PATH_TO_TAB.get(normalized) ?? null;
}

export function inferBasePathFromPathname(pathname: string): string {
  let normalized = normalizePath(pathname);
  const isIndexHtml = normalized.endsWith("/index.html");
  if (isIndexHtml) normalized = normalizePath(normalized.slice(0, -"/index.html".length));
  if (normalized === "/") return "";
  const segments = normalized.split("/").filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    if (tabFromPath(normalizeLowercaseStringOrEmpty(`/${segments.slice(i).join("/")}`))) {
      const prefix = segments.slice(0, i);
      return prefix.length ? `/${prefix.join("/")}` : "";
    }
  }
  return isIndexHtml && segments.length ? `/${segments.join("/")}` : "";
}

export const iconForTab = (tab: Tab): IconName => TAB_ICONS[tab] ?? "folder";
export const titleForTab = (tab: Tab) => t(`tabs.${tab}`);
export const subtitleForTab = (tab: Tab) => t(`subtitles.${tab}`);
