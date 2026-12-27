import { describe, expect, it } from 'vitest';
import type { AnyAgentTool } from './types.js';
import { assertToolSecurityCatalogCoverage, getToolSecurityDefinition, isActorFacingTool } from './security-catalog.js';

const tool = (name: string): AnyAgentTool => ({ name, description: 'test tool', parameters: { type: 'object', properties: {} }, handler: async () => ({ success: true }) });
const def = (effect: string, resource: string, permissions: string[], approval: string, network: string, credentials: string, extra: Record<string, unknown> = {}) =>
  ({ audience: 'actor', effect, resource, permissions, approval, network, credentials, ...extra });

describe('agent tool security catalog', () => {
  it('fails closed when a registered tool has no operator-owned security definition', () => {
    expect(() => assertToolSecurityCatalogCoverage([tool('unclassified_tool')])).toThrow(/unclassified_tool/);
  });

  it('defines the complete security posture for active actor-facing tools and removes retired zombie tools', () => {
    expect(getToolSecurityDefinition('slide_update_db_config')).toMatchObject(def('write', 'instance', ['instance:update'], 'always', 'registered-database', 'use'));
    expect(isActorFacingTool('slide_update_db_config')).toBe(true);
    for (const retired of ['slide_add_database_batch', 'slide_test_connection']) {
      expect(getToolSecurityDefinition(retired)).toBeUndefined();
      expect(isActorFacingTool(retired)).toBe(false);
    }

    const hbManage = ['instance:manage', 'servers:manage', 'network_devices:manage'];
    const hbSync = ['instance:update', 'servers:manage', 'network_devices:manage'];
    const allRes = ['instance', 'server', 'network_device'];
    const expected: Array<[string, Record<string, unknown>]> = [
      ['slide_add_database', def('write', 'database-target', ['instance:create'], 'always', 'none', 'use')],
      ['slide_batch_add_databases', def('write', 'database-target', ['instance:create'], 'always', 'registered-database', 'use')],
      ['slide_delete_database', def('write', 'instance', ['instance:delete'], 'mandatory', 'internal', 'none', { requiredInstanceLevel: 'admin' })],
      ['slide_probe_database', def('execute', 'instance', ['instance:manage'], 'never', 'registered-database', 'use', { requiredInstanceLevel: 'read-write' })],
      ['slide_add_server', def('write', 'server', ['servers:manage'], 'always', 'none', 'use')],
      ['slide_update_server', def('write', 'server', ['servers:manage'], 'always', 'none', 'use')],
      ['slide_delete_server', def('write', 'server', ['servers:manage'], 'mandatory', 'internal', 'none')],
      ['slide_bootstrap_server_readonly_user', def('execute', 'server', ['servers:manage'], 'always', 'restricted', 'use')],
      ['slide_batch_bootstrap_servers_readonly_user', def('execute', 'server', ['servers:manage'], 'always', 'restricted', 'use')],
      ['slide_discover_host_databases', def('execute', 'server', ['servers:manage'], 'never', 'registered-server', 'use')],
      ['slide_add_network_device', def('write', 'network_device', ['network_devices:manage'], 'always', 'none', 'none')],
      ['slide_update_network_device', def('write', 'network_device', ['network_devices:manage'], 'always', 'none', 'none')],
      ['slide_delete_network_device', def('write', 'network_device', ['network_devices:manage'], 'mandatory', 'internal', 'none')],
      ['slide_list_unclaimed_monitors', def('read', 'none', [], 'never', 'internal', 'none', { anyPermissions: hbManage })],
      ['slide_adopt_monitor', def('write', 'none', [], 'always', 'internal', 'none', { resourceTypes: allRes, anyPermissions: hbManage, requiredInstanceLevel: 'read-write' })],
      ['slide_delete_unclaimed_monitor', def('write', 'none', [], 'mandatory', 'internal', 'none', { anyPermissions: hbManage })],
      ['slide_sync_monitor', def('execute', 'none', [], 'always', 'internal', 'none', { resourceTypes: allRes, anyPermissions: hbSync, requiredInstanceLevel: 'read-write' })],
      ['slide_rebuild_monitor', def('write', 'none', [], 'always', 'internal', 'none', { resourceTypes: allRes, anyPermissions: hbSync, requiredInstanceLevel: 'read-write' })],
      ['slide_get_hertzbeat_config', def('read', 'none', ['config:view'], 'never', 'none', 'none')],
      ['slide_check_hertzbeat_health', def('read', 'none', [], 'never', 'internal', 'none', { anyPermissions: ['config:view', 'metric:view', 'admin:*'] })],
      ['slide_reconcile_hertzbeat_inventory', def('read', 'none', [], 'never', 'internal', 'none', { anyPermissions: hbManage })],
      ['slide_get_hertzbeat_template', def('read', 'none', ['config:view'], 'never', 'internal', 'none')],
      ['slide_preview_hertzbeat_template_change', def('read', 'none', ['config:view'], 'never', 'internal', 'none')],
      ['slide_apply_hertzbeat_template', def('write', 'none', ['config:manage'], 'always', 'internal', 'none')],
      ['slide_rollback_hertzbeat_template', def('write', 'none', ['config:manage'], 'always', 'internal', 'none')],
      ['slide_get_alert_rule_bindings', def('read', 'none', ['config:view'], 'never', 'none', 'none')],
      ['slide_update_alert_rule_bindings', def('write', 'none', ['config:manage'], 'always', 'internal', 'none')],
      ['execute_sql_readonly', def('execute', 'instance', ['instance:query'], 'never', 'registered-database', 'use', { requiredInstanceLevel: 'read-only' })],
      ['slide_explain_sql', def('execute', 'instance', ['instance:query'], 'never', 'registered-database', 'use', { requiredInstanceLevel: 'read-only' })],
      ['slide_get_schema_objects', def('execute', 'instance', ['instance:view'], 'never', 'registered-database', 'use', { requiredInstanceLevel: 'read-only' })],
      ['slide_get_db_snapshots', def('read', 'instance', ['instance:view'], 'never', 'internal', 'none', { requiredInstanceLevel: 'read-only' })],
      ['read_oracle_activity', def('read', 'instance', ['instance:query'], 'never', 'registered-database', 'use')],
      ['read_dameng_activity', def('read', 'instance', ['instance:query'], 'never', 'registered-database', 'use')],
      ['read_linux_diagnostics', def('read', 'server', ['servers:manage'], 'never', 'registered-server', 'use')],
      ['read_network_device_status', def('read', 'network_device', ['network_devices:manage'], 'never', 'registered-network-device', 'use')],
      ['collect_server_diagnostics', def('execute', 'server', ['servers:manage'], 'never', 'registered-server', 'use')],
      ['execute_ssh_readonly', def('execute', 'server', ['servers:manage'], 'never', 'registered-server', 'use')],
      ['list_server_instances', def('read', 'server', ['servers:view'], 'never', 'none', 'none')],
      ['get_server_diagnostics', def('read', 'server', ['servers:view'], 'never', 'none', 'none')],
      ...(['get_server_metrics', 'get_server_alerts', 'analyze_server_health'] as const).map((m): [string, Record<string, unknown>] => [m, def('read', 'server', ['servers:view'], 'never', 'internal', 'none')]),
    ];
    for (const [name, posture] of expected) expect(getToolSecurityDefinition(name), name).toEqual(posture);
  });

  it('keeps completion internal and retires legacy subagent delegation and evidence tools', () => {
    expect(getToolSecurityDefinition('slide_complete_cron')?.audience).toBe('internal');
    for (const retired of ['slide_complete_analysis', 'record_evidence_decision', 'spawn_subagent', 'access_subagent']) {
      expect(getToolSecurityDefinition(retired)).toBeUndefined();
    }
  });

  it('requires approval and forbids network and credentials for arbitrary code execution', () => {
    expect(getToolSecurityDefinition('execute_code')).toEqual(def('execute', 'none', ['ai:execute'], 'always', 'none', 'none'));
  });

  it('gives database discovery a separate network-scanning permission and profile', () => {
    expect(getToolSecurityDefinition('discover_database_endpoints')).toEqual(def('execute', 'network-scan', ['network:discover'], 'always', 'restricted', 'none'));
  });

  it('allows authenticated feedback recording without network, credentials, or approval', () => {
    expect(getToolSecurityDefinition('slide_record_feedback')).toEqual(def('write', 'none', [], 'never', 'none', 'none'));
  });

  it('defines query_tier2_monitor as read-only internal tool with OR monitoring/config/admin permissions', () => {
    expect(getToolSecurityDefinition('query_tier2_monitor')).toEqual(def('read', 'none', [], 'never', 'internal', 'none', { anyPermissions: ['metric:view', 'config:view', 'admin:*'] }));
    expect(isActorFacingTool('query_tier2_monitor')).toBe(true);
  });
});
