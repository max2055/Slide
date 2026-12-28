import type { AnyAgentTool } from './types.js';

export type ToolAudience = 'actor' | 'internal';
export type ToolEffect = 'read' | 'write' | 'execute' | 'secret' | 'delegate';
export type ToolResource = 'none' | 'instance' | 'server' | 'network_device' | 'database-target' | 'network-scan' | 'cron' | 'analysis';
export type ToolApproval = 'never' | 'on-risk' | 'always' | 'mandatory';
export type ToolInstanceAccessLevel = 'read-only' | 'read-write' | 'admin';
export type ToolNetwork = 'none' | 'registered-database' | 'registered-server' | 'registered-network-device' | 'configured-provider' | 'restricted' | 'internal';
export type ToolCredentialAccess = 'none' | 'use' | 'read';

export interface ToolSecurityDefinition {
  audience: ToolAudience; effect: ToolEffect; resource: ToolResource;
  resourceTypes?: readonly ('instance' | 'server' | 'network_device')[];
  permissions: readonly string[]; anyPermissions?: readonly string[];
  requiredInstanceLevel?: ToolInstanceAccessLevel; approval: ToolApproval;
  network: ToolNetwork; credentials: ToolCredentialAccess;
}

const ALL_RES = Object.freeze(['instance', 'server', 'network_device'] as const);
const MANAGE_ANY = Object.freeze(['instance:manage', 'servers:manage', 'network_devices:manage'] as const);
const SYNC_ANY = Object.freeze(['instance:update', 'servers:manage', 'network_devices:manage'] as const);

const def = (
  audience: ToolAudience, effect: ToolEffect, resource: ToolResource, permissions: readonly string[],
  approval: ToolApproval, network: ToolNetwork, credentials: ToolCredentialAccess,
  extra?: Partial<Pick<ToolSecurityDefinition, 'resourceTypes' | 'anyPermissions' | 'requiredInstanceLevel'>>,
): ToolSecurityDefinition => Object.freeze({ audience, effect, resource, permissions: Object.freeze([...permissions]), approval, network, credentials, ...extra });

const TOOL_SECURITY_CATALOG: Readonly<Record<string, ToolSecurityDefinition>> = Object.freeze({
  slide_check_status: def('actor', 'execute', 'none', ['config:view'], 'on-risk', 'configured-provider', 'use'),
  slide_add_database: def('actor', 'write', 'database-target', ['instance:create'], 'always', 'none', 'use'),
  slide_batch_add_databases: def('actor', 'write', 'database-target', ['instance:create'], 'always', 'registered-database', 'use'),
  slide_update_db_config: def('actor', 'write', 'instance', ['instance:update'], 'always', 'registered-database', 'use'),
  slide_delete_database: def('actor', 'write', 'instance', ['instance:delete'], 'mandatory', 'internal', 'none', { requiredInstanceLevel: 'admin' }),
  slide_probe_database: def('actor', 'execute', 'instance', ['instance:manage'], 'never', 'registered-database', 'use', { requiredInstanceLevel: 'read-write' }),
  slide_add_server: def('actor', 'write', 'server', ['servers:manage'], 'always', 'none', 'use'),
  slide_update_server: def('actor', 'write', 'server', ['servers:manage'], 'always', 'none', 'use'),
  slide_delete_server: def('actor', 'write', 'server', ['servers:manage'], 'mandatory', 'internal', 'none'),
  slide_bootstrap_server_readonly_user: def('actor', 'execute', 'server', ['servers:manage'], 'always', 'restricted', 'use'),
  slide_batch_bootstrap_servers_readonly_user: def('actor', 'execute', 'server', ['servers:manage'], 'always', 'restricted', 'use'),
  slide_add_network_device: def('actor', 'write', 'network_device', ['network_devices:manage'], 'always', 'none', 'none'),
  slide_update_network_device: def('actor', 'write', 'network_device', ['network_devices:manage'], 'always', 'none', 'none'),
  slide_delete_network_device: def('actor', 'write', 'network_device', ['network_devices:manage'], 'mandatory', 'internal', 'none'),
  slide_list_unclaimed_monitors: def('actor', 'read', 'none', [], 'never', 'internal', 'none', { anyPermissions: MANAGE_ANY }),
  slide_adopt_monitor: def('actor', 'write', 'none', [], 'always', 'internal', 'none', { resourceTypes: ALL_RES, anyPermissions: MANAGE_ANY, requiredInstanceLevel: 'read-write' }),
  slide_delete_unclaimed_monitor: def('actor', 'write', 'none', [], 'mandatory', 'internal', 'none', { anyPermissions: MANAGE_ANY }),
  slide_sync_monitor: def('actor', 'execute', 'none', [], 'always', 'internal', 'none', { resourceTypes: ALL_RES, anyPermissions: SYNC_ANY, requiredInstanceLevel: 'read-write' }),
  slide_rebuild_monitor: def('actor', 'write', 'none', [], 'always', 'internal', 'none', { resourceTypes: ALL_RES, anyPermissions: SYNC_ANY, requiredInstanceLevel: 'read-write' }),
  slide_get_hertzbeat_config: def('actor', 'read', 'none', ['config:view'], 'never', 'none', 'none'),
  slide_check_hertzbeat_health: def('actor', 'read', 'none', [], 'never', 'internal', 'none', { anyPermissions: Object.freeze(['config:view', 'metric:view', 'admin:*']) }),
  slide_reconcile_hertzbeat_inventory: def('actor', 'read', 'none', [], 'never', 'internal', 'none', { anyPermissions: MANAGE_ANY }),
  slide_get_alert_rule_bindings: def('actor', 'read', 'none', ['config:view'], 'never', 'none', 'none'),
  slide_update_alert_rule_bindings: def('actor', 'write', 'none', ['config:manage'], 'always', 'internal', 'none'),
  slide_get_hertzbeat_template: def('actor', 'read', 'none', ['config:view'], 'never', 'internal', 'none'),
  slide_preview_hertzbeat_template_change: def('actor', 'read', 'none', ['config:view'], 'never', 'internal', 'none'),
  slide_apply_hertzbeat_template: def('actor', 'write', 'none', ['config:manage'], 'always', 'internal', 'none'),
  slide_rollback_hertzbeat_template: def('actor', 'write', 'none', ['config:manage'], 'always', 'internal', 'none'),
  execute_sql_readonly: def('actor', 'execute', 'instance', ['instance:query'], 'never', 'registered-database', 'use', { requiredInstanceLevel: 'read-only' }),
  slide_explain_sql: def('actor', 'execute', 'instance', ['instance:query'], 'never', 'registered-database', 'use', { requiredInstanceLevel: 'read-only' }),
  slide_get_schema_objects: def('actor', 'execute', 'instance', ['instance:view'], 'never', 'registered-database', 'use', { requiredInstanceLevel: 'read-only' }),
  slide_get_db_snapshots: def('actor', 'read', 'instance', ['instance:view'], 'never', 'internal', 'none', { requiredInstanceLevel: 'read-only' }),
  collect_server_diagnostics: def('actor', 'execute', 'server', ['servers:manage'], 'never', 'registered-server', 'use'),
  execute_ssh_readonly: def('actor', 'execute', 'server', ['servers:manage'], 'never', 'registered-server', 'use'),
  slide_discover_host_databases: def('actor', 'execute', 'server', ['servers:manage'], 'never', 'registered-server', 'use'),
  slide_record_feedback: def('actor', 'write', 'none', [], 'never', 'none', 'none'),
  list_database_instances: def('actor', 'read', 'instance', ['instance:view'], 'never', 'none', 'none'),
  get_instance_connection: def('actor', 'secret', 'instance', ['instance:view'], 'always', 'none', 'use'),
  list_server_instances: def('actor', 'read', 'server', ['servers:view'], 'never', 'none', 'none'),
  get_server_metrics: def('actor', 'read', 'server', ['servers:view'], 'never', 'internal', 'none'),
  get_server_alerts: def('actor', 'read', 'server', ['servers:view'], 'never', 'internal', 'none'),
  analyze_server_health: def('actor', 'read', 'server', ['servers:view'], 'never', 'internal', 'none'),
  get_server_diagnostics: def('actor', 'read', 'server', ['servers:view'], 'never', 'none', 'none'),
  list_resources: def('actor', 'read', 'none', [], 'never', 'none', 'none'),
  get_resource_observations: def('actor', 'read', 'none', [], 'never', 'none', 'none'),
  get_resource_relations: def('actor', 'read', 'none', [], 'never', 'none', 'none'),
  search_case_references: def('actor', 'read', 'none', ['operations:cases:view'], 'never', 'none', 'none'),
  diagnose_resource: def('actor', 'read', 'none', [], 'never', 'none', 'none'),
  get_deployment_manifest: def('actor', 'read', 'none', ['config:view'], 'never', 'none', 'none'),
  search_source: def('actor', 'read', 'none', ['config:view'], 'never', 'none', 'none'),
  read_source_region: def('actor', 'read', 'none', ['config:view'], 'never', 'none', 'none'),
  get_symbol_definition: def('actor', 'read', 'none', ['config:view'], 'never', 'none', 'none'),
  get_platform_observations: def('actor', 'read', 'none', ['config:view'], 'never', 'none', 'none'),
  slide_oracle_ash_report: def('actor', 'read', 'instance', ['instance:view'], 'never', 'registered-database', 'use'),
  slide_oracle_awr_report: def('actor', 'read', 'instance', ['instance:view'], 'never', 'registered-database', 'use'),
  slide_oracle_tablespace_detail: def('actor', 'read', 'instance', ['instance:view'], 'never', 'registered-database', 'use'),
  read_mysql_activity: def('actor', 'read', 'instance', ['instance:query'], 'never', 'registered-database', 'use'),
  read_postgres_activity: def('actor', 'read', 'instance', ['instance:query'], 'never', 'registered-database', 'use'),
  read_oracle_activity: def('actor', 'read', 'instance', ['instance:query'], 'never', 'registered-database', 'use'),
  read_dameng_activity: def('actor', 'read', 'instance', ['instance:query'], 'never', 'registered-database', 'use'),
  read_linux_diagnostics: def('actor', 'read', 'server', ['servers:manage'], 'never', 'registered-server', 'use'),
  read_network_device_status: def('actor', 'read', 'network_device', ['network_devices:manage'], 'never', 'registered-network-device', 'use'),
  get_instance_summary: def('actor', 'read', 'instance', ['instance:view'], 'never', 'none', 'none'),
  list_active_alerts: def('actor', 'read', 'instance', ['alert:view'], 'never', 'none', 'none'),
  query_metrics: def('actor', 'read', 'instance', ['metric:view'], 'never', 'none', 'none', { resourceTypes: ALL_RES }),
  query_tier2_monitor: def('actor', 'read', 'none', [], 'never', 'internal', 'none', { anyPermissions: Object.freeze(['metric:view', 'config:view', 'admin:*']) }),
  slide_complete_cron: def('internal', 'write', 'cron', [], 'never', 'none', 'none'),
  execute_code: def('actor', 'execute', 'none', ['ai:execute'], 'always', 'none', 'none'),
  discover_database_endpoints: def('actor', 'execute', 'network-scan', ['network:discover'], 'always', 'restricted', 'none'),
  slide_read_tool_output: def('actor', 'read', 'none', [], 'never', 'none', 'none'),
});

export const getToolSecurityDefinition = (toolName: string): ToolSecurityDefinition | undefined => TOOL_SECURITY_CATALOG[toolName];
export function assertToolSecurityCatalogCoverage(tools: readonly AnyAgentTool[]): void {
  const missing = [...new Set(tools.map((t) => t.name).filter((n) => !getToolSecurityDefinition(n)))].sort();
  if (missing.length) throw new Error(`Agent tools missing operator-owned security metadata: ${missing.join(', ')}`);
}
export const isActorFacingTool = (toolName: string): boolean => getToolSecurityDefinition(toolName)?.audience === 'actor';
export const isDeclarativelyReadOnlyTool = (toolName: string): boolean => getToolSecurityDefinition(toolName)?.effect === 'read';
