import { describe, expect, it } from 'vitest';
import { icons } from '../../../../icons.ts';
import { TAB_GROUPS, TAB_REQUIRED_PERMISSIONS, UTILITY_TABS, iconForTab, inferBasePathFromPathname, pathForTab, tabFromPath } from '../../navigation.ts';
import { hasSlidePermission, hasTier2MonitorPermission } from '../../app-settings.ts';
import { SETTINGS_ITEMS } from '../../settings-navigation.ts';
import { agentLogoUrl } from '../agents-utils.ts';

describe('UI-02: navigation contract', () => {
  it('round-trips every visible navigation tab through its route', () => {
    const visibleTabs = [...TAB_GROUPS.flatMap((group) => group.tabs), ...UTILITY_TABS];
    for (const tab of visibleTabs) {
      expect(tabFromPath(pathForTab(tab))).toBe(tab);
    }
  });

  it('resolves legacy setting routes through the settings shell', () => {
    expect(tabFromPath('/system')).toBe('settings');
    expect(tabFromPath('/llm-config')).toBe('settings');
    expect(inferBasePathFromPathname('/system')).toBe('');
    expect(inferBasePathFromPathname('/llm-config')).toBe('');
  });

  it('recognizes every stable settings child route with and without a base path', () => {
    for (const item of SETTINGS_ITEMS) {
      expect(tabFromPath(item.path)).toBe('settings');
      expect(tabFromPath(`/control${item.path}`, '/control')).toBe('settings');
      expect(inferBasePathFromPathname(`/control${item.path}`)).toBe('/control');
    }
  });

  it('never treats unknown paths as a basePath prefix while keeping prefixed index.html support', () => {
    expect(inferBasePathFromPathname('/sql')).toBe('');
    expect(inferBasePathFromPathname('/unknown/path')).toBe('');
    expect(inferBasePathFromPathname('/control/dashboard')).toBe('/control');
    expect(inferBasePathFromPathname('/control/index.html')).toBe('/control');
  });

  it('uses the specified primary navigation groups and fixed utility entries', () => {
    expect(TAB_GROUPS.map((group) => [group.label, [...group.tabs]])).toEqual([
      ['workspace', ['investigations', 'chat']],
      ['resources', ['dashboard', 'network-devices', 'servers', 'instances-db', 'more-monitors']],
      ['operations', ['events', 'sql-console', 'cron-jobs', 'reports', 'operations-knowledge']],
      ['securityGovernance', ['approval', 'audit-center']],
    ]);
    expect(UTILITY_TABS).toEqual(['health-center', 'feedback', 'settings']);
    expect(pathForTab('health-center')).toBe('/health');
    expect(tabFromPath('/health')).toBe('health-center');
    expect(pathForTab('feedback')).toBe('/feedback');
    expect(tabFromPath('/feedback')).toBe('feedback');
    expect(TAB_REQUIRED_PERMISSIONS['health-center']).toBe('config:view');
    expect(TAB_REQUIRED_PERMISSIONS['audit-center']).toBe('audit:view');
  });

  it('uses valid, distinct icons for every visible primary and settings entry', () => {
    const visibleTabs = [...TAB_GROUPS.flatMap((group) => group.tabs), ...UTILITY_TABS];
    const iconNames = [
      ...visibleTabs.map((tab) => iconForTab(tab)),
      ...SETTINGS_ITEMS.map((item) => item.icon),
    ];

    for (const iconName of iconNames) expect(icons[iconName]).toBeDefined();
    expect(new Set(iconNames).size).toBe(iconNames.length);
  });

  it('resolves the product logo from the app root and an optional base path', () => {
    expect(agentLogoUrl('')).toBe('/favicon.svg');
    expect(agentLogoUrl('/control/')).toBe('/control/favicon.svg');
  });

  it('round-trips network-device inventory and context routes independently', () => {
    expect(pathForTab('network-devices' as any)).toBe('/network-devices');
    expect(tabFromPath('/network-devices')).toBe('network-devices');
    expect(pathForTab('network-device-detail' as any)).toBe('/network-device-detail');
    expect(tabFromPath('/network-device-detail')).toBe('network-device-detail');
    expect(TAB_REQUIRED_PERMISSIONS['network-devices' as any]).toBe('network_devices:view');
  });

  it('protects the unified dashboard with the dashboard permission', () => {
    expect(TAB_REQUIRED_PERMISSIONS.dashboard).toBe('view_dashboard');
    expect(hasSlidePermission(new Set(['servers:view']), TAB_REQUIRED_PERMISSIONS.dashboard)).toBe(true);
    expect(hasSlidePermission(new Set(['network_devices:view']), TAB_REQUIRED_PERMISSIONS.dashboard)).toBe(true);
    expect(hasSlidePermission(new Set(['instance:*']), TAB_REQUIRED_PERMISSIONS.dashboard)).toBe(true);
    expect(hasSlidePermission(new Set(['servers:*']), TAB_REQUIRED_PERMISSIONS.dashboard)).toBe(true);
    expect(hasSlidePermission(new Set(['network_devices:*']), TAB_REQUIRED_PERMISSIONS.dashboard)).toBe(true);
    expect(hasSlidePermission(new Set(['*:view']), TAB_REQUIRED_PERMISSIONS.dashboard)).toBe(true);
  });

  it('requires chat:view permission for the chat tab', () => {
    expect(TAB_REQUIRED_PERMISSIONS.chat).toBe('chat:view');
    expect(hasSlidePermission(new Set(['view_dashboard']), TAB_REQUIRED_PERMISSIONS.chat)).toBe(false);
    expect(hasSlidePermission(new Set(['chat:view']), TAB_REQUIRED_PERMISSIONS.chat)).toBe(true);
  });

  it('round-trips more-monitors routes and authorizes Tier 2 views with OR permissions', () => {
    expect(pathForTab('more-monitors')).toBe('/more-monitors');
    expect(tabFromPath('/more-monitors')).toBe('more-monitors');
    expect(pathForTab('more-monitor-detail')).toBe('/more-monitor-detail');
    expect(tabFromPath('/more-monitor-detail')).toBe('more-monitor-detail');
    expect(TAB_REQUIRED_PERMISSIONS['more-monitors']).toBe('metric:view');

    expect(hasTier2MonitorPermission(new Set(['metric:view']))).toBe(true);
    expect(hasTier2MonitorPermission(new Set(['config:view']))).toBe(true);
    expect(hasTier2MonitorPermission(new Set(['admin:*']))).toBe(true);
    expect(hasTier2MonitorPermission(new Set(['*:view']))).toBe(true);
    expect(hasTier2MonitorPermission(new Set(['*:*']))).toBe(true);
    expect(hasTier2MonitorPermission(new Set(['*']))).toBe(true);
    expect(hasTier2MonitorPermission(new Set(['network_devices:*']))).toBe(false);
    expect(hasTier2MonitorPermission(new Set(['instance:view']))).toBe(false);
    expect(hasTier2MonitorPermission(null)).toBe(false);
  });
});
