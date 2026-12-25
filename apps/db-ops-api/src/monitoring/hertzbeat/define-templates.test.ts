import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { ALLOWED_HERTZBEAT_APP_SET } from './app-profiles.js';
import { HIDDEN_DISPLAY_GROUP_IDS, parseAppDefineGroups } from './direct-reader.js';
import { describeHertzBeatMetrics, findHertzBeatMetric } from './metric-catalog.js';
import { describeNativeDisplay, displayId, nativeDisplayTemplate } from './native-display-catalog.js';
import { reportMonitoringFieldCatalog } from './report-monitoring.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');
const defineDir = resolve(repoRoot, 'deploy/hertzbeat/define');
const VERSIONED_APPS = ['mysql', 'postgresql', 'oracle', 'dm', 'linux', 'ubuntu', 'centos', 'huawei_switch'] as const;
type VersionedApp = (typeof VERSIONED_APPS)[number];

interface RawField { field: string; type: number; label?: boolean; unit?: string; i18n?: Record<string, string>; }
interface RawMetric { name: string; priority: number; visible?: boolean; i18n?: Record<string, string>; fields: RawField[]; aliasFields?: string[]; calculates?: string[]; protocol: string; jdbc?: Record<string, unknown>; }
interface RawDefine { category: string; app: string; name: Record<string, string>; params: Array<{ field: string; type: string }>; metrics: RawMetric[]; }
interface SummarySpec { field: string; label: string; labelEn: string; unit: string; priority: number; sql: string; }
interface SnapshotSpec { name: string; priority: number; i18n: Record<string, string>; fields: RawField[]; aliasFields: string[]; calculates: string[]; protocol: string; jdbc: { queryType: string; sql: string }; }

const loadDefine = (app: VersionedApp) => {
  const raw = readFileSync(resolve(defineDir, `app-${app}.yml`), 'utf8');
  return { raw, doc: parseYaml(raw) as RawDefine };
};
const findMetric = (doc: RawDefine, name: string) => {
  const m = doc.metrics.find((e) => e.name === name);
  expect(m, `${doc.app} missing metric group ${name}`).toBeDefined();
  return m!;
};
const findField = (metric: RawMetric, fieldName: string) => {
  const f = metric.fields.find((e) => e.field === fieldName);
  expect(f, `${metric.name} missing field ${fieldName}`).toBeDefined();
  return f!;
};
const visibleGroupNames = (doc: RawDefine, app: VersionedApp) =>
  parseAppDefineGroups(doc, app)!.filter((g) => g.visible && !HIDDEN_DISPLAY_GROUP_IDS.has(displayId(g.name))).map((g) => g.name);

const EXPECTED_QPS_EXPR = '(uptime != null && uptime > 0 && questions != null) ? (questions / uptime) : null';

describe('deploy/hertzbeat/define versioned templates (#1195)', () => {
  it.each(VERSIONED_APPS)('app-%s.yml parses cleanly and satisfies HertzBeat + parseAppDefineGroups contracts', (app) => {
    expect(ALLOWED_HERTZBEAT_APP_SET.has(app)).toBe(true);
    const { raw, doc } = loadDefine(app);

    expect(raw).toContain('Licensed to the Apache Software Foundation');
    expect(raw).toContain('Apache License, Version 2.0');
    expect(doc.app).toBe(app);
    expect(typeof doc.category).toBe('string');
    expect(doc.name['zh-CN']).toBeTruthy();
    expect(doc.name['en-US']).toBeTruthy();
    expect(Array.isArray(doc.params)).toBe(true);
    expect(doc.params.some((p) => p.field === 'host')).toBe(true);

    const priorityZero = doc.metrics.filter((m) => m.priority === 0);
    expect(priorityZero.map((m) => m.name)).toEqual([app === 'huawei_switch' ? 'system' : 'basic']);
    expect(priorityZero[0].protocol).toBe(app === 'huawei_switch' ? 'snmp' : ['linux', 'ubuntu', 'centos'].includes(app) ? 'ssh' : 'jdbc');

    const [groupNames, groupDisplayIds] = [new Set<string>(), new Set<string>()];
    for (const metric of doc.metrics) {
      expect(Number.isInteger(metric.priority) && metric.priority >= 0 && metric.priority <= 127).toBe(true);
      expect(groupNames.has(metric.name), `${app} duplicate group ${metric.name}`).toBe(false);
      groupNames.add(metric.name);
      const id = displayId(metric.name);
      expect(groupDisplayIds.has(id), `${app} colliding displayId ${id}`).toBe(false);
      groupDisplayIds.add(id);
      expect(metric.i18n?.['zh-CN'], `${app}.${metric.name} missing zh-CN`).toBeTruthy();
      expect(metric.i18n?.['en-US'], `${app}.${metric.name} missing en-US`).toBeTruthy();
      expect(metric.fields.length).toBeGreaterThan(0);

      const fieldNames = new Set<string>();
      for (const field of metric.fields) {
        expect(fieldNames.has(field.field), `${app}.${metric.name} duplicate field ${field.field}`).toBe(false);
        fieldNames.add(field.field);
        expect(field.i18n?.['zh-CN'], `${app}.${metric.name}.${field.field} missing zh-CN`).toBeTruthy();
        expect(field.i18n?.['en-US'], `${app}.${metric.name}.${field.field} missing en-US`).toBeTruthy();
      }
    }

    const parsed = parseAppDefineGroups(doc, app);
    expect(parsed).not.toBeNull();
    expect(parsed!.length).toBe(doc.metrics.length);

    for (const desc of describeHertzBeatMetrics(app, true)) {
      const def = findHertzBeatMetric(app, desc.id)!;
      const metric = findMetric(doc, def.group);
      const field = findField(metric, def.field);
      if (def.valueType === 'number') expect(field.type).toBe(0);
      if (def.numericType === 'percent' || def.numericType === 'duration') expect(field.unit).toBe(def.unit);
      if (def.dimension) expect(findField(metric, def.dimension.id).label).toBe(true);
    }
  });

  it('fixes MySQL inverted qps formula, labels, and noisy group visibility', () => {
    const { raw, doc } = loadDefine('mysql');
    expect(raw).not.toMatch(/uptime\s*\/\s*questions/);
    for (const groupName of ['performance', 'status'] as const) {
      const group = findMetric(doc, groupName);
      expect(group.calculates?.find((e) => e.startsWith('qps='))).toBe(`qps=${EXPECTED_QPS_EXPR}`);
      const qpsField = findField(group, 'qps');
      expect(qpsField.i18n?.['zh-CN']).toContain('开机至今均值');
      expect(qpsField.i18n?.['en-US']).not.toBe('Com Insert');
    }
    expect(findField(findMetric(doc, 'innodb'), 'innodb_buffer_hit_rate').i18n?.['zh-CN']).toContain('命中率');
    for (const [g, f] of [['performance', 'questions'], ['status', 'com_select'], ['status', 'threads_created']] as const) {
      expect(findField(findMetric(doc, g), f).i18n?.['zh-CN']).toContain('（累计）');
    }
    for (const f of ['threads_connected', 'threads_running'] as const) expect(findField(findMetric(doc, 'status'), f).i18n?.['zh-CN']).not.toContain('累计');
    expect(findMetric(doc, 'cache').visible).toBe(false);
    expect(findMetric(doc, 'handler').visible).toBe(false);

    const visibleIds = visibleGroupNames(doc, 'mysql');
    expect(visibleIds.slice(0, 4)).toEqual(['basic', 'status', 'performance', 'innodb']);
    for (const hidden of ['cache', 'handler', 'session_snapshot', 'workload_rank', 'slow_sql', 'account_expiry']) expect(visibleIds).not.toContain(hidden);
  });

  it('fixes PostgreSQL wrong units and cumulative annotations', () => {
    const { raw, doc } = loadDefine('postgresql');
    expect(raw).not.toContain('blocks per second');
    const state = findMetric(doc, 'state');
    for (const col of ['blks_read', 'blks_hit'] as const) {
      const field = findField(state, col);
      expect(field.unit).toBe('blocks');
      expect(field.i18n?.['zh-CN']).toContain('（累计）');
    }
    for (const col of ['conflicts', 'deadlocks'] as const) expect(findField(state, col).i18n?.['zh-CN']).toContain('（累计）');
    expect(findField(state, 'stats_reset').i18n?.['zh-CN']).not.toContain('累计');
    expect(findField(findMetric(doc, 'activity'), 'running').unit).toBeUndefined();
    for (const [g, f] of [['transaction', 'commits'], ['transaction', 'rollbacks'], ['tuple', 'fetched']] as const) {
      expect(findField(findMetric(doc, g), f).i18n?.['zh-CN']).toContain('（累计）');
    }
    expect(findField(findMetric(doc, 'buffer'), 'written_directly_by_backend').i18n?.['zh-CN']).toContain('后端');
    expect(findField(findMetric(doc, 'connection'), 'active').i18n?.['zh-CN']).not.toContain('累计');
  });

  it('fixes Oracle wrong units and misleading labels while keeping tablespace bytes unit in MB', () => {
    const { doc } = loadDefine('oracle');
    const perf = findMetric(doc, 'performance');
    expect(findField(perf, 'qps').unit).toBe('iops');
    expect(findField(perf, 'qps').i18n?.['zh-CN']).toContain('I/O');
    expect(findField(perf, 'mbps').unit).toBe('MB/s');

    const cache = findMetric(doc, 'cache_hit_ratio');
    expect(findField(cache, 'lib_cache_hit_ratio').unit).toBe('%');
    expect(findField(cache, 'buffer_cache_hit_ratio').unit).toBe('%');

    const tsBytes = findField(findMetric(doc, 'tablespace'), 'bytes');
    expect(tsBytes.unit).toBe('MB');
    expect(tsBytes.i18n?.['zh-CN']).not.toBe('字节数');

    for (const field of findMetric(doc, 'wait').fields) { expect(field.unit).toBe('us'); expect(field.i18n?.['zh-CN']).toContain('（累计）'); }
    const slow = findMetric(doc, 'slow_query');
    expect(findField(slow, 'per_secs').i18n?.['zh-CN']).toBe('平均执行耗时');
    expect(findField(slow, 'cpu_secs').i18n?.['zh-CN']).toContain('（累计）');

    const visibleIds = visibleGroupNames(doc, 'oracle');
    for (const hidden of ['session_snapshot', 'workload_rank', 'slow_query']) expect(visibleIds).not.toContain(hidden);
  });

  it('keeps Dameng operational snapshot groups hidden from detail-page visible profile and collects VERSION in basic', () => {
    const { doc } = loadDefine('dm');
    const basic = findMetric(doc, 'basic');
    expect(findField(basic, 'VERSION')).toMatchObject({ type: 1 });
    expect(String(basic.jdbc?.sql ?? '')).toContain('V$VERSION');
    const visibleIds = visibleGroupNames(doc, 'dm');
    expect(visibleIds).toEqual(['basic', 'status', 'thread', 'database_size', 'instance_uptime']);
    expect(visibleIds).not.toContain('session_snapshot');
    expect(visibleIds).not.toContain('workload_rank');
  });

  it.each(['linux', 'ubuntu', 'centos'] as const)('fixes %s Mb/iops units, cumulative/since-boot labels, and os-release basic version', (app) => {
    const { doc } = loadDefine(app);
    const basic = findMetric(doc, 'basic') as RawMetric & { ssh?: { parseType?: string; script?: string } };
    expect(findField(basic, 'version')).toMatchObject({ type: 1 });
    expect(basic.ssh?.parseType).toBe('oneRow');
    expect(basic.ssh?.script).toContain('/etc/os-release');
    expect(basic.ssh?.script).toContain('uname -r');
    for (const f of findMetric(doc, 'memory').fields.filter((e) => e.field !== 'usage')) expect(f.unit).toBe('MB');
    for (const col of ['used', 'available'] as const) expect(findField(findMetric(doc, 'disk_free'), col).unit).toBe('MB');
    for (const col of ['receive_bytes', 'transmit_bytes'] as const) {
      const f = findField(findMetric(doc, 'interface'), col);
      expect(f.unit).toBe('MB');
      expect(f.i18n?.['zh-CN']).toContain('（累计）');
    }
    const disk = findMetric(doc, 'disk');
    expect(findField(disk, 'write_rate').unit).toBe('%');
    expect(findField(disk, 'write_rate').i18n?.['zh-CN']).toContain('I/O 等待');
    for (const [g, f] of [['disk', 'block_read'], ['disk', 'block_write'], ['cpu', 'interrupt'], ['cpu', 'context_switch']] as const) {
      expect(findField(findMetric(doc, g), f).i18n?.['zh-CN']).toContain('开机至今均值');
    }
  });

  it('fixes huawei_switch speed unit and cumulative interface counters without altering params', () => {
    const { doc } = loadDefine('huawei_switch');
    for (const secretField of ['community', 'authPassphrase', 'privPassphrase'] as const) {
      expect(doc.params.find((e) => e.field === secretField)?.type).toBe('text');
    }
    const interfaces = findMetric(doc, 'interfaces');
    expect(findField(interfaces, 'speed').unit).toBe('Mbps');
    for (const col of ['in_octets', 'in_discards', 'in_errors', 'out_octets', 'out_discards', 'out_errors'] as const) {
      expect(findField(interfaces, col).i18n?.['zh-CN']).toContain('（累计）');
    }
    expect(findField(interfaces, 'oper_status').i18n?.['zh-CN']).not.toContain('累计');
  });

  it('matches hertzbeat-list-metrics.ts unit and label expectations for all versioned templates', () => {
    for (const app of ['mysql', 'postgresql', 'dm'] as const) expect(findField(findMetric(loadDefine(app).doc, 'database_size'), 'size_bytes')).toMatchObject({ type: 0, unit: 'B' });
    const oracleTs = findMetric(loadDefine('oracle').doc, 'tablespace');
    expect(findField(oracleTs, 'bytes')).toMatchObject({ type: 0, unit: 'MB' });
    expect(findField(oracleTs, 'file_id')).toMatchObject({ type: 1, label: true });
    expect(findField(oracleTs, 'tablespace_name').type).toBe(1);

    for (const app of ['postgresql', 'oracle', 'dm'] as const) expect(findField(findMetric(loadDefine(app).doc, 'instance_uptime'), 'uptime_seconds')).toMatchObject({ type: 0, unit: 's' });
    expect(findField(findMetric(loadDefine('mysql').doc, 'status'), 'uptime')).toMatchObject({ type: 0, unit: 's' });

    for (const app of ['linux', 'ubuntu', 'centos'] as const) {
      const { doc } = loadDefine(app);
      const df = findMetric(doc, 'disk_free');
      expect(findField(df, 'usage')).toMatchObject({ type: 0, unit: '%' });
      expect(findField(df, 'mounted')).toMatchObject({ type: 1, label: true });
      const iface = findMetric(doc, 'interface');
      expect(findField(iface, 'interface_name')).toMatchObject({ type: 1, label: true });
      expect(['MB', 'Mb']).toContain(findField(iface, 'receive_bytes').unit);
      expect(['MB', 'Mb']).toContain(findField(iface, 'transmit_bytes').unit);
    }

    const hwIfaces = findMetric(loadDefine('huawei_switch').doc, 'interfaces');
    expect(findField(hwIfaces, 'oper_status').type).toBe(1);
    expect(findField(hwIfaces, 'oper_status').unit).toBeUndefined();
    expect(findField(hwIfaces, 'descr')).toMatchObject({ type: 1, label: true });
  });

  it('keeps embedded internal snapshot/summary groups in sync with deploy/hertzbeat JSON specs', () => {
    const dbApps = ['mysql', 'postgresql', 'oracle', 'dm'] as const;
    const summary = JSON.parse(readFileSync(resolve(repoRoot, 'deploy/hertzbeat/database-summary/metrics.json'), 'utf8')) as Record<(typeof dbApps)[number], Record<string, SummarySpec>>;
    for (const app of dbApps) {
      const { doc } = loadDefine(app);
      for (const [groupName, spec] of Object.entries(summary[app])) {
        const m = findMetric(doc, groupName);
        expect(m.visible).not.toBe(false);
        expect(m.priority).toBe(spec.priority);
        expect(m.priority).toBeGreaterThan(0);
        expect(m.protocol).toBe('jdbc');
        expect(m.jdbc).toMatchObject({ queryType: 'oneRow', sql: spec.sql });
        expect(m.jdbc?.password).toBe('^_^password^_^');
        expect(findField(m, spec.field)).toMatchObject({ type: 0, unit: spec.unit });
      }
    }

    for (const [app, rel] of [
      ['mysql', 'deploy/hertzbeat/mysql-8.4/operational-snapshots.json'],
      ['postgresql', 'deploy/hertzbeat/postgresql/operational-snapshots.json'],
      ['oracle', 'deploy/hertzbeat/oracle/operational-snapshots.json'],
      ['dm', 'deploy/hertzbeat/dm/operational-snapshots.json'],
    ] as const) {
      const specs = JSON.parse(readFileSync(resolve(repoRoot, rel), 'utf8')) as SnapshotSpec[];
      const { doc } = loadDefine(app);
      for (const spec of specs) {
        const m = findMetric(doc, spec.name);
        expect(m.visible).not.toBe(false);
        expect(m.priority).toBe(spec.priority);
        expect(m.priority).toBeGreaterThan(0);
        expect(m.protocol).toBe('jdbc');
        expect(m.jdbc).toMatchObject({ queryType: spec.jdbc.queryType, sql: spec.jdbc.sql });
        expect(m.jdbc?.password).toBe('^_^password^_^');
        expect(m.aliasFields).toEqual(spec.aliasFields);
        expect(m.calculates).toEqual(spec.calculates);
        expect(m.fields.map((f) => ({ field: f.field, type: f.type, label: f.label, unit: f.unit }))).toEqual(
          spec.fields.map((f) => ({ field: f.field, type: f.type, label: f.label, unit: f.unit })),
        );
      }
    }
  });

  it('keeps native-display-catalog fallback labels and units aligned with versioned define templates', () => {
    for (const app of VERSIONED_APPS) {
      const ymlGroups = new Map(loadDefine(app).doc.metrics.map((m) => [m.name, m]));
      for (const group of nativeDisplayTemplate(app).groups) {
        const ymlGroup = ymlGroups.get(group.name);
        expect(ymlGroup, `${app}.${group.name} should exist in define template`).toBeDefined();
        const ymlFields = new Map(ymlGroup!.fields.map((f) => [f.field, f]));
        for (const col of group.columns) {
          const ymlField = ymlFields.get(col.name);
          expect(ymlField, `${app}.${group.name}.${col.name} should exist in define template`).toBeDefined();
          const expectedLabel = ymlField!.i18n?.['zh-CN'] ?? ymlField!.i18n?.['en-US'];
          if (expectedLabel) expect(col.label, `${app}.${group.name}.${col.name} label`).toBe(expectedLabel);
          expect(col.unit, `${app}.${group.name}.${col.name} unit`).toBe(ymlField!.unit ?? null);
        }
      }
    }
  });

  it('keeps report-monitoring field types and units aligned with native-display-catalog and versioned templates', () => {
    const checkCatalog = (app: VersionedApp, scope: string, groupSpecs: Record<string, ReadonlyArray<{ id: string; type: string; unit?: string | null }>>) => {
      const { groups } = describeNativeDisplay(nativeDisplayTemplate(app).groups);
      for (const [groupId, columns] of Object.entries(groupSpecs)) {
        const group = groups.find((c) => c.id === groupId);
        expect(group, `${app}.${scope}.${groupId} should exist in static catalog`).toBeDefined();
        for (const spec of columns) {
          const match = group!.columns.find((f) => f.id === spec.id && f.type === spec.type && (spec.unit === undefined || spec.unit === f.unit));
          expect(match, `${app}.${scope}.${groupId}.${spec.id} (type=${spec.type}, unit=${String(spec.unit)})`).toBeDefined();
        }
      }
    };
    for (const [app, byType] of Object.entries(reportMonitoringFieldCatalog.database)) {
      for (const [reportType, groupSpecs] of Object.entries(byType ?? {})) checkCatalog(app as VersionedApp, reportType, groupSpecs ?? {});
    }
    for (const app of ['linux', 'ubuntu', 'centos'] as const) checkCatalog(app, 'server_health', reportMonitoringFieldCatalog.server);
  });
});
