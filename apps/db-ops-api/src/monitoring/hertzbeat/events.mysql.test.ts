import { randomBytes, randomUUID } from 'node:crypto';
import { ToolRegistry, type LLMProvider } from '@slide/agent-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createVerifyToken } from '../../auth-middleware.js';
import { signAccessToken } from '../../auth/actor-context.js';
import { dbConnection } from '../../db-connection.js';
import { assertSchemaInvariants } from '../../migrations/invariants.js';
import { loadMigrations, MigrationRunner, splitSqlStatements } from '../../migrations/runner.js';
import { InvestigationExecutor } from '../../investigations/executor.js';
import { investigationBudgetConfiguration } from '../../investigations/session-bridge.js';
import { MysqlWorkflowStore } from '../../workflows/worker-runtime.js';
import { startFeedbackFixture } from '../../investigations/feedback-test-fixture.js';
import type { HertzBeatBinding } from './bindings.js';
import { hertzBeatAnalysisSnapshot, purgeExpiredHertzBeatSnapshotSamples, readHertzBeatInvestigationSource } from './events-investigations.js';
import { readEventProfiles } from './events-read.js';
import { registerHertzBeatEventRoutes } from './events-routes.js';
import { hertzBeatReceiptsPath, registerHertzBeatReceiptIngest } from './delivery-receipts.js';
import { digest, eventPageSize, resolveAlertBindings } from './events-source.js';
import { createHertzBeatEventSync, type HertzBeatEventOptions } from './events-sync.js';
import type { HertzBeatReader } from './transport.js';

const port = Number(process.env.T11_TEST_MYSQL_PORT);
const sourceId = 'fixture-source';
const bindings = [101, 102].map(id => {
  const resourcePort = id === 101 ? 5432 : 5433;
  return {
    sourceId, resourceKind: 'instance', resourceId: id, resourceHost: 'fixture.invalid', resourcePort,
    app: 'postgresql', monitorId: id + 10, monitorHost: 'fixture.invalid', monitorRevision: '2025-12-31T00:00:00.000000',
    verifiedFromMs: 1, historyFromMs: 1, monitorPort: resourcePort, monitorInstance: `fixture.invalid:${resourcePort}`,
  };
}) satisfies HertzBeatBinding[];
const platformEnv = {
  SLIDE_HERTZBEAT_PLATFORM_ALERTS: JSON.stringify([{
    probe: 'readiness', monitorId: 9011, ruleId: 9012, verifiedFromMs: 1, https: true,
    monitorHost: 'slide.fixture.invalid', monitorPort: 443, monitorInstance: 'slide.fixture.invalid:443',
    monitorRevision: '2025-12-31T00:00:00.000000',
  }]),
};
const allBindings = resolveAlertBindings(sourceId, bindings, platformEnv);
const resourceBindings = allBindings.filter((b) => b.kind === 'resource');
const platformBinding = allBindings.find((b) => b.kind === 'platform')!;
const since = Date.now() - 3 * 3_600_000;
type TestAlert = ReturnType<typeof alert> & { labels: { __monitor_id__?: unknown; __app__?: unknown; slide_owner?: unknown; mounted?: unknown } };

function alert(id: number, startAt: number, binding: HertzBeatBinding, endAt: number | null = null) {
  const alertname = binding.resourceId === 104 ? '按库连接数' : '实例连接总数';
  return {
    id, fingerprint: `fingerprint-${id}`, status: endAt === null ? 'firing' : 'resolved', startAt, activeAt: startAt, endAt,
    labels: { defineid: String(binding.resourceId), instance: binding.monitorInstance, severity: 'critical', alertname, db_name: 'approved-db' },
    content: 'untrusted-content',
  };
}

function tier2Alert(
  id: number, fingerprint: string, startAt: number, defineid: string, instance: string,
  severity: string, alertname: string, extra?: { __monitor_id__?: unknown; __app__?: unknown; slide_owner?: unknown; mounted?: unknown }, content = 'untrusted',
): TestAlert {
  return {
    id, fingerprint, status: 'firing', startAt, activeAt: startAt, endAt: null,
    labels: { defineid, instance, severity, alertname, db_name: '', ...extra }, content,
  };
}

function fixtureReader() {
  const requested: string[] = [];
  let alerts: TestAlert[] = [], memberships: TestAlert[] = [];
  let fail = false, failMonitor = false, revisionChanged = false;
  let replacementMonitorId: number | undefined, failAlertPage: number | undefined;
  const hiddenKey = ['sec', 'ret'].join('');
  const read: HertzBeatReader['read'] = async (op, args) => {
    if (fail) throw new Error('untrusted upstream failure');
    if (op === 'alertRule') {
      const { ruleId } = args as { ruleId: number };
      if (ruleId === 888888) throw new Error('HERTZBEAT_READ_UNAVAILABLE');
      if (ruleId === 9012) return { id: 9012, ruleType: 'platform', monitorId: 9011, app: 'website', group: 'summary', metricId: 'slide.platform.availability' };
      if (ruleId === 105) return { id: 105, ruleType: 'periodic_metric', app: null, monitorId: null, group: null, metricId: null };
      return {
        id: ruleId, ruleType: 'realtime_metric',
        monitorId: ruleId === 102 ? bindings[1].monitorId : replacementMonitorId ?? null,
        app: 'postgresql', group: ruleId === 104 ? 'connection_db' : 'connection',
        metricId: ruleId === 104 ? 'postgresql.connections.by-database' : 'postgresql.connections.total',
      };
    }
    if (op === 'monitor') {
      if (failMonitor) throw new Error('monitor unavailable');
      const b = bindings.find(item => item.monitorId === (args as { monitorId: number }).monitorId)!;
      return {
        monitor: { id: b.monitorId, app: b.app, instance: b.monitorInstance, gmtUpdate: revisionChanged ? '2026-01-01T00:00:00.000000' : b.monitorRevision },
        params: [{ field: 'host', paramValue: b.monitorHost }, { field: 'port', paramValue: String(b.monitorPort) }],
      };
    }
    if (op === 'monitorsByApp') return bindings.map(b => ({ id: b.monitorId, app: b.app, instance: b.monitorInstance }));
    if (op === 'historyWindow') {
      const { instance, group, field } = args as { instance: string; group: string; field: string };
      const values = { '{"db_name":"approved-db"}': [{ time: since, origin: '3' }], '{"db_name":"other-db"}': [{ time: since, origin: '6' }] };
      return { app: 'postgresql', instance, metrics: group, field: { name: field, type: 0 },
        ...(group === 'connection_db' ? { coverage: 'observed', values } : { coverage: 'unsupported', values: {} }) };
    }
    const { page, pageSize, sort } = args as { page: number; pageSize: number; sort?: string };
    if (op !== 'alerts' && op !== 'groups') throw new Error('unexpected operation');
    requested.push(`${op}:${page}:${sort ?? 'id'}`);
    if (op === 'alerts' && page === failAlertPage && sort !== 'recent') throw new Error('page unavailable');
    const data = op === 'alerts' ? alerts : memberships.length ? [{
      id: 1, groupKey: ['untrusted-', hiddenKey, '-group-key'].join(''), status: 'firing',
      groupLabels: { [hiddenKey]: 'hidden' }, alertFingerprints: memberships.map(m => m.fingerprint), alerts: memberships,
    }] : [];
    return { content: data.slice(page * pageSize, (page + 1) * pageSize), last: (page + 1) * pageSize >= data.length, totalElements: data.length, number: page, size: pageSize };
  };
  return {
    reader: { read }, requested,
    set(alertRows: TestAlert[], groupMembers: TestAlert[]) { alerts = [...alertRows].sort((a, b) => b.id - a.id); memberships = groupMembers; },
    fail(v: boolean) { fail = v; }, failMonitor(v: boolean) { failMonitor = v; },
    changeMonitorRevision(v: boolean) { revisionChanged = v; }, changeRuleMonitor(id?: number) { replacementMonitorId = id; },
    failAlertPage(v: number | undefined) { failAlertPage = v; },
  };
}

describe.skipIf(!port)('HertzBeat event sync, JWT resource scope and investigation admission on MySQL 8.4', () => {
  const upstream = fixtureReader();
  let db: Awaited<ReturnType<typeof startFeedbackFixture>>;
  let options: HertzBeatEventOptions;
  let checkedAt = since + 120 * 60_000;
  let poolSpy: ReturnType<typeof vi.spyOn>;
  const receiptCred = randomBytes(32).toString('hex');

  beforeAll(async () => {
    db = await startFeedbackFixture(port, { reuseSchema: true });
    await new MigrationRunner(db.pool).run();
    await new MigrationRunner(db.pool).run();
    await assertSchemaInvariants(db.pool);
    for (const m of (await loadMigrations()).filter(v => /^(17[789]|18[01]|19[235])_hertzbeat/.test(v.id))) {
      expect(await db.rows('SELECT status, checksum FROM app_schema_migrations WHERE migration_id=?', [m.id]))
        .toMatchObject([{ status: 'completed', checksum: m.checksum }]);
    }
    poolSpy = vi.spyOn(dbConnection, 'getPool').mockReturnValue(db.pool);
    await db.rows("UPDATE database_instances SET db_type = 'postgresql', port = IF(id = 101, 5432, 5433) WHERE id IN (101,102)");
    await db.rows('DELETE FROM instance_permissions WHERE user_id = 102 AND instance_id = 102');
    await db.rows("INSERT INTO roles (id,name) VALUES (106,'hertzbeat-binding-admin')");
    await db.rows("INSERT INTO role_permissions (role_id,permission_id) SELECT 106,id FROM permissions WHERE code = 'config:manage'");
    await db.rows('INSERT INTO user_roles (user_id,role_id) VALUES (101,106)');
    options = { sourceId, sourceUiOrigin: 'https://hertzbeat.example', reader: upstream.reader,
      bindings, env: platformEnv, pool: () => db.pool, now: () => checkedAt };
    const receipts = { token: () => receiptCred, channels: new Set(['fixture-webhook']) };
    registerHertzBeatEventRoutes(db.app, createVerifyToken(db.secret, db.contexts), options, undefined, receipts);
    registerHertzBeatReceiptIngest(db.app, sourceId, () => db.pool, receipts);
  }, 120_000);
  afterAll(async () => { poolSpy?.mockRestore(); await db?.close(); });

  const http = (path: string, auth = db.tokens.viewer, method: 'POST' | 'GET' = 'GET') =>
    db.app.inject({ method, url: `/api/monitoring/hertzbeat/events${path}`, headers: { authorization: `Bearer ${auth}` } });
  const setRolePerm = (roleId: number, code: string, grant: boolean) => db.rows(
    grant ? 'INSERT IGNORE INTO role_permissions (role_id,permission_id) SELECT ?,id FROM permissions WHERE code=?'
      : 'DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.code=?',
    [roleId, code],
  );
  const setInstancePerm = (userId: number, instanceId: number, grant: boolean) => db.rows(
    grant ? "INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, ?, 'read-only')"
      : 'DELETE FROM instance_permissions WHERE user_id = ? AND instance_id = ?',
    [userId, instanceId],
  );
  const poll = async (sync: ReturnType<typeof createHertzBeatEventSync>, items: TestAlert[], groups: TestAlert[] = []) => {
    checkedAt += 1000;
    upstream.set(items, groups);
    return sync.run();
  };

  it('moves older captured series to the temporary store while preserving historical metadata', async () => {
    const [migration] = (await loadMigrations()).filter(v => v.id.startsWith('178_hertzbeat'));
    const recent = '00000000-0000-4000-8000-000000000001';
    const expired = '00000000-0000-4000-8000-000000000002';
    const samples = [{ dimension: 'known', points: [{ time: since, value: 4 }] }];
    const capturedAt = Date.now();
    const create = (id: string, eventId: number, ageMs: number) => db.rows(
      `INSERT INTO hertzbeat_alert_investigations (source_id, kind, event_id, member_snapshot_hash, owner_id, investigation_id, snapshot)
       VALUES ('legacy-fixture', 'alert', ?, REPEAT('a',32), 101, ?, ?)`,
      [eventId, id, JSON.stringify({ capturedAt: capturedAt - ageMs, members: [{ eventId, historical: { metricId: 'postgresql.connections.total', status: 'available', series: samples } }] })],
    );
    await create(recent, 21, 0);
    await create(expired, 22, 8 * 86_400_000);
    const statements = splitSqlStatements(migration.sql);
    await db.rows(statements[2]);
    await db.rows(statements[3]);
    expect(await db.rows('SELECT investigation_id, series_by_event FROM hertzbeat_investigation_samples')).toEqual([
      { investigation_id: recent, series_by_event: { 21: samples } },
    ]);
    const [legacy] = await db.rows('SELECT snapshot FROM hertzbeat_alert_investigations WHERE investigation_id = ?', [expired]);
    expect(legacy.snapshot.members[0].historical).toMatchObject({ status: 'available', samplesRetained: 1 });
    expect(legacy.snapshot.members[0].historical.series).toBeUndefined();
    expect(legacy.snapshot.members).toHaveLength(1);
  });

  it('persists bounded progress, overlaps after process restart, and never treats disappearances as recovery', async () => {
    const oldest = alert(1, since, bindings[0]);
    const middle = Array.from({ length: eventPageSize * 2 }, (_, idx) => alert(1_000 + idx, since, { ...bindings[0], resourceId: 888888 }));
    upstream.set([oldest, ...middle], []);
    upstream.failAlertPage(1);
    expect((await createHertzBeatEventSync(options).run()).upstreamStatus).toBe('unavailable');
    expect(await db.rows("SELECT next_page FROM hertzbeat_alert_sync WHERE lane='alert'")).toMatchObject([{ next_page: 1 }]);
    upstream.failAlertPage(undefined);
    const sync = createHertzBeatEventSync(options);
    expect((await sync.run()).upstreamStatus).toBe('stale');
    expect((await sync.run()).upstreamStatus).toBe('fresh');
    expect(upstream.requested).toContain('alerts:1:id');
    expect(upstream.requested).toContain('alerts:0:recent');
    const queue = await http('?kind=unmapped&limit=1', db.tokens.owner);
    expect(queue.statusCode).toBe(200);
    expect(queue.json().items[0]).toMatchObject({ resource: null, mappingIssue: 'rule_unmapped', ruleId: 888888 });
    expect(queue.json().nextOffset).toBe(1);
    const original = (await http('?kind=alert')).json().items[0];
    expect(original).toMatchObject({ status: 'firing', endedAt: null });
    await poll(sync, []);
    expect((await http(`/alert/${original.id}`)).json()).toMatchObject({ status: 'pending', endedAt: null });
    expect((await http('?kind=alert&status=open')).json().items).toMatchObject([{ id: original.id, status: 'pending' }]);
    expect((await http('?kind=alert&status=resolved')).json().items).toEqual([]);
    upstream.fail(true);
    checkedAt += 1000;
    expect((await sync.run()).upstreamStatus).toBe('unavailable');
    expect((await http('?kind=alert')).json().lastSuccessAt).toBe(checkedAt - 1000);
    upstream.fail(false);
    await poll(sync, [alert(oldest.id, oldest.startAt, bindings[0], since + 60_000)]);
    expect((await http(`/alert/${original.id}`)).json()).toMatchObject({ status: 'resolved', endedAt: since + 60_000 });
    upstream.set([alert(oldest.id, since + 90_000, bindings[0])], []);
    await sync.run();
    const recurrences = (await http('?kind=alert')).json().items;
    expect(recurrences.map((e: { status: string }) => e.status)).toEqual(['firing', 'resolved']);
    expect(recurrences[1].id).toBe(original.id);
    expect(recurrences[0].id).not.toBe(original.id);
    expect((await http('?kind=alert&status=open&limit=1')).json()).toMatchObject({ items: [{ id: recurrences[0].id, status: 'firing' }], nextOffset: null });
    expect((await http('?kind=alert&status=resolved&limit=1')).json()).toMatchObject({ items: [{ id: original.id, status: 'resolved', endedAt: since + 60_000 }], nextOffset: null });
    expect((await http('?kind=alert&status=unknown')).statusCode).toBe(400);
    expect((await http('?kind=group&status=open')).statusCode).toBe(400);
  }, 30_000);

  it('abandons a shifted durable offset without marking an existing occurrence missing', async () => {
    const total = eventPageSize * 4, targetIndex = eventPageSize - 1;
    const target = alert(5_001 + targetIndex, since + 160_000, bindings[0]);
    const dataset = Array.from({ length: total }, (_, n) =>
      n === targetIndex ? target : alert(5_001 + n, since, { ...bindings[0], resourceId: 888888 }));
    upstream.set(dataset, []);
    const sync = createHertzBeatEventSync(options);
    for (let r = 0; r < 3; r++) await sync.run();
    const [known] = await db.rows('SELECT id, verification_pending FROM hertzbeat_alert_occurrences WHERE upstream_id=?', [target.id]);
    expect(known.verification_pending).toBe(0);
    for (let r = 0; r < 2; r++) await sync.run();
    const readCheckpoint = async () => (await db.rows("SELECT generation, next_page, last_complete_ms FROM hertzbeat_alert_sync WHERE lane='alert'"))[0];
    const interrupted = await readCheckpoint();
    expect(interrupted.next_page).toBe(3);
    const narrowed = eventPageSize * 2 + Math.floor((eventPageSize * 4) / 5);
    const restarted = createHertzBeatEventSync(options);
    expect((await poll(restarted, dataset.slice(0, narrowed))).upstreamStatus).toBe('stale');
    expect(await readCheckpoint()).toMatchObject({ generation: Number(interrupted.generation) + 1, next_page: 1, last_complete_ms: null });
    expect(await db.rows('SELECT verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [known.id]))
      .toMatchObject([{ verification_pending: 0 }]);
    await restarted.run();
    expect((await restarted.run()).upstreamStatus).toBe('fresh');
    expect((await http(`/alert/${known.id}`)).json()).toMatchObject({ status: 'firing' });
    await restarted.run();
    const sameCount = await readCheckpoint();
    upstream.set([...dataset.slice(0, narrowed - 1), alert(5_001 + total + 1_000, since, { ...bindings[0], resourceId: 888888 })], []);
    expect((await restarted.run()).upstreamStatus).toBe('stale');
    expect(await readCheckpoint()).toMatchObject({ generation: Number(sameCount.generation) + 1, next_page: 1, last_complete_ms: null });
  }, 30_000);

  it('blocks an existing binding on a conflicting source association or unverified monitor', async () => {
    const source = alert(80, since + 200_000, bindings[0]);
    const sync = createHertzBeatEventSync(options);
    upstream.set([source], [source]);
    await sync.run();
    const visible = (await http('?kind=alert')).json().items[0];
    const group = (await http('?kind=group')).json().items[0];
    upstream.set([{ ...source, labels: { ...source.labels, __monitor_id__: '99999' } }], [source]);
    await sync.run();
    expect((await http(`/alert/${visible.id}`)).statusCode).toBe(404);
    expect((await http(`/alert/${visible.id}/investigation`, db.tokens.viewer, 'POST')).statusCode).toBe(404);
    expect((await http(`/group/${group.id}`)).statusCode).toBe(404);
    upstream.set([{ ...source, labels: { ...source.labels, __monitor_id__: true } }], [source]);
    await sync.run();
    expect((await http(`/alert/${visible.id}`)).statusCode).toBe(404);
    upstream.changeRuleMonitor(bindings[1].monitorId);
    upstream.set([{ ...source, labels: { ...source.labels, instance: bindings[1].monitorInstance } }], [source]);
    await sync.run();
    expect((await http(`/alert/${visible.id}`)).statusCode).toBe(404);
    expect((await http(`/alert/${visible.id}`, db.tokens.owner)).statusCode).toBe(404);
    upstream.set([source], [source]);
    await sync.run();
    expect((await http(`/alert/${visible.id}`)).statusCode).toBe(404);
    upstream.changeRuleMonitor();
    upstream.failMonitor(true);
    await sync.run();
    expect((await http(`/alert/${visible.id}`)).statusCode).toBe(404);
    expect((await http('?kind=unmapped&limit=1', db.tokens.owner)).json().items[0])
      .toMatchObject({ id: visible.id, resource: null, mappingIssue: 'monitor_unverified' });
    upstream.failMonitor(false);
    upstream.changeMonitorRevision(true);
    await sync.run();
    expect((await http(`/alert/${visible.id}`)).statusCode).toBe(404);
    upstream.changeMonitorRevision(false);
    await sync.run();
    expect((await http(`/alert/${visible.id}`)).statusCode).toBe(200);
  });

  it('freezes just the exact authorized dimension from a bounded metric window', async () => {
    upstream.set([alert(90, since, { ...bindings[0], resourceId: 104 })], []);
    await createHertzBeatEventSync(options).run();
    const { id } = (await http('?kind=alert')).json().items.find((i: { title: string }) => i.title === '按库连接数');
    const reply = await http(`/alert/${id}/investigation`, db.tokens.viewer, 'POST');
    expect(reply.statusCode).toBe(202);
    const evidence = await readHertzBeatInvestigationSource(db.pool, db.viewer, reply.json().id);
    expect(evidence?.members[0].historical).toMatchObject({
      status: 'available', coverage: 'observed', startMs: since - 15 * 60_000, endMs: since + 15 * 60_000,
      series: [{ dimension: 'approved-db', points: [{ time: since, value: 3 }] }],
    });
    expect(await db.rows('SELECT investigation_id FROM hertzbeat_investigation_samples WHERE investigation_id = ?', [reply.json().id]))
      .toMatchObject([{ investigation_id: reply.json().id }]);
    const summary = hertzBeatAnalysisSnapshot(evidence!);
    expect(summary.members[0].historical).toMatchObject({
      sampleStatistics: { pointCount: 1, valueCount: 1, min: 3, max: 3, firstObservedAt: since, lastObservedAt: since },
    });
    expect(summary.members[0].historical).not.toHaveProperty('series');
    const expiry = evidence!.samplesExpireAt;
    const expired = await readHertzBeatInvestigationSource(db.pool, db.viewer, reply.json().id, undefined, expiry);
    expect(expired?.members[0].historical).toMatchObject({ samplesExpired: true, startMs: since - 15 * 60_000, endMs: since + 15 * 60_000 });
    expect(expired?.members[0].historical.series).toBeUndefined();
    await purgeExpiredHertzBeatSnapshotSamples(db.pool, expiry);
    expect(await db.rows('SELECT investigation_id FROM hertzbeat_investigation_samples WHERE investigation_id = ?', [reply.json().id])).toEqual([]);
    expect(await readHertzBeatInvestigationSource(db.pool, db.viewer, reply.json().id, undefined, expiry)).toEqual(expired);
    expect(expired?.returnTo).toBe(evidence?.returnTo);
    const [request] = await db.rows('SELECT job_id FROM investigation_requests WHERE id = ?', [reply.json().requestId]);
    await db.rows("UPDATE workflow_jobs SET state='cancelled' WHERE id = ?", [request.job_id]);
  });

  it('marks groups above the snapshot work limit and never admits them', async () => {
    const members = Array.from({ length: 21 }, (_, idx) => alert(301 + idx, since + idx, bindings[0]));
    upstream.set(members, members);
    await createHertzBeatEventSync(options).run();
    const [group] = (await http('?kind=group')).json().items;
    expect(group).toMatchObject({ memberCount: 21, investigationBlock: 'snapshot_limit' });
    expect((await http(`/group/${group.id}/investigation`, db.tokens.viewer, 'POST')).statusCode).toBe(400);
  });

  it('cancels source reads without advancing the checkpoint or recording unavailability', async () => {
    const syncRows = () => db.rows('SELECT * FROM hertzbeat_alert_sync WHERE source_id = ? ORDER BY lane', [sourceId]);
    const before = await syncRows();
    const control = new AbortController();
    const reader: HertzBeatReader = { read: async (op, args) => {
      const page = await upstream.reader.read(op, args);
      control.abort(new Error('owned startup stopping'));
      return page;
    } };
    await expect(createHertzBeatEventSync({ ...options, signal: control.signal, reader }).run()).rejects.toThrow('owned startup stopping');
    expect(await syncRows()).toEqual(before);
  });

  it('filters groups before projection and freezes one investigation per exact authorized episode', async () => {
    const visible = alert(555, since, bindings[0]), hidden = alert(556, since + 1000, bindings[1]);
    upstream.set([visible, hidden], [visible, hidden]);
    await createHertzBeatEventSync(options).run();
    const listing = await http('?kind=group&limit=1');
    expect(listing.statusCode).toBe(200);
    expect(listing.json().items[0]).toMatchObject({ memberCount: 1, startedAt: since, kind: 'group' });
    expect(listing.body).not.toContain('untrusted');
    expect(listing.json().nextOffset).toBeNull();
    expect((await http('?kind=group&groupStatus=open')).json().items).toHaveLength(1);
    expect((await http('?kind=group&groupStatus=resolved')).json().items).toEqual([]);
    const scope = (resource: number, to = since + 2_000, from = since - 1) =>
      '?kind=alert&' + new URLSearchParams({ resource: `instance:${resource}`, from: new Date(from).toISOString(), to: new Date(to).toISOString() });
    const scoped = (await http(scope(101))).json();
    expect(scoped.items.length).toBeGreaterThan(0);
    expect(scoped.total).toBe(scoped.items.length);
    expect(scoped.items).toEqual(scoped.items.filter((i: { resource: { id: number } }) => i.resource.id === 101));
    expect((await http(scope(102))).statusCode).toBe(404);
    expect((await http(scope(101, since))).json()).toMatchObject({ total: 0, items: [] });
    expect((await http(scope(101, since + 32 * 86_400_000))).statusCode).toBe(400);
    expect((await http('?kind=alert&resource=instance%3A101')).statusCode).toBe(400);
    const [{ id }] = listing.json().items;
    const detail = (await http(`/group/${id}`)).json();
    expect(detail.members).toHaveLength(1);
    expect(detail.members[0]).toMatchObject({ resource: { type: 'instance', id: 101 }, sourceHref: 'https://hertzbeat.example/monitors/111' });
    expect((await http('?kind=unmapped')).statusCode).toBe(404);
    const path = `/group/${id}/investigation`;
    const [started, repeated] = await Promise.all([http(path, db.tokens.viewer, 'POST'), http(path, db.tokens.viewer, 'POST')]);
    expect([started.statusCode, repeated.statusCode]).toEqual([202, 202]);
    expect(repeated.json()).toEqual(started.json());
    const evidence = await readHertzBeatInvestigationSource(db.pool, db.viewer, started.json().id);
    expect(evidence?.members).toHaveLength(1);
    expect(evidence?.members[0].historical).toMatchObject({ status: 'unsupported', coverage: 'unsupported', startMs: since - 15 * 60_000, endMs: since + 15 * 60_000 });
    expect(evidence?.returnTo).toBe(`/events?view=aggregate&hertzbeat=group:${id}`);
    expect(await db.rows('SELECT COUNT(*) AS uses FROM hertzbeat_alert_investigations WHERE investigation_id = ?', [started.json().id]))
      .toMatchObject([{ uses: 1 }]);
    const jobs = new MysqlWorkflowStore(() => db.pool as never);
    const job = await jobs.claim('hertzbeat-fixture', 60, { types: ['investigation.execute'], exclude: false });
    expect(job?.payload).toMatchObject({ investigationId: started.json().id, requestId: started.json().requestId });
    let providerCalls = 0, observedSourceReceipt = false;
    const provider: LLMProvider = {
      getDefaultModel: () => 'controlled-hertzbeat',
      chatStream: async () => { throw new Error('NO_EXTERNAL_MODEL'); },
      chat: async (messages, schemas) => {
        const first = ++providerCalls === 1;
        if (first) expect(JSON.stringify(schemas)).toContain('hertzBeatSnapshot');
        else if (messages.some(m => String(m.content).includes('HERTZBEAT_ABSOLUTE_WINDOW_UNAVAILABLE'))) observedSourceReceipt = true;
        return {
          content: first ? null : 'HertzBeat 触发窗口缺少历史样本，根因待核对。',
          finishReason: first ? 'tool_calls' : 'stop',
          toolCalls: first ? [{ id: 'hertzbeat-source-window', name: 'get_resource_observations', arguments: { resourceType: 'instance', resourceId: 101, hertzBeatSnapshot: true } }] : [],
          hasToolCalls: first, shouldExecuteTools: first, usage: { prompt_tokens: 100, completion_tokens: 20 },
        };
      },
    };
    const tools = new ToolRegistry();
    tools.register({
      name: 'get_resource_observations', readOnly: true, requiresApproval: false, exclusive: true, concurrencySafe: false,
      description: 'Current native read', parameters: { type: 'object', properties: {} },
      execute: async () => { throw new Error('EXTERNAL_SNAPSHOT_MUST_NOT_FALL_BACK_TO_LOCAL_METRICS'); },
    });
    const executor = new InvestigationExecutor({
      pool: () => db.pool, authorization: db.authorization, providerForPurpose: async () => provider, toolsForActor: () => tools,
      budget: { domain: 'hertzbeat-executor-fixture', policy: investigationBudgetConfiguration().policy },
    });
    const execJob = (invId: string, reqId: string, j: NonNullable<typeof job>) => executor.execute({
      investigationId: invId, requestId: reqId, job: j,
      context: { workerId: 'hertzbeat-fixture', fencingToken: j.fencingToken, signal: new AbortController().signal },
    });
    await execJob(started.json().id, started.json().requestId, job!);
    expect(providerCalls).toBeGreaterThanOrEqual(2);
    expect(observedSourceReceipt).toBe(true);
    const [run] = await db.rows('SELECT result_json FROM agent_runs WHERE idempotency_key=?', [`investigation:${started.json().requestId}`]);
    expect(run.result_json.investigationExecution.tools['hertzbeat-source-window'].result).toMatchObject({
      data: { hertzBeatSnapshot: { members: [{ historical: { status: 'unsupported' } }] } },
    });
    await db.rows("UPDATE agent_runs SET state='failed' WHERE idempotency_key = ?", [`investigation:${started.json().requestId}`]);
    expect((await http(`/group/${id}`)).json().investigationStatus).toBe('failed');
    const inv = await db.bridge.storeFor(db.viewer).detail({ kind: 'user', id: db.viewer.userId }, started.json().id);
    const next = await db.bridge.admit(db.viewer, { investigationId: inv.id, expectedVersion: inv.version, idempotencyKey: 'hertzbeat-retry-fixture', message: 'Revise the original alert investigation.' });
    expect((await http(`/group/${id}`)).json().investigationStatus).toBe('queued');
    const nextJob = await jobs.claim('hertzbeat-fixture', 60, { types: ['investigation.execute'], exclude: false });
    expect(nextJob?.payload).toMatchObject({ investigationId: inv.id, requestId: next.requestId });
    await execJob(inv.id, next.requestId, nextJob!);
    expect((await http(`/group/${id}`)).json()).toMatchObject({ investigationId: inv.id, investigationStatus: 'completed' });
    expect((await http('?kind=group')).json().items[0]).toMatchObject({ investigationId: inv.id, investigationStatus: 'completed' });
    expect((await http(path, db.tokens.viewer, 'POST')).json()).toMatchObject({ investigationId: inv.id, requestId: started.json().requestId, status: 'completed' });
    const memberId = detail.members[0].id;
    const memberLaunch = await http(`/alert/${memberId}/investigation`, db.tokens.viewer, 'POST');
    expect(memberLaunch.statusCode).toBe(202);
    const memberLink = { investigationId: memberLaunch.json().id, investigationStatus: 'queued' };
    expect(memberLink.investigationId).not.toBe(inv.id);
    expect((await http(`/alert/${memberId}`)).json()).toMatchObject(memberLink);
    expect((await http(`/group/${id}`)).json()).toMatchObject({ investigationId: inv.id, investigationStatus: 'completed', memberCount: 1, members: [{ id: memberId, ...memberLink }] });
    expect((await http('?kind=group')).json().items[0]).not.toHaveProperty('members');
    expect((await http(`/group/${id}`, db.tokens.operator)).json().members[0]).not.toHaveProperty('investigationId');
    await setRolePerm(101, 'chat:view', false);
    const restricted = await http(`/group/${id}`);
    expect(restricted.statusCode).toBe(200);
    expect(restricted.json().members[0]).not.toHaveProperty('investigationId');
    await setRolePerm(101, 'chat:view', true);
    upstream.set([{ ...visible, labels: { ...visible.labels, __monitor_id__: '99999' } }, hidden], [visible, hidden]);
    await createHertzBeatEventSync(options).run();
    expect((await http(`/group/${id}`)).statusCode).toBe(404);
    expect(await readHertzBeatInvestigationSource(db.pool, db.viewer, started.json().id)).toEqual(evidence);
    await setInstancePerm(102, 101, false);
    expect((await http(`/group/${id}`)).statusCode).toBe(404);
    await expect(readHertzBeatInvestigationSource(db.pool, db.viewer, started.json().id)).rejects.toMatchObject({ statusCode: 404 });
    await setInstancePerm(102, 101, true);
    await setRolePerm(101, 'alert:view', false);
    await expect(db.bridge.storeFor(db.viewer).detail({ kind: 'user', id: 102 }, started.json().id)).rejects.toMatchObject({ statusCode: 404 });
  }, 30_000);

  it('includes platform alerts and time-sorted groups only for a platform reader', async () => {
    await setRolePerm(101, 'alert:view', true);
    await setRolePerm(106, 'config:view', true);
    const insert = async (upstreamId: number, started: number, entry: typeof allBindings[number], ruleId: number) => {
      await db.rows(
        `INSERT INTO hertzbeat_alert_occurrences (source_id,upstream_id,started_ms,fingerprint_hash,source_status,severity,rule_id,alert_name,binding_key,checked_ms,seen_generation)
         VALUES (?,?,?,?,'firing','critical',?, '实例连接总数', ?,?,1)`,
        [sourceId, upstreamId, started, entry.key, ruleId, entry.key, checkedAt],
      );
      await db.rows('INSERT INTO hertzbeat_alert_groups (source_id,upstream_id,checked_ms,seen_generation) VALUES (?,?,?,1)', [sourceId, upstreamId, checkedAt]);
      const [group] = await db.rows('SELECT id FROM hertzbeat_alert_groups WHERE source_id=? AND upstream_id=?', [sourceId, upstreamId]);
      const [occ] = await db.rows('SELECT id FROM hertzbeat_alert_occurrences WHERE source_id=? AND upstream_id=?', [sourceId, upstreamId]);
      await db.rows('INSERT INTO hertzbeat_alert_group_members (group_id,upstream_id,started_ms,fingerprint_hash) VALUES (?,?,?,?)', [group.id, upstreamId, started, entry.key]);
      return { alertId: Number(occ.id), groupId: Number(group.id) };
    };
    const resource = await insert(9101, since - 1000, resourceBindings[0], 101);
    const platform = await insert(9102, since - 2000, platformBinding, platformBinding.ruleId);
    const details = await http(`/alert/${platform.alertId}`, db.tokens.owner);
    expect(details.statusCode).toBe(200);
    expect(details.json()).toMatchObject({
      id: platform.alertId, title: platformBinding.metricLabel, resource: { type: 'platform', id: 2 },
      sourceHref: 'https://hertzbeat.example/monitors/9011', investigationBlock: 'platform',
    });
    expect((await http(`/alert/${platform.alertId}`)).statusCode).toBe(404);
    expect((await http(`/group/${platform.groupId}`)).statusCode).toBe(404);
    expect((await http(`/alert/${platform.alertId}/investigation`, db.tokens.owner, 'POST')).statusCode).toBe(400);
    expect((await http('?kind=alert')).json().items.map((i: { id: number }) => i.id)).not.toContain(platform.alertId);
    const groupIds = (await http('?kind=group&groupStatus=open', db.tokens.owner)).json().items.map((g: { id: number }) => g.id);
    expect(groupIds.filter((id: number) => [resource.groupId, platform.groupId].includes(id))).toEqual([resource.groupId, platform.groupId]);
    expect((await http(`/group/${platform.groupId}`, db.tokens.owner)).json()).toMatchObject({
      memberCount: 1, investigationBlock: 'platform', members: [{ id: platform.alertId }],
    });
    const query = new URLSearchParams({ resource: 'instance:101', from: new Date(since - 3000).toISOString(), to: new Date(since).toISOString() });
    expect((await http(`?kind=alert&${query}`, db.tokens.owner)).json()).toMatchObject({ total: 1, items: [{ id: resource.alertId }] });
    await setRolePerm(106, 'config:manage', true);
    const pending = await insert(9103, checkedAt - 100, platformBinding, platformBinding.ruleId);
    await db.rows('UPDATE hertzbeat_alert_occurrences SET binding_key=NULL WHERE id=?', [pending.alertId]);
    const mappingQueue = () => http('?kind=unmapped&limit=50', db.tokens.owner);
    expect((await mappingQueue()).json().items).toEqual(expect.arrayContaining([expect.objectContaining({ id: pending.alertId })]));
    await setRolePerm(106, 'config:view', false);
    expect((await http(`/alert/${platform.alertId}`, db.tokens.owner)).statusCode).toBe(404);
    const filtered = await mappingQueue();
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json().items.map((i: { id: number }) => i.id)).not.toContain(pending.alertId);
  });

  it('correlates receipt retries with exact alert occurrences and filters out unauthorized members', async () => {
    const startedAt = since + 2000, oldFingerprint = digest('fixture-shared-fingerprint');
    const createOccurrence = async (upstreamId: number, started: number, key: Buffer, blocked = 0) => {
      await db.rows(
        `INSERT INTO hertzbeat_alert_occurrences (source_id, upstream_id, started_ms, fingerprint_hash, source_status, alert_name, binding_key, checked_ms, seen_generation, verification_pending)
         VALUES (?, ?, ?, ?, 'firing', '实例连接总数', ?, ?, 1, ?)`,
        [sourceId, upstreamId, started, oldFingerprint, key, checkedAt, blocked],
      );
      const [row] = await db.rows('SELECT id FROM hertzbeat_alert_occurrences WHERE source_id=? AND upstream_id=? AND started_ms=?', [sourceId, upstreamId, started]);
      return Number(row.id);
    };
    const correct = await createOccurrence(90000, startedAt, resourceBindings[0].key);
    await createOccurrence(90000, startedAt + 1, resourceBindings[0].key);
    await createOccurrence(90001, startedAt, resourceBindings[1].key);
    await createOccurrence(90002, startedAt, resourceBindings[0].key, 2);
    await createOccurrence(90003, startedAt, resourceBindings[0].key);
    const member = (id: number, hash = oldFingerprint) => ({ id, startAt: startedAt, fingerprintHash: hash.toString('hex') });
    const payload = {
      attemptId: randomUUID(), channel: 'fixture-webhook', observedAt: Date.now(), outcome: 'unknown', httpStatus: null as number | null,
      members: [member(90000), member(90001), member(90002), member(90003, digest('different-fingerprint'))],
    };
    const post = (auth: string, body = payload) => db.app.inject({ method: 'POST', url: hertzBeatReceiptsPath, headers: { authorization: `Bearer ${auth}` }, payload: body });
    expect((await post(db.tokens.viewer)).statusCode).toBe(401);
    expect((await post(receiptCred, { ...payload, httpStatus: 200 })).statusCode).toBe(400);
    expect((await post(receiptCred)).statusCode).toBe(204);
    expect((await post(receiptCred, { ...payload, members: [...payload.members].reverse() })).statusCode).toBe(204);
    expect((await post(receiptCred, { ...payload, observedAt: payload.observedAt - 1 })).statusCode).toBe(409);
    expect((await db.rows('SELECT COUNT(*) AS count FROM hertzbeat_delivery_receipts'))[0].count).toBe(1);
    expect((await db.rows('SELECT COUNT(*) AS count FROM hertzbeat_delivery_receipt_members'))[0].count).toBe(4);
    const read = () => db.app.inject({ method: 'GET', url: hertzBeatReceiptsPath, headers: { authorization: `Bearer ${db.tokens.viewer}` } });
    const response = await read();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ enabled: true, nextOffset: null, items: [{
      alertId: correct, alertTitle: '实例连接总数', startedAt, attemptId: payload.attemptId,
      channel: payload.channel, observedAt: payload.observedAt, outcome: 'unknown', httpStatus: null,
    }] });
    const formalApp = (await import('fastify')).default();
    try {
      const otherCred = randomBytes(32).toString('hex');
      const channelSettings = new Map([
        ['fixture-feishu', { label: '飞书告警', token: () => receiptCred }],
        ['other-channel', { label: '备用渠道', token: () => otherCred }],
      ]);
      const formal = { channels: new Set(channelSettings.keys()), channelSettings };
      registerHertzBeatReceiptIngest(formalApp, sourceId, () => db.pool, formal);
      registerHertzBeatEventRoutes(formalApp, createVerifyToken(db.secret, db.contexts), options, undefined, formal);
      const accepted = { ...payload, attemptId: randomUUID(), channel: 'fixture-feishu', outcome: 'accepted', httpStatus: 200, providerCode: 0 };
      const submit = (body: typeof accepted, channel: string, auth = receiptCred) => formalApp.inject({
        method: 'POST', url: hertzBeatReceiptsPath, headers: { authorization: `Bearer ${auth}`, 'x-slide-receipt-channel': channel }, payload: body,
      });
      expect((await submit(accepted, 'other-channel')).statusCode).toBe(401);
      expect((await submit(accepted, 'other-channel', otherCred)).statusCode).toBe(400);
      expect((await submit({ ...accepted, providerCode: 19021 }, accepted.channel)).statusCode).toBe(400);
      expect((await submit(accepted, accepted.channel)).statusCode).toBe(204);
      const failed = { ...accepted, attemptId: randomUUID(), outcome: 'failed', providerCode: 19021 };
      expect((await submit(failed, failed.channel)).statusCode).toBe(204);
      expect((await submit({ ...failed, providerCode: 19022 }, failed.channel)).statusCode).toBe(409);
      const view = await formalApp.inject({ method: 'GET', url: hertzBeatReceiptsPath, headers: { authorization: `Bearer ${db.tokens.viewer}` } });
      expect(view.statusCode).toBe(200);
      expect(view.json().items).toEqual(expect.arrayContaining([
        expect.objectContaining({ alertId: correct, attemptId: accepted.attemptId, channelLabel: '飞书告警', outcome: 'accepted', providerCode: 0 }),
        expect.objectContaining({ alertId: correct, attemptId: failed.attemptId, channelLabel: '飞书告警', outcome: 'failed', httpStatus: 200, providerCode: 19021 }),
        expect.objectContaining({ alertId: correct, attemptId: payload.attemptId, channel: 'fixture-webhook' }),
      ]));
    } finally { await formalApp.close(); }
    await setInstancePerm(102, 101, false);
    try { expect((await read()).json().items).toEqual([]); }
    finally { await setInstancePerm(102, 101, true); }
  });

  it('associates Tier 2 single alerts read-only, excludes platform/Tier 1/unmapped/list_active_alerts, and quarantines metadata conflicts', async () => {
    const rawCred = ['tier2', 'Secr', 'et99'].join('');
    const alertNameWithCred = ['Redis Down ', 'https://', 'ops', ':', rawCred, '@cache.internal/?', 'token', '=', rawCred].join('');
    const started = since + 500_000;
    const backfillCalls: number[] = [];
    const resolveMonitorApp = async (monitorId: number): Promise<string | null> => {
      backfillCalls.push(monitorId);
      return monitorId === 502 ? 'nginx' : monitorId === 503 ? 'mysql' : null;
    };
    const tier2Alerts: TestAlert[] = [
      tier2Alert(81001, 'fp-tier2-redis-501', started, '77001', '10.9.0.1:6379', 'critical', alertNameWithCred, { __monitor_id__: '501', __app__: 'redis' }, 'untrusted-tier2-content'),
      tier2Alert(81002, 'fp-tier2-nginx-502', started - 1_000, '77002', '10.9.0.2:80', 'warning', 'Nginx 5xx Spike', { __monitor_id__: '502' }, 'untrusted-tier2-content'),
      tier2Alert(81003, 'fp-unmapped-tier1-mysql-503', started - 2_000, '77003', '10.9.0.3:3306', 'warning', 'Unmapped MySQL Alert', { __monitor_id__: '503' }),
      tier2Alert(81004, 'fp-platform-probe-website-9011', started - 3_000, '77004', 'slide.fixture.invalid:443', 'critical', 'Platform Probe Website', { __monitor_id__: String(platformBinding.binding.monitorId), __app__: 'website' }),
    ];
    const syncWithBackfill = createHertzBeatEventSync({ ...options, resolveMonitorApp });
    await poll(syncWithBackfill, tier2Alerts);
    expect(backfillCalls).toContain(502);
    expect(backfillCalls).toContain(503);
    expect(backfillCalls).not.toContain(platformBinding.binding.monitorId);

    const storedRows = await db.rows(
      'SELECT id, upstream_id, monitor_id, app, alert_name FROM hertzbeat_alert_occurrences WHERE source_id=? AND upstream_id IN (81001,81002,81003,81004) ORDER BY upstream_id',
      [sourceId],
    );
    expect(storedRows).toHaveLength(4);
    expect(storedRows[0]).toMatchObject({ upstream_id: 81001, monitor_id: 501, app: 'redis' });
    expect(String(storedRows[0].alert_name)).toContain('Redis Down');
    expect(String(storedRows[0].alert_name)).not.toContain(rawCred);
    expect(storedRows[1]).toMatchObject({ upstream_id: 81002, monitor_id: 502, app: 'nginx', alert_name: 'Nginx 5xx Spike' });
    expect(storedRows[2]).toMatchObject({ upstream_id: 81003, monitor_id: 503, app: 'mysql' });
    const [redisAlertId, nginxAlertId, unmappedMysqlId, platformWebsiteId] = storedRows.map(r => Number(r.id));

    const viewerList = await http('?kind=alert&limit=50', db.tokens.viewer);
    expect(viewerList.statusCode).toBe(200);
    const viewerItems = viewerList.json().items as Array<{ id: number; resource: unknown; investigationBlock?: string; title: string; sourceHref?: string }>;
    expect(viewerItems.find(i => i.id === redisAlertId)).toMatchObject({
      id: redisAlertId, resource: { type: 'tier2_monitor', id: 501, app: 'redis' }, investigationBlock: 'tier2', sourceHref: 'https://hertzbeat.example/monitors/501',
    });
    expect(viewerItems.find(i => i.id === nginxAlertId)).toMatchObject({
      id: nginxAlertId, resource: { type: 'tier2_monitor', id: 502, app: 'nginx' }, investigationBlock: 'tier2', title: 'Nginx 5xx Spike',
    });
    expect(viewerItems.map(i => i.id)).not.toContain(unmappedMysqlId);
    expect(viewerItems.map(i => i.id)).not.toContain(platformWebsiteId);
    expect(viewerList.body).not.toContain(rawCred);

    const detail = await http(`/alert/${redisAlertId}`, db.tokens.viewer);
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ id: redisAlertId, resource: { type: 'tier2_monitor', id: 501, app: 'redis' }, investigationBlock: 'tier2' });
    expect((await http(`/alert/${redisAlertId}/investigation`, db.tokens.viewer, 'POST')).statusCode).toBe(400);
    expect(await db.rows('SELECT COUNT(*) AS c FROM hertzbeat_alert_investigations WHERE event_id=?', [redisAlertId])).toMatchObject([{ c: 0 }]);

    const unmapped = await http('?kind=unmapped&limit=50', db.tokens.owner);
    expect(unmapped.statusCode).toBe(200);
    const unmappedIds = (unmapped.json().items as Array<{ id: number }>).map(i => i.id);
    expect(unmappedIds).not.toContain(redisAlertId);
    expect(unmappedIds).not.toContain(nginxAlertId);
    expect(unmappedIds).toContain(unmappedMysqlId);

    const windowQuery = new URLSearchParams({ resource: 'instance:101', from: new Date(started - 60_000).toISOString(), to: new Date(started + 60_000).toISOString() });
    const scoped = await http(`?kind=alert&${windowQuery}`, db.tokens.viewer);
    expect(scoped.statusCode).toBe(200);
    expect((scoped.json().items as Array<{ id: number }>).map(i => i.id)).not.toContain(redisAlertId);

    const investigationProfiles = await readEventProfiles(db.pool as never, sourceId, 'alert', resourceBindings, allBindings, checkedAt, true, { offset: 0, limit: 50, status: 'open', confirmedFiring: true });
    expect(investigationProfiles.map(p => p.item.id)).not.toContain(redisAlertId);
    expect(investigationProfiles.map(p => p.item.id)).not.toContain(nginxAlertId);

    await db.rows("INSERT INTO users (id,username,password_hash) VALUES (104,'t11-netop','no-login')");
    await db.rows("INSERT INTO roles (id,name) VALUES (107,'t11-netop-role')");
    await db.rows("INSERT INTO role_permissions (role_id,permission_id) SELECT 107,id FROM permissions WHERE code IN ('alert:view','network_devices:view')");
    await db.rows('INSERT INTO user_roles (user_id,role_id) VALUES (104,107)');
    const netopAuth = signAccessToken(await db.contexts.loadActiveActor(104), db.secret);
    const netopList = await http('?kind=alert&limit=50', netopAuth);
    expect(netopList.statusCode).toBe(200);
    expect((netopList.json().items as Array<{ id: number }>).map(i => i.id)).not.toContain(redisAlertId);
    expect((await http(`/alert/${redisAlertId}`, netopAuth)).statusCode).toBe(404);

    await setRolePerm(107, 'config:view', true);
    const netopWithConfig = signAccessToken(await db.contexts.loadActiveActor(104), db.secret);
    expect((await http(`/alert/${redisAlertId}`, netopWithConfig)).statusCode).toBe(200);
    await setRolePerm(107, 'config:view', false);
    expect((await http(`/alert/${redisAlertId}`, netopWithConfig)).statusCode).toBe(404);

    const { __monitor_id__: _dropMon, ...labelsWithoutMonitorId } = tier2Alerts[0].labels;
    for (const [labels, expected] of [
      [{ ...tier2Alerts[0].labels, __monitor_id__: '999' }, { monitor_id: 501, verification_pending: 2 }],
      [{ ...tier2Alerts[0].labels, __app__: 'kafka' }, { app: 'redis', verification_pending: 2 }],
      [{ ...tier2Alerts[0].labels, __monitor_id__: true }, { verification_pending: 2 }],
      [labelsWithoutMonitorId, { verification_pending: 2 }],
    ] as const) {
      await poll(syncWithBackfill, [{ ...tier2Alerts[0], labels }]);
      expect((await http(`/alert/${redisAlertId}`, db.tokens.viewer)).statusCode).toBe(404);
      expect(await db.rows('SELECT monitor_id, app, verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [redisAlertId]))
        .toMatchObject([expected]);
    }

    const backfillCountBefore = backfillCalls.length;
    await poll(syncWithBackfill, [{ ...tier2Alerts[1], labels: { ...tier2Alerts[1].labels, __app__: '../evil' } }]);
    expect(backfillCalls.length).toBe(backfillCountBefore);
    expect((await http(`/alert/${nginxAlertId}`, db.tokens.viewer)).statusCode).toBe(404);
    expect(await db.rows('SELECT app, verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [nginxAlertId]))
      .toMatchObject([{ app: 'nginx', verification_pending: 2 }]);

    await poll(createHertzBeatEventSync({ ...options, resolveMonitorApp: async () => null }), [tier2Alerts[1]]);
    expect((await http(`/alert/${nginxAlertId}`, db.tokens.viewer)).statusCode).toBe(404);
    expect(await db.rows('SELECT verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [nginxAlertId]))
      .toMatchObject([{ verification_pending: 2 }]);

    await poll(syncWithBackfill, [
      tier2Alert(81005, 'fp-tampered-app-sentinel', started + 1_000, '77005', '10.9.0.5:3306', 'critical', 'Tampered App Sentinel', { __monitor_id__: '503', __app__: '!invalid' }),
      tier2Alert(81006, 'fp-tampered-app-bool', started + 2_000, '77006', '10.9.0.6:6379', 'critical', 'Tampered App Bool', { __monitor_id__: '501', __app__: true }),
    ]);
    const tamperedRows = await db.rows(
      'SELECT id, upstream_id, app, verification_pending FROM hertzbeat_alert_occurrences WHERE source_id=? AND upstream_id IN (81005,81006) ORDER BY upstream_id',
      [sourceId],
    );
    expect(tamperedRows).toMatchObject([
      { upstream_id: 81005, app: null, verification_pending: 2 },
      { upstream_id: 81006, app: null, verification_pending: 2 },
    ]);
    expect((await http(`/alert/${tamperedRows[0].id}`, db.tokens.viewer)).statusCode).toBe(404);
    expect((await http(`/alert/${tamperedRows[1].id}`, db.tokens.viewer)).statusCode).toBe(404);
  });

  it('resolves real-world Apache HertzBeat Tier 2 alerts without __monitor_id__/__app__ fail-closed via resolveTier2Target', async () => {
    const started = since + 650_000;
    const resolverCalls: Array<{ ruleId: number | null; instance: string | null; excludedHasPlatform: boolean }> = [];
    let resolvedTarget: { monitorId: number; app: string } | null = { monitorId: 601, app: 'website' };
    const resolveTier2Target: NonNullable<HertzBeatEventOptions['resolveTier2Target']> = async (a, excludedMonitorIds) => {
      resolverCalls.push({ ruleId: a.ruleId, instance: a.instance, excludedHasPlatform: excludedMonitorIds.has(platformBinding.binding.monitorId) });
      if (a.ruleId === 78001) return resolvedTarget;
      if (a.ruleId === 78002) return { monitorId: 602, app: 'mysql' };
      if (a.ruleId === 78003) return { monitorId: platformBinding.binding.monitorId, app: 'website' };
      return null;
    };
    const realHbAlerts: TestAlert[] = [
      tier2Alert(82001, 'fp-real-hb-tier2-web-601', started, '78001', '127.0.0.1:59999', 'critical', 'Real HB Website Down'),
      tier2Alert(82002, 'fp-real-hb-tier1-app-reject', started - 1_000, '78002', '10.9.1.2:3306', 'warning', 'Should Reject Tier1 App'),
      tier2Alert(82003, 'fp-real-hb-platform-monitor-reject', started - 2_000, '78003', 'slide.fixture.invalid:443', 'critical', 'Should Reject Platform Monitor'),
      tier2Alert(82004, 'fp-configured-platform-rule-skip', started - 3_000, String(platformBinding.ruleId), 'wrong.instance:443', 'critical', 'Configured Platform Rule'),
      tier2Alert(82005, 'fp-tampered-monitor-label-skip', started - 4_000, '78001', '127.0.0.1:59999', 'critical', 'Tampered Monitor Label', { __monitor_id__: true }),
    ];
    const syncWithTargetResolver = createHertzBeatEventSync({ ...options, resolveTier2Target });
    await poll(syncWithTargetResolver, realHbAlerts);

    expect(resolverCalls.map(c => c.ruleId)).not.toContain(platformBinding.ruleId);
    expect(resolverCalls.every(c => c.excludedHasPlatform)).toBe(true);
    const rows = await db.rows(
      'SELECT id, upstream_id, monitor_id, app, verification_pending FROM hertzbeat_alert_occurrences WHERE source_id=? AND upstream_id IN (82001,82002,82003,82004,82005) ORDER BY upstream_id',
      [sourceId],
    );
    expect(rows).toMatchObject([
      { upstream_id: 82001, monitor_id: 601, app: 'website', verification_pending: 0 },
      { upstream_id: 82002, monitor_id: null, app: null, verification_pending: 0 },
      { upstream_id: 82003, monitor_id: null, app: null, verification_pending: 0 },
      { upstream_id: 82004, monitor_id: null, app: null, verification_pending: 0 },
      { upstream_id: 82005, monitor_id: null, app: null, verification_pending: 2 },
    ]);
    const webEventId = Number(rows[0].id);

    const detail = await http(`/alert/${webEventId}`, db.tokens.viewer);
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ id: webEventId, title: 'Real HB Website Down', investigationBlock: 'tier2', resource: { type: 'tier2_monitor', id: 601, app: 'website' } });
    expect((await http(`/alert/${webEventId}/investigation`, db.tokens.viewer, 'POST')).statusCode).toBe(400);
    const unmapped = await http('?kind=unmapped&limit=50', db.tokens.owner);
    expect((unmapped.json().items as Array<{ id: number }>).map(i => i.id)).not.toContain(webEventId);

    for (const [target, status, pending] of [
      [null, 404, 2],
      [{ monitorId: 601, app: 'website' }, 200, 0],
      [{ monitorId: 699, app: 'website' }, 404, 2],
    ] as const) {
      resolvedTarget = target ? { ...target } : null;
      await poll(syncWithTargetResolver, [realHbAlerts[0]]);
      expect((await http(`/alert/${webEventId}`, db.tokens.viewer)).statusCode).toBe(status);
      if (status === 404) {
        expect(await db.rows('SELECT monitor_id, verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [webEventId]))
          .toMatchObject([{ monitor_id: 601, verification_pending: pending }]);
      }
    }

    resolvedTarget = { monitorId: 601, app: 'website' };
    const { __monitor_id__: _removedTamper, ...cleanedLabels } = realHbAlerts[4].labels;
    await poll(syncWithTargetResolver, [{ ...realHbAlerts[4], labels: cleanedLabels }]);
    const tamperedId = Number(rows[4].id);
    expect((await http(`/alert/${tamperedId}`, db.tokens.viewer)).statusCode).toBe(404);
    expect(await db.rows('SELECT monitor_id, app, verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [tamperedId]))
      .toMatchObject([{ monitor_id: null, app: null, verification_pending: 2 }]);

    await poll(syncWithTargetResolver, [
      tier2Alert(82006, 'fp-mixed-app-conflict', started + 10_000, '78001', '127.0.0.1:59999', 'critical', 'Mixed App Conflict', { __app__: 'nginx' }),
      tier2Alert(82007, 'fp-mixed-app-clean', started + 11_000, '78001', '127.0.0.1:59999', 'critical', 'Mixed App Clean'),
    ]);
    const mixedRows = await db.rows(
      'SELECT id, upstream_id, monitor_id, app, verification_pending FROM hertzbeat_alert_occurrences WHERE source_id=? AND upstream_id IN (82006,82007) ORDER BY upstream_id',
      [sourceId],
    );
    expect(mixedRows).toMatchObject([
      { upstream_id: 82006, monitor_id: null, app: 'nginx', verification_pending: 0 },
      { upstream_id: 82007, monitor_id: 601, app: 'website', verification_pending: 0 },
    ]);
    expect((await http(`/alert/${Number(mixedRows[0].id)}`, db.tokens.viewer)).statusCode).toBe(404);
    expect((await http(`/alert/${Number(mixedRows[1].id)}`, db.tokens.viewer)).statusCode).toBe(200);
  });

  it('auto-associates global realtime & PromQL alerts via slide_owner, backfills pre-existing unmapped rows, and blocks spoofed owners', async () => {
    const ownerUuid = '64c83720-1f8d-4465-8586-9305253315ee';
    const managedBindings: HertzBeatBinding[] = [
      { ...bindings[0], ownerKey: ownerUuid },
      bindings[1],
    ];
    const started = since + 800_000;
    const preExistingFp = 'fp-preexisting-unmapped-global';
    await db.rows(
      `INSERT INTO hertzbeat_alert_occurrences (source_id, upstream_id, started_ms, fingerprint_hash, source_status, severity, rule_id, alert_name, binding_key, checked_ms, seen_generation, verification_pending)
       VALUES (?, 93001, ?, ?, 'firing', 'warning', 101, 'PG 全局连接数告警(>80%)', NULL, ?, 1, 0)`,
      [sourceId, started, digest(preExistingFp), checkedAt],
    );
    const [preRow] = await db.rows('SELECT id FROM hertzbeat_alert_occurrences WHERE source_id=? AND upstream_id=93001', [sourceId]);
    const preId = Number(preRow.id);

    const managedSync = createHertzBeatEventSync({ ...options, bindings: managedBindings });
    await poll(managedSync, [
      tier2Alert(93001, preExistingFp, started, '101', bindings[0].monitorInstance, 'warning', 'PG 全局连接数告警(>80%)', { slide_owner: ownerUuid }),
      tier2Alert(93002, 'fp-promql-periodic-rule', started + 1_000, '105', bindings[0].monitorInstance, 'critical', 'PromQL 自定义规则告警', { slide_owner: ownerUuid }),
      tier2Alert(93003, 'fp-spoofed-slide-owner', started + 2_000, '101', bindings[0].monitorInstance, 'critical', 'Spoofed Owner Alert', { slide_owner: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }),
      tier2Alert(93004, 'fp-malformed-slide-owner', started + 3_000, '101', bindings[0].monitorInstance, 'critical', 'Malformed Owner Alert', { __monitor_id__: '111', __app__: 'postgresql', slide_owner: '!invalid' }),
      tier2Alert(93005, 'fp-owner-in-alertname', started + 4_000, '101', bindings[0].monitorInstance, 'warning', `Alert slide_owner=${ownerUuid} ${ownerUuid.slice(0, 12)}`, { slide_owner: ownerUuid }),
    ]);

    const rows = await db.rows(
      'SELECT id, upstream_id, binding_key, metric_id, monitor_id, app, verification_pending FROM hertzbeat_alert_occurrences WHERE source_id=? AND upstream_id IN (93001,93002,93003,93004,93005) ORDER BY upstream_id',
      [sourceId],
    );
    expect(rows[0]).toMatchObject({ id: preId, upstream_id: 93001, metric_id: 'postgresql.connections.total', monitor_id: 111, app: 'postgresql', verification_pending: 0 });
    expect(rows[0].binding_key).not.toBeNull();
    expect(rows[1]).toMatchObject({ upstream_id: 93002, metric_id: null, monitor_id: 111, app: 'postgresql', verification_pending: 0 });
    expect(rows[1].binding_key).not.toBeNull();
    expect(rows[2]).toMatchObject({ upstream_id: 93003, binding_key: null, verification_pending: 0 });
    expect(rows[3]).toMatchObject({ upstream_id: 93004, binding_key: null, monitor_id: null, app: null, verification_pending: 2 });
    expect(rows[4]).toMatchObject({ upstream_id: 93005, metric_id: 'postgresql.connections.total', verification_pending: 0 });

    const preDetail = await http(`/alert/${preId}`, db.tokens.viewer);
    expect(preDetail.statusCode).toBe(200);
    expect(preDetail.json()).toMatchObject({ id: preId, title: 'PG 全局连接数告警(>80%)', resource: { type: 'instance', id: 101 } });
    expect(preDetail.body).not.toContain(ownerUuid);

    const scrubbedDetail = await http(`/alert/${Number(rows[4].id)}`, db.tokens.viewer);
    expect(scrubbedDetail.statusCode).toBe(200);
    expect(scrubbedDetail.body).not.toContain(ownerUuid);
    expect(scrubbedDetail.body).not.toContain(ownerUuid.slice(0, 12));

    const promqlId = Number(rows[1].id);
    const promqlDetail = await http(`/alert/${promqlId}`, db.tokens.viewer);
    expect(promqlDetail.statusCode).toBe(200);
    expect(promqlDetail.json()).toMatchObject({ id: promqlId, title: 'PromQL 自定义规则告警', resource: { type: 'instance', id: 101 } });
    const promqlInv = await http(`/alert/${promqlId}/investigation`, db.tokens.viewer, 'POST');
    expect(promqlInv.statusCode).toBe(202);
    const promqlEvidence = await readHertzBeatInvestigationSource(db.pool, db.viewer, promqlInv.json().id);
    expect(promqlEvidence?.members[0].historical).toMatchObject({ status: 'unsupported', reason: 'HERTZBEAT_ALERT_METRIC_UNMAPPED' });

    expect((await http(`/alert/${Number(rows[2].id)}`, db.tokens.viewer)).statusCode).toBe(404);
    expect((await http(`/alert/${Number(rows[3].id)}`, db.tokens.viewer)).statusCode).toBe(404);

    // B2 regression: removing malformed slide_owner on a subsequent poll must keep the row quarantined (never promote to Tier 1)
    await poll(managedSync, [
      tier2Alert(93004, 'fp-malformed-slide-owner', started + 3_000, '101', bindings[0].monitorInstance, 'critical', 'Malformed Owner Alert', { __monitor_id__: '111', __app__: 'postgresql', slide_owner: ownerUuid }),
    ]);
    expect(await db.rows('SELECT binding_key, verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [Number(rows[3].id)]))
      .toMatchObject([{ binding_key: null, verification_pending: 2 }]);
    expect((await http(`/alert/${Number(rows[3].id)}`, db.tokens.viewer)).statusCode).toBe(404);
  });
});
