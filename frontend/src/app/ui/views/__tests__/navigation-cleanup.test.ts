import { describe, expect, it } from 'vitest';
import { icons } from '../../../../icons.ts';
import { TAB_GROUPS, TAB_REQUIRED_PERMISSIONS, UTILITY_TABS, iconForTab, inferBasePathFromPathname, pathForTab, tabFromPath } from '../../navigation.ts';
import { hasSlidePermission, hasTier2MonitorPermission } from '../../app-settings.ts';
import { SETTINGS_ITEMS } from '../../settings-navigation.ts';
import { agentLogoUrl } from '../agents-utils.ts';

describe('UI-02: navigation contract', () => {
  it('round-trips visible navigation tabs, legacy settings routes, settings children, and base paths', () => {
    const visibleTabs = [...TAB_GROUPS.flatMap((g) => g.tabs), ...UTILITY_TABS];
    for (const tab of visibleTabs) expect(tabFromPath(pathForTab(tab))).toBe(tab);

    for (const legacy of ['/system', '/llm-config']) {
      expect([tabFromPath(legacy), inferBasePathFromPathname(legacy)]).toEqual(['settings', '']);
    }
    for (const item of SETTINGS_ITEMS) {
      expect([tabFromPath(item.path), tabFromPath(`/control${item.path}`, '/control'), inferBasePathFromPathname(`/control${item.path}`)])
        .toEqual(['settings', 'settings', '/control']);
    }
    expect([inferBasePathFromPathname('/sql'), inferBasePathFromPathname('/unknown/path'), inferBasePathFromPathname('/control/dashboard'), inferBasePathFromPathname('/control/index.html')])
      .toEqual(['', '', '/control', '/control']);
    expect([agentLogoUrl(''), agentLogoUrl('/control/')]).toEqual(['/favicon.svg', '/control/favicon.svg']);
  });

  it('uses specified primary navigation groups, utility entries, and distinct icons', () => {
    expect(TAB_GROUPS.map((g) => [g.label, [...g.tabs]])).toEqual([
      ['workspace', ['investigations', 'chat']],
      ['resources', ['dashboard', 'network-devices', 'servers', 'instances-db', 'more-monitors']],
      ['operations', ['events', 'sql-console', 'cron-jobs', 'reports', 'operations-knowledge']],
      ['securityGovernance', ['approval', 'audit-center']],
    ]);
    expect(UTILITY_TABS).toEqual(['health-center', 'feedback', 'settings']);
    expect([pathForTab('health-center'), tabFromPath('/health'), pathForTab('feedback'), tabFromPath('/feedback')]).toEqual(['/health', 'health-center', '/feedback', 'feedback']);
    expect([TAB_REQUIRED_PERMISSIONS['health-center'], TAB_REQUIRED_PERMISSIONS['audit-center']]).toEqual(['config:view', 'audit:view']);

    const visibleTabs = [...TAB_GROUPS.flatMap((g) => g.tabs), ...UTILITY_TABS];
    const iconNames = [...visibleTabs.map((t) => iconForTab(t)), ...SETTINGS_ITEMS.map((i) => i.icon)];
    for (const name of iconNames) expect(icons[name]).toBeDefined();
    expect(new Set(iconNames).size).toBe(iconNames.length);
  });

  it('round-trips network-device and more-monitors routes and enforces tab permissions', () => {
    for (const [tab, route] of [['network-devices', '/network-devices'], ['network-device-detail', '/network-device-detail'], ['more-monitors', '/more-monitors'], ['more-monitor-detail', '/more-monitor-detail']] as const) {
      expect([pathForTab(tab as any), tabFromPath(route)]).toEqual([route, tab]);
    }
    expect([TAB_REQUIRED_PERMISSIONS['network-devices' as any], TAB_REQUIRED_PERMISSIONS.dashboard, TAB_REQUIRED_PERMISSIONS.chat, TAB_REQUIRED_PERMISSIONS['more-monitors']])
      .toEqual(['network_devices:view', 'view_dashboard', 'chat:view', 'metric:view']);

    for (const perm of ['servers:view', 'network_devices:view', 'instance:*', 'servers:*', 'network_devices:*', '*:view']) {
      expect(hasSlidePermission(new Set([perm]), TAB_REQUIRED_PERMISSIONS.dashboard)).toBe(true);
    }
    expect([hasSlidePermission(new Set(['view_dashboard']), TAB_REQUIRED_PERMISSIONS.chat), hasSlidePermission(new Set(['chat:view']), TAB_REQUIRED_PERMISSIONS.chat)]).toEqual([false, true]);

    for (const perm of ['metric:view', 'config:view', 'admin:*', '*:view', '*:*', '*']) expect(hasTier2MonitorPermission(new Set([perm]))).toBe(true);
    for (const denied of [new Set(['network_devices:*']), new Set(['instance:view']), null]) expect(hasTier2MonitorPermission(denied)).toBe(false);
  });
});
