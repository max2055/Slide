import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HertzBeatBinding } from './bindings.js';
import { createNativeHertzBeatReader, InvalidHertzBeatRead } from './native-reader.js';
import { platformAlertExpression } from './platform-alerts.js';
import { verifyHertzBeatMonitor } from './monitor-snapshot.js';

const sourceId = 'source-test';
const monitor: HertzBeatBinding = {
  sourceId, monitorId: 19, app: 'postgresql', resourceKind: 'instance', resourceId: 7,
  resourceHost: 'target.test', resourcePort: 5432,
  monitorHost: 'target.test', monitorPort: 5432, monitorInstance: 'target.test:5432',
  verifiedFromMs: 1000, historyFromMs: 1000, monitorRevision: '2026-12-08T12:00:00',
};
const call = (operation: string, args: object) => ({ sourceId, operation, args });
const envelope = (data: unknown) => Response.json({ code: 0, data });
function fixture(response: (url: URL) => Response, now = () => 110_000, binding = monitor) {
  const request = vi.fn(async (input: string | URL | Request) => response(new URL(String(input))));
  const capability = randomBytes(24).toString('hex');
  const read = createNativeHertzBeatReader({
    sourceId, request, origin: 'https://monitoring.test', token: () => capability,
    bindings: [binding], duckdb: true, allowMappedAlerts: true, now,
  });
  return { read, request };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('restricted HertzBeat ingress', () => {
  it('rejects arbitrary operations, cross-source requests, and monitors outside deployment bindings before upstream I/O', async () => {
    const { read, request } = fixture(() => envelope(null));
    await expect(read(call('/api/monitors/export/all', {}))).rejects.toBeInstanceOf(InvalidHertzBeatRead);
    await expect(read(call('monitor', { monitorId: 20 }))).rejects.toBeInstanceOf(InvalidHertzBeatRead);
    await expect(read(call('latestGroup', { monitorId: 19, group: '../users' }))).rejects.toBeInstanceOf(InvalidHertzBeatRead);
    await expect(read(call('historyColumn', { monitorId: 19, metricId: 'native.slow-sql.sql-text/..', range: '1w' })))
      .rejects.toBeInstanceOf(InvalidHertzBeatRead);
    await expect(read(call('alerts', { page: 0, pageSize: 20, search: 'extra' }))).rejects.toBeInstanceOf(InvalidHertzBeatRead);
    await expect(read({ ...call('monitor', { monitorId: 19 }), sourceId: 'different' })).rejects.toBeInstanceOf(InvalidHertzBeatRead);
    expect(request).not.toHaveBeenCalled();
  });

  const day = 24 * 60 * 60_000;
  const current = Date.UTC(2026, 11, 8, 12);
  const activation = current - 10 * day;
  const jobAt = (time: number) => (time - 1622476800000) * 4096;
  const field = (name: string, type = 0, label = false, unit: string | null = null) => ({ field: name, type, label, unit });
  const group = (name: string, fields: ReturnType<typeof field>[], config = {}, visible = true) => ({
    name, protocol: 'jdbc', visible, fields,
    jdbc: { host: '^_^host^_^', port: '^_^port^_^', platform: 'postgresql', queryType: 'columns', ...config },
  });
  const definition = (...metrics: ReturnType<typeof group>[]) => ({ app: monitor.app, params: [], metrics });
  function param(name: string): string { return '^_^' + name + '^_^'; }
  const existingGroup = {
    ...group('connection', [field('active')], {
      database: param('database'), password: param('password'), username: param('username'),
      timeout: param('timeout'), url: param('url'), queryType: 'oneRow', reuseConnection: 'true',
      sql: 'select count(1) as active from pg_stat_activity;',
      sshTunnel: {
        enable: param('enableSshTunnel'), host: param('sshHost'), port: param('sshPort'),
        username: param('sshUsername'), password: param('sshPassword'), privateKey: param('sshPrivateKey'),
        privateKeyPassphrase: param('sshPrivateKeyPassphrase'), shareConnection: param('sshShareConnection'),
        timeout: param('sshTimeout'),
      },
    }),
    hasSubTask: false,
  };
  const newRevision = { jobId: jobAt(activation), gmtUpdate: '2026-12-08T12:01:00' };
  const detail = (names: string[], overrides = {}) => ({
    monitor: {
      id: monitor.monitorId, app: monitor.app, instance: monitor.monitorInstance, jobId: jobAt(activation),
      gmtUpdate: monitor.monitorRevision, status: 1, intervals: 60, name: 'fixture monitor', ...overrides,
    },
    params: [{ field: 'host', paramValue: monitor.monitorHost }, { field: 'port', paramValue: String(monitor.monitorPort) }],
    metrics: names.map(name => ({ name, favorited: false })),
  });
  const sample = (metricGroup: ReturnType<typeof group>, values: string[], time = current - 5000) => ({
    id: monitor.monitorId, app: monitor.app, metrics: metricGroup.name, time,
    fields: metricGroup.fields.map(({ field: name, ...metadata }) => ({ name, ...metadata })),
    valueRows: [{ labels: { private_dimension: 'fixture-private-value' }, values: values.map(origin => ({ origin })) }],
  });

  it('projects only bounded monitor summary metadata after the native identity checks', async () => {
    const opaqueCredential = randomBytes(20).toString('hex');
    const basicCredential = Buffer.from('fixture:' + randomBytes(5).toString('hex')).toString('base64');
    const fixtureCredential = 'hidden-' + randomBytes(8).toString('hex');
    const credentialUrl = new URL('https://example.test/status');
    credentialUrl.username = 'ops';
    credentialUrl.password = fixtureCredential;
    const raw = detail(['connection'], {
      labels: {
        environment: 'pilot', ' environment ': 'hidden-duplicate', '团队': '基础设施', 'app.kubernetes.io/name': 'postgres', empty: '',
        'x-api-key': fixtureCredential, sshPassphrase: fixtureCredential,
        'snmp.community': fixtureCredential, 'x%2Dapi%2Dkey': fixtureCredential,
        uri: 'service uses ' + credentialUrl.href,
        bearer: 'hidden-name', other: 'subscriptionKey%3Dhidden-inline-credential',
        dbPwd: 'hidden-camel-case', inlinePwd: 'dbPwd=hidden-inline-password', basic: 'Basic ' + basicCredential,
        数据库密码: 'hidden-cn-password', SSH私钥: 'hidden-cn-key', 临时令牌: 'hidden-cn-token', 巡检口令: 'hidden-cn-pass',
        note1: '数据库密码：hidden-cn-colon', note2: '巡检口令＝hidden-cn-equals',
        note3: '数据库密钥:hidden-cn-ascii-colon', note4: '访问令牌=hidden-cn-ascii-equals',
        opaque: opaqueCredential, tooLong: 'x'.repeat(257), nested: { value: 'hidden-object-value' },
      },
      scheduleType: 'cron',
      cronExpression: '  0  15 9 ? Jan-Jun MON#2  ',
      annotations: {
        summary: '数据库定时巡检', '告警说明': '采集节点 A',
        'dbPassword': fixtureCredential, request: 'x-api-key=' + fixtureCredential,
        opaque: opaqueCredential, basic: 'Basic ' + basicCredential,
        nested: { value: 'hidden-object-value' },
      },
      description: '数据库连接巡检\r\n数据库密码按月轮换。采集节点 A',
      gmtCreate: '2024-02-29T23:45:06.123456789+08:00',
      gmtUpdate: '2026-12-08T12:01:00.000000001',
      privateMetadata: 'hidden-raw-monitor-data',
    });
    raw.params.push({ field: 'password', paramValue: 'hidden-native-param' });
    const { read } = fixture(url => envelope(url.pathname === '/api/monitor/19' ? raw : definition(existingGroup)), () => current);

    const result = await read(call('displayCatalog', { monitorId: 19 }));
    expect(result).toMatchObject({
      summary: {
        id: 19, instance: monitor.monitorInstance, intervalSeconds: null, cronExpression: '0 15 9 ? Jan-Jun MON#2',
        labels: [
          { name: 'environment', value: 'pilot' }, { name: '团队', value: '基础设施' },
          { name: 'app.kubernetes.io/name', value: 'postgres' }, { name: 'empty', value: '' },
        ],
        annotations: [{ name: 'summary', value: '数据库定时巡检' }, { name: '告警说明', value: '采集节点 A' }],
        description: '数据库连接巡检\n数据库密码按月轮换。采集节点 A',
        createdAt: '2024-02-29 23:45:06', updatedAt: '2026-12-08 12:01:00',
      },
    });
    expect(JSON.stringify(result)).not.toContain('hidden-');
    expect(JSON.stringify(result)).not.toContain(opaqueCredential);
    expect(JSON.stringify(result)).not.toContain(basicCredential);
  });

  it('omits Chinese credential assignments inside annotations while preserving ordinary prose', async () => {
    const fixtureCredential = 'fixture-' + randomBytes(8).toString('hex');
    const raw = detail(['connection'], {
      annotations: {
        summary: '设备密码值：' + fixtureCredential,
        encoded: encodeURIComponent('设备密码值：') + fixtureCredential,
        encodedBytes: encodeURIComponent('设备密码值：') + '%FF' + fixtureCredential,
        设备密码值: fixtureCredential,
        认证信息: fixtureCredential,
        操作说明: '设备密码按月轮换',
      },
    });
    const { read } = fixture(url => envelope(url.pathname === '/api/monitor/19' ? raw : definition(existingGroup)), () => current);
    const result = await read(call('displayCatalog', { monitorId: 19 }));

    expect(result).toMatchObject({ summary: { annotations: [{ name: '操作说明', value: '设备密码按月轮换' }] } });
    expect(JSON.stringify(result)).not.toContain(fixtureCredential);
  });

  it.each(['0/100 * * * * ?', '0/2147483647 * * * * ?'])('preserves a positive Spring cron stride in %s', async cronExpression => {
    const raw = detail(['connection'], { scheduleType: 'cron', cronExpression });
    const { read } = fixture(url => envelope(url.pathname === '/api/monitor/19' ? raw : definition(existingGroup)), () => current);
    await expect(read(call('displayCatalog', { monitorId: 19 })))
      .resolves.toMatchObject({ summary: { intervalSeconds: null, cronExpression } });
  });

  it.each([
    ['cron', '0 0 12 ? * hidden-pseudo-weekday', null],
    ['cron', '0 0 12 * * ?\n', null],
    ['cron', '0 0 12 * * ? 2027', null],
    ['cron', '0/0 * * * * ?', null],
    ['cron', '0/2147483648 * * * * ?', null],
    ['cron', '0 '.repeat(50) + '* * * ?', null],
    ['interval', '@hourly', 60],
  ])('omits invalid or inapplicable cron metadata for %s scheduling (%j)', async (scheduleType, cronExpression, intervalSeconds) => {
    const raw = detail(['connection'], { scheduleType, cronExpression, annotations: { appToken: 'hidden-annotation-value' } });
    const { read } = fixture(url => envelope(url.pathname === '/api/monitor/19' ? raw : definition(existingGroup)), () => current);
    const { summary } = await read(call('displayCatalog', { monitorId: 19 })) as { summary: Record<string, unknown> };
    expect(summary).toMatchObject({ intervalSeconds });
    expect(summary).not.toHaveProperty('cronExpression');
    expect(summary).not.toHaveProperty('annotations');
  });

  it('omits malformed times and credential-like descriptions or bound instance aliases without losing the catalog', async () => {
    const binding = { ...monitor, monitorInstance: 'token:12345' };
    const raw = detail(['connection'], {
      instance: binding.monitorInstance, description: '采集节点 A\n数据库密码：hidden-cn-description',
      gmtCreate: '2023-02-29T01:00:00',
      labels: Object.fromEntries(Array.from({ length: 36 }, (_, index) => [`label-${index}`, 'pilot'])),
    });
    const { read } = fixture(url => envelope(url.pathname === '/api/monitor/19' ? raw : definition(existingGroup)),
      () => current, binding);
    const result = await read(call('displayCatalog', { monitorId: 19 })) as { summary: { labels: unknown[] } };
    expect(result).toMatchObject({
      summary: { instance: null, description: null, createdAt: null, updatedAt: '2026-12-08 12:00:00' },
      data: [{ name: 'connection' }],
    });
    expect(result.summary.labels).toHaveLength(32);
    expect(JSON.stringify(result)).not.toMatch(/hidden-cn-description|token:12345/u);
  });

  it('retains verification of monitor identity even when an upstream label could override it', async () => {
    const raw = detail(['connection'], { labels: { __monitor_id__: '20', environment: 'pilot' } });
    const { read, request } = fixture(() => envelope(raw), () => current);
    await expect(read(call('displayCatalog', { monitorId: 19 }))).rejects.toThrow('HERTZBEAT_MONITOR_LABELS_UNSAFE');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('discovers a new group and added field from the exact monitor while suppressing unseen and sensitive fields', async () => {
    const added = group('connection', [field('active'), field('pending_reads', 0, false, 'ms'),
      field('unreviewed_text', 1), field('private_dimension', 0, true), field('clientAccessKey')]);
    const custom = group('batch_counters', [field('jobs_done')]);
    const hidden = group('hidden_counter', [field('hidden_count')], {}, false);
    const notBound = group('not_bound', [field('elsewhere')]);
    const redirected = group('other_target', [field('redirected_count')], { host: 'unbound.test' });
    let template = definition(existingGroup);
    let monitorDetail = detail(['connection']);
    let latest = sample(existingGroup, ['3']);
    const { read, request } = fixture(url => {
      if (url.pathname === '/api/monitor/19') return envelope(monitorDetail);
      if (url.pathname === '/api/apps/postgresql/define') return envelope(template);
      if (url.pathname === '/api/monitor/19/metrics/connection') return envelope(latest);
      throw new Error('Unexpected upstream read');
    }, () => current);

    const initial = await read(call('displayCatalog', { monitorId: 19 })) as { catalogRevision: string };
    expect(initial).toMatchObject({
      summary: { id: 19, name: 'fixture monitor', intervalSeconds: 60, status: 'up' },
      data: [{ name: 'connection', columns: [{ name: 'active' }] }],
    });
    template = definition(added, custom, hidden, notBound, redirected);
    monitorDetail = detail(['connection', custom.name, hidden.name, redirected.name], {
      jobId: jobAt(current - 60_000), gmtUpdate: '2026-12-08T12:01:00', name: 'fixture ' + monitor.monitorInstance,
    });
    const next = await read(call('displayCatalog', { monitorId: 19 })) as { catalogRevision: string };
    expect(next.catalogRevision).not.toBe(initial.catalogRevision);
    expect(next).toMatchObject({ summary: { name: null } });
    expect(next).toMatchObject({ data: [
      { name: 'connection', columns: [{ name: 'active' }, { name: 'pending_reads', unit: 'ms' }] },
      { name: 'batch_counters', columns: [{ name: 'jobs_done' }] },
    ] });
    expect(JSON.stringify(next)).not.toMatch(/fixture-private|clientAccessKey|unreviewed_text|private_dimension/iu);
    expect(() => verifyHertzBeatMonitor(monitor, monitorDetail)).toThrow('HERTZBEAT_UPSTREAM_UNAVAILABLE');

    await expect(read(call('latestGroup', { monitorId: 19, group: 'connection', catalogRevision: initial.catalogRevision })))
      .resolves.toEqual({ catalogChanged: true });
    await expect(read(call('latestGroup', { monitorId: 19, group: 'connection', catalogRevision: next.catalogRevision })))
      .resolves.toMatchObject({ data: { sample: null } });
    latest = sample(added, ['3', '8', 'fixture-private-value', '3', '123456']);
    const observed = await read(call('latestGroup', { monitorId: 19, group: 'connection', catalogRevision: next.catalogRevision }));
    expect(observed).toMatchObject({ data: { sample: { rows: [{ dimension: null, values: [3, 8] }] } } });
    expect(JSON.stringify(observed)).not.toMatch(/fixture-private|123456/iu);
    await expect(read(call('latestGroup', {
      monitorId: 19, group: 'connection', catalogRevision: next.catalogRevision, approvedOnly: true,
    }))).resolves.toMatchObject({ data: null });

    expect(request.mock.calls.filter(([url]) => String(url).endsWith('/define'))).toHaveLength(2);
  });

  it('discards a pending sample when the verified monitor changes during the read', async () => {
    let monitorDetail = detail(['connection']);
    const { read } = fixture(url => {
      if (url.pathname === '/api/monitor/19') return envelope(monitorDetail);
      if (url.pathname === '/api/apps/postgresql/define') return envelope(definition(existingGroup));
      monitorDetail = detail(['connection'], { jobId: jobAt(current - 1_000), gmtUpdate: '2026-12-08T12:01:00' });
      return envelope(sample(existingGroup, ['8']));
    }, () => current);
    await expect(read(call('latestGroup', { monitorId: 19, group: 'connection' })))
      .resolves.toEqual({ catalogChanged: true });
  });

  it('does not accept a new definition when a published template fails to replace the monitor job', async () => {
    let template = definition(existingGroup);
    let monitorDetail = detail(['connection']);
    const { read, request } = fixture(url => {
      if (url.pathname === '/api/monitor/19') return envelope(monitorDetail);
      if (url.pathname === '/api/apps/postgresql/define') return envelope(template);
      throw new Error('Unexpected warehouse read');
    }, () => current);
    const initial = await read(call('displayCatalog', { monitorId: 19 })) as { catalogRevision: string };
    template = definition(group('connection', [field('active')], { sql: 'select 99 as active;' }));
    await expect(read(call('displayCatalog', { monitorId: 19 }))).resolves.toEqual({ catalogChanged: true });
    await expect(read(call('latestGroup', { monitorId: 19, group: 'connection', catalogRevision: initial.catalogRevision })))
      .resolves.toEqual({ catalogChanged: true });

    template = definition(group('connection', [field('active'), field('pending_reads')]));
    monitorDetail = detail(['connection'], { ...newRevision, jobId: jobAt(current - 1_000) });
    await expect(read(call('displayCatalog', { monitorId: 19 })))
      .resolves.toMatchObject({ data: [{ name: 'connection', columns: [{ name: 'active' }, { name: 'pending_reads' }] }] });
    expect(request.mock.calls.every(([url]) => !String(url).includes('/metrics/'))).toBe(true);
  });

  it('omits unapproved groups on an unchanged bound job and an original schema with changed collector semantics', async () => {
    const custom = group('new_counter', [field('rows_done')]);
    const edited = group('connection', [field('active')], { sql: 'select 99 as active;' });
    const unchanged = fixture(url => url.pathname.endsWith('/define') ? envelope(definition(existingGroup, custom))
      : envelope(detail(['connection', 'new_counter'])), () => current);
    await expect(unchanged.read(call('displayCatalog', { monitorId: 19 })))
      .resolves.toMatchObject({ data: [{ name: 'connection', columns: [{ name: 'active' }] }] });

    const advanced = fixture(url => url.pathname.endsWith('/define') ? envelope(definition(edited, custom))
      : envelope(detail(['connection', 'new_counter'], newRevision)), () => current);
    await expect(advanced.read(call('displayCatalog', { monitorId: 19 })))
      .resolves.toMatchObject({ data: [{ name: 'new_counter', columns: [{ name: 'rows_done' }] }] });
  });

  it('requires a JDBC group to use the verified database when the binding names one', async () => {
    const scopedBinding = { ...monitor, database: 'fixture' };
    const omitted = group('default_database', [field('count')]);
    const matched = group('bound_database', [field('count')], { database: param('database') });
    const different = group('other_database', [field('count')], { database: 'unbound_database' });
    const monitorDetail = detail([omitted.name, matched.name, different.name], newRevision);
    monitorDetail.params.push({ field: 'database', paramValue: scopedBinding.database });
    const { read } = fixture(url => url.pathname.endsWith('/define') ? envelope(definition(omitted, matched, different))
      : envelope(monitorDetail), () => current, scopedBinding);
    await expect(read(call('displayCatalog', { monitorId: 19 })))
      .resolves.toMatchObject({ data: [{ name: 'bound_database', columns: [{ name: 'count' }] }] });
  });

  it('rejects changed monitor targets before inspecting a catalog, including after a template reschedule', async () => {
    const monitorDetail = detail(['connection'], { gmtUpdate: '2026-12-08T12:01:00' });
    monitorDetail.params[0].paramValue = 'unbound.test';
    const { read, request } = fixture(() => envelope(monitorDetail), () => current);
    await expect(read(call('displayCatalog', { monitorId: 19 }))).rejects.toThrow('HERTZBEAT_UPSTREAM_UNAVAILABLE');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('rejects non-catalog historical fields before any warehouse query', async () => {
    const risky = group('connection', [field('client_token')]);
    const { read } = fixture(url => {
      if (url.pathname === '/api/monitor/19') return envelope(detail(['connection']));
      if (url.pathname === '/api/apps/postgresql/define') return envelope(definition(risky));
      throw new Error('Unexpected warehouse read');
    }, () => current);
    await expect(read(call('historyColumn', { monitorId: 19, metricId: 'native.connection.client-token', range: '1w' })))
      .resolves.toMatchObject({ data: null });
  });

  it('queries calendar periods with uppercase units and keeps aggregates entirely within the current collection revision', async () => {
    const older = current - 2 * day;
    const nearCutover = activation + 30_000;
    const { read, request } = fixture(url => {
      if (url.pathname === '/api/monitor/19') return envelope(detail(['connection'], newRevision));
      if (url.pathname === '/api/apps/postgresql/define') return envelope(definition(existingGroup));
      if (url.pathname === '/api/monitor/19/metrics/connection') return envelope(sample(existingGroup, ['3']));
      if (url.pathname === '/api/monitors/postgresql') {
        return envelope([{ id: 19, app: monitor.app, instance: monitor.monitorInstance }]);
      }
      return envelope({
        instance: monitor.monitorInstance, metrics: 'connection', field: { name: 'active', type: 0 },
        values: { '': [
          { time: activation - 1000, mean: '2.5', min: '2', max: '3' },
          { time: nearCutover, mean: '2.5', min: '2', max: '3' },
          { time: older, mean: '2.5', min: '2', max: '3' },
        ] },
      });
    }, () => current);
    for (const [range, history, interval] of [
      ['1d', '1D', 'false'], ['1w', '1W', 'true'], ['4w', '4W', 'true'], ['12w', '12W', 'true'],
    ]) {
      request.mockClear();
      const result = await read(call('historyColumn', { monitorId: 19, metricId: 'native.connection.active', range }));
      const upstream = request.mock.calls.map(([url]) => new URL(String(url)))
        .find(url => url.pathname.includes('/metric/'))!;
      expect(upstream.searchParams.get('history')).toBe(history);
      expect(upstream.searchParams.get('interval')).toBe(interval);
      const points = interval === 'true' ? [{ time: older, value: 2.5, min: 2, max: 3 }] : [];
      expect(result).toMatchObject({ data: { sample: { series: [{ dimension: null, points }] } } });
    }
  });

  it('retains cache hit ratio points without treating the DuckDB null label as a database name', async () => {
    const cacheHit = {
      ...existingGroup,
      name: 'cache_hit_ratio',
      fields: [field('db_name', 1, true), field('ratio', 0, false, '%')],
      aliasFields: ['blks_hit', 'blks_read', 'db_name'],
      calculates: ['ratio=(blks_hit + 1) / (blks_read + blks_hit + 1) * 100'],
      jdbc: {
        ...existingGroup.jdbc,
        queryType: 'multiRow',
        sql: 'select datname as db_name, blks_hit, blks_read from pg_stat_database;',
      },
    };
    const time = current - 5000;
    const { read } = fixture(url => {
      if (url.pathname === '/api/monitor/19') return envelope(detail([cacheHit.name]));
      if (url.pathname === '/api/apps/postgresql/define') return envelope(definition(cacheHit));
      if (url.pathname === '/api/monitors/postgresql') {
        return envelope([{ id: 19, app: monitor.app, instance: monitor.monitorInstance }]);
      }
      if (url.pathname.endsWith('/metric/postgresql.cache_hit_ratio.ratio')) {
        return envelope({
          instance: monitor.monitorInstance, metrics: cacheHit.name, field: { name: 'ratio', type: 0 },
          values: {
            '{"db_name":"&nbsp;"}': [{ time, origin: '98.75' }],
            '{"db_name":"postgres"}': [{ time, origin: '99.5' }],
            '{"db_name":"analytics&nbsp;archive"}': [{ time, origin: '97' }],
          },
        });
      }
      throw new Error('Unexpected upstream read');
    }, () => current);

    await expect(read(call('historyColumn', { monitorId: 19, metricId: 'native.cache-hit-ratio.ratio', range: '30m' })))
      .resolves.toMatchObject({ data: { sample: { series: [
        { dimension: null, points: [{ time, value: 98.75 }] },
        { dimension: 'postgres', points: [{ time, value: 99.5 }] },
        { dimension: 'analytics&nbsp;archive', points: [{ time, value: 97 }] },
      ] } } });
  });

  it('preserves decimal precision in native realtime rows', async () => {
    const { read } = fixture(url => {
      if (url.pathname === '/api/monitor/19') return envelope(detail(['connection']));
      if (url.pathname === '/api/apps/postgresql/define') return envelope(definition(existingGroup));
      return envelope(sample(existingGroup, ['9007199254740993']));
    }, () => current);
    await expect(read(call('latestGroup', { monitorId: 19, group: 'connection' })))
      .resolves.toMatchObject({ data: { sample: { rows: [{ dimension: null, values: ['9007199254740993'] }] } } });
  });

  it('projects only fields required to verify the source target', async () => {
    const { read } = fixture(() => envelope({
      monitor: { id: monitor.monitorId, app: monitor.app, status: 1, labels: {}, description: 'private' },
      params: [{ field: 'host', paramValue: monitor.monitorHost }, { field: 'password', paramValue: 'private' }],
    }));
    expect(await read(call('monitor', { monitorId: monitor.monitorId }))).toEqual({
      monitor: { id: monitor.monitorId, app: monitor.app, status: 1 },
      params: [{ field: 'host', paramValue: monitor.monitorHost }],
    });
  });

  it('rejects a rule whose label selector could match another source task', async () => {
    vi.stubEnv('SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS', JSON.stringify([
      { ruleId: 1, monitorId: 19, metricId: 'postgresql.connections.total', verifiedFromMs: 1000 },
    ]));
    let selector = 'equals(__app__,"postgresql") && equals(__metrics__,"connection") && equals(__instance__,"19") && active > 1';
    const { read } = fixture(() => envelope({ id: 1, type: 'realtime_metric', labels: {}, expr: selector }));
    await expect(read(call('alertRule', { ruleId: 1 }))).resolves.toEqual({ id: 1, monitorId: 19, app: 'postgresql', group: 'connection' });
    selector += ' || contains(__labels__,"scope")';
    await expect(read(call('alertRule', { ruleId: 1 }))).rejects.toThrow('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
    selector = 'equals(__app__,"postgresql") && equals(__metrics__,"connection") && equals(__instance__,"19") && different_field > 1';
    await expect(read(call('alertRule', { ruleId: 1 }))).rejects.toThrow('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
  });

  it('requires a priority-0 JDBC group and exact scoped down predicate for database availability', async () => {
    vi.stubEnv('SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS', JSON.stringify([
      { ruleId: 1, monitorId: 19, metricId: 'postgresql.availability', verifiedFromMs: 1000 },
    ]));
    const head = 'equals(__app__,"postgresql") && equals(__metrics__,"basic") && equals(__instance__,"19") && ';
    let expr = head + 'equals(__available__,"down")';
    let priority = 0;
    let protocol = 'jdbc';
    const { read } = fixture(url => url.pathname === '/api/apps/postgresql/define'
      ? envelope({ app: 'postgresql', metrics: [{ name: 'basic', priority, protocol }] })
      : envelope({ id: 1, type: 'realtime_metric', labels: {}, expr }));
    const operation = call('alertRule', { ruleId: 1 });
    await expect(read(operation)).resolves.toEqual({ id: 1, monitorId: 19, app: 'postgresql', group: 'basic' });
    expr = head + 'equals(__available__,"up")';
    await expect(read(operation)).rejects.toThrow('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
    expr = head + 'equals(__available__,"down")';
    priority = 1;
    await expect(read(operation)).rejects.toThrow('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
    priority = 0;
    protocol = 'http';
    await expect(read(operation)).rejects.toThrow('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
  });

  it('requires the pinned website probe, unmodified target, and native alert rule for platform events', async () => {
    const binding = {
      probe: 'readiness', monitorId: 29, ruleId: 2, verifiedFromMs: 1000,
      monitorHost: 'slide.test', monitorPort: 443, monitorInstance: 'slide.test:443',
      monitorRevision: '2026-12-08T12:00:00', https: true,
    };
    vi.stubEnv('SLIDE_HERTZBEAT_PLATFORM_ALERTS', JSON.stringify([binding]));
    const epoch = 1622476800000;
    let now = epoch + 2000;
    let changeJobOnSample = false;
    const task = {
      id: 29, status: 1, jobId: 4096, intervals: 1, app: 'website', type: 0, scrape: 'static', instance: binding.monitorInstance,
      gmtUpdate: binding.monitorRevision, labels: {},
    };
    const monitorParams = { host: binding.monitorHost, port: '443', uri: '/api/health/ready', ssl: 'true' };
    const http = {
      host: param('host'), port: param('port'), url: param('uri'), timeout: param('timeout'),
      ssl: param('ssl'), method: 'GET', headers: null, parseType: 'website', keyword: param('keyword'),
      enableUrlEncoding: 'true', successCodes: null as string[] | null,
      authorization: {
        type: param('authType'), basicAuthUsername: param('username'), basicAuthPassword: param('password'),
        digestAuthUsername: param('username'), digestAuthPassword: param('password'),
      },
    };
    const rule = { id: 2, type: 'realtime_metric', labels: {}, expr: platformAlertExpression(29) };
    const { read } = fixture(url => {
      if (url.pathname === '/api/monitor/29') return envelope({
        monitor: task,
        params: Object.entries(monitorParams).map(([field, paramValue]) => ({ field, paramValue })),
      });
      if (url.pathname === '/api/apps/website/define') return envelope({
        app: 'website',
        metrics: [{ name: 'summary', priority: 0, protocol: 'http', hasSubTask: false, http,
          fields: [field('responseTime'), field('keyword')] }],
      });
      if (url.pathname === '/api/monitor/29/metrics/summary') {
        if (changeJobOnSample) task.jobId = 8192;
        return envelope({
          id: 29, app: 'website', metrics: 'summary', time: epoch + 1500,
          fields: [{ name: 'responseTime' }, { name: 'keyword' }],
          valueRows: [{ values: [{ origin: '5' }, { origin: '' }] }],
        });
      }
      return envelope(rule);
    }, () => now);
    const operation = call('alertRule', { ruleId: 2 });
    await expect(read(operation)).resolves.toEqual({ id: 2, monitorId: 29, app: 'website', group: 'summary' });
    const probe = call('platformProbe', { probe: 'readiness' });
    await expect(read(call('platformProbe', { probe: 'readiness', monitorId: 29 }))).rejects.toBeInstanceOf(InvalidHertzBeatRead);
    await expect(read(probe)).resolves.toEqual({ state: 'up', checkedAt: epoch + 1500, lastSuccessAt: epoch + 1500 });
    now = epoch + 6000;
    await expect(read(probe)).resolves.toMatchObject({ state: 'stale', checkedAt: epoch + 1500 });
    task.status = 2;
    await expect(read(probe)).resolves.toEqual({ state: 'down', checkedAt: null, lastSuccessAt: epoch + 1500 });
    changeJobOnSample = true;
    await expect(read(probe)).resolves.toEqual({ state: 'unknown', checkedAt: null, lastSuccessAt: null });
    changeJobOnSample = false;
    http.successCodes = ['503'];
    await expect(read(operation)).rejects.toThrow('HERTZBEAT_PLATFORM_PROBE_SCOPE_CHANGED');
    http.successCodes = null;
    task.labels = { __available__: 'down' };
    await expect(read(operation)).rejects.toThrow('HERTZBEAT_PLATFORM_PROBE_SCOPE_CHANGED');
    task.labels = {};
    monitorParams.uri = '/api/health';
    await expect(read(operation)).rejects.toThrow('HERTZBEAT_PLATFORM_PROBE_SCOPE_CHANGED');
    monitorParams.uri = '/api/health/ready';
    rule.expr += ' || true';
    await expect(read(operation)).rejects.toThrow('HERTZBEAT_ALERT_RULE_SCOPE_CHANGED');
  });

  it('strips native identity labels from external-source alert rows and group members', async () => {
    const labels = { defineid: '2', instance: '29', __monitor_id__: '29' };
    const untrusted = { id: 7, labels: { ...labels, __source__: 'prometheus' } };
    const { read } = fixture(url => envelope({ content: url.pathname.endsWith('/group')
      ? [{ id: 1, alerts: [untrusted] }] : [untrusted, { id: 8, labels }] }));
    await expect(read(call('alerts', { page: 0, pageSize: 10 }))).resolves.toMatchObject({
      content: [{ id: 7, labels: {} }, { id: 8, labels }],
    });
    await expect(read(call('groups', { page: 0, pageSize: 10 }))).resolves.toMatchObject({
      content: [{ id: 1, alerts: [{ id: 7, labels: {} }] }],
    });
  });

  it('does not use another label series to claim coverage for a window', async () => {
    const { read } = fixture(() => envelope({
      instance: monitor.monitorInstance, metrics: 'connection_db', field: { name: 'active', type: 0 },
      values: {
        '{"db_name":"selected"}': [{ time: 50_000, origin: '2' }],
        '{"db_name":"other"}': [{ time: 20_000, origin: '3' }, { time: 90_000, origin: '4' }],
      },
    }));
    const data = await read(call('historyWindow', {
      monitorId: 19, app: 'postgresql', group: 'connection_db', field: 'active',
      instance: monitor.monitorInstance, startMs: 40_000, endMs: 80_000,
    }));
    expect(data).toMatchObject({ coverage: 'partial', values: {
      '{"db_name":"selected","reader_index":0}': [{ time: 50_000, origin: '2' }],
      '{"db_name":"other","reader_index":1}': [],
    } });
  });

  it('marks a 1-hour window with only two endpoint samples (or large interior gap) as partial, never observed', async () => {
    const startMs = current - 3_600_000;
    const endMs = current - 60_000;
    const { read: readTwoPoints } = fixture(() => envelope({
      instance: monitor.monitorInstance, metrics: 'connection', field: { name: 'active', type: 0 },
      values: {
        '{}': [{ time: startMs, origin: '10' }, { time: endMs, origin: '10' }],
      },
    }), () => current);
    const twoPointData = await readTwoPoints(call('historyWindow', {
      monitorId: 19, app: 'postgresql', group: 'connection', field: 'active',
      instance: monitor.monitorInstance, startMs, endMs,
    }));
    expect(twoPointData).toMatchObject({ coverage: 'partial' });

    // Continuous 60s sampling across the same 1-hour window MUST remain observed
    const densePoints = Array.from({ length: 60 }, (_, idx) => ({ time: startMs + idx * 60_000, origin: '10' }));
    const { read: readDense } = fixture(() => envelope({
      instance: monitor.monitorInstance, metrics: 'connection', field: { name: 'active', type: 0 },
      values: { '{}': densePoints },
    }), () => current);
    const denseData = await readDense(call('historyWindow', {
      monitorId: 19, app: 'postgresql', group: 'connection', field: 'active',
      instance: monitor.monitorInstance, startMs, endMs,
    }));
    expect(denseData).toMatchObject({ coverage: 'observed' });

    // Dropping a 20-minute interior outage from dense points MUST downgrade coverage to partial
    const gappedPoints = densePoints.filter((_, idx) => idx < 15 || idx > 35);
    const { read: readGapped } = fixture(() => envelope({
      instance: monitor.monitorInstance, metrics: 'connection', field: { name: 'active', type: 0 },
      values: { '{}': gappedPoints },
    }), () => current);
    const gappedData = await readGapped(call('historyWindow', {
      monitorId: 19, app: 'postgresql', group: 'connection', field: 'active',
      instance: monitor.monitorInstance, startMs, endMs,
    }));
    expect(gappedData).toMatchObject({ coverage: 'partial' });
  });

  it('supports multi-day absolute historyWindow up to 12w for 14d/28d baselines and rejects >12w (S3-HB-01)', async () => {
    const dayMs = 86_400_000;
    const requestedHistories: string[] = [];
    const start15d = current - 15 * dayMs;
    const end15d = start15d + 3_600_000;
    const densePoints = Array.from({ length: 61 }, (_, idx) => ({ time: start15d + idx * 60_000, origin: '12' }));
    const { read } = fixture((url) => {
      requestedHistories.push(url.searchParams.get('history') ?? '');
      return envelope({
        instance: monitor.monitorInstance,
        metrics: 'connection',
        field: { name: 'active', type: 0 },
        values: { '{}': densePoints },
      });
    }, () => current);

    const observed15d = await read(call('historyWindow', {
      monitorId: 19, app: 'postgresql', group: 'connection', field: 'active',
      instance: monitor.monitorInstance, startMs: start15d, endMs: end15d,
    }));
    expect(observed15d).toMatchObject({ coverage: 'observed' });
    expect(requestedHistories[0]).toBe('4W');

    const start90d = current - 90 * dayMs;
    const unsupported90d = await read(call('historyWindow', {
      monitorId: 19, app: 'postgresql', group: 'connection', field: 'active',
      instance: monitor.monitorInstance, startMs: start90d, endMs: start90d + 3_600_000,
    }));
    expect(unsupported90d).toMatchObject({ coverage: 'unsupported' });
  });
});
