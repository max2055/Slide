import { t } from "../i18n/index.ts";
import type { IconName } from "../../icons.js";
import { normalizeLowercaseStringOrEmpty } from "./string-coerce.ts";
import { isSettingsPath } from "./settings-navigation.ts";

export const TAB_GROUPS = [
  {
    label: "workspace",
    tabs: ["investigations", "chat"],
  },
  {
    label: "resources",
    tabs: ["dashboard", "network-devices", "servers", "instances-db", "more-monitors"],
  },
  {
    label: "operations",
    tabs: ["events", "sql-console", "cron-jobs", "reports", "operations-knowledge"],
  },
  {
    label: "securityGovernance",
    tabs: ["approval", "audit-center"],
  },
] as const;

export const UTILITY_TABS = ["health-center", "feedback", "settings"] as const;

export type Tab =
  | "operations-knowledge"
  | "operations-actions"
  | "resource-diagnosis"
  | "agents"
  | "ai-settings"
  | "prompt-settings"
  | "agent-sessions"
  | "agent-skills"
  | "agent-tools"
  | "sessions"
  | "chat"
  | "attention"
  | "investigations"
  | "config"
  | "cron-jobs"
  | "health-center"
  | "feedback"
  | "dashboard"
  | "docs"
  | "instances-db"
  | "servers"
  | "server-detail"
  | "network-devices"
  | "network-device-detail"
  | "more-monitors"
  | "more-monitor-detail"
  | "alerts"
  | "schema"
  | "indexes"
  | "reports"
  | "events"
  | "users"
  | "llm-config"
  | "llm-usage"
  | "overview"
  | "rbac"
  | "sql-console"
  | "approval"
  | "audit-center"
  | "instance-detail"
  | "scoring-settings"
  | "settings";

const TAB_PATHS: Record<Tab, string> = {
  "operations-knowledge": "/operations-knowledge",
  "operations-actions": "/operations-actions",
  "resource-diagnosis": "/resource-diagnosis",
  agents: "/agents",
  "ai-settings": "/ai-settings",
  "prompt-settings": "/prompt-settings",
  "agent-sessions": "/agent-sessions",
  "agent-skills": "/agent-skills",
  "agent-tools": "/agent-tools",
  "scoring-settings": "/scoring-settings",
  "server-detail": "/server-detail",
  "network-devices": "/network-devices",
  "network-device-detail": "/network-device-detail",
  "more-monitors": "/more-monitors",
  "more-monitor-detail": "/more-monitor-detail",
  sessions: "/sessions",
  chat: "/chat",
  attention: "/attention",
  investigations: "/workbench",
  config: "/config",
  "cron-jobs": "/cron-jobs",
  "health-center": "/health",
  feedback: "/feedback",
  dashboard: "/dashboard",
  docs: "/docs",
  "instances-db": "/instances-db",
  servers: "/servers",
  alerts: "/alerts",
  schema: "/schema",
  indexes: "/indexes",
  reports: "/reports",
  events: "/events",
  users: "/users",
  "llm-config": "/llm-config",
  "llm-usage": "/llm-usage",
  overview: "/overview",
  "rbac": "/rbac",
  "sql-console": "/sql-console",
  "approval": "/approval",
  "audit-center": "/audit",
  "instance-detail": "/instance-detail",
  settings: "/settings",
};

const PATH_TO_TAB = new Map<string, Tab>([
  ["/investigations", "investigations"],
  ...Object.entries(TAB_PATHS).map(([tab, path]) => [path, tab as Tab] as const),
]);
/** Slide permission codes required for each tab.
 * Tabs not listed remain always visible (controlled by Gateway scopes, not Slide permissions).
 * Tabs with a required permission are fully hidden when the permission is absent.
 */
/** Tabs suitable as a default landing page (excludes context-dependent tabs). */
export const DEFAULT_TAB_OPTIONS: Tab[] = [
  "chat", "dashboard", "investigations", "instances-db", "servers", "network-devices", "sql-console",
  "reports", "events", "approval", "audit-center", "cron-jobs", "health-center", "feedback", "settings",
];

export const TAB_REQUIRED_PERMISSIONS: Partial<Record<Tab, string>> = {
  'chat': 'chat:view',
  'operations-knowledge': 'operations:cases:view',
  'operations-actions': 'operations:actions:view',
  // Slide tabs — require specific permission codes
  'users': 'admin:*',
  'rbac': 'admin:*',
  'llm-config': 'llm:view',
  'alerts': 'alert:view',
  'reports': 'report:view',
  'events': 'alert:view',
  'ai-settings': 'ai:view',
  'agent-sessions': 'ai:view',
  'agent-skills': 'ai:view',
  'agent-tools': 'ai:view',
  'dashboard': 'view_dashboard',
  'instances-db': 'instance:view',
  'instance-detail': 'instance:view',
  'server-detail': 'servers:view',
  'servers': 'servers:view',
  'network-devices': 'network_devices:view',
  'network-device-detail': 'network_devices:view',
  'more-monitors': 'metric:view',
  'more-monitor-detail': 'metric:view',
  'sql-console': 'instance:query',
  'schema': 'schema:view',
  'approval': 'approval:view',
  'audit-center': 'audit:view',
  'cron-jobs': 'cron:view',
  'health-center': 'config:view',
  'scoring-settings': 'scoring:view',
};

export function normalizeBasePath(basePath: string): string {
  if (!basePath) {
    return "";
  }
  let base = basePath.trim();
  if (!base.startsWith("/")) {
    base = `/${base}`;
  }
  if (base === "/") {
    return "";
  }
  if (base.endsWith("/")) {
    base = base.slice(0, -1);
  }
  return base;
}

export function normalizePath(path: string): string {
  if (!path) {
    return "/";
  }
  let normalized = path.trim();
  if (!normalized.startsWith("/")) {
    normalized = `/${normalized}`;
  }
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function pathForTab(tab: Tab, basePath = ""): string {
  const base = normalizeBasePath(basePath);
  const path = TAB_PATHS[tab];
  return base ? `${base}${path}` : path;
}

export function tabFromPath(pathname: string, basePath = ""): Tab | null {
  const base = normalizeBasePath(basePath);
  let path = pathname || "/";
  if (base) {
    if (path === base) {
      path = "/";
    } else if (path.startsWith(`${base}/`)) {
      path = path.slice(base.length);
    }
  }
  let normalized = normalizeLowercaseStringOrEmpty(normalizePath(path));
  if (normalized.endsWith("/index.html")) {
    normalized = "/";
  }
  if (normalized === "/") {
    return "dashboard";
  }
  if (isSettingsPath(normalized)) {
    return "settings";
  }
  return PATH_TO_TAB.get(normalized) ?? null;
}

export function inferBasePathFromPathname(pathname: string): string {
  let normalized = normalizePath(pathname);
  const isIndexHtml = normalized.endsWith("/index.html");
  if (isIndexHtml) {
    normalized = normalizePath(normalized.slice(0, -"/index.html".length));
  }
  if (normalized === "/") {
    return "";
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) {
    return "";
  }
  for (let i = 0; i < segments.length; i++) {
    const candidate = normalizeLowercaseStringOrEmpty(`/${segments.slice(i).join("/")}`);
    if (tabFromPath(candidate)) {
      const prefix = segments.slice(0, i);
      return prefix.length ? `/${prefix.join("/")}` : "";
    }
  }
  return isIndexHtml ? `/${segments.join("/")}` : "";
}

export function iconForTab(tab: Tab): IconName {
  switch (tab) {
    case "operations-knowledge": return "file-code";
    case "operations-actions": return "check-circle";
    case "resource-diagnosis":
      return "search";
    case "agents":
      return "bot";
    case "ai-settings":
      return "sparkles";
    case "agent-sessions":
    case "agent-skills":
    case "agent-tools":
      return "settings";
    case "chat":
      return "message-square";
    case "attention":
      return "alert-circle";
    case "investigations":
      return "sparkles";
    case "cron-jobs":
      return "loader";
    case "health-center":
      return "activity";
    case "feedback":
      return "bug";
    case "dashboard":
      return "layout-dashboard";
    case "docs":
      return "book";
    case "instances-db":
      return "database";
    case "servers":
      return "server";
    case "server-detail":
      return "server";
    case "network-devices":
    case "network-device-detail":
      return "globe";
    case "more-monitors":
    case "more-monitor-detail":
      return "monitor";
    case "alerts":
      return "bell";
    case "schema":
      return "layout-grid";
    case "indexes":
      return "search";
    case "reports":
      return "file-text";
    case "events":
      return "radio";
    case "sessions":
      return "clipboard";
    case "llm-config":
      return "brain";
    case "users":
      return "scroll-text";
    case "rbac":
      return "shield";
    case "sql-console":
      return "terminal";
    case "approval":
      return "check";
    case "audit-center":
      return "eye";
    case "instance-detail":
      return "database";
    case "settings":
      return "settings";
    default:
      return "folder";
  }
}

export function titleForTab(tab: Tab) {
  return t(`tabs.${tab === "config" ? "settings" : tab}`);
}

export function subtitleForTab(tab: Tab) {
  return t(`subtitles.${tab}`);
}
