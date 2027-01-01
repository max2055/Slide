import type { IconName } from "../../icons.js";

export type SettingsLayoutTier = "form" | "wide";

export interface SettingsPermissionSpec {
  requiredPermission?: string;
  requiredPermissions?: readonly string[];
  adminBypass?: boolean;
}

export interface SettingsView extends SettingsPermissionSpec {
  id: string;
  label: string;
}

export interface SettingsItem extends SettingsPermissionSpec {
  id: SettingsPageId;
  label: string;
  description?: string;
  path: string;
  icon: IconName;
  layout?: SettingsLayoutTier;
  views?: readonly SettingsView[];
}

export type SettingsGroup = { id: string; label: string; items: readonly SettingsItem[] };

export type SettingsPageId =
  | "branding"
  | "hertzbeat"
  | "source"
  | "notifications"
  | "models"
  | "investigation"
  | "sessions"
  | "runtime"
  | "capabilities"
  | "security"
  | "floating-assistant"
  | "users"
  | "login";

export const SETTINGS_GROUPS: readonly SettingsGroup[] = [
  {
    id: "platform",
    label: "平台设置",
    items: [
      { id: "branding", label: "品牌设置", path: "/settings/platform/branding", icon: "palette", layout: "form" },
      { id: "hertzbeat", label: "HertzBeat 集成", path: "/settings/platform/hertzbeat", icon: "heart-pulse", requiredPermissions: ["config:view"], layout: "form" },
      { id: "source", label: "源码仓库", path: "/settings/platform/source", icon: "code", requiredPermission: "config:view", adminBypass: true, layout: "form" },
      {
        id: "notifications",
        label: "通知通道",
        description: "配置告警通知渠道。Webhook 地址、SMTP 密码、OAuth2 刷新令牌和飞书签名密钥加密保存，提交后不会回显。",
        path: "/settings/platform/notifications",
        icon: "bell",
        requiredPermission: "admin:*",
        layout: "form",
        views: [
          { id: "feishu", label: "飞书", requiredPermission: "admin:*" },
          { id: "email", label: "邮件", requiredPermission: "admin:*" },
        ],
      },
    ],
  },
  {
    id: "ai",
    label: "AI 与 Agent",
    items: [
      {
        id: "models",
        label: "模型配置",
        description: "配置模型提供商连接、管理模型规格清单并按业务场景分配默认模型。",
        path: "/settings/ai/models",
        icon: "brain",
        requiredPermission: "llm:view",
        layout: "wide",
        views: [
          { id: "providers", label: "模型提供商", requiredPermission: "llm:view" },
          { id: "scenes", label: "场景分配", requiredPermission: "llm:view" },
        ],
      },
      {
        id: "investigation",
        label: "调查治理",
        description: "统一管理自动调查策略、调查有效预算、Token 用量账本与调查预置。",
        path: "/settings/ai/investigation",
        icon: "gauge",
        layout: "wide",
        views: [
          { id: "policies", label: "调查策略", requiredPermissions: ["ai:view"] },
          { id: "budget", label: "有效预算", requiredPermissions: ["ai:view", "config:manage"] },
          { id: "usage", label: "Token 用量", requiredPermissions: ["ai:view", "config:manage"] },
          { id: "profiles", label: "调查预置", requiredPermission: "ai:view", adminBypass: true },
        ],
      },
      { id: "sessions", label: "Agent 会话", path: "/settings/ai/sessions", icon: "message", requiredPermission: "ai:view", layout: "wide" },
      { id: "runtime", label: "运行参数", path: "/settings/ai/runtime", icon: "cpu", requiredPermissions: ["config:view"], layout: "form" },
      {
        id: "capabilities",
        label: "Agent 能力",
        description: "查看与管理 Agent 可调用的技能清单、工具执行边界与声明式扩展。",
        path: "/settings/ai/capabilities",
        icon: "wrench",
        layout: "wide",
        views: [
          { id: "skills", label: "技能", requiredPermission: "ai:view" },
          { id: "tools", label: "工具", requiredPermission: "ai:view" },
        ],
      },
      {
        id: "security",
        label: "执行安全",
        description: "配置 Agent 执行审批、权限边界与隔离沙箱运行环境。",
        path: "/settings/ai/security",
        icon: "shield",
        layout: "wide",
        views: [
          { id: "policy", label: "Agent 策略", requiredPermission: "ai:view" },
          { id: "sandbox", label: "沙箱配置", requiredPermission: "audit:view" },
        ],
      },
      {
        id: "floating-assistant",
        label: "悬浮助手",
        description: "选择全站悬浮智能助手的图标样式，并管理悬浮坐标与状态图例。",
        path: "/settings/ai/floating-assistant",
        icon: "pin",
        requiredPermission: "chat:view",
        layout: "form",
      },
    ],
  },
  {
    id: "access",
    label: "访问与安全",
    items: [
      {
        id: "users",
        label: "用户与权限",
        description: "管理平台登录账号、角色定义与细粒度 RBAC 权限码。",
        path: "/settings/access/users",
        icon: "users",
        layout: "wide",
        views: [
          { id: "accounts", label: "用户", requiredPermission: "admin:*" },
          { id: "roles", label: "角色", requiredPermission: "admin:*" },
          { id: "permissions", label: "权限", requiredPermission: "admin:*" },
        ],
      },
      { id: "login", label: "登录安全", path: "/settings/access/login", icon: "lock", requiredPermission: "admin:*", layout: "form" },
    ],
  },
] as const;

export const SETTINGS_ITEMS = SETTINGS_GROUPS.flatMap((group) => group.items);
type LegacySettingsTarget = { pageId: SettingsPageId; view?: string };

// COMPAT(settings-cleanup): 保留历史书签与外部链接重定向；监控、评分权重及原四项独立调查治理路径统一跳转至对应新地址与视图。
export const LEGACY_SETTINGS_PATHS: Readonly<Record<string, LegacySettingsTarget>> = {
  "/system": { pageId: "branding" },
  "/scoring-settings": { pageId: "hertzbeat" },
  "/llm-config": { pageId: "models" },
  "/agent-sessions": { pageId: "sessions" },
  "/agent-skills": { pageId: "capabilities", view: "skills" },
  "/agent-tools": { pageId: "capabilities", view: "tools" },
  "/agent-security-policy": { pageId: "security", view: "policy" },
  "/agent-sandbox": { pageId: "security", view: "sandbox" },
  "/users": { pageId: "users", view: "accounts" },
  "/rbac": { pageId: "users", view: "roles" },
  "/settings/branding": { pageId: "branding" },
  "/settings/feishu-notification": { pageId: "notifications" },
  "/settings/monitoring/hertzbeat": { pageId: "hertzbeat" },
  "/settings/monitoring/analysis": { pageId: "hertzbeat" },
  "/settings/scoring-settings": { pageId: "hertzbeat" },
  "/settings/llm-config": { pageId: "models" },
  "/settings/ai/policies": { pageId: "investigation", view: "policies" },
  "/settings/ai/budget": { pageId: "investigation", view: "budget" },
  "/settings/ai/usage": { pageId: "investigation", view: "usage" },
  "/settings/ai/profiles": { pageId: "investigation", view: "profiles" },
  "/settings/agent-sessions": { pageId: "sessions" },
  "/settings/agent-skills": { pageId: "capabilities", view: "skills" },
  "/settings/agent-tools": { pageId: "capabilities", view: "tools" },
  "/settings/agent-security-policy": { pageId: "security", view: "policy" },
  "/settings/agent-sandbox": { pageId: "security", view: "sandbox" },
  "/settings/users": { pageId: "users", view: "accounts" },
  "/settings/rbac": { pageId: "users", view: "roles" },
  "/settings/session-security": { pageId: "login" },
};

const trimSlash = (p: string) => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p);
export const settingsItemById = (id: SettingsPageId) => SETTINGS_ITEMS.find((item) => item.id === id);

export function settingsViewById(pageId: SettingsPageId, viewId: string): SettingsView | undefined {
  return settingsItemById(pageId)?.views?.find((view) => view.id === viewId);
}

export function permissionMatches(permissions: Set<string> | null, required?: string): boolean {
  if (!required) return true;
  if (!permissions) return false;
  if (permissions.has("*") || permissions.has(required)) return true;
  const sep = required.indexOf(":");
  return sep > 0 && permissions.has(`${required.slice(0, sep)}:*`);
}

export function canAccessSettingsTarget(target: SettingsPermissionSpec, permissions: Set<string> | null): boolean {
  if (target.requiredPermissions?.length) {
    return permissions !== null && target.requiredPermissions.every((c) => permissions.has("admin:*") || permissionMatches(permissions, c));
  }
  if (target.adminBypass && permissions?.has("admin:*")) return true;
  return permissionMatches(permissions, target.requiredPermission);
}

export const visibleSettingsViews = (item: SettingsItem, permissions: Set<string> | null): readonly SettingsView[] =>
  item.views?.filter((view) => canAccessSettingsTarget(view, permissions)) ?? [];

export function canAccessSettingsView(pageId: SettingsPageId, viewId: string, permissions: Set<string> | null): boolean {
  const item = settingsItemById(pageId);
  const view = item?.views?.find((v) => v.id === viewId);
  if (!item || !view) return false;
  return canAccessSettingsTarget(item, permissions) && canAccessSettingsTarget(view, permissions);
}

export function canAccessSettingsItem(item: SettingsItem, permissions: Set<string> | null): boolean {
  if (!canAccessSettingsTarget(item, permissions)) return false;
  return !item.views || visibleSettingsViews(item, permissions).length > 0;
}

export function findSettingsRoute(pathname: string): { item: SettingsItem; legacy: boolean; view?: string } | null {
  const normalized = trimSlash(pathname);
  const item = SETTINGS_ITEMS.find((c) => normalized.endsWith(c.path));
  if (item) return { item, legacy: false };
  for (const [legacyPath, target] of Object.entries(LEGACY_SETTINGS_PATHS)) {
    if (!normalized.endsWith(legacyPath)) continue;
    const targetItem = settingsItemById(target.pageId);
    if (targetItem) return { item: targetItem, legacy: true, view: target.view };
  }
  return null;
}

export function isSettingsPath(pathname: string): boolean {
  const normalized = trimSlash(pathname);
  return normalized === "/settings" || SETTINGS_ITEMS.some((i) => i.path === normalized) || Object.hasOwn(LEGACY_SETTINGS_PATHS, normalized);
}

export function isSettingsLocation(pathname: string): boolean {
  const normalized = trimSlash(pathname);
  return normalized.endsWith("/settings") || findSettingsRoute(normalized) !== null;
}

export function settingsBasePath(pathname: string): string {
  const normalized = trimSlash(pathname);
  const suffix = [...SETTINGS_ITEMS.map((i) => i.path), ...Object.keys(LEGACY_SETTINGS_PATHS), "/settings"]
    .sort((a, b) => b.length - a.length)
    .find((candidate) => normalized.endsWith(candidate));
  return suffix ? normalized.slice(0, -suffix.length) : "";
}
