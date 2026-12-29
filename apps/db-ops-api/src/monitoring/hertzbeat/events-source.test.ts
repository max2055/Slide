import { describe, expect, it } from 'vitest';
import type { HertzBeatBinding } from './bindings.js';
import {
  alertDimensionKeyForMetric, matchPlatformAlert, matchResourceAlert, parseEventPage,
  resolveAlertBindings, resourceBindingKey, type ResourceAlertBinding, type VerifiedNativeAlertRule,
} from './events-source.js';
import { findHertzBeatAlertMetric } from './metric-catalog.js';

const sourceId = 'hb-test';
const now = 1_700_000_100_000;
const srvManaged: HertzBeatBinding = {
  sourceId, resourceKind: 'server', resourceId: 10, resourceHost: '10.17.12.105', resourcePort: 22,
  app: 'centos', monitorId: 501, monitorRevision: '1970-01-01T00:00:00Z',
  verifiedFromMs: 1_700_000_000_000, historyFromMs: 1_700_000_000_000,
  monitorHost: '10.17.12.105', monitorPort: 22, monitorInstance: '10.17.12.105:22',
  managed: true, ownerKey: '64c83720-1f8d-4465-8586-9305253315ee',
};
const srvAdopted: HertzBeatBinding = {
  sourceId, resourceKind: 'server', resourceId: 11, resourceHost: '10.17.12.62', resourcePort: 22,
  app: 'linux', monitorId: 502, monitorRevision: '1970-01-01T00:00:00Z',
  verifiedFromMs: 1_700_000_000_000, historyFromMs: 1_700_000_000_000,
  monitorHost: '10.17.12.62', monitorPort: 22, monitorInstance: '10.17.12.62:22',
  managed: true,
};
const allBindings = resolveAlertBindings(sourceId, [srvManaged, srvAdopted], {});
const resources = allBindings.filter((b): b is ResourceAlertBinding => b.kind === 'resource');

const parseOne = (labels: Record<string, unknown>, startAt = 1_700_000_050_000) =>
  parseEventPage('alert', {
    content: [{ id: 1, fingerprint: 'fp-1', status: 'firing', startAt, activeAt: startAt, endAt: null, labels }],
    size: 100, number: 0, totalElements: 1, last: true,
  }, 0, now).items[0];

const centosDiskRule: VerifiedNativeAlertRule = {
  id: 47, ruleType: 'realtime_metric', app: 'centos', monitorId: null, group: 'disk_free', metricId: 'linux.disk.usage-by-mount',
};
const linuxDiskRule: VerifiedNativeAlertRule = {
  id: 50, ruleType: 'realtime_metric', app: 'linux', monitorId: null, group: 'disk_free', metricId: 'linux.disk.usage-by-mount',
};
const promqlRule: VerifiedNativeAlertRule = {
  id: 60, ruleType: 'periodic_metric', app: null, monitorId: null, group: null, metricId: null,
};

describe('HertzBeat zero-config alert auto-association', () => {
  it('matches managed resources via slide_owner for both global realtime and PromQL rules', () => {
    const alert1 = parseOne({
      defineid: '47', instance: '10.17.12.105:22', severity: 'warning',
      alertname: 'CentOS 根分区使用率-警告(>80%)', mounted: '/',
      slide_owner: '64c83720-1f8d-4465-8586-9305253315ee',
    });
    expect(matchResourceAlert(alert1, resources, centosDiskRule)?.binding.resourceId).toBe(10);
    expect(matchResourceAlert(alert1, resources, promqlRule)?.binding.resourceId).toBe(10);

    const diskMetric = findHertzBeatAlertMetric('centos', 'linux.disk.usage-by-mount');
    expect(alertDimensionKeyForMetric(alert1, diskMetric)).not.toBeNull();
  });

  it('fails closed when slide_owner is mismatched or malformed and never falls through to instance/monitorId', () => {
    const wrongOwner = parseOne({
      defineid: '47', instance: '10.17.12.105:22', __monitor_id__: '501',
      slide_owner: '00000000-0000-4000-8000-000000000000',
    });
    const malformedOwner = parseOne({
      defineid: '47', instance: '10.17.12.105:22', __monitor_id__: '501',
      slide_owner: '!invalid',
    });
    expect(matchResourceAlert(wrongOwner, resources, centosDiskRule)).toBeUndefined();
    expect(matchResourceAlert(malformedOwner, resources, centosDiskRule)).toBeUndefined();
  });

  it('matches adopted resources via __monitor_id__ or unique (ruleApp, instance) while enforcing time boundary and app match', () => {
    const byMonitorId = parseOne({ defineid: '50', instance: '10.17.12.62:22', __monitor_id__: '502', mounted: '/tpdata' });
    expect(matchResourceAlert(byMonitorId, resources, linuxDiskRule)?.binding.resourceId).toBe(11);
    expect(matchResourceAlert(byMonitorId, resources, promqlRule)?.binding.resourceId).toBe(11);

    const byRuleApp = parseOne({ defineid: '50', instance: '10.17.12.62:22', mounted: '/tpdata' });
    expect(matchResourceAlert(byRuleApp, resources, linuxDiskRule)?.binding.resourceId).toBe(11);
    expect(matchResourceAlert(byRuleApp, resources, centosDiskRule)).toBeUndefined();
    expect(matchResourceAlert(byRuleApp, resources, promqlRule)).toBeUndefined();

    const preBinding = parseOne({
      defineid: '47', instance: '10.17.12.105:22',
      slide_owner: '64c83720-1f8d-4465-8586-9305253315ee',
    }, 1_699_999_999_999);
    expect(matchResourceAlert(preBinding, resources, centosDiskRule)).toBeUndefined();
  });

  it('changes resourceBindingKey when monitorId, instance, or boundAt changes and isolates platform alerts from slide_owner', () => {
    const base = resourceBindingKey(srvManaged);
    expect(base.equals(resourceBindingKey({ ...srvManaged, monitorId: 999 }))).toBe(false);
    expect(base.equals(resourceBindingKey({ ...srvManaged, monitorInstance: '10.17.12.106:22' }))).toBe(false);
    expect(base.equals(resourceBindingKey({ ...srvManaged, historyFromMs: 1_700_000_000_001 }))).toBe(false);

    const withPlatform = resolveAlertBindings(sourceId, [srvManaged], {
      SLIDE_HERTZBEAT_PLATFORM_ALERTS: JSON.stringify([{
        probe: 'liveness', monitorId: 9001, ruleId: 9002, verifiedFromMs: 1, https: false,
        monitorHost: '127.0.0.1', monitorPort: 3000, monitorInstance: '127.0.0.1:3000',
        monitorRevision: '2026-01-01T00:00:00Z',
      }]),
    });
    const platforms = withPlatform.filter((b) => b.kind === 'platform');
    expect(matchPlatformAlert(parseOne({ defineid: '9002', instance: '127.0.0.1:3000' }), platforms)).toBeDefined();
    expect(matchPlatformAlert(parseOne({ defineid: '9002', instance: '127.0.0.1:3000', slide_owner: '64c83720-1f8d-4465-8586-9305253315ee' }), platforms)).toBeUndefined();
  });
});
