import { expect, it } from 'vitest';
import { createActorBoundToolRegistry, createCronToolRegistry, loadPlatformTools } from '../get-agent-engine.js';
import { registerPredefinedToolGroups, toolCatalog } from '../../tools/catalog.js';
import { slideSelfMgmtTools } from '../../tools/generated/slide-self-mgmt/index.js';
import { decideToolPolicy } from '../../tools/policy.js';
import type { ActorContext } from '../../auth/actor-context.js';

it('OCR-0284 / #388: real platform initialization preserves groups without granting tool authority', async () => {
  // Exercise production discovery, registration, metadata and actor filtering;
  // no handlers, providers, databases or external targets are invoked.
  const registry = await loadPlatformTools();
  const grouped = toolCatalog.getAll().filter(tool => tool.group);
  expect(grouped.length).toBeGreaterThan(0);
  for (const tool of grouped) {
    expect(toolCatalog.expandGroup(tool.group!), tool.name).toContain(tool.name);
  }
  expect(toolCatalog.getGroup('db_ops')?.description).toBe('数据库运维工具');
  const groups = structuredClone(toolCatalog.getGroups());
  registerPredefinedToolGroups();
  expect(await loadPlatformTools()).toBe(registry);
  expect(toolCatalog.getGroups()).toEqual(groups);

  const viewer: ActorContext = {
    userId: 73, username: 'group-viewer', roles: ['viewer'], permissions: [],
    instanceScopes: {}, sessionVersion: 1, requestId: 'group-initialization',
  };
  const admin: ActorContext = { ...viewer, username: 'group-admin', roles: ['admin'] };
  const protectedTool = toolCatalog.get('slide_update_db_config')!;
  expect(protectedTool).toBeDefined();
  expect(toolCatalog.expandGroup(protectedTool.group!)).toContain(protectedTool.name);
  expect(createActorBoundToolRegistry(viewer).toolNames).not.toContain(protectedTool.name);
  const adminRegistry = createActorBoundToolRegistry(admin);
  const adminTools = adminRegistry.toolNames;
  expect(adminTools).toContain(protectedTool.name);
  expect(decideToolPolicy(viewer, protectedTool, {}).reasonCode).toBe('MISSING_PERMISSION');
  expect(decideToolPolicy(undefined, protectedTool, {}).reasonCode).toBe('MISSING_ACTOR');
  await expect(registry.get(protectedTool.name)!.execute({})).rejects.toThrow('ACTOR_CONTEXT_REQUIRED');
  expect(registry.toolNames).not.toContain('slide_complete_analysis');

  // Retired zombie tools must not exist in either catalog or runtime registries.
  for (const retiredName of ['slide_add_database_batch', 'slide_test_connection']) {
    expect(registry.toolNames).not.toContain(retiredName);
    expect(adminTools).not.toContain(retiredName);
    expect(toolCatalog.get(retiredName)).toBeUndefined();
  }

  // Oracle diagnostic tools and Tier 1 CRUD/probe tools are explicitly exported for bundled builds.
  const exportedNames = slideSelfMgmtTools.map((tool) => tool.name);
  for (const requiredExport of [
    'slide_oracle_ash_report',
    'slide_oracle_awr_report',
    'slide_oracle_tablespace_detail',
    'slide_add_database',
    'slide_delete_database',
    'slide_probe_database',
    'slide_add_server',
    'slide_update_server',
    'slide_delete_server',
    'slide_update_network_device',
    'slide_delete_network_device',
    'slide_list_unclaimed_monitors',
    'slide_adopt_monitor',
    'slide_delete_unclaimed_monitor',
    'slide_sync_monitor',
    'slide_rebuild_monitor',
    'slide_get_hertzbeat_config',
    'slide_get_alert_rule_bindings',
    'slide_update_alert_rule_bindings',
    'collect_server_diagnostics',
    'execute_ssh_readonly',
  ]) {
    expect(exportedNames, `export:${requiredExport}`).toContain(requiredExport);
    expect(registry.toolNames, `registry:${requiredExport}`).toContain(requiredExport);
  }
  for (const opsDiagTool of [
    'execute_sql_readonly',
    'slide_explain_sql',
    'slide_get_schema_objects',
    'slide_get_db_snapshots',
  ]) {
    expect(registry.toolNames, `registry:${opsDiagTool}`).toContain(opsDiagTool);
  }

  // Only declaratively read-only non-ownerOnly tools may run concurrently.
  for (const nonConcurrent of [
    'execute_code',
    'slide_add_database',
    'slide_update_db_config',
    'slide_delete_database',
    'slide_probe_database',
    'slide_add_server',
    'slide_update_server',
    'slide_delete_server',
    'slide_add_network_device',
    'slide_update_network_device',
    'slide_delete_network_device',
    'slide_adopt_monitor',
    'slide_delete_unclaimed_monitor',
    'slide_sync_monitor',
    'slide_rebuild_monitor',
    'slide_update_alert_rule_bindings',
    'execute_sql_readonly',
    'slide_explain_sql',
    'slide_get_schema_objects',
    'collect_server_diagnostics',
    'execute_ssh_readonly',
    'discover_database_endpoints',
    'get_instance_connection',
    'slide_record_feedback',
    'record_evidence_decision',
    'slide_check_status',
  ]) {
    expect(registry.get(nonConcurrent)?.concurrencySafe, `registry:${nonConcurrent}`).toBe(false);
    expect(adminRegistry.get(nonConcurrent)?.concurrencySafe, `actor:${nonConcurrent}`).toBe(false);
  }
  for (const concurrent of [
    'list_database_instances',
    'query_metrics',
    'query_tier2_monitor',
    'evaluate_evidence',
    'slide_list_unclaimed_monitors',
    'slide_get_hertzbeat_config',
    'slide_get_alert_rule_bindings',
    'slide_get_db_snapshots',
  ]) {
    expect(registry.get(concurrent)?.concurrencySafe, `registry:${concurrent}`).toBe(true);
    expect(adminRegistry.get(concurrent)?.concurrencySafe, `actor:${concurrent}`).toBe(true);
  }
  const cronRegistry = await createCronToolRegistry({ actor: admin, refreshActor: async () => admin });
  expect(cronRegistry.toolNames).not.toContain('query_tier2_monitor');
});
