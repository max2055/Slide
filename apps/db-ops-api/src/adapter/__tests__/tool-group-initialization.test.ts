import { expect, it } from 'vitest';
import { createActorBoundToolRegistry, createCronToolRegistry, loadPlatformTools } from '../get-agent-engine.js';
import { registerPredefinedToolGroups, toolCatalog } from '../../tools/catalog.js';
import { slideSelfMgmtTools } from '../../tools/generated/slide-self-mgmt/index.js';
import { decideToolPolicy } from '../../tools/policy.js';
import type { ActorContext } from '../../auth/actor-context.js';

const REQUIRED_EXPORTS = [
  'slide_oracle_ash_report', 'slide_oracle_awr_report', 'slide_oracle_tablespace_detail',
  'slide_add_database', 'slide_batch_add_databases', 'slide_delete_database', 'slide_probe_database',
  'slide_add_server', 'slide_update_server', 'slide_delete_server', 'slide_bootstrap_server_readonly_user', 'slide_batch_bootstrap_servers_readonly_user',
  'slide_update_network_device', 'slide_delete_network_device',
  'slide_list_unclaimed_monitors', 'slide_adopt_monitor', 'slide_delete_unclaimed_monitor',
  'slide_sync_monitor', 'slide_rebuild_monitor', 'slide_get_hertzbeat_config',
  'slide_check_hertzbeat_health', 'slide_reconcile_hertzbeat_inventory',
  'slide_get_hertzbeat_template', 'slide_preview_hertzbeat_template_change',
  'slide_apply_hertzbeat_template', 'slide_rollback_hertzbeat_template',
  'collect_server_diagnostics', 'execute_ssh_readonly', 'slide_discover_host_databases',
];
const OPS_DIAG_TOOLS = ['execute_sql_readonly', 'slide_explain_sql', 'slide_get_schema_objects', 'slide_get_db_snapshots'];
const NON_CONCURRENT = [
  'execute_code', 'slide_add_database', 'slide_batch_add_databases', 'slide_update_db_config', 'slide_delete_database', 'slide_probe_database',
  'slide_add_server', 'slide_update_server', 'slide_delete_server', 'slide_bootstrap_server_readonly_user', 'slide_batch_bootstrap_servers_readonly_user', 'slide_add_network_device',
  'slide_update_network_device', 'slide_delete_network_device', 'slide_adopt_monitor', 'slide_delete_unclaimed_monitor',
  'slide_sync_monitor', 'slide_rebuild_monitor',
  'slide_apply_hertzbeat_template', 'slide_rollback_hertzbeat_template', 'execute_sql_readonly',
  'slide_explain_sql', 'slide_get_schema_objects', 'collect_server_diagnostics', 'execute_ssh_readonly', 'slide_discover_host_databases',
  'discover_database_endpoints', 'get_instance_connection', 'slide_record_feedback', 'slide_check_status',
];
const CONCURRENT = [
  'list_database_instances', 'query_metrics', 'query_tier2_monitor', 'slide_list_unclaimed_monitors',
  'slide_get_hertzbeat_config', 'slide_check_hertzbeat_health', 'slide_reconcile_hertzbeat_inventory',
  'slide_get_hertzbeat_template', 'slide_preview_hertzbeat_template_change', 'slide_get_db_snapshots',
];

it('OCR-0284 / #388: real platform initialization preserves groups without granting tool authority', async () => {
  const registry = await loadPlatformTools();
  const grouped = toolCatalog.getAll().filter(t => t.group);
  expect(grouped.length).toBeGreaterThan(0);
  for (const t of grouped) expect(toolCatalog.expandGroup(t.group!), t.name).toContain(t.name);
  expect(toolCatalog.getGroup('db_ops')?.description).toBe('数据库运维工具');
  const groups = structuredClone(toolCatalog.getGroups());
  registerPredefinedToolGroups();
  expect(await loadPlatformTools()).toBe(registry);
  expect(toolCatalog.getGroups()).toEqual(groups);

  const viewer: ActorContext = { userId: 73, username: 'group-viewer', roles: ['viewer'], permissions: [], instanceScopes: {}, sessionVersion: 1, requestId: 'group-initialization' };
  const admin: ActorContext = { ...viewer, username: 'group-admin', roles: ['admin'] };
  const protectedTool = toolCatalog.get('slide_update_db_config')!;
  expect(protectedTool).toBeDefined();
  expect(toolCatalog.expandGroup(protectedTool.group!)).toContain(protectedTool.name);
  expect(createActorBoundToolRegistry(viewer).toolNames).not.toContain(protectedTool.name);
  const adminRegistry = createActorBoundToolRegistry(admin);
  expect(adminRegistry.toolNames).toContain(protectedTool.name);
  expect(adminRegistry.get('slide_add_database')?.parameters.properties).not.toHaveProperty('password');
  const directCredRegistry = createActorBoundToolRegistry(admin, undefined, { allowPlaintextCredentials: true });
  expect(directCredRegistry.get('slide_add_database')?.parameters.properties).toHaveProperty('password');
  expect(directCredRegistry.get('slide_add_database')?.description).not.toContain('严禁传递明文密码');
  expect(directCredRegistry.get('slide_add_database')?.parameters.properties.credential_ref?.description).not.toContain('传明文');
  expect(directCredRegistry.get('slide_batch_add_databases')?.description).not.toContain('严禁传递明文密码');
  expect(directCredRegistry.get('slide_update_server')?.description).not.toContain('严禁明文');
  expect(directCredRegistry.get('slide_add_server')?.parameters.properties.credential_ref?.description).not.toContain('严禁传明文');
  expect(directCredRegistry.get('slide_add_server')?.parameters.properties).toHaveProperty('private_key');
  expect(directCredRegistry.get('slide_bootstrap_server_readonly_user')?.parameters.required).not.toContain('credential_ref');
  expect(directCredRegistry.get('slide_delete_database')?.parameters.properties).not.toHaveProperty('password');
  expect(decideToolPolicy(viewer, protectedTool, {}).reasonCode).toBe('MISSING_PERMISSION');
  expect(decideToolPolicy(undefined, protectedTool, {}).reasonCode).toBe('MISSING_ACTOR');
  await expect(registry.get(protectedTool.name)!.execute({})).rejects.toThrow('ACTOR_CONTEXT_REQUIRED');
  expect(registry.toolNames).not.toContain('slide_complete_analysis');

  for (const retired of ['slide_add_database_batch', 'slide_test_connection', 'slide_get_alert_rule_bindings', 'slide_update_alert_rule_bindings']) {
    expect(registry.toolNames).not.toContain(retired);
    expect(adminRegistry.toolNames).not.toContain(retired);
    expect(toolCatalog.get(retired)).toBeUndefined();
  }
  const exported = slideSelfMgmtTools.map(t => t.name);
  for (const name of REQUIRED_EXPORTS) {
    expect(exported, `export:${name}`).toContain(name);
    expect(registry.toolNames, `registry:${name}`).toContain(name);
  }
  for (const name of OPS_DIAG_TOOLS) expect(registry.toolNames, `registry:${name}`).toContain(name);
  for (const name of NON_CONCURRENT) {
    expect(registry.get(name)?.concurrencySafe, `registry:${name}`).toBe(false);
    expect(adminRegistry.get(name)?.concurrencySafe, `actor:${name}`).toBe(false);
  }
  for (const name of CONCURRENT) {
    expect(registry.get(name)?.concurrencySafe, `registry:${name}`).toBe(true);
    expect(adminRegistry.get(name)?.concurrencySafe, `actor:${name}`).toBe(true);
  }
  expect((await createCronToolRegistry({ actor: admin, refreshActor: async () => admin })).toolNames).not.toContain('query_tier2_monitor');
});
