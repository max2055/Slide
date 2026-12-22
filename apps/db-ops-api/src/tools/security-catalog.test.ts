import { describe, expect, it } from 'vitest';
import type { AnyAgentTool } from './types.js';
import {
  assertToolSecurityCatalogCoverage,
  getToolSecurityDefinition,
  isActorFacingTool,
} from './security-catalog.js';

function tool(name: string): AnyAgentTool {
  return {
    name,
    description: 'test tool',
    parameters: { type: 'object', properties: {} },
    handler: async () => ({ success: true }),
  };
}

describe('agent tool security catalog', () => {
  it('fails closed when a registered tool has no operator-owned security definition', () => {
    expect(() => assertToolSecurityCatalogCoverage([tool('unclassified_tool')]))
      .toThrow(/unclassified_tool/);
  });

  it('defines the complete security posture for active actor-facing tools and removes retired zombie tools', () => {
    expect(getToolSecurityDefinition('slide_update_db_config')).toMatchObject({
      audience: 'actor',
      effect: 'write',
      resource: 'instance',
      permissions: ['instance:update'],
      approval: 'always',
      network: 'registered-database',
      credentials: 'use',
    });
    expect(isActorFacingTool('slide_update_db_config')).toBe(true);
    for (const retired of ['slide_add_database_batch', 'slide_test_connection']) {
      expect(getToolSecurityDefinition(retired)).toBeUndefined();
      expect(isActorFacingTool(retired)).toBe(false);
    }
    expect(getToolSecurityDefinition('slide_add_database')).toEqual({
      audience: 'actor', effect: 'write', resource: 'database-target',
      permissions: ['instance:create'], approval: 'always',
      network: 'none', credentials: 'use',
    });
    expect(getToolSecurityDefinition('slide_delete_database')).toEqual({
      audience: 'actor', effect: 'write', resource: 'instance',
      permissions: ['instance:delete'], requiredInstanceLevel: 'admin',
      approval: 'mandatory', network: 'internal', credentials: 'none',
    });
    expect(getToolSecurityDefinition('slide_probe_database')).toEqual({
      audience: 'actor', effect: 'execute', resource: 'instance',
      permissions: ['instance:manage'], requiredInstanceLevel: 'read-write',
      approval: 'never', network: 'registered-database', credentials: 'use',
    });
    expect(getToolSecurityDefinition('slide_add_server')).toEqual({
      audience: 'actor', effect: 'write', resource: 'server',
      permissions: ['servers:manage'], approval: 'always',
      network: 'none', credentials: 'use',
    });
    expect(getToolSecurityDefinition('slide_update_server')).toEqual({
      audience: 'actor', effect: 'write', resource: 'server',
      permissions: ['servers:manage'], approval: 'always',
      network: 'none', credentials: 'use',
    });
    expect(getToolSecurityDefinition('slide_delete_server')).toEqual({
      audience: 'actor', effect: 'write', resource: 'server',
      permissions: ['servers:manage'], approval: 'mandatory',
      network: 'internal', credentials: 'none',
    });
    expect(getToolSecurityDefinition('slide_add_network_device')).toEqual({
      audience: 'actor', effect: 'write', resource: 'network_device',
      permissions: ['network_devices:manage'], approval: 'always',
      network: 'none', credentials: 'none',
    });
    expect(getToolSecurityDefinition('slide_update_network_device')).toEqual({
      audience: 'actor', effect: 'write', resource: 'network_device',
      permissions: ['network_devices:manage'], approval: 'always',
      network: 'none', credentials: 'none',
    });
    expect(getToolSecurityDefinition('slide_delete_network_device')).toEqual({
      audience: 'actor', effect: 'write', resource: 'network_device',
      permissions: ['network_devices:manage'], approval: 'mandatory',
      network: 'internal', credentials: 'none',
    });
    expect(getToolSecurityDefinition('slide_list_unclaimed_monitors')).toEqual({
      audience: 'actor', effect: 'read', resource: 'none',
      permissions: [], anyPermissions: ['instance:manage', 'servers:manage', 'network_devices:manage'],
      approval: 'never', network: 'internal', credentials: 'none',
    });
    expect(getToolSecurityDefinition('slide_adopt_monitor')).toEqual({
      audience: 'actor', effect: 'write', resource: 'none',
      resourceTypes: ['instance', 'server', 'network_device'],
      permissions: [], anyPermissions: ['instance:manage', 'servers:manage', 'network_devices:manage'],
      requiredInstanceLevel: 'read-write',
      approval: 'always', network: 'internal', credentials: 'none',
    });
    expect(getToolSecurityDefinition('slide_delete_unclaimed_monitor')).toEqual({
      audience: 'actor', effect: 'write', resource: 'none',
      permissions: [], anyPermissions: ['instance:manage', 'servers:manage', 'network_devices:manage'],
      approval: 'mandatory', network: 'internal', credentials: 'none',
    });
    expect(getToolSecurityDefinition('slide_sync_monitor')).toEqual({
      audience: 'actor', effect: 'execute', resource: 'none',
      resourceTypes: ['instance', 'server', 'network_device'],
      permissions: [], anyPermissions: ['instance:update', 'servers:manage', 'network_devices:manage'],
      requiredInstanceLevel: 'read-write',
      approval: 'always', network: 'internal', credentials: 'none',
    });
    expect(getToolSecurityDefinition('slide_rebuild_monitor')).toEqual({
      audience: 'actor', effect: 'write', resource: 'none',
      resourceTypes: ['instance', 'server', 'network_device'],
      permissions: [], anyPermissions: ['instance:update', 'servers:manage', 'network_devices:manage'],
      requiredInstanceLevel: 'read-write',
      approval: 'always', network: 'internal', credentials: 'none',
    });
    expect(getToolSecurityDefinition('slide_get_hertzbeat_config')).toEqual({
      audience: 'actor', effect: 'read', resource: 'none',
      permissions: ['config:view'], approval: 'never',
      network: 'none', credentials: 'none',
    });
    expect(getToolSecurityDefinition('slide_get_alert_rule_bindings')).toEqual({
      audience: 'actor', effect: 'read', resource: 'none',
      permissions: ['config:view'], approval: 'never',
      network: 'none', credentials: 'none',
    });
    expect(getToolSecurityDefinition('slide_update_alert_rule_bindings')).toEqual({
      audience: 'actor', effect: 'write', resource: 'none',
      permissions: ['config:manage'], approval: 'always',
      network: 'internal', credentials: 'none',
    });
    expect(getToolSecurityDefinition('execute_sql_readonly')).toEqual({
      audience: 'actor', effect: 'execute', resource: 'instance',
      permissions: ['instance:query'], requiredInstanceLevel: 'read-only',
      approval: 'never', network: 'registered-database', credentials: 'use',
    });
    expect(getToolSecurityDefinition('slide_explain_sql')).toEqual({
      audience: 'actor', effect: 'execute', resource: 'instance',
      permissions: ['instance:query'], requiredInstanceLevel: 'read-only',
      approval: 'never', network: 'registered-database', credentials: 'use',
    });
    expect(getToolSecurityDefinition('slide_get_schema_objects')).toEqual({
      audience: 'actor', effect: 'execute', resource: 'instance',
      permissions: ['instance:view'], requiredInstanceLevel: 'read-only',
      approval: 'never', network: 'registered-database', credentials: 'use',
    });
    expect(getToolSecurityDefinition('slide_get_db_snapshots')).toEqual({
      audience: 'actor', effect: 'read', resource: 'instance',
      permissions: ['instance:view'], requiredInstanceLevel: 'read-only',
      approval: 'never', network: 'internal', credentials: 'none',
    });
    expect(getToolSecurityDefinition('read_oracle_activity')).toEqual({
      audience: 'actor', effect: 'read', resource: 'instance',
      permissions: ['instance:query'],
      approval: 'never', network: 'registered-database', credentials: 'use',
    });
    expect(getToolSecurityDefinition('read_dameng_activity')).toEqual({
      audience: 'actor', effect: 'read', resource: 'instance',
      permissions: ['instance:query'],
      approval: 'never', network: 'registered-database', credentials: 'use',
    });
    expect(getToolSecurityDefinition('read_linux_diagnostics')).toEqual({
      audience: 'actor', effect: 'read', resource: 'server',
      permissions: ['servers:manage'],
      approval: 'never', network: 'registered-server', credentials: 'use',
    });
    expect(getToolSecurityDefinition('read_network_device_status')).toEqual({
      audience: 'actor', effect: 'read', resource: 'network_device',
      permissions: ['network_devices:manage'],
      approval: 'never', network: 'registered-network-device', credentials: 'use',
    });
    expect(getToolSecurityDefinition('collect_server_diagnostics')).toEqual({
      audience: 'actor', effect: 'execute', resource: 'server',
      permissions: ['servers:manage'],
      approval: 'never', network: 'registered-server', credentials: 'use',
    });
    expect(getToolSecurityDefinition('execute_ssh_readonly')).toEqual({
      audience: 'actor', effect: 'execute', resource: 'server',
      permissions: ['servers:manage'],
      approval: 'never', network: 'registered-server', credentials: 'use',
    });
    expect(getToolSecurityDefinition('list_server_instances')).toEqual({
      audience: 'actor', effect: 'read', resource: 'server',
      permissions: ['servers:view'], approval: 'never',
      network: 'none', credentials: 'none',
    });
    expect(getToolSecurityDefinition('get_server_diagnostics')).toEqual({
      audience: 'actor', effect: 'read', resource: 'server',
      permissions: ['servers:view'], approval: 'never',
      network: 'none', credentials: 'none',
    });
    for (const metricTool of ['get_server_metrics', 'get_server_alerts', 'analyze_server_health']) {
      expect(getToolSecurityDefinition(metricTool)).toEqual({
        audience: 'actor', effect: 'read', resource: 'server',
        permissions: ['servers:view'], approval: 'never',
        network: 'internal', credentials: 'none',
      });
    }
    expect(getToolSecurityDefinition('record_evidence_decision')).toEqual({
      audience: 'actor', effect: 'write', resource: 'none',
      permissions: [], requiredInstanceLevel: 'read-only',
      approval: 'never', network: 'none', credentials: 'none',
    });
  });

  it('keeps completion internal and retires legacy subagent delegation tools', () => {
    expect(getToolSecurityDefinition('slide_complete_analysis')?.audience).toBe('internal');
    expect(getToolSecurityDefinition('spawn_subagent')).toBeUndefined();
    expect(getToolSecurityDefinition('access_subagent')).toBeUndefined();
  });

  it('requires approval and forbids network and credentials for arbitrary code execution', () => {
    expect(getToolSecurityDefinition('execute_code')).toEqual({
      audience: 'actor',
      effect: 'execute',
      resource: 'none',
      permissions: ['ai:execute'],
      approval: 'always',
      network: 'none',
      credentials: 'none',
    });
  });

  it('gives database discovery a separate network-scanning permission and profile', () => {
    expect(getToolSecurityDefinition('discover_database_endpoints')).toEqual({
      audience: 'actor', effect: 'execute', resource: 'network-scan', permissions: ['network:discover'],
      approval: 'always', network: 'restricted', credentials: 'none',
    });
  });

  it('allows authenticated feedback recording without network, credentials, or approval', () => {
    expect(getToolSecurityDefinition('slide_record_feedback')).toEqual({
      audience: 'actor', effect: 'write', resource: 'none', permissions: [],
      approval: 'never', network: 'none', credentials: 'none',
    });
  });

  it('defines query_tier2_monitor as read-only internal tool with OR monitoring/config/admin permissions', () => {
    expect(getToolSecurityDefinition('query_tier2_monitor')).toEqual({
      audience: 'actor',
      effect: 'read',
      resource: 'none',
      permissions: [],
      anyPermissions: ['metric:view', 'config:view', 'admin:*'],
      approval: 'never',
      network: 'internal',
      credentials: 'none',
    });
    expect(isActorFacingTool('query_tier2_monitor')).toBe(true);
  });
});
