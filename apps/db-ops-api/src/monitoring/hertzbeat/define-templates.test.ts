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

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../../..');
const defineDir = resolve(repoRoot, 'deploy/hertzbeat/define');

// snmp_if_mib is not bundled in Apache HertzBeat 1.9.1 / 2.0-SNAPSHOT define/ and is intentionally omitted.
const VERSIONED_APPS = [
  'mysql',
  'postgresql',
  'oracle',
  'dm',
  'linux',
  'ubuntu',
  'centos',
  'huawei_switch',
] as const;

type VersionedApp = (typeof VERSIONED_APPS)[number];

interface RawField {
  field: string;
  type: number;
  label?: boolean;
  unit?: string;
  i18n?: Record<string, string>;
}

interface RawMetric {
  name: string;
  priority: number;
  visible?: boolean;
  i18n?: Record<string, string>;
  fields: RawField[];
  aliasFields?: string[];
  calculates?: string[];
  protocol: string;
  jdbc?: Record<string, unknown>;
}

interface RawParam {
  field: string;
  type: string;
  required?: boolean;
  placeholder?: string;
}

interface RawDefine {
  category: string;
  app: string;
  name: Record<string, string>;
  params: RawParam[];
  metrics: RawMetric[];
}

interface SummarySpec {
  field: string;
  label: string;
  labelEn: string;
  unit: string;
  priority: number;
  sql: string;
}

interface SnapshotSpec {
  name: string;
  priority: number;
  i18n: Record<string, string>;
  fields: RawField[];
  aliasFields: string[];
  calculates: string[];
  protocol: string;
  jdbc: { queryType: string; sql: string };
}

function loadDefine(app: VersionedApp): { raw: string; doc: RawDefine } {
  const raw = readFileSync(resolve(defineDir, `app-${app}.yml`), 'utf8');
  const doc = parseYaml(raw) as RawDefine;
  return { raw, doc };
}

function findMetric(doc: RawDefine, name: string): RawMetric {
  const metric = doc.metrics.find((entry) => entry.name === name);
  expect(metric, `${doc.app} missing metric group ${name}`).toBeDefined();
  return metric!;
}

function findField(metric: RawMetric, fieldName: string): RawField {
  const field = metric.fields.find((entry) => entry.field === fieldName);
  expect(field, `${metric.name} missing field ${fieldName}`).toBeDefined();
  return field!;
}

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
    expect(doc.params.some((param) => param.field === 'host')).toBe(true);

    // Every template must retain exactly one availability metric at priority 0 with the expected protocol.
    const expectedAvail = app === 'huawei_switch' ? 'system' : 'basic';
    const expectedProtocol = app === 'huawei_switch'
      ? 'snmp'
      : app === 'linux' || app === 'ubuntu' || app === 'centos'
        ? 'ssh'
        : 'jdbc';
    const priorityZero = doc.metrics.filter((metric) => metric.priority === 0);
    expect(priorityZero.map((metric) => metric.name)).toEqual([expectedAvail]);
    expect(priorityZero[0].protocol).toBe(expectedProtocol);

    // All priorities must fit HertzBeat's signed byte scheduling range [0, 127].
    const groupNames = new Set<string>();
    const groupDisplayIds = new Set<string>();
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

    // Compatible with PR #1199 parseAppDefineGroups.
    const parsed = parseAppDefineGroups(doc, app);
    expect(parsed).not.toBeNull();
    expect(parsed!.length).toBe(doc.metrics.length);

    // Every core metric-catalog entry for this app must still exist with matching group/field/unit/label.
    for (const desc of describeHertzBeatMetrics(app, true)) {
      const def = findHertzBeatMetric(app, desc.id)!;
      const metric = findMetric(doc, def.group);
      const field = findField(metric, def.field);
      if (def.valueType === 'number') {
        expect(field.type).toBe(0);
      }
      if (def.numericType === 'percent' || def.numericType === 'duration') {
        expect(field.unit).toBe(def.unit);
      }
      if (def.dimension) {
        expect(findField(metric, def.dimension.id).label).toBe(true);
      }
    }
  });

  it('fixes MySQL inverted qps formula, labels, and noisy group visibility', () => {
    const { raw, doc } = loadDefine('mysql');
    expect(raw).not.toMatch(/uptime\s*\/\s*questions/);

    for (const groupName of ['performance', 'status'] as const) {
      const group = findMetric(doc, groupName);
      const qpsCalc = group.calculates?.find((entry) => entry.startsWith('qps='));
      expect(qpsCalc).toBe(`qps=${EXPECTED_QPS_EXPR}`);
      const qpsField = findField(group, 'qps');
      expect(qpsField.i18n?.['zh-CN']).toContain('开机至今均值');
      expect(qpsField.i18n?.['en-US']).not.toBe('Com Insert');
    }

    expect(findField(findMetric(doc, 'innodb'), 'innodb_buffer_hit_rate').i18n?.['zh-CN']).toContain('命中率');
    expect(findField(findMetric(doc, 'performance'), 'questions').i18n?.['zh-CN']).toContain('（累计）');
    expect(findField(findMetric(doc, 'status'), 'com_select').i18n?.['zh-CN']).toContain('（累计）');
    expect(findField(findMetric(doc, 'status'), 'threads_created').i18n?.['zh-CN']).toContain('（累计）');
    // Instantaneous gauges must not be mislabeled as cumulative.
    expect(findField(findMetric(doc, 'status'), 'threads_connected').i18n?.['zh-CN']).not.toContain('累计');
    expect(findField(findMetric(doc, 'status'), 'threads_running').i18n?.['zh-CN']).not.toContain('累计');

    expect(findMetric(doc, 'cache').visible).toBe(false);
    expect(findMetric(doc, 'handler').visible).toBe(false);

    const parsed = parseAppDefineGroups(doc, 'mysql')!;
    const visibleIds = parsed
      .filter((group) => group.visible && !HIDDEN_DISPLAY_GROUP_IDS.has(displayId(group.name)))
      .map((group) => group.name);
    expect(visibleIds.slice(0, 4)).toEqual(['basic', 'status', 'performance', 'innodb']);
    expect(visibleIds).not.toContain('cache');
    expect(visibleIds).not.toContain('handler');
    expect(visibleIds).not.toContain('session_snapshot');
    expect(visibleIds).not.toContain('workload_rank');
    expect(visibleIds).not.toContain('slow_sql');
    expect(visibleIds).not.toContain('account_expiry');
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
    expect(findField(state, 'conflicts').i18n?.['zh-CN']).toContain('（累计）');
    expect(findField(state, 'deadlocks').i18n?.['zh-CN']).toContain('（累计）');
    expect(findField(state, 'stats_reset').i18n?.['zh-CN']).not.toContain('累计');

    expect(findField(findMetric(doc, 'activity'), 'running').unit).toBeUndefined();
    expect(findField(findMetric(doc, 'transaction'), 'commits').i18n?.['zh-CN']).toContain('（累计）');
    expect(findField(findMetric(doc, 'transaction'), 'rollbacks').i18n?.['zh-CN']).toContain('（累计）');
    expect(findField(findMetric(doc, 'tuple'), 'fetched').i18n?.['zh-CN']).toContain('（累计）');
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

    const tablespace = findMetric(doc, 'tablespace');
    expect(findField(tablespace, 'bytes').unit).toBe('MB');
    expect(findField(tablespace, 'bytes').i18n?.['zh-CN']).not.toBe('字节数');

    const wait = findMetric(doc, 'wait');
    for (const field of wait.fields) {
      expect(field.unit).toBe('us');
      expect(field.i18n?.['zh-CN']).toContain('（累计）');
    }

    const slow = findMetric(doc, 'slow_query');
    expect(findField(slow, 'per_secs').i18n?.['zh-CN']).toBe('平均执行耗时');
    expect(findField(slow, 'cpu_secs').i18n?.['zh-CN']).toContain('（累计）');

    const parsed = parseAppDefineGroups(doc, 'oracle')!;
    const visibleIds = parsed
      .filter((group) => group.visible && !HIDDEN_DISPLAY_GROUP_IDS.has(displayId(group.name)))
      .map((group) => group.name);
    expect(visibleIds).not.toContain('session_snapshot');
    expect(visibleIds).not.toContain('workload_rank');
    expect(visibleIds).not.toContain('slow_query');
  });

  it('keeps Dameng operational snapshot groups hidden from detail-page visible profile and collects VERSION in basic', () => {
    const { doc } = loadDefine('dm');
    const basic = findMetric(doc, 'basic');
    expect(findField(basic, 'VERSION')).toMatchObject({ type: 1 });
    expect(String(basic.jdbc?.sql ?? '')).toContain('V$VERSION');
    const parsed = parseAppDefineGroups(doc, 'dm')!;
    const visibleIds = parsed
      .filter((group) => group.visible && !HIDDEN_DISPLAY_GROUP_IDS.has(displayId(group.name)))
      .map((group) => group.name);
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
    for (const field of findMetric(doc, 'memory').fields.filter((entry) => entry.field !== 'usage')) {
      expect(field.unit).toBe('MB');
    }
    expect(findField(findMetric(doc, 'disk_free'), 'used').unit).toBe('MB');
    expect(findField(findMetric(doc, 'disk_free'), 'available').unit).toBe('MB');

    const iface = findMetric(doc, 'interface');
    for (const col of ['receive_bytes', 'transmit_bytes'] as const) {
      const field = findField(iface, col);
      expect(field.unit).toBe('MB');
      expect(field.i18n?.['zh-CN']).toContain('（累计）');
    }

    const disk = findMetric(doc, 'disk');
    expect(findField(disk, 'write_rate').unit).toBe('%');
    expect(findField(disk, 'write_rate').i18n?.['zh-CN']).toContain('I/O 等待');
    expect(findField(disk, 'block_read').i18n?.['zh-CN']).toContain('开机至今均值');
    expect(findField(disk, 'block_write').i18n?.['zh-CN']).toContain('开机至今均值');

    const cpu = findMetric(doc, 'cpu');
    expect(findField(cpu, 'interrupt').i18n?.['zh-CN']).toContain('开机至今均值');
    expect(findField(cpu, 'context_switch').i18n?.['zh-CN']).toContain('开机至今均值');
  });

  it('fixes huawei_switch speed unit and cumulative interface counters without altering params', () => {
    const { doc } = loadDefine('huawei_switch');
    // Keep #1192 item 6 type=1 plaintext SNMP secret params strictly intact.
    for (const secretField of ['community', 'authPassphrase', 'privPassphrase'] as const) {
      const param = doc.params.find((entry) => entry.field === secretField);
      expect(param?.type).toBe('text');
    }

    const interfaces = findMetric(doc, 'interfaces');
    expect(findField(interfaces, 'speed').unit).toBe('Mbps');
    for (const col of ['in_octets', 'in_discards', 'in_errors', 'out_octets', 'out_discards', 'out_errors'] as const) {
      expect(findField(interfaces, col).i18n?.['zh-CN']).toContain('（累计）');
    }
    expect(findField(interfaces, 'oper_status').i18n?.['zh-CN']).not.toContain('累计');
  });

  it('matches hertzbeat-list-metrics.ts unit and label expectations for all versioned templates', () => {
    for (const app of ['mysql', 'postgresql', 'dm'] as const) {
      const { doc } = loadDefine(app);
      const size = findField(findMetric(doc, 'database_size'), 'size_bytes');
      expect(size.type).toBe(0);
      expect(size.unit).toBe('B');
    }
    const oracleTs = findMetric(loadDefine('oracle').doc, 'tablespace');
    expect(findField(oracleTs, 'bytes')).toMatchObject({ type: 0, unit: 'MB' });
    expect(findField(oracleTs, 'file_id')).toMatchObject({ type: 1, label: true });
    expect(findField(oracleTs, 'tablespace_name').type).toBe(1);

    for (const app of ['postgresql', 'oracle', 'dm'] as const) {
      expect(findField(findMetric(loadDefine(app).doc, 'instance_uptime'), 'uptime_seconds')).toMatchObject({ type: 0, unit: 's' });
    }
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
    const summary = JSON.parse(
      readFileSync(resolve(repoRoot, 'deploy/hertzbeat/database-summary/metrics.json'), 'utf8'),
    ) as Record<'mysql' | 'postgresql' | 'oracle' | 'dm', Record<string, SummarySpec>>;

    for (const app of ['mysql', 'postgresql', 'oracle', 'dm'] as const) {
      const { doc } = loadDefine(app);
      for (const [groupName, spec] of Object.entries(summary[app])) {
        const metric = findMetric(doc, groupName);
        expect(metric.visible).not.toBe(false);
        expect(metric.priority).toBe(spec.priority);
        expect(metric.priority).toBeGreaterThan(0);
        expect(metric.protocol).toBe('jdbc');
        expect(metric.jdbc?.queryType).toBe('oneRow');
        expect(metric.jdbc?.sql).toBe(spec.sql);
        expect(metric.jdbc?.password).toBe('^_^password^_^');
        const field = findField(metric, spec.field);
        expect(field.type).toBe(0);
        expect(field.unit).toBe(spec.unit);
      }
    }

    const snapshotFiles: Array<{ app: 'mysql' | 'postgresql' | 'oracle' | 'dm'; rel: string }> = [
      { app: 'mysql', rel: 'deploy/hertzbeat/mysql-8.4/operational-snapshots.json' },
      { app: 'postgresql', rel: 'deploy/hertzbeat/postgresql/operational-snapshots.json' },
      { app: 'oracle', rel: 'deploy/hertzbeat/oracle/operational-snapshots.json' },
      { app: 'dm', rel: 'deploy/hertzbeat/dm/operational-snapshots.json' },
    ];
    for (const { app, rel } of snapshotFiles) {
      const specs = JSON.parse(readFileSync(resolve(repoRoot, rel), 'utf8')) as SnapshotSpec[];
      const { doc } = loadDefine(app);
      for (const spec of specs) {
        const metric = findMetric(doc, spec.name);
        expect(metric.visible).not.toBe(false);
        expect(metric.priority).toBe(spec.priority);
        expect(metric.priority).toBeGreaterThan(0);
        expect(metric.protocol).toBe('jdbc');
        expect(metric.jdbc?.queryType).toBe(spec.jdbc.queryType);
        expect(metric.jdbc?.sql).toBe(spec.jdbc.sql);
        expect(metric.jdbc?.password).toBe('^_^password^_^');
        expect(metric.aliasFields).toEqual(spec.aliasFields);
        expect(metric.calculates).toEqual(spec.calculates);
        expect(metric.fields.map((f) => ({ field: f.field, type: f.type, label: f.label, unit: f.unit }))).toEqual(
          spec.fields.map((f) => ({ field: f.field, type: f.type, label: f.label, unit: f.unit })),
        );
      }
    }
  });

  it('keeps native-display-catalog fallback labels and units aligned with versioned define templates', () => {
    for (const app of VERSIONED_APPS) {
      const { doc } = loadDefine(app);
      const ymlGroups = new Map(doc.metrics.map((metric) => [metric.name, metric]));
      for (const group of nativeDisplayTemplate(app).groups) {
        const ymlGroup = ymlGroups.get(group.name);
        expect(ymlGroup, `${app}.${group.name} should exist in define template`).toBeDefined();
        const ymlFields = new Map(ymlGroup!.fields.map((field) => [field.field, field]));
        for (const column of group.columns) {
          const ymlField = ymlFields.get(column.name);
          expect(ymlField, `${app}.${group.name}.${column.name} should exist in define template`).toBeDefined();
          const expectedLabel = ymlField!.i18n?.['zh-CN'] ?? ymlField!.i18n?.['en-US'];
          if (expectedLabel) {
            expect(column.label, `${app}.${group.name}.${column.name} label`).toBe(expectedLabel);
          }
          expect(column.unit, `${app}.${group.name}.${column.name} unit`).toBe(ymlField!.unit ?? null);
        }
      }
    }
  });

  it('keeps report-monitoring field types and units aligned with native-display-catalog and versioned templates', () => {
    for (const [app, byType] of Object.entries(reportMonitoringFieldCatalog.database)) {
      const { groups } = describeNativeDisplay(nativeDisplayTemplate(app as VersionedApp).groups);
      for (const [reportType, groupSpecs] of Object.entries(byType ?? {})) {
        for (const [groupId, columns] of Object.entries(groupSpecs ?? {})) {
          const group = groups.find((candidate) => candidate.id === groupId);
          expect(group, `${app}.${reportType}.${groupId} should exist in static catalog`).toBeDefined();
          for (const spec of columns) {
            const match = group!.columns.find(
              (field) => field.id === spec.id && field.type === spec.type
                && (spec.unit === undefined || spec.unit === field.unit),
            );
            expect(match, `${app}.${reportType}.${groupId}.${spec.id} (type=${spec.type}, unit=${String(spec.unit)})`).toBeDefined();
          }
        }
      }
    }

    for (const app of ['linux', 'ubuntu', 'centos'] as const) {
      const { groups } = describeNativeDisplay(nativeDisplayTemplate(app).groups);
      for (const [groupId, columns] of Object.entries(reportMonitoringFieldCatalog.server)) {
        const group = groups.find((candidate) => candidate.id === groupId);
        expect(group, `${app}.server_health.${groupId} should exist in static catalog`).toBeDefined();
        for (const spec of columns) {
          const match = group!.columns.find(
            (field) => field.id === spec.id && field.type === spec.type
              && (spec.unit === undefined || spec.unit === field.unit),
          );
          expect(match, `${app}.server_health.${groupId}.${spec.id} (type=${spec.type}, unit=${String(spec.unit)})`).toBeDefined();
        }
      }
    }
  });
});
