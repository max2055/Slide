import type { AnyAgentTool } from './types.js';

export type ToolAudience = 'actor' | 'internal';
export type ToolEffect = 'read' | 'write' | 'execute' | 'secret' | 'delegate';
export type ToolResource = 'none' | 'instance' | 'server' | 'network_device' | 'database-target' | 'network-scan' | 'cron' | 'analysis';
export type ToolApproval = 'never' | 'on-risk' | 'always' | 'mandatory';
export type ToolInstanceAccessLevel = 'read-only' | 'read-write' | 'admin';
export type ToolNetwork = 'none' | 'registered-database' | 'registered-server' | 'registered-network-device' | 'configured-provider' | 'restricted' | 'internal';
export type ToolCredentialAccess = 'none' | 'use' | 'read';

export interface ToolSecurityDefinition {
  audience: ToolAudience;
  effect: ToolEffect;
  resource: ToolResource;
  /** Explicit typed targets for cross-resource tools. `resource` remains the
   * legacy argument default; neither field grants access to an actual target. */
  resourceTypes?: readonly ('instance' | 'server' | 'network_device')[];
  permissions: readonly string[];
  /** Optional OR-permission requirement: actor must hold at least one listed permission. */
  anyPermissions?: readonly string[];
  /** Explicit minimum instance scope level; defaults to 'read-write' for write tools and 'read-only' otherwise. */
  requiredInstanceLevel?: ToolInstanceAccessLevel;
  approval: ToolApproval;
  network: ToolNetwork;
  credentials: ToolCredentialAccess;
}

/**
 * Operator-owned security posture for every production Agent tool. Tool
 * implementations may add restrictions, but cannot weaken these definitions.
 */
const TOOL_SECURITY_CATALOG: Readonly<Record<string, ToolSecurityDefinition>> = Object.freeze({
  slide_check_status: definition('actor', 'execute', 'none', ['config:view'], 'on-risk', 'configured-provider', 'use'),
  slide_add_database: definition('actor', 'write', 'database-target', ['instance:create'], 'always', 'none', 'use'),
  slide_update_db_config: definition('actor', 'write', 'instance', ['instance:update'], 'always', 'registered-database', 'use'),
  slide_delete_database: Object.freeze({
    ...definition('actor', 'write', 'instance', ['instance:delete'], 'mandatory', 'internal', 'none'),
    requiredInstanceLevel: 'admin' as const,
  }),
  slide_probe_database: Object.freeze({
    ...definition('actor', 'execute', 'instance', ['instance:manage'], 'never', 'registered-database', 'use'),
    requiredInstanceLevel: 'read-write' as const,
  }),
  slide_add_server: definition('actor', 'write', 'server', ['servers:manage'], 'always', 'none', 'use'),
  slide_update_server: definition('actor', 'write', 'server', ['servers:manage'], 'always', 'none', 'use'),
  slide_delete_server: definition('actor', 'write', 'server', ['servers:manage'], 'mandatory', 'internal', 'none'),
  slide_add_network_device: definition('actor', 'write', 'network_device', ['network_devices:manage'], 'always', 'none', 'none'),
  slide_update_network_device: definition('actor', 'write', 'network_device', ['network_devices:manage'], 'always', 'none', 'none'),
  slide_delete_network_device: definition('actor', 'write', 'network_device', ['network_devices:manage'], 'mandatory', 'internal', 'none'),
  slide_list_unclaimed_monitors: Object.freeze({
    ...definition('actor', 'read', 'none', [], 'never', 'internal', 'none'),
    anyPermissions: Object.freeze(['instance:manage', 'servers:manage', 'network_devices:manage'] as const),
  }),
  slide_adopt_monitor: Object.freeze({
    ...definition('actor', 'write', 'none', [], 'always', 'internal', 'none'),
    resourceTypes: Object.freeze(['instance', 'server', 'network_device'] as const),
    anyPermissions: Object.freeze(['instance:manage', 'servers:manage', 'network_devices:manage'] as const),
    requiredInstanceLevel: 'read-write' as const,
  }),
  slide_delete_unclaimed_monitor: Object.freeze({
    ...definition('actor', 'write', 'none', [], 'mandatory', 'internal', 'none'),
    anyPermissions: Object.freeze(['instance:manage', 'servers:manage', 'network_devices:manage'] as const),
  }),
  slide_sync_monitor: Object.freeze({
    ...definition('actor', 'execute', 'none', [], 'always', 'internal', 'none'),
    resourceTypes: Object.freeze(['instance', 'server', 'network_device'] as const),
    anyPermissions: Object.freeze(['instance:update', 'servers:manage', 'network_devices:manage'] as const),
    requiredInstanceLevel: 'read-write' as const,
  }),
  slide_rebuild_monitor: Object.freeze({
    ...definition('actor', 'write', 'none', [], 'always', 'internal', 'none'),
    resourceTypes: Object.freeze(['instance', 'server', 'network_device'] as const),
    anyPermissions: Object.freeze(['instance:update', 'servers:manage', 'network_devices:manage'] as const),
    requiredInstanceLevel: 'read-write' as const,
  }),
  slide_get_hertzbeat_config: definition('actor', 'read', 'none', ['config:view'], 'never', 'none', 'none'),
  slide_get_alert_rule_bindings: definition('actor', 'read', 'none', ['config:view'], 'never', 'none', 'none'),
  slide_update_alert_rule_bindings: definition('actor', 'write', 'none', ['config:manage'], 'always', 'internal', 'none'),
  execute_sql_readonly: Object.freeze({
    ...definition('actor', 'execute', 'instance', ['instance:query'], 'never', 'registered-database', 'use'),
    requiredInstanceLevel: 'read-only' as const,
  }),
  slide_explain_sql: Object.freeze({
    ...definition('actor', 'execute', 'instance', ['instance:query'], 'never', 'registered-database', 'use'),
    requiredInstanceLevel: 'read-only' as const,
  }),
  slide_get_schema_objects: Object.freeze({
    ...definition('actor', 'execute', 'instance', ['instance:view'], 'never', 'registered-database', 'use'),
    requiredInstanceLevel: 'read-only' as const,
  }),
  slide_get_db_snapshots: Object.freeze({
    ...definition('actor', 'read', 'instance', ['instance:view'], 'never', 'internal', 'none'),
    requiredInstanceLevel: 'read-only' as const,
  }),
  collect_server_diagnostics: definition('actor', 'execute', 'server', ['servers:manage'], 'never', 'registered-server', 'use'),
  execute_ssh_readonly: definition('actor', 'execute', 'server', ['servers:manage'], 'never', 'registered-server', 'use'),
  slide_record_feedback: definition('actor', 'write', 'none', [], 'never', 'none', 'none'),
  slide_complete_analysis: definition('internal', 'write', 'analysis', [], 'never', 'none', 'none'),
  list_database_instances: definition('actor', 'read', 'instance', ['instance:view'], 'never', 'none', 'none'),
  get_instance_connection: definition('actor', 'secret', 'instance', ['instance:view'], 'always', 'none', 'use'),
  list_server_instances: definition('actor', 'read', 'server', ['servers:view'], 'never', 'none', 'none'),
  get_server_metrics: definition('actor', 'read', 'server', ['servers:view'], 'never', 'internal', 'none'),
  get_server_alerts: definition('actor', 'read', 'server', ['servers:view'], 'never', 'internal', 'none'),
  analyze_server_health: definition('actor', 'read', 'server', ['servers:view'], 'never', 'internal', 'none'),
  get_server_diagnostics: definition('actor', 'read', 'server', ['servers:view'], 'never', 'none', 'none'),
  list_resources: definition('actor', 'read', 'none', [], 'never', 'none', 'none'),
  get_resource_observations: definition('actor', 'read', 'none', [], 'never', 'none', 'none'),
  get_resource_relations: definition('actor', 'read', 'none', [], 'never', 'none', 'none'),
  search_case_references: definition('actor', 'read', 'none', ['operations:cases:view'], 'never', 'none', 'none'),
  diagnose_resource: definition('actor', 'read', 'none', [], 'never', 'none', 'none'),
  get_evidence_bundle: definition('actor', 'read', 'none', [], 'never', 'none', 'none'),
  get_evidence_item: definition('actor', 'read', 'none', [], 'never', 'none', 'none'),
  evaluate_evidence: definition('actor', 'read', 'none', [], 'never', 'none', 'none'),
  record_evidence_decision: Object.freeze({
    ...definition('actor', 'write', 'none', [], 'never', 'none', 'none'),
    requiredInstanceLevel: 'read-only' as const,
  }),
  verify_operation_recovery: definition('actor', 'read', 'none', [], 'never', 'none', 'none'),
  get_deployment_manifest: definition('actor', 'read', 'none', ['config:view'], 'never', 'none', 'none'),
  search_source: definition('actor', 'read', 'none', ['config:view'], 'never', 'none', 'none'),
  read_source_region: definition('actor', 'read', 'none', ['config:view'], 'never', 'none', 'none'),
  get_symbol_definition: definition('actor', 'read', 'none', ['config:view'], 'never', 'none', 'none'),
  get_platform_observations: definition('actor', 'read', 'none', ['config:view'], 'never', 'none', 'none'),
  slide_oracle_ash_report: definition('actor', 'read', 'instance', ['instance:view'], 'never', 'registered-database', 'use'),
  slide_oracle_awr_report: definition('actor', 'read', 'instance', ['instance:view'], 'never', 'registered-database', 'use'),
  slide_oracle_tablespace_detail: definition('actor', 'read', 'instance', ['instance:view'], 'never', 'registered-database', 'use'),
  read_mysql_activity: definition('actor', 'read', 'instance', ['instance:query'], 'never', 'registered-database', 'use'),
  read_postgres_activity: definition('actor', 'read', 'instance', ['instance:query'], 'never', 'registered-database', 'use'),
  read_oracle_activity: definition('actor', 'read', 'instance', ['instance:query'], 'never', 'registered-database', 'use'),
  read_dameng_activity: definition('actor', 'read', 'instance', ['instance:query'], 'never', 'registered-database', 'use'),
  read_linux_diagnostics: definition('actor', 'read', 'server', ['servers:manage'], 'never', 'registered-server', 'use'),
  read_network_device_status: definition('actor', 'read', 'network_device', ['network_devices:manage'], 'never', 'registered-network-device', 'use'),
  get_instance_summary: definition('actor', 'read', 'instance', ['instance:view'], 'never', 'none', 'none'),
  list_active_alerts: definition('actor', 'read', 'instance', ['alert:view'], 'never', 'none', 'none'),
  query_metrics: Object.freeze({ ...definition('actor', 'read', 'instance', ['metric:view'], 'never', 'none', 'none'),
    resourceTypes: Object.freeze(['instance', 'server', 'network_device'] as const) }),
  query_tier2_monitor: Object.freeze({
    ...definition('actor', 'read', 'none', [], 'never', 'internal', 'none'),
    anyPermissions: Object.freeze(['metric:view', 'config:view', 'admin:*']),
  }),
  slide_complete_cron: definition('internal', 'write', 'cron', [], 'never', 'none', 'none'),
  execute_code: definition('actor', 'execute', 'none', ['ai:execute'], 'always', 'none', 'none'),
  discover_database_endpoints: definition('actor', 'execute', 'network-scan', ['network:discover'], 'always', 'restricted', 'none'),
});

function definition(
  audience: ToolAudience,
  effect: ToolEffect,
  resource: ToolResource,
  permissions: string[],
  approval: ToolApproval,
  network: ToolNetwork,
  credentials: ToolCredentialAccess,
): ToolSecurityDefinition {
  return Object.freeze({
    audience,
    effect,
    resource,
    permissions: Object.freeze([...permissions]),
    approval,
    network,
    credentials,
  });
}

export function getToolSecurityDefinition(toolName: string): ToolSecurityDefinition | undefined {
  return TOOL_SECURITY_CATALOG[toolName];
}

export function assertToolSecurityCatalogCoverage(tools: readonly AnyAgentTool[]): void {
  const missing = [...new Set(
    tools
      .map((tool) => tool.name)
      .filter((name) => !getToolSecurityDefinition(name)),
  )].sort();

  if (missing.length > 0) {
    throw new Error(`Agent tools missing operator-owned security metadata: ${missing.join(', ')}`);
  }
}

export function isActorFacingTool(toolName: string): boolean {
  return getToolSecurityDefinition(toolName)?.audience === 'actor';
}

export function isDeclarativelyReadOnlyTool(toolName: string): boolean {
  return getToolSecurityDefinition(toolName)?.effect === 'read';
}
