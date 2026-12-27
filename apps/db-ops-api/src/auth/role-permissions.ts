import type { RoleToolPolicy } from '../tools/types.js';
import { normalizeToolName } from '../tools/catalog.js';

export type SystemRole = 'admin' | 'dba' | 'developer' | 'analyst' | 'viewer' | 'auditor' | 'network-operator';
export type PermissionLevel = 'read' | 'write' | 'admin' | 'audit';
export type DangerLevel = 1 | 2 | 3 | 4;
export type { ToolPolicy } from '../tools/types.js';

export const DEFAULT_ROLE_POLICIES: RoleToolPolicy[] = [
  { roleName: 'admin', policy: { allow: ['*'], deny: [] }, requiresApprovalFor: [], permissionLevel: 'admin' },
  {
    roleName: 'dba',
    policy: {
      allow: ['group:db_ops', 'group:health_check', 'group:performance', 'group:diagnosis', 'group:llm_ops', 'group:slide_self_mgmt'],
      deny: ['slide_restart_service', 'slide_delete_instance', 'slide_reset_system', 'slide_rotate_secrets'],
    },
    requiresApprovalFor: ['slide_update_config', 'slide_delete_instance', 'slide_update_llm_config'],
    permissionLevel: 'write',
  },
  {
    roleName: 'developer',
    policy: {
      allow: ['db_query', 'sql_optimize', 'sql_explain', 'view_logs', 'group:health_check', 'group:performance', 'group:diagnosis'],
      deny: ['group:admin_only', 'slide_update_config', 'slide_delete_instance', 'slide_update_llm_config', 'slide_restart_service'],
    },
    requiresApprovalFor: [],
    permissionLevel: 'write',
  },
  { roleName: 'analyst', policy: { allow: ['group:health_check', 'group:performance', 'view_*', 'db_query_readonly'], deny: ['*'] }, requiresApprovalFor: [], permissionLevel: 'read' },
  { roleName: 'viewer', policy: { allow: ['view_status', 'view_health', 'view_dashboard'], deny: ['*'] }, requiresApprovalFor: [], permissionLevel: 'read' },
  { roleName: 'auditor', policy: { allow: ['view_*', 'audit_*', 'group:health_check', 'audit_log_query', 'audit_log_export'], deny: ['modify_*', 'delete_*', 'slide_update_config'] }, requiresApprovalFor: [], permissionLevel: 'audit' },
  { roleName: 'network-operator', policy: { allow: ['view_*', 'group:health_check', 'group:performance'], deny: ['*'] }, requiresApprovalFor: [], permissionLevel: 'write' },
];

export const DANGER_OPERATIONS: Record<string, DangerLevel> = {
  slide_update_config: 2, slide_update_db_config: 3, slide_update_llm_config: 2, slide_check_status: 2,
  slide_add_database: 3, slide_batch_add_databases: 3, slide_delete_database: 4, slide_probe_database: 2,
  slide_add_server: 3, slide_update_server: 3, slide_delete_server: 4, slide_bootstrap_server_readonly_user: 4, slide_batch_bootstrap_servers_readonly_user: 4,
  slide_add_network_device: 3, slide_update_network_device: 3, slide_delete_network_device: 4,
  slide_adopt_monitor: 3, slide_delete_unclaimed_monitor: 4, slide_sync_monitor: 3, slide_rebuild_monitor: 3,
  slide_update_alert_rule_bindings: 3, slide_apply_hertzbeat_template: 4, slide_rollback_hertzbeat_template: 4,
  get_instance_connection: 4, slide_delete_instance: 3, slide_update_db_credentials: 3,
  slide_restart_service: 3, slide_reset_system: 4, slide_rotate_secrets: 4,
  db_delete_data: 3, db_truncate_table: 4, user_create_admin: 3, user_delete_admin: 4, user_modify_role: 2,
};

export const getOperationDangerLevel = (operationName: string): DangerLevel | undefined => DANGER_OPERATIONS[normalizeToolName(operationName)];

export function requiresApproval(operationName: string, roleName: SystemRole): boolean {
  const level = getOperationDangerLevel(operationName);
  if (level === undefined) return false;
  return roleName === 'admin' ? level >= 4 : roleName === 'dba' ? level >= 2 : level >= 1;
}

export class RolePermissionRegistry {
  private policies = new Map<SystemRole, RoleToolPolicy>();
  register(policy: RoleToolPolicy): void { this.policies.set(normalizeToolName(policy.roleName) as SystemRole, policy); }
  registerAll(policies: RoleToolPolicy[]): void { for (const p of policies) this.register(p); }
  get(roleName: SystemRole | string): RoleToolPolicy | undefined { return this.policies.get(normalizeToolName(roleName) as SystemRole); }
  getAll(): RoleToolPolicy[] { return [...this.policies.values()]; }
  has(roleName: string): boolean { return this.policies.has(normalizeToolName(roleName) as SystemRole); }
  getPermissionLevel(roleName: string): PermissionLevel | undefined { return this.get(roleName)?.permissionLevel; }
  clear(): void { this.policies.clear(); }
}

export const rolePermissionRegistry = new RolePermissionRegistry();
rolePermissionRegistry.registerAll(DEFAULT_ROLE_POLICIES);

const LEVEL_HIERARCHY: Record<PermissionLevel, number> = { read: 1, write: 2, admin: 3, audit: 4 };
export function hasPermissionLevel(roleName: string, requiredLevel: PermissionLevel): boolean {
  const level = rolePermissionRegistry.get(roleName)?.permissionLevel;
  return Boolean(level && LEVEL_HIERARCHY[level] >= LEVEL_HIERARCHY[requiredLevel]);
}
export const getRequiresApprovalForRole = (roleName: string): string[] => rolePermissionRegistry.get(roleName)?.requiresApprovalFor ?? [];
export const isOperationInApprovalList = (operationName: string, roleName: string): boolean => {
  const norm = normalizeToolName(operationName);
  return getRequiresApprovalForRole(roleName).some(item => normalizeToolName(item) === norm);
};
