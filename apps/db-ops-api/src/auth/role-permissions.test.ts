import { describe, it, expect, beforeEach } from 'vitest';
import {
  DEFAULT_ROLE_POLICIES, DANGER_OPERATIONS, getOperationDangerLevel, requiresApproval,
  RolePermissionRegistry, rolePermissionRegistry, hasPermissionLevel, getRequiresApprovalForRole, isOperationInApprovalList,
} from './role-permissions.js';

describe('DEFAULT_ROLE_POLICIES & DANGER_OPERATIONS', () => {
  it('defines policies for admin, dba, developer, analyst, viewer, auditor, and network-operator', () => {
    const byName = (name: string) => DEFAULT_ROLE_POLICIES.find(p => p.roleName === name);
    expect(byName('admin')).toMatchObject({ permissionLevel: 'admin', policy: { allow: ['*'], deny: [] } });
    expect(byName('dba')).toMatchObject({ permissionLevel: 'write' });
    expect(byName('dba')?.policy.allow).toContain('group:db_ops');
    expect(byName('dba')?.policy.deny).toContain('slide_restart_service');
    expect(byName('developer')).toMatchObject({ permissionLevel: 'write' });
    expect(byName('developer')?.policy.allow).toEqual(expect.arrayContaining(['db_query', 'sql_optimize']));
    expect(byName('analyst')).toMatchObject({ permissionLevel: 'read', policy: { deny: ['*'] } });
    expect(byName('analyst')?.policy.allow).toContain('group:health_check');
    expect(byName('viewer')).toMatchObject({ permissionLevel: 'read', policy: { allow: ['view_status', 'view_health', 'view_dashboard'] } });
    expect(byName('auditor')).toMatchObject({ permissionLevel: 'audit' });
    expect(byName('auditor')?.policy.allow).toContain('audit_*');
    expect(byName('auditor')?.policy.deny).toContain('modify_*');
    expect(byName('network-operator')).toMatchObject({ permissionLevel: 'write' });
    expect(byName('network-operator')?.policy.allow).toContain('view_*');
    expect(byName('network-operator')?.policy.allow).not.toContain('*');
  });

  it('maps real catalog, config, instance, system, data, and permission operations to danger levels', () => {
    const expected: Record<string, number | undefined> = {
      slide_update_config: 2, slide_update_llm_config: 2, slide_probe_database: 2, slide_check_status: 2, user_modify_role: 2,
      slide_add_database: 3, slide_update_db_config: 3, slide_add_server: 3, slide_update_server: 3,
      slide_add_network_device: 3, slide_update_network_device: 3, slide_adopt_monitor: 3, slide_sync_monitor: 3,
      slide_rebuild_monitor: 3, slide_update_alert_rule_bindings: 3, slide_delete_instance: 3,
      slide_update_db_credentials: 3, slide_restart_service: 3, db_delete_data: 3, user_create_admin: 3,
      slide_delete_database: 4, slide_delete_server: 4, slide_delete_network_device: 4, slide_delete_unclaimed_monitor: 4,
      get_instance_connection: 4, slide_reset_system: 4, slide_rotate_secrets: 4, db_truncate_table: 4, user_delete_admin: 4,
      slide_add_database_batch: undefined, slide_test_connection: undefined,
    };
    for (const [op, lvl] of Object.entries(expected)) expect(DANGER_OPERATIONS[op]).toBe(lvl);
  });

  it('resolves danger levels, normalization, and role-based approval requirements', () => {
    expect(getOperationDangerLevel('slide_update_config')).toBe(2);
    expect(getOperationDangerLevel('SLIDE_UPDATE_CONFIG')).toBe(2);
    expect(getOperationDangerLevel('slide_delete_instance')).toBe(3);
    expect(getOperationDangerLevel('slide_reset_system')).toBe(4);
    expect(getOperationDangerLevel('unknown_operation')).toBeUndefined();

    for (const [op, role, req] of [
      ['slide_reset_system', 'admin', true], ['slide_rotate_secrets', 'admin', true],
      ['slide_update_config', 'admin', false], ['slide_delete_instance', 'admin', false], ['slide_restart_service', 'admin', false],
      ['slide_update_config', 'dba', true], ['slide_delete_instance', 'dba', true], ['slide_restart_service', 'dba', true],
      ['slide_update_config', 'developer', true], ['slide_delete_instance', 'developer', true],
      ['unknown_operation', 'admin', false], ['unknown_operation', 'dba', false],
    ] as const) expect(requiresApproval(op, role)).toBe(req);
  });
});

describe('RolePermissionRegistry & helper exports', () => {
  let registry: RolePermissionRegistry;
  const mkPolicy = (roleName: string, permissionLevel: 'read' | 'write' = 'read', allow = ['test_tool']) =>
    ({ roleName, policy: { allow, deny: [] as string[] }, requiresApprovalFor: [] as string[], permissionLevel });
  beforeEach(() => { registry = new RolePermissionRegistry(); });

  it('registers, normalizes, queries, lists, checks, and clears role policies', () => {
    const p = mkPolicy('test_role');
    registry.register(p);
    expect(registry.get('test_role')).toEqual(p);
    expect(registry.get('non_existent_role')).toBeUndefined();
    expect(registry.has('test_role')).toBe(true); expect(registry.has('non_existent_role')).toBe(false);
    expect(registry.getPermissionLevel('test_role')).toBe('read'); expect(registry.getPermissionLevel('non_existent_role')).toBeUndefined();

    registry.clear();
    expect(registry.getAll()).toHaveLength(0);
    registry.register(mkPolicy('TEST_ROLE', 'write'));
    expect(registry.get('test_role')).toBeDefined(); expect(registry.getPermissionLevel('test_role')).toBe('write');

    registry.clear();
    registry.registerAll([mkPolicy('role1', 'read', ['tool1']), mkPolicy('role2', 'write', ['tool2'])]);
    expect(registry.getAll()).toHaveLength(2);
    expect(registry.get('role1')).toBeDefined(); expect(registry.get('role2')).toBeDefined();
  });

  it('exposes pre-populated singleton and permission/approval query helpers', () => {
    expect(rolePermissionRegistry).toBeInstanceOf(RolePermissionRegistry);
    expect(rolePermissionRegistry.getAll().length).toBeGreaterThanOrEqual(5);
    for (const [role, lvl, ok] of [
      ['admin', 'admin', true], ['admin', 'write', true], ['dba', 'write', true],
      ['dba', 'read', true], ['analyst', 'read', true], ['non_existent_role', 'read', false],
    ] as const) expect(hasPermissionLevel(role, lvl)).toBe(ok);

    expect(getRequiresApprovalForRole('dba')).toEqual(expect.arrayContaining(['slide_update_config', 'slide_delete_instance']));
    expect(getRequiresApprovalForRole('admin')).toEqual([]);
    expect(isOperationInApprovalList('slide_update_config', 'dba')).toBe(true);
    expect(isOperationInApprovalList('SLIDE_UPDATE_CONFIG', 'dba')).toBe(true);
    expect(isOperationInApprovalList('slide_delete_instance', 'dba')).toBe(true);
    expect(isOperationInApprovalList('db_query', 'dba')).toBe(false);
  });
});
