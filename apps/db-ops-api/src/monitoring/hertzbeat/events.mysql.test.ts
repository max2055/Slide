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
import { digest, eventPageSize, readAlertRuleBindings } from './events-source.js';
import { createHertzBeatEventSync, type HertzBeatEventOptions } from './events-sync.js';
import type { HertzBeatReader } from './transport.js';

const port = Number(process.env.T11_TEST_MYSQL_PORT);
const sourceId = 'fixture-source';
const bindings = [101, 102].map(id => ({
  sourceId, resourceKind: 'instance', resourceId: id, resourceHost: 'fixture.invalid',
  resourcePort: id === 101 ? 5432 : 5433, app: 'postgresql', monitorId: id + 10, monitorHost: 'fixture.invalid',
  monitorRevision: '2025-12-31T00:00:00.000000', verifiedFromMs: 1, historyFromMs: 1, monitorPort: id === 101 ? 5432 : 5433, monitorInstance: `fixture.invalid:${id === 101 ? 5432 : 5433}`,
})) satisfies HertzBeatBinding[];
const rules = readAlertRuleBindings(sourceId, bindings, {
  SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: JSON.stringify([...bindings.map(binding => ({
    ruleId: binding.resourceId, monitorId: binding.monitorId, metricId: 'postgresql.connections.total', verifiedFromMs: 1,
  })),
  { ruleId: 101, monitorId: bindings[1].monitorId, metricId: 'postgresql.connections.total', verifiedFromMs: 1 },
  { ruleId: 104, monitorId: bindings[0].monitorId, metricId: 'postgresql.connections.by-database', verifiedFromMs: 1 }]),
});
const [platformRule] = readAlertRuleBindings(sourceId, bindings, {
  SLIDE_HERTZBEAT_PLATFORM_ALERTS: JSON.stringify([{
    probe: 'readiness', monitorId: 9011, ruleId: 9012, verifiedFromMs: 1, https: true,
    monitorHost: 'slide.fixture.invalid', monitorPort: 443, monitorInstance: 'slide.fixture.invalid:443',
    monitorRevision: '2025-12-31T00:00:00.000000',
  }]),
});
const since = Date.now() - 3 * 3_600_000;
type TestAlert = ReturnType<typeof alert> & { labels: { __monitor_id__?: unknown; __app__?: unknown } };
function alert(id: number, startAt: number, binding: HertzBeatBinding, endAt: number | null = null) {
  return {
    id, fingerprint: `fingerprint-${id}`, status: endAt === null ? 'firing' : 'resolved', startAt, activeAt: startAt, endAt,
    labels: { defineid: String(binding.resourceId), instance: binding.monitorInstance, severity: 'critical', alertname: 'untrusted-name', db_name: 'approved-db' },
    content: 'untrusted-content',
  };
}
function fixtureReader() {
  const requested: string[] = [];
  let alerts: TestAlert[] = [];
  let memberships: TestAlert[] = [];
  let fail = false;
  let failMonitor = false;
  let revisionChanged = false;
  let replacementMonitorId: number | undefined;
  let failAlertPage: number | undefined;
  const read: HertzBeatReader['read'] = async (op, args) => {
    if (fail) throw new Error('untrusted upstream failure');
    if (op === 'alertRule') {
      const { ruleId } = args as { ruleId: number };
      return { id: ruleId, monitorId: ruleId === 102 ? bindings[1].monitorId : replacementMonitorId ?? bindings[0].monitorId,
        app: 'postgresql', group: ruleId === 104 ? 'connection_db' : 'connection' };
    }
    if (op === 'monitor') {
      if (failMonitor) throw new Error('monitor unavailable');
      const binding = bindings.find(binding => binding.monitorId === (args as { monitorId: number }).monitorId)!;
      return { monitor: { id: binding.monitorId, app: binding.app, instance: binding.monitorInstance, gmtUpdate: revisionChanged ? '2026-01-01T00:00:00.000000' : binding.monitorRevision },
        params: [{ field: 'host', paramValue: binding.monitorHost }, { field: 'port', paramValue: String(binding.monitorPort) }] };
    }
    if (op === 'monitorsByApp') return bindings.map(binding => ({ id: binding.monitorId, app: binding.app, instance: binding.monitorInstance }));
    if (op === 'historyWindow') {
      const { instance, group, field } = args as { instance: string; group: string; field: string };
      const values = {
        '{"db_name":"approved-db"}': [{ time: since, origin: '3' }],
        '{"db_name":"other-db"}': [{ time: since, origin: '6' }],
      };
      return { app: 'postgresql', instance, metrics: group, field: { name: field, type: 0 },
        ...(group === 'connection_db' ? { coverage: 'observed', values } : { coverage: 'unsupported', values: {} }) };
    }
    const { page, pageSize, sort } = args as { page: number; pageSize: number; sort?: string };
    if (op !== 'alerts' && op !== 'groups') throw new Error('unexpected operation');
    requested.push(`${op}:${page}:${sort ?? 'id'}`);
    if (op === 'alerts' && page === failAlertPage && sort !== 'recent') throw new Error('page unavailable');
    const data = op === 'alerts' ? alerts : memberships.length ? [{
      id: 1, groupKey: 'untrusted-secret-group-key', status: 'firing', groupLabels: { secret: 'hidden' },
      alertFingerprints: memberships.map(member => member.fingerprint), alerts: memberships,
    }] : [];
    return { content: data.slice(page * pageSize, (page + 1) * pageSize), last: (page + 1) * pageSize >= data.length, totalElements: data.length, number: page, size: pageSize };
  };
  return { reader: { read }, requested,
    set(alertRows: TestAlert[], groupMembers: TestAlert[]) {
      alerts = [...alertRows].sort((a, b) => b.id - a.id);
      memberships = groupMembers;
    },
    fail(value: boolean) { fail = value; },
    failMonitor(value: boolean) { failMonitor = value; },
    changeMonitorRevision(value: boolean) { revisionChanged = value; },
    changeRuleMonitor(monitorId?: number) { replacementMonitorId = monitorId; },
    failAlertPage(value: number | undefined) { failAlertPage = value; } };
}

describe.skipIf(!port)('HertzBeat event sync, JWT resource scope and investigation admission on MySQL 8.4', () => {
  const upstream = fixtureReader();
  let db: Awaited<ReturnType<typeof startFeedbackFixture>>;
  let options: HertzBeatEventOptions;
  let checkedAt = since + 120 * 60_000;
  let poolSpy: ReturnType<typeof vi.spyOn>;
  const receiptToken = randomBytes(32).toString('hex');

  beforeAll(async () => {
    db = await startFeedbackFixture(port, { reuseSchema: true });
    await new MigrationRunner(db.pool).run();
    await new MigrationRunner(db.pool).run();
    await assertSchemaInvariants(db.pool);
    for (const migration of (await loadMigrations()).filter(value => /^(17[789]|18[01]|19[23])_hertzbeat/.test(value.id))) {
      expect(await db.rows('SELECT status, checksum FROM app_schema_migrations WHERE migration_id=?', [migration.id]))
        .toMatchObject([{ status: 'completed', checksum: migration.checksum }]);
    }
    poolSpy = vi.spyOn(dbConnection, 'getPool').mockReturnValue(db.pool);
    await db.rows("UPDATE database_instances SET db_type = 'postgresql', port = IF(id = 101, 5432, 5433) WHERE id IN (101,102)");
    await db.rows('DELETE FROM instance_permissions WHERE user_id = 102 AND instance_id = 102');
    await db.rows("INSERT INTO roles (id,name) VALUES (106,'hertzbeat-binding-admin')");
    await db.rows("INSERT INTO role_permissions (role_id,permission_id) SELECT 106,id FROM permissions WHERE code = 'config:manage'");
    await db.rows('INSERT INTO user_roles (user_id,role_id) VALUES (101,106)');
    options = { sourceId, sourceUiOrigin: 'https://hertzbeat.example', reader: upstream.reader,
      bindings, rules: [...rules, platformRule], pool: () => db.pool, now: () => checkedAt };
    const receipts = { token: () => receiptToken, channels: new Set(['fixture-webhook']) };
    registerHertzBeatEventRoutes(db.app, createVerifyToken(db.secret, db.contexts), options, undefined, receipts);
    registerHertzBeatReceiptIngest(db.app, sourceId, () => db.pool, receipts);
  }, 120_000);
  afterAll(async () => {
    poolSpy?.mockRestore();
    await db?.close();
  });

  function http(path: string, token = db.tokens.viewer, method: 'POST' | 'GET' = 'GET') {
    return db.app.inject({ method, url: `/api/monitoring/hertzbeat/events${path}`, headers: { authorization: `Bearer ${token}` } });
  }

  it('moves older captured series to the temporary store while preserving historical metadata', async () => {
    const [migration] = (await loadMigrations()).filter(value => value.id.startsWith('178_hertzbeat'));
    const recent = '00000000-0000-4000-8000-000000000001';
    const expired = '00000000-0000-4000-8000-000000000002';
    const samples = [{ dimension: 'known', points: [{ time: since, value: 4 }] }];
    const capturedAt = Date.now();
    const create = (id: string, eventId: number, ageMs: number) => db.rows(`INSERT INTO hertzbeat_alert_investigations
      (source_id, kind, event_id, member_snapshot_hash, owner_id, investigation_id, snapshot)
      VALUES ('legacy-fixture', 'alert', ?, REPEAT('a',32), 101, ?, ?)`,
    [eventId, id, JSON.stringify({ capturedAt: capturedAt - ageMs, members: [
      { eventId, historical: { metricId: 'postgresql.connections.total', status: 'available', series: samples } },
    ] })]);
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
    const middle = Array.from({ length: eventPageSize * 2 }, (_, idx) => alert(1_000 + idx, since, {
      ...bindings[0], resourceId: 888888,
    }));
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
    checkedAt += 1000;
    upstream.set([], []);
    await sync.run();
    expect((await http(`/alert/${original.id}`)).json()).toMatchObject({ status: 'pending', endedAt: null });
    expect((await http('?kind=alert&status=open')).json().items).toMatchObject([{ id: original.id, status: 'pending' }]);
    expect((await http('?kind=alert&status=resolved')).json().items).toEqual([]);
    upstream.fail(true);
    checkedAt += 1000;
    expect((await sync.run()).upstreamStatus).toBe('unavailable');
    expect((await http('?kind=alert')).json().lastSuccessAt).toBe(checkedAt - 1000);
    upstream.fail(false);
    checkedAt += 1000;
    upstream.set([alert(oldest.id, oldest.startAt, bindings[0], since + 60_000)], []);
    await sync.run();
    expect((await http(`/alert/${original.id}`)).json()).toMatchObject({ status: 'resolved', endedAt: since + 60_000 });
    upstream.set([alert(oldest.id, since + 90_000, bindings[0])], []);
    await sync.run();
    const recurrences = (await http('?kind=alert')).json().items;
    expect(recurrences.map((event: { status: string }) => event.status)).toEqual(['firing', 'resolved']);
    expect(recurrences[1].id).toBe(original.id);
    expect(recurrences[0].id).not.toBe(original.id);
    expect((await http('?kind=alert&status=open&limit=1')).json()).toMatchObject({
      items: [{ id: recurrences[0].id, status: 'firing' }], nextOffset: null,
    });
    expect((await http('?kind=alert&status=resolved&limit=1')).json()).toMatchObject({
      items: [{ id: original.id, status: 'resolved', endedAt: since + 60_000 }], nextOffset: null,
    });
    expect((await http('?kind=alert&status=unknown')).statusCode).toBe(400);
    expect((await http('?kind=group&status=open')).statusCode).toBe(400);
  }, 30_000);

  it('abandons a shifted durable offset without marking an existing occurrence missing', async () => {
    const total = eventPageSize * 4;
    const targetIndex = eventPageSize - 1;
    const target = alert(5_001 + targetIndex, since + 160_000, bindings[0]);
    const dataset = Array.from({ length: total }, (_, n) => n === targetIndex ? target
      : alert(5_001 + n, since, { ...bindings[0], resourceId: 888888 }));
    upstream.set(dataset, []);
    const sync = createHertzBeatEventSync(options);
    for (let round = 0; round < 3; round++) await sync.run();
    const [known] = await db.rows('SELECT id, verification_pending FROM hertzbeat_alert_occurrences WHERE upstream_id=?', [target.id]);
    expect(known.verification_pending).toBe(0);

    for (let round = 0; round < 2; round++) await sync.run();
    const readCheckpoint = async () => (await db.rows("SELECT generation, next_page, last_complete_ms FROM hertzbeat_alert_sync WHERE lane='alert'"))[0];
    const interrupted = await readCheckpoint();
    expect(interrupted.next_page).toBe(3);
    // The retained occurrence moves into the gap between the new head and
    // the old overlapping page. Only a new generation can prove coverage.
    const narrowed = eventPageSize * 2 + Math.floor((eventPageSize * 4) / 5);
    upstream.set(dataset.slice(0, narrowed), []);
    checkedAt += 1000;
    const restarted = createHertzBeatEventSync(options);
    expect((await restarted.run()).upstreamStatus).toBe('stale');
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
    // A different valid enrollment must not take over the same occurrence.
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
    const selected = alert(90, since, { ...bindings[0], resourceId: 104 });
    upstream.set([selected], []);
    await createHertzBeatEventSync(options).run();
    const { id } = (await http('?kind=alert')).json().items.find((item: { title: string }) => item.title === '按库连接数');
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
    expect(summary.members[0].historical).toMatchObject({ sampleStatistics: {
      pointCount: 1, valueCount: 1, min: 3, max: 3, firstObservedAt: since, lastObservedAt: since,
    } });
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
    const members = Array.from({ length: 21 }, (_, index) => alert(301 + index, since + index, bindings[0]));
    upstream.set(members, members);
    await createHertzBeatEventSync(options).run();
    const [group] = (await http('?kind=group')).json().items;
    expect(group).toMatchObject({ memberCount: 21, investigationBlock: 'snapshot_limit' });
    expect((await http(`/group/${group.id}/investigation`, db.tokens.viewer, 'POST')).statusCode).toBe(400);
  });

  it('cancels source reads without advancing the checkpoint or recording unavailability', async () => {
    const rows = () => db.rows('SELECT * FROM hertzbeat_alert_sync WHERE source_id = ? ORDER BY lane', [sourceId]);
    const before = await rows();
    const control = new AbortController();
    const reader: HertzBeatReader = { read: async (operation, args) => {
      const page = await upstream.reader.read(operation, args);
      control.abort(new Error('owned startup stopping'));
      return page;
    } };
    await expect(createHertzBeatEventSync({ ...options, signal: control.signal, reader }).run()).rejects.toThrow('owned startup stopping');
    expect(await rows()).toEqual(before);
  });

  it('filters groups before projection and freezes one investigation per exact authorized episode', async () => {
    const visible = alert(555, since, bindings[0]);
    const hidden = alert(556, since + 1000, bindings[1]);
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
      '?kind=alert&' + new URLSearchParams({
        resource: `instance:${resource}`, from: new Date(from).toISOString(), to: new Date(to).toISOString(),
      });
    const scoped = (await http(scope(101))).json();
    expect(scoped.items.length).toBeGreaterThan(0);
    expect(scoped.total).toBe(scoped.items.length);
    expect(scoped.items).toEqual(scoped.items.filter((item: { resource: { id: number } }) => item.resource.id === 101));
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
    expect(started.statusCode).toBe(202);
    expect(repeated.statusCode).toBe(202);
    expect(repeated.json()).toEqual(started.json());
    const evidence = await readHertzBeatInvestigationSource(db.pool, db.viewer, started.json().id);
    expect(evidence?.members).toHaveLength(1);
    expect(evidence?.members[0].historical).toMatchObject({ status: 'unsupported', coverage: 'unsupported',
      startMs: since - 15 * 60_000, endMs: since + 15 * 60_000 });
    expect(evidence?.returnTo).toBe(`/events?view=aggregate&hertzbeat=group:${id}`);
    expect(await db.rows('SELECT COUNT(*) AS uses FROM hertzbeat_alert_investigations WHERE investigation_id = ?', [started.json().id]))
      .toMatchObject([{ uses: 1 }]);
    const jobs = new MysqlWorkflowStore(() => db.pool as never);
    const job = await jobs.claim('hertzbeat-fixture', 60,
      { types: ['investigation.execute'], exclude: false });
    expect(job?.payload).toMatchObject({ investigationId: started.json().id, requestId: started.json().requestId });
    let providerCalls = 0;
    let observedSourceReceipt = false;
    const provider: LLMProvider = {
      getDefaultModel: () => 'controlled-hertzbeat',
      chatStream: async () => { throw new Error('NO_EXTERNAL_MODEL'); },
      chat: async (messages, schemas) => {
        providerCalls++;
        const first = providerCalls === 1;
        if (first) expect(JSON.stringify(schemas)).toContain('hertzBeatSnapshot');
        else if (messages.some(message => String(message.content).includes('HERTZBEAT_ABSOLUTE_WINDOW_UNAVAILABLE'))) observedSourceReceipt = true;
        return {
          content: first ? null : 'HertzBeat 触发窗口缺少历史样本，根因待核对。',
          finishReason: first ? 'tool_calls' : 'stop',
          toolCalls: first ? [{ id: 'hertzbeat-source-window', name: 'get_resource_observations',
            arguments: { resourceType: 'instance', resourceId: 101, hertzBeatSnapshot: true } }] : [],
          hasToolCalls: first, shouldExecuteTools: first, usage: { prompt_tokens: 100, completion_tokens: 20 },
        };
      },
    };
    const tools = new ToolRegistry();
    tools.register({ name: 'get_resource_observations', readOnly: true, requiresApproval: false, exclusive: true,
      concurrencySafe: false, description: 'Current native read', parameters: { type: 'object', properties: {} },
      execute: async () => { throw new Error('EXTERNAL_SNAPSHOT_MUST_NOT_FALL_BACK_TO_LOCAL_METRICS'); } });
    const executor = new InvestigationExecutor({ pool: () => db.pool, authorization: db.authorization,
      providerForPurpose: async () => provider, toolsForActor: () => tools,
      budget: { domain: 'hertzbeat-executor-fixture', policy: investigationBudgetConfiguration().policy } });
    await executor.execute({ investigationId: started.json().id, requestId: started.json().requestId, job: job!,
      context: { workerId: 'hertzbeat-fixture', fencingToken: job!.fencingToken, signal: new AbortController().signal } });
    expect(providerCalls).toBeGreaterThanOrEqual(2);
    expect(observedSourceReceipt).toBe(true);
    const [run] = await db.rows('SELECT result_json FROM agent_runs WHERE idempotency_key=?', [`investigation:${started.json().requestId}`]);
    expect(run.result_json.investigationExecution.tools['hertzbeat-source-window'].result).toMatchObject({
      data: { hertzBeatSnapshot: { members: [{ historical: { status: 'unsupported' } }] } },
    });
    // Reproduce a workbench rerun after the source-linked request failed.
    await db.rows("UPDATE agent_runs SET state='failed' WHERE idempotency_key = ?", [`investigation:${started.json().requestId}`]);
    expect((await http(`/group/${id}`)).json().investigationStatus).toBe('failed');
    const investigation = await db.bridge.storeFor(db.viewer).detail({ kind: 'user', id: db.viewer.userId }, started.json().id);
    const next = await db.bridge.admit(db.viewer, { investigationId: investigation.id, expectedVersion: investigation.version,
      idempotencyKey: 'hertzbeat-retry-fixture', message: 'Revise the original alert investigation.' });
    expect((await http(`/group/${id}`)).json().investigationStatus).toBe('queued');
    const nextJob = await jobs.claim('hertzbeat-fixture', 60, { types: ['investigation.execute'], exclude: false });
    expect(nextJob?.payload).toMatchObject({ investigationId: investigation.id, requestId: next.requestId });
    await executor.execute({ investigationId: investigation.id, requestId: next.requestId, job: nextJob!,
      context: { workerId: 'hertzbeat-fixture', fencingToken: nextJob!.fencingToken, signal: new AbortController().signal } });
    expect((await http(`/group/${id}`)).json()).toMatchObject({ investigationId: investigation.id, investigationStatus: 'completed' });
    expect((await http('?kind=group')).json().items[0]).toMatchObject({ investigationId: investigation.id, investigationStatus: 'completed' });
    expect((await http(path, db.tokens.viewer, 'POST')).json()).toMatchObject({
      investigationId: investigation.id, requestId: started.json().requestId, status: 'completed',
    });
    const memberId = detail.members[0].id;
    const memberLaunch = await http(`/alert/${memberId}/investigation`, db.tokens.viewer, 'POST');
    expect(memberLaunch.statusCode).toBe(202);
    const memberLink = { investigationId: memberLaunch.json().id, investigationStatus: 'queued' };
    expect(memberLink.investigationId).not.toBe(investigation.id);
    expect((await http(`/alert/${memberId}`)).json()).toMatchObject(memberLink);
    expect((await http(`/group/${id}`)).json()).toMatchObject({ investigationId: investigation.id,
      investigationStatus: 'completed', memberCount: 1, members: [{ id: memberId, ...memberLink }] });
    expect((await http('?kind=group')).json().items[0]).not.toHaveProperty('members');
    expect((await http(`/group/${id}`, db.tokens.operator)).json().members[0]).not.toHaveProperty('investigationId');
    await db.rows("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=101 AND p.code='chat:view'");
    const restricted = await http(`/group/${id}`);
    expect(restricted.statusCode).toBe(200);
    expect(restricted.json().members[0]).not.toHaveProperty('investigationId');
    await db.rows("INSERT INTO role_permissions (role_id,permission_id) SELECT 101,id FROM permissions WHERE code='chat:view'");
    upstream.set([{ ...visible, labels: { ...visible.labels, __monitor_id__: '99999' } }, hidden], [visible, hidden]);
    await createHertzBeatEventSync(options).run();
    expect((await http(`/group/${id}`)).statusCode).toBe(404);
    expect(await readHertzBeatInvestigationSource(db.pool, db.viewer, started.json().id)).toEqual(evidence);
    await db.rows('DELETE FROM instance_permissions WHERE user_id = 102 AND instance_id = 101');
    expect((await http(`/group/${id}`)).statusCode).toBe(404);
    await expect(readHertzBeatInvestigationSource(db.pool, db.viewer, started.json().id)).rejects.toMatchObject({ statusCode: 404 });
    await db.rows("INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (102, 101, 'read-only')");
    await db.rows("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=101 AND p.code='alert:view'");
    await expect(db.bridge.storeFor(db.viewer).detail({ kind: 'user', id: 102 }, started.json().id))
      .rejects.toMatchObject({ statusCode: 404 });
  }, 30_000);

  it('includes platform alerts and time-sorted groups only for a platform reader', async () => {
    await db.rows("INSERT IGNORE INTO role_permissions (role_id,permission_id) SELECT 101,id FROM permissions WHERE code='alert:view'");
    await db.rows("INSERT INTO role_permissions (role_id,permission_id) SELECT 106,id FROM permissions WHERE code='config:view'");
    const insert = async (upstreamId: number, started: number, rule: typeof platformRule) => {
      await db.rows(`INSERT INTO hertzbeat_alert_occurrences
        (source_id,upstream_id,started_ms,fingerprint_hash,source_status,severity,rule_id,binding_key,checked_ms,seen_generation)
        VALUES (?,?,?,?,'firing','critical',?,?,?,1)`,
      [sourceId, upstreamId, started, rule.key, rule.ruleId, rule.key, checkedAt]);
      await db.rows(`INSERT INTO hertzbeat_alert_groups (source_id,upstream_id,checked_ms,seen_generation) VALUES (?,?,?,1)`,
        [sourceId, upstreamId, checkedAt]);
      const [group] = await db.rows('SELECT id FROM hertzbeat_alert_groups WHERE source_id=? AND upstream_id=?', [sourceId, upstreamId]);
      const [alert] = await db.rows('SELECT id FROM hertzbeat_alert_occurrences WHERE source_id=? AND upstream_id=?', [sourceId, upstreamId]);
      await db.rows(`INSERT INTO hertzbeat_alert_group_members (group_id,upstream_id,started_ms,fingerprint_hash) VALUES (?,?,?,?)`,
        [group.id, upstreamId, started, rule.key]);
      return { alertId: Number(alert.id), groupId: Number(group.id) };
    };
    const resource = await insert(9101, since - 1000, rules[0]);
    const platform = await insert(9102, since - 2000, platformRule);
    const details = await http(`/alert/${platform.alertId}`, db.tokens.owner);
    expect(details.statusCode).toBe(200);
    expect(details.json()).toMatchObject({
      id: platform.alertId, title: platformRule.metricLabel, resource: { type: 'platform', id: 2 },
      sourceHref: 'https://hertzbeat.example/monitors/9011', investigationBlock: 'platform',
    });
    expect((await http(`/alert/${platform.alertId}`)).statusCode).toBe(404);
    expect((await http(`/group/${platform.groupId}`)).statusCode).toBe(404);
    expect((await http(`/alert/${platform.alertId}/investigation`, db.tokens.owner, 'POST')).statusCode).toBe(400);
    expect((await http('?kind=alert')).json().items.map((item: { id: number }) => item.id)).not.toContain(platform.alertId);
    const groupIds = (await http('?kind=group&groupStatus=open', db.tokens.owner)).json().items.map((group: { id: number }) => group.id);
    expect(groupIds.filter((id: number) => [resource.groupId, platform.groupId].includes(id))).toEqual([resource.groupId, platform.groupId]);
    expect((await http(`/group/${platform.groupId}`, db.tokens.owner)).json()).toMatchObject({
      memberCount: 1, investigationBlock: 'platform', members: [{ id: platform.alertId }],
    });
    const query = new URLSearchParams({ resource: 'instance:101', from: new Date(since - 3000).toISOString(), to: new Date(since).toISOString() });
    const scoped = await http(`?kind=alert&${query}`, db.tokens.owner);
    expect(scoped.json()).toMatchObject({ total: 1, items: [{ id: resource.alertId }] });
    await db.rows("INSERT IGNORE INTO role_permissions (role_id,permission_id) SELECT 106,id FROM permissions WHERE code='config:manage'");
    const pending = await insert(9103, checkedAt - 100, platformRule);
    await db.rows('UPDATE hertzbeat_alert_occurrences SET binding_key=NULL WHERE id=?', [pending.alertId]);
    const mappingQueue = () => http('?kind=unmapped&limit=50', db.tokens.owner);
    expect((await mappingQueue()).json().items).toEqual(expect.arrayContaining([expect.objectContaining({ id: pending.alertId })]));
    await db.rows("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=106 AND p.code='config:view'");
    expect((await http(`/alert/${platform.alertId}`, db.tokens.owner)).statusCode).toBe(404);
    const filtered = await mappingQueue();
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json().items.map((item: { id: number }) => item.id)).not.toContain(pending.alertId);
  });
  it('correlates receipt retries with exact alert occurrences and filters out unauthorized members', async () => {
    const startedAt = since + 2000;
    const oldFingerprint = digest('fixture-shared-fingerprint');
    const createOccurrence = async (upstreamId: number, started: number, key: Buffer, blocked = 0) => {
      await db.rows(`INSERT INTO hertzbeat_alert_occurrences (source_id, upstream_id, started_ms, fingerprint_hash,
        source_status, binding_key, checked_ms, seen_generation, verification_pending)
        VALUES (?, ?, ?, ?, 'firing', ?, ?, 1, ?)`, [sourceId, upstreamId, started, oldFingerprint, key, checkedAt, blocked]);
      const [row] = await db.rows('SELECT id FROM hertzbeat_alert_occurrences WHERE source_id=? AND upstream_id=? AND started_ms=?',
        [sourceId, upstreamId, started]);
      return Number(row.id);
    };
    const correct = await createOccurrence(90000, startedAt, rules[0].key);
    await createOccurrence(90000, startedAt + 1, rules[0].key);
    await createOccurrence(90001, startedAt, rules[1].key);
    await createOccurrence(90002, startedAt, rules[0].key, 2);
    await createOccurrence(90003, startedAt, rules[0].key);
    const member = (id: number, hash = oldFingerprint) => ({ id, startAt: startedAt, fingerprintHash: hash.toString('hex') });
    const payload = {
      attemptId: randomUUID(), channel: 'fixture-webhook', observedAt: Date.now(),
      outcome: 'unknown', httpStatus: null as number | null,
      members: [member(90000), member(90001), member(90002), member(90003, digest('different-fingerprint'))],
    };
    const post = (token: string, body = payload) => db.app.inject({
      method: 'POST', url: hertzBeatReceiptsPath, headers: { authorization: `Bearer ${token}` }, payload: body,
    });
    expect((await post(db.tokens.viewer)).statusCode).toBe(401);
    expect((await post(receiptToken, { ...payload, httpStatus: 200 })).statusCode).toBe(400);
    expect((await post(receiptToken)).statusCode).toBe(204);
    expect((await post(receiptToken, { ...payload, members: [...payload.members].reverse() })).statusCode).toBe(204);
    expect((await post(receiptToken, { ...payload, observedAt: payload.observedAt - 1 })).statusCode).toBe(409);
    expect((await db.rows('SELECT COUNT(*) AS count FROM hertzbeat_delivery_receipts'))[0].count).toBe(1);
    expect((await db.rows('SELECT COUNT(*) AS count FROM hertzbeat_delivery_receipt_members'))[0].count).toBe(4);
    const read = () => db.app.inject({ method: 'GET', url: hertzBeatReceiptsPath, headers: { authorization: `Bearer ${db.tokens.viewer}` } });
    const response = await read();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ enabled: true, nextOffset: null, items: [{
      alertId: correct, alertTitle: rules[0].metricLabel, startedAt, attemptId: payload.attemptId,
      channel: payload.channel, observedAt: payload.observedAt, outcome: 'unknown', httpStatus: null,
    }] });
    const formalApp = (await import('fastify')).default();
    try {
      const otherToken = randomBytes(32).toString('hex');
      const channelSettings = new Map([
        ['fixture-feishu', { label: '飞书告警', token: () => receiptToken }],
        ['other-channel', { label: '备用渠道', token: () => otherToken }],
      ]);
      const formal = { channels: new Set(channelSettings.keys()), channelSettings };
      registerHertzBeatReceiptIngest(formalApp, sourceId, () => db.pool, formal);
      registerHertzBeatEventRoutes(formalApp, createVerifyToken(db.secret, db.contexts), options, undefined, formal);
      const accepted = { ...payload, attemptId: randomUUID(), channel: 'fixture-feishu',
        outcome: 'accepted', httpStatus: 200, providerCode: 0 };
      const submit = (body: typeof accepted, channel: string, token = receiptToken) => formalApp.inject({
        method: 'POST', url: hertzBeatReceiptsPath,
        headers: { authorization: `Bearer ${token}`, 'x-slide-receipt-channel': channel }, payload: body,
      });
      expect((await submit(accepted, 'other-channel')).statusCode).toBe(401);
      expect((await submit(accepted, 'other-channel', otherToken)).statusCode).toBe(400);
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
    await db.rows('DELETE FROM instance_permissions WHERE user_id=102 AND instance_id=101');
    try { expect((await read()).json().items).toEqual([]); }
    finally { await db.rows("INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (102,101,'read-only')"); }
  });

  it('associates Tier 2 single alerts read-only, excludes platform/Tier 1/unmapped/list_active_alerts, and quarantines metadata conflicts', async () => {
    const rawSecret = ['tier2', 'Secr', 'et99'].join('');
    const alertNameWithSecret = ['Redis Down ', 'https://', 'ops', ':', rawSecret, '@cache.internal/?', 'token', '=', rawSecret].join('');
    const started = since + 500_000;
    const backfillCalls: number[] = [];
    const resolveMonitorApp = async (monitorId: number): Promise<string | null> => {
      backfillCalls.push(monitorId);
      if (monitorId === 502) return 'nginx';
      if (monitorId === 503) return 'mysql';
      return null;
    };
    const tier2Alerts: TestAlert[] = [
      {
        id: 81001,
        fingerprint: 'fp-tier2-redis-501',
        status: 'firing',
        startAt: started,
        activeAt: started,
        endAt: null,
        labels: {
          defineid: '77001',
          instance: '10.9.0.1:6379',
          severity: 'critical',
          alertname: alertNameWithSecret,
          db_name: '',
          __monitor_id__: '501',
          __app__: 'redis',
        } as any,
        content: 'untrusted-tier2-content',
      },
      {
        id: 81002,
        fingerprint: 'fp-tier2-nginx-502',
        status: 'firing',
        startAt: started - 1_000,
        activeAt: started - 1_000,
        endAt: null,
        labels: {
          defineid: '77002',
          instance: '10.9.0.2:80',
          severity: 'warning',
          alertname: 'Nginx 5xx Spike',
          db_name: '',
          __monitor_id__: '502',
        } as any,
        content: 'untrusted-tier2-content',
      },
      {
        id: 81003,
        fingerprint: 'fp-unmapped-tier1-mysql-503',
        status: 'firing',
        startAt: started - 2_000,
        activeAt: started - 2_000,
        endAt: null,
        labels: {
          defineid: '77003',
          instance: '10.9.0.3:3306',
          severity: 'warning',
          alertname: 'Unmapped MySQL Alert',
          db_name: '',
          __monitor_id__: '503',
        } as any,
        content: 'untrusted',
      },
      {
        id: 81004,
        fingerprint: 'fp-platform-probe-website-9011',
        status: 'firing',
        startAt: started - 3_000,
        activeAt: started - 3_000,
        endAt: null,
        labels: {
          defineid: '77004',
          instance: 'slide.fixture.invalid:443',
          severity: 'critical',
          alertname: 'Platform Probe Website',
          db_name: '',
          __monitor_id__: String(platformRule.binding.monitorId),
          __app__: 'website',
        } as any,
        content: 'untrusted',
      },
    ];
    upstream.set(tier2Alerts, []);
    checkedAt += 1000;
    const syncWithBackfill = createHertzBeatEventSync({ ...options, resolveMonitorApp });
    await syncWithBackfill.run();

    // 502 and 503 backfilled; platform probe 9011 already known from rules and skipped backfill
    expect(backfillCalls).toContain(502);
    expect(backfillCalls).toContain(503);
    expect(backfillCalls).not.toContain(platformRule.binding.monitorId);

    // Verify stored alert_name was sanitized at ingest
    const storedRows = await db.rows(
      'SELECT id, upstream_id, monitor_id, app, alert_name FROM hertzbeat_alert_occurrences WHERE source_id=? AND upstream_id IN (81001,81002,81003,81004) ORDER BY upstream_id',
      [sourceId],
    );
    expect(storedRows).toHaveLength(4);
    expect(storedRows[0]).toMatchObject({ upstream_id: 81001, monitor_id: 501, app: 'redis' });
    expect(String(storedRows[0].alert_name)).toContain('Redis Down');
    expect(String(storedRows[0].alert_name)).not.toContain(rawSecret);
    expect(storedRows[1]).toMatchObject({ upstream_id: 81002, monitor_id: 502, app: 'nginx', alert_name: 'Nginx 5xx Spike' });
    expect(storedRows[2]).toMatchObject({ upstream_id: 81003, monitor_id: 503, app: 'mysql' });
    const redisAlertId = Number(storedRows[0].id);
    const nginxAlertId = Number(storedRows[1].id);
    const unmappedMysqlId = Number(storedRows[2].id);
    const platformWebsiteId = Number(storedRows[3].id);

    // viewer (has alert:view + metric:view) sees 501 & 502 as tier2_monitor, never sees 503 (mysql) or 9011 (platform probe)
    const viewerList = await http('?kind=alert&limit=50', db.tokens.viewer);
    expect(viewerList.statusCode).toBe(200);
    const viewerItems = viewerList.json().items as Array<{ id: number; resource: unknown; investigationBlock?: string; title: string; sourceHref?: string }>;
    expect(viewerItems.find(i => i.id === redisAlertId)).toMatchObject({
      id: redisAlertId,
      resource: { type: 'tier2_monitor', id: 501, app: 'redis' },
      investigationBlock: 'tier2',
      sourceHref: 'https://hertzbeat.example/monitors/501',
    });
    expect(viewerItems.find(i => i.id === nginxAlertId)).toMatchObject({
      id: nginxAlertId,
      resource: { type: 'tier2_monitor', id: 502, app: 'nginx' },
      investigationBlock: 'tier2',
      title: 'Nginx 5xx Spike',
    });
    expect(viewerItems.map(i => i.id)).not.toContain(unmappedMysqlId);
    expect(viewerItems.map(i => i.id)).not.toContain(platformWebsiteId);
    expect(viewerList.body).not.toContain(rawSecret);

    // Detail readable & formal investigation launch strictly refused (400)
    const detail = await http(`/alert/${redisAlertId}`, db.tokens.viewer);
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      id: redisAlertId,
      resource: { type: 'tier2_monitor', id: 501, app: 'redis' },
      investigationBlock: 'tier2',
    });
    expect((await http(`/alert/${redisAlertId}/investigation`, db.tokens.viewer, 'POST')).statusCode).toBe(400);
    expect(await db.rows('SELECT COUNT(*) AS c FROM hertzbeat_alert_investigations WHERE event_id=?', [redisAlertId]))
      .toMatchObject([{ c: 0 }]);

    // kind=unmapped excludes associated Tier 2 alerts (501, 502) while retaining unmapped Tier 1 app alert (503)
    const unmapped = await http('?kind=unmapped&limit=50', db.tokens.owner);
    expect(unmapped.statusCode).toBe(200);
    const unmappedIds = (unmapped.json().items as Array<{ id: number }>).map(i => i.id);
    expect(unmappedIds).not.toContain(redisAlertId);
    expect(unmappedIds).not.toContain(nginxAlertId);
    expect(unmappedIds).toContain(unmappedMysqlId);

    // Scoped resource window never returns Tier 2 alerts
    const windowQuery = new URLSearchParams({
      resource: 'instance:101',
      from: new Date(started - 60_000).toISOString(),
      to: new Date(started + 60_000).toISOString(),
    });
    const scoped = await http(`?kind=alert&${windowQuery}`, db.tokens.viewer);
    expect(scoped.statusCode).toBe(200);
    expect((scoped.json().items as Array<{ id: number }>).map(i => i.id)).not.toContain(redisAlertId);

    // list_active_alerts path (readEventProfiles without tier2Filter) is never polluted by Tier 2 alerts
    const investigationProfiles = await readEventProfiles(
      db.pool as never,
      sourceId,
      'alert',
      rules,
      [...rules, platformRule],
      checkedAt,
      true,
      { offset: 0, limit: 50, status: 'open', confirmedFiring: true },
    );
    expect(investigationProfiles.map(p => p.item.id)).not.toContain(redisAlertId);
    expect(investigationProfiles.map(p => p.item.id)).not.toContain(nginxAlertId);

    // network-operator (only alert:view + network_devices:view) cannot see Tier 2 list or detail
    await db.rows("INSERT INTO users (id,username,password_hash) VALUES (104,'t11-netop','no-login')");
    await db.rows("INSERT INTO roles (id,name) VALUES (107,'t11-netop-role')");
    await db.rows("INSERT INTO role_permissions (role_id,permission_id) SELECT 107,id FROM permissions WHERE code IN ('alert:view','network_devices:view')");
    await db.rows('INSERT INTO user_roles (user_id,role_id) VALUES (104,107)');
    const netopActor = await db.contexts.loadActiveActor(104);
    const netopToken = signAccessToken(netopActor, db.secret);
    const netopList = await http('?kind=alert&limit=50', netopToken);
    expect(netopList.statusCode).toBe(200);
    expect((netopList.json().items as Array<{ id: number }>).map(i => i.id)).not.toContain(redisAlertId);
    expect((await http(`/alert/${redisAlertId}`, netopToken)).statusCode).toBe(404);

    // Granting config:view makes Tier 2 visible; revoking config:view immediately returns 404
    await db.rows("INSERT INTO role_permissions (role_id,permission_id) SELECT 107,id FROM permissions WHERE code='config:view'");
    const netopWithConfig = signAccessToken(await db.contexts.loadActiveActor(104), db.secret);
    expect((await http(`/alert/${redisAlertId}`, netopWithConfig)).statusCode).toBe(200);
    await db.rows("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=107 AND p.code='config:view'");
    expect((await http(`/alert/${redisAlertId}`, netopWithConfig)).statusCode).toBe(404);

    // Conflicting __monitor_id__ quarantines occurrence to alertAssociationBlocked and hides it
    checkedAt += 1000;
    upstream.set([{ ...tier2Alerts[0], labels: { ...tier2Alerts[0].labels, __monitor_id__: '999' } }], []);
    await syncWithBackfill.run();
    expect((await http(`/alert/${redisAlertId}`, db.tokens.viewer)).statusCode).toBe(404);
    expect(await db.rows('SELECT monitor_id, verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [redisAlertId]))
      .toMatchObject([{ monitor_id: 501, verification_pending: 2 }]);

    // Restoring matching __monitor_id__ and sending conflicting __app__ also quarantines
    checkedAt += 1000;
    upstream.set([{ ...tier2Alerts[0], labels: { ...tier2Alerts[0].labels, __app__: 'kafka' } }], []);
    await syncWithBackfill.run();
    expect((await http(`/alert/${redisAlertId}`, db.tokens.viewer)).statusCode).toBe(404);
    expect(await db.rows('SELECT app, verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [redisAlertId]))
      .toMatchObject([{ app: 'redis', verification_pending: 2 }]);

    // Tampered non-string __monitor_id__ or omitted __monitor_id__ MUST NOT unlock an existing quarantine
    checkedAt += 1000;
    upstream.set([{ ...tier2Alerts[0], labels: { ...tier2Alerts[0].labels, __monitor_id__: true } }], []);
    await syncWithBackfill.run();
    expect((await http(`/alert/${redisAlertId}`, db.tokens.viewer)).statusCode).toBe(404);
    expect(await db.rows('SELECT verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [redisAlertId]))
      .toMatchObject([{ verification_pending: 2 }]);

    const { __monitor_id__: _dropMon, ...labelsWithoutMonitorId } = tier2Alerts[0].labels;
    checkedAt += 1000;
    upstream.set([{ ...tier2Alerts[0], labels: labelsWithoutMonitorId }], []);
    await syncWithBackfill.run();
    expect((await http(`/alert/${redisAlertId}`, db.tokens.viewer)).statusCode).toBe(404);
    expect(await db.rows('SELECT verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [redisAlertId]))
      .toMatchObject([{ verification_pending: 2 }]);

    // On an unblocked Tier 2 alert (#502), invalid __app__ refuses backfill and quarantines; omitted __monitor_id__ quarantines
    const backfillCountBefore = backfillCalls.length;
    checkedAt += 1000;
    upstream.set([{ ...tier2Alerts[1], labels: { ...tier2Alerts[1].labels, __app__: '../evil' } }], []);
    await syncWithBackfill.run();
    expect(backfillCalls.length).toBe(backfillCountBefore);
    expect((await http(`/alert/${nginxAlertId}`, db.tokens.viewer)).statusCode).toBe(404);
    expect(await db.rows('SELECT app, verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [nginxAlertId]))
      .toMatchObject([{ app: 'nginx', verification_pending: 2 }]);

    // Even a valid poll on #502 without __app__ cannot unlock quarantine while app is null; only a matching app+monitorId can
    checkedAt += 1000;
    const syncWithoutBackfill = createHertzBeatEventSync({ ...options, resolveMonitorApp: async () => null });
    upstream.set([tier2Alerts[1]], []);
    await syncWithoutBackfill.run();
    expect((await http(`/alert/${nginxAlertId}`, db.tokens.viewer)).statusCode).toBe(404);
    expect(await db.rows('SELECT verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [nginxAlertId]))
      .toMatchObject([{ verification_pending: 2 }]);

    // Brand-new alert carrying direct-reader's !invalid sentinel or non-string __app__ starts quarantined (app NULL, pending=2)
    checkedAt += 1000;
    const tamperedNew: TestAlert[] = [
      {
        id: 81005,
        fingerprint: 'fp-tampered-app-sentinel',
        status: 'firing',
        startAt: started + 1_000,
        activeAt: started + 1_000,
        endAt: null,
        labels: {
          defineid: '77005',
          instance: '10.9.0.5:3306',
          severity: 'critical',
          alertname: 'Tampered App Sentinel',
          db_name: '',
          __monitor_id__: '503',
          __app__: '!invalid',
        },
        content: 'untrusted',
      },
      {
        id: 81006,
        fingerprint: 'fp-tampered-app-bool',
        status: 'firing',
        startAt: started + 2_000,
        activeAt: started + 2_000,
        endAt: null,
        labels: {
          defineid: '77006',
          instance: '10.9.0.6:6379',
          severity: 'critical',
          alertname: 'Tampered App Bool',
          db_name: '',
          __monitor_id__: '501',
          __app__: true,
        },
        content: 'untrusted',
      },
    ];
    upstream.set(tamperedNew, []);
    await syncWithBackfill.run();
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
    const resolveTier2Target: NonNullable<HertzBeatEventOptions['resolveTier2Target']> = async (alert, excludedMonitorIds) => {
      resolverCalls.push({
        ruleId: alert.ruleId,
        instance: alert.instance,
        excludedHasPlatform: excludedMonitorIds.has(platformRule.binding.monitorId),
      });
      if (alert.ruleId === 78001) return resolvedTarget;
      if (alert.ruleId === 78002) return { monitorId: 602, app: 'mysql' }; // Tier 1 app must be rejected by sync defense-in-depth
      if (alert.ruleId === 78003) return { monitorId: platformRule.binding.monitorId, app: 'website' }; // platform monitor must be rejected
      return null;
    };

    const realHbAlerts: TestAlert[] = [
      // Real Apache HertzBeat alert: no __monitor_id__, no __app__, only defineid + instance
      {
        id: 82001,
        fingerprint: 'fp-real-hb-tier2-web-601',
        status: 'firing',
        startAt: started,
        activeAt: started,
        endAt: null,
        labels: {
          defineid: '78001',
          instance: '127.0.0.1:59999',
          severity: 'critical',
          alertname: 'Real HB Website Down',
          db_name: '',
        },
        content: 'untrusted',
      },
      // Defense-in-depth: resolver returns Tier 1 app -> must NOT store monitor_id/app
      {
        id: 82002,
        fingerprint: 'fp-real-hb-tier1-app-reject',
        status: 'firing',
        startAt: started - 1_000,
        activeAt: started - 1_000,
        endAt: null,
        labels: {
          defineid: '78002',
          instance: '10.9.1.2:3306',
          severity: 'warning',
          alertname: 'Should Reject Tier1 App',
          db_name: '',
        },
        content: 'untrusted',
      },
      // Defense-in-depth: resolver returns platform probe monitorId -> must NOT store
      {
        id: 82003,
        fingerprint: 'fp-real-hb-platform-monitor-reject',
        status: 'firing',
        startAt: started - 2_000,
        activeAt: started - 2_000,
        endAt: null,
        labels: {
          defineid: '78003',
          instance: 'slide.fixture.invalid:443',
          severity: 'critical',
          alertname: 'Should Reject Platform Monitor',
          db_name: '',
        },
        content: 'untrusted',
      },
      // Configured platform ruleId failing matchAlertRule must NEVER invoke resolveTier2Target
      {
        id: 82004,
        fingerprint: 'fp-configured-platform-rule-skip',
        status: 'firing',
        startAt: started - 3_000,
        activeAt: started - 3_000,
        endAt: null,
        labels: {
          defineid: String(platformRule.ruleId),
          instance: 'wrong.instance:443',
          severity: 'critical',
          alertname: 'Configured Platform Rule',
          db_name: '',
        },
        content: 'untrusted',
      },
      // Tampered __monitor_id__ must NEVER fall back to resolveTier2Target and must quarantine
      {
        id: 82005,
        fingerprint: 'fp-tampered-monitor-label-skip',
        status: 'firing',
        startAt: started - 4_000,
        activeAt: started - 4_000,
        endAt: null,
        labels: {
          defineid: '78001',
          instance: '127.0.0.1:59999',
          severity: 'critical',
          alertname: 'Tampered Monitor Label',
          db_name: '',
          __monitor_id__: true,
        },
        content: 'untrusted',
      },
    ];

    const syncWithTargetResolver = createHertzBeatEventSync({ ...options, resolveTier2Target });
    upstream.set(realHbAlerts, []);
    checkedAt += 1000;
    await syncWithTargetResolver.run();

    // Configured platform ruleId and tampered __monitor_id__ skipped resolver
    expect(resolverCalls.map((c) => c.ruleId)).not.toContain(platformRule.ruleId);
    expect(resolverCalls.every((c) => c.excludedHasPlatform)).toBe(true);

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

    // Visible to viewer as Tier 2 read-only alert, refused formal investigation, excluded from unmapped
    const detail = await http(`/alert/${webEventId}`, db.tokens.viewer);
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      id: webEventId,
      title: 'Real HB Website Down',
      investigationBlock: 'tier2',
      resource: { type: 'tier2_monitor', id: 601, app: 'website' },
    });
    expect((await http(`/alert/${webEventId}/investigation`, db.tokens.viewer, 'POST')).statusCode).toBe(400);
    const unmapped = await http('?kind=unmapped&limit=50', db.tokens.owner);
    expect((unmapped.json().items as Array<{ id: number }>).map((i) => i.id)).not.toContain(webEventId);

    // Rule lookup failure quarantines (fail-closed -> 404); reverifying same target recovers cleanly
    resolvedTarget = null;
    checkedAt += 1000;
    upstream.set([realHbAlerts[0]], []);
    await syncWithTargetResolver.run();
    expect((await http(`/alert/${webEventId}`, db.tokens.viewer)).statusCode).toBe(404);
    expect(await db.rows('SELECT monitor_id, verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [webEventId]))
      .toMatchObject([{ monitor_id: 601, verification_pending: 2 }]);

    resolvedTarget = { monitorId: 601, app: 'website' };
    checkedAt += 1000;
    await syncWithTargetResolver.run();
    expect((await http(`/alert/${webEventId}`, db.tokens.viewer)).statusCode).toBe(200);

    // Conflicting resolved monitorId quarantines and retains original monitor_id=601
    resolvedTarget = { monitorId: 699, app: 'website' };
    checkedAt += 1000;
    await syncWithTargetResolver.run();
    expect((await http(`/alert/${webEventId}`, db.tokens.viewer)).statusCode).toBe(404);
    expect(await db.rows('SELECT monitor_id, verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [webEventId]))
      .toMatchObject([{ monitor_id: 601, verification_pending: 2 }]);

    // Quarantined row born with monitor_id=NULL (82005 from tampered __monitor_id__: true) MUST NEVER unlock
    // even if a subsequent poll removes __monitor_id__ and resolves a valid Tier 2 target
    resolvedTarget = { monitorId: 601, app: 'website' };
    const { __monitor_id__: _removedTamper, ...cleanedLabels } = realHbAlerts[4].labels;
    checkedAt += 1000;
    upstream.set([{ ...realHbAlerts[4], labels: cleanedLabels }], []);
    await syncWithTargetResolver.run();
    const tamperedId = Number(rows[4].id);
    expect((await http(`/alert/${tamperedId}`, db.tokens.viewer)).statusCode).toBe(404);
    expect(await db.rows('SELECT monitor_id, app, verification_pending FROM hertzbeat_alert_occurrences WHERE id=?', [tamperedId]))
      .toMatchObject([{ monitor_id: null, app: null, verification_pending: 2 }]);

    // Same-poll mixed __app__ on identical (ruleId, instance):
    // Alert with conflicting __app__='nginx' must NOT poison Alert with __app__=null AND must NOT inherit website/601
    checkedAt += 1000;
    const conflictingAppFirst: TestAlert = {
      id: 82006,
      fingerprint: 'fp-mixed-app-conflict',
      status: 'firing',
      startAt: started + 10_000,
      activeAt: started + 10_000,
      endAt: null,
      labels: {
        defineid: '78001',
        instance: '127.0.0.1:59999',
        severity: 'critical',
        alertname: 'Mixed App Conflict',
        db_name: '',
        __app__: 'nginx',
      },
      content: 'untrusted',
    };
    const cleanAlertSecond: TestAlert = {
      id: 82007,
      fingerprint: 'fp-mixed-app-clean',
      status: 'firing',
      startAt: started + 11_000,
      activeAt: started + 11_000,
      endAt: null,
      labels: {
        defineid: '78001',
        instance: '127.0.0.1:59999',
        severity: 'critical',
        alertname: 'Mixed App Clean',
        db_name: '',
      },
      content: 'untrusted',
    };
    upstream.set([conflictingAppFirst, cleanAlertSecond], []);
    await syncWithTargetResolver.run();
    const mixedRows = await db.rows(
      'SELECT id, upstream_id, monitor_id, app, verification_pending FROM hertzbeat_alert_occurrences WHERE source_id=? AND upstream_id IN (82006,82007) ORDER BY upstream_id',
      [sourceId],
    );
    expect(mixedRows).toMatchObject([
      // 82006 had __app__='nginx' conflicting with resolved 'website' -> monitor_id stays NULL, never spoofed as 601/website
      { upstream_id: 82006, monitor_id: null, app: 'nginx', verification_pending: 0 },
      // 82007 was NOT poisoned by 82006 and resolved cleanly to 601/website
      { upstream_id: 82007, monitor_id: 601, app: 'website', verification_pending: 0 },
    ]);
    expect((await http(`/alert/${Number(mixedRows[0].id)}`, db.tokens.viewer)).statusCode).toBe(404);
    expect((await http(`/alert/${Number(mixedRows[1].id)}`, db.tokens.viewer)).statusCode).toBe(200);
  });

});
