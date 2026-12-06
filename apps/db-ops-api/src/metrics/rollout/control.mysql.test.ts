import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MigrationRunner } from '../../migrations/runner.js';
import type { MigrationPool } from '../../migrations/types.js';
import { definitions, sample, identify } from '../../contracts/metrics/fixtures.js';
import { MysqlMetricStorage } from '../storage.js';
import { applyItemRetention, DEFAULT_RETENTION } from '../retention.js';
import { RetainedTrendStore } from '../consumers/retained-trends.js';
import { MetricStorageAdapter } from '../../migrations/metric-history/adapter.js';
import { RolloutControl, type Target } from './control.js';
import { MysqlFormalMetricStore } from './formal-store.js';
import { MysqlRolloutAlertPublicationGate, parseRolloutAlertFence } from './alert-publication-fence.js';

const port = Number(process.env.METRICS_TEST_MYSQL_PORT);
describe.skipIf(!port)('isolated formal rollout and alert replay', () => {
  let root: Pool, pool: Pool, control: RolloutControl, storage: MysqlMetricStorage;
  const database = `max76_${process.pid}`;
  const definition = definitions[0];
  const target: Target = { source: 'legacy', read: 'legacy', revision: 1,
    package: { id: 'fixture', version: '1.0.0', digest: `sha256:${'a'.repeat(64)}` } };
  const ticket = { source: 'legacy', generation: 1, revision: 1 };
  const observation = (seconds = 0, revision = 1) => identify({ ...sample(definition.id), resource_id: '1',
    observed_at: new Date(Date.parse('2026-09-01T00:01:00Z') + seconds * 1000).toISOString(),
    collected_at: new Date(Date.parse('2026-09-01T00:01:00Z') + seconds * 1000).toISOString(),
    stored_at: new Date(Date.parse('2026-09-01T00:01:00Z') + seconds * 1000).toISOString(),
    versions: { ...sample(definition.id).versions, config_revision: revision } });
  const series = observation();
  beforeAll(async () => {
    root = mysql.createPool({ host: '127.0.0.1', port, user: 'root', password: process.env.METRICS_TEST_MYSQL_PASSWORD ?? '' });
    await root.query(`CREATE DATABASE ${database}`);
    pool = mysql.createPool({ host: '127.0.0.1', port, user: 'root', password: process.env.METRICS_TEST_MYSQL_PASSWORD ?? '', database, connectionLimit: 24, timezone: '+05:30' });
    await new MigrationRunner(pool as unknown as MigrationPool).run();
    await pool.query("INSERT INTO database_instances (id, name, db_type, host, port, username, password_encrypted) VALUES (1, 'isolated', 'mysql', '127.0.0.1', 33376, 'fixture', 'fixture')");
    control = new RolloutControl(pool); storage = new MysqlMetricStorage(pool);
  }, 120000);
  afterAll(async () => { await pool?.end(); if (root) { await root.query(`DROP DATABASE IF EXISTS ${database}`); await root.end(); } });
  beforeEach(async () => {
    for (const table of ['metric_alert_transitions', 'metric_alert_state', 'alerts', 'metric_rollout', 'metric_publications',
      'metric_observations', 'metric_item_retention', 'metric_trend_receipts', 'metric_retained_trends',
      'metric_policy_bindings']) await pool.query(`DELETE FROM ${table}`);
    await pool.query("UPDATE database_instances SET name = 'isolated' WHERE id = 1");
    await control.initialize(series, target); await control.applied(series, ticket);
  });
  it('selects compatibility consumers only from a uniform applied formal source', async () => {
    const formal = new MysqlFormalMetricStore(pool), ref = { type: 'instance' as const, id: 1 };
    expect(await formal.sourceState({ type: 'instance', id: 999 })).toBe('pending');
    expect(await formal.sourceState(ref)).toBe('pending');
    await storage.write(observation(), definition);
    expect(await formal.sourceState(ref)).toBe('pending');
    await control.switch(series, 1, { ...target, source: 'semantic', read: 'semantic', revision: 2 });
    expect(await formal.sourceState(ref)).toBe('pending');
    await control.applied(series, { source: 'semantic', generation: 2, revision: 2 });
    expect(await formal.sourceState(ref)).toBe('semantic');
    const other = { ...series, metric: { ...series.metric, id: 'mysql.processlist.count' } };
    await control.initialize(other, target); await control.applied(other, ticket);
    expect(await formal.sourceState(ref)).toBe('pending');
    await control.switch(series, 2, { ...target, revision: 3 });
    expect(await formal.sourceState(ref)).toBe('pending');
    await control.applied(series, { source: 'legacy', generation: 3, revision: 3 });
    expect(await formal.sourceState(ref)).toBe('pending');
  });
  it('reads PostgreSQL health evidence only from the active source for the applied revision', async () => {
    const formal = new MysqlFormalMetricStore(pool);
    const ref = { type: 'instance' as const, id: 1 };
    await control.switch(series, 1, { ...target, source: 'semantic', read: 'semantic', revision: 2 });
    const appliedTicket = { source: 'semantic', generation: 2, revision: 2 };
    await control.applied(series, appliedTicket);
    const accepted = observation(1, 2);
    await control.publish(accepted, definition, appliedTicket);
    await storage.write(observation(2, 2), definition); // Normalized data alone carries no publication authority.
    const asOf = observation(3, 2).observed_at;
    const read = (revision: number) => formal.latestAppliedObservation(ref, series, asOf, revision);
    expect(await read(2)).toBeNull();

    // The new publication is pending while revision 2 still owns the active source.
    await pool.execute(`INSERT INTO metric_policy_bindings (resource_key, payload, capabilities)
      VALUES ('instance:1', ?, JSON_ARRAY())`, [JSON.stringify({ binding: { revision: 3 }, application: { applied_revision: 2 } })]);
    expect(await read(2)).toMatchObject({ id: accepted.id, versions: { config_revision: 2 } });
    expect(await read(3)).toBeNull();
    expect(await formal.latestAppliedObservation(ref, series, series.observed_at, 2)).toBeNull();

    await control.switch(series, 2, { ...target, revision: 3 });
    expect(await read(2)).toBeNull();
    expect(await storage.evidence(accepted.id)).toMatchObject({ status: 'available' });
  });
  it.each(['semantic', 'legacy'] as const)('MAX-519: %s first sample and rollback ignore the prior revision clock', async source => {
    const legacyWrite = vi.fn(async (c: import('mysql2/promise').PoolConnection) => {
      await c.execute("UPDATE database_instances SET name = 'published' WHERE id = 1");
    });
    const old = observation(2);
    await control.publish(old, definition, ticket, legacyWrite);
    await control.switch(series, 1, { ...target, source, read: source, revision: 2 });
    // Preserve the old authority as historical evidence across the switch.
    expect((await control.current(series)).latest).toEqual(old);
    const nextTicket = { source, generation: 2, revision: 2 };
    await control.applied(series, nextTicket);
    legacyWrite.mockClear();
    const first = observation(1, 2); // New collector is one second behind.
    if (source === 'legacy') {
      await expect(control.publish(first, definition, nextTicket, async c => {
        await c.execute("UPDATE database_instances SET name = 'failed-first' WHERE id = 1");
        throw new Error('first-write-fault');
      })).rejects.toThrow('first-write-fault');
      expect((await control.current(series)).latest).toEqual(old);
      expect((await pool.query<RowDataPacket[]>('SELECT name FROM database_instances WHERE id=1'))[0][0].name).toBe('published');
      expect((await pool.execute<RowDataPacket[]>('SELECT observation_id FROM metric_publications WHERE observation_id=?', [first.id]))[0]).toEqual([]);
    }
    await control.publish(first, definition, nextTicket, legacyWrite);
    expect((await control.current(series)).latest).toEqual(first);
    expect(legacyWrite).toHaveBeenCalledTimes(source === 'legacy' ? 1 : 0);
    if (source === 'semantic') expect(await control.latest(series, async () => null)).toEqual(first);
    await control.publish(observation(0, 2), definition, nextTicket, legacyWrite);
    await control.publish(first, definition, nextTicket, legacyWrite);
    expect((await control.current(series)).latest).toEqual(first);
    expect(legacyWrite).toHaveBeenCalledTimes(source === 'legacy' ? 1 : 0);
    await expect(control.publish(old, definition, ticket, legacyWrite)).rejects.toThrow('STALE_SOURCE');

    await control.switch(series, 2, { ...target, revision: 3 });
    await control.applied(series, { source: 'legacy', generation: 3, revision: 3 });
    legacyWrite.mockClear();
    const rolledBack = observation(-1, 3);
    await control.publish(rolledBack, definition, { source: 'legacy', generation: 3, revision: 3 }, legacyWrite);
    expect((await control.current(series)).latest).toEqual(rolledBack);
    expect(legacyWrite).toHaveBeenCalledTimes(1);
    expect((await pool.query<RowDataPacket[]>('SELECT name FROM database_instances WHERE id=1'))[0][0].name).toBe('published');
    const [publications] = await pool.query<RowDataPacket[]>('SELECT generation, observation_id FROM metric_publications ORDER BY generation, observation_id');
    expect(publications).toHaveLength(4);
    expect(publications.map(row => Number(row.generation))).toEqual([1, 2, 2, 3]);
    expect(await storage.evidence(old.id)).toMatchObject({ status: 'available' });
  });
  it('serializes competing switches, pending applied revision, late sources and rollback without deleting evidence', async () => {
    await control.publish(series, definition, ticket, async () => {});
    const next = { ...target, source: 'semantic', read: 'semantic' as const, revision: 2, package: { ...target.package, version: '2.0.0' } };
    const newer = (seconds: number) => identify({ ...observation(seconds, 2), versions: { ...observation(seconds, 2).versions, package_version: '2.0.0' } });
    const results = await Promise.allSettled([control.switch(series, 1, next), control.switch(series, 1, next)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(await control.current(series)).toMatchObject({ generation: 2, applied: null });
    const v2 = { source: 'semantic', generation: 2, revision: 2 };
    await expect(control.publish(newer(1), definition, v2)).rejects.toThrow('NOT_APPLIED');
    await expect(control.applied(series, ticket)).rejects.toThrow('STALE_SOURCE');
    await control.applied(series, v2);
    await expect(control.publish(observation(2), definition, ticket)).rejects.toThrow('STALE_SOURCE');
    await control.publish(newer(2), definition, v2);
    const before = await storage.range(series, '2026-09-01T00:00:00Z', '2026-09-01T00:02:00Z');
    await control.switch(series, 2, { ...target, revision: 3 });
    expect(await control.current(series)).toMatchObject({ package: target.package, revision: 3, read: 'legacy', generation: 3 });
    expect(await storage.range(series, '2026-09-01T00:00:00Z', '2026-09-01T00:02:00Z')).toEqual(before);
    expect(await control.latest(series, async () => ({ value: 12, observed_at: '2026-08-01T00:00:00Z' })))
      .toEqual({ value: 12, observed_at: '2026-08-01T00:00:00Z' });
  });
  it('shadow adapter never publishes or calls legacy writer; formal writes rollback together', async () => {
    let writes = 0;
    const adapter = new MetricStorageAdapter(storage, { read: 'semantic', write: 'shadow' }, { control, ticket });
    await adapter.write(series, definition, async () => { writes++; });
    expect(writes).toBe(0); expect((await control.current(series)).latest).toBeNull();
    await expect(control.publish(observation(1), definition, ticket, async c => {
      await c.execute('UPDATE database_instances SET name = ? WHERE id = 1', ['must-rollback']); throw new Error('fault');
    })).rejects.toThrow('fault');
    expect((await storage.range(series, '2026-09-01T00:00:00Z', '2026-09-01T00:02:00Z'))).toHaveLength(1);
    const [rows] = await pool.query<RowDataPacket[]>('SELECT name FROM database_instances WHERE id = 1');
    expect(rows[0].name).toBe('isolated');
  });
  it('formal consumers exclude shadow, pending revisions and rollback while retaining unknown evidence', async () => {
    const formal = new MysqlFormalMetricStore(pool);
    const from = '2026-09-01T00:00:00Z', to = '2026-09-01T00:02:00Z';
    await storage.write(observation(), definition);
    expect(await formal.queryWindow(series, from, to)).toEqual([]);
    expect(await formal.dimensions({ type: 'instance', id: 1 }, definition, from, to)).toEqual([]);
    await control.switch(series, 1, { ...target, source: 'semantic', read: 'semantic', revision: 2 });
    const t = { source: 'semantic', generation: 2, revision: 2 };
    expect(await formal.queryWindow(series, from, to)).toEqual([]);
    expect(await control.latest(series, async () => null)).toBeNull();
    await control.applied(series, t);
    await control.publish(observation(1, 2), definition, t);
    await storage.write(observation(2, 2), definition);
    expect((await formal.queryWindow(series, from, to)).map(o => o.id)).toEqual([observation(1, 2).id]);
    expect(await formal.dimensions({ type: 'instance', id: 1 }, definition, from, to)).toEqual([{}]);
    const unknown = identify({ ...observation(3, 2), value: null, quality: { status: 'unknown', reason: 'missing_input' } });
    await control.publish(unknown, definition, t);
    expect((await formal.queryWindow(series, from, to)).at(-1)).toMatchObject({ id: unknown.id, value: null });
    await control.switch(series, 2, { ...target, source: 'semantic', read: 'semantic', revision: 3 });
    expect(await control.latest(series, async () => null)).toBeNull();
    expect(await formal.queryWindow(series, from, to)).toEqual([]);
    await control.applied(series, { source: 'semantic', generation: 3, revision: 3 });
    expect(await control.latest(series, async () => null)).toBeNull();
    await control.switch(series, 3, { ...target, revision: 4 });
    expect(await formal.queryWindow(series, from, to)).toEqual([]);
    expect(await formal.dimensions({ type: 'instance', id: 1 }, definition, from, to)).toEqual([]);
    expect(await storage.range(series, from, to)).toHaveLength(4);
  });
  it('looks up published observations by primary key across the production character sets', async () => {
    await control.switch(series, 1, { ...target, source: 'semantic', read: 'semantic', revision: 2 });
    const t = { source: 'semantic', generation: 2, revision: 2 };
    await control.applied(series, t);
    const accepted = observation(1, 2);
    await control.publish(accepted, definition, t);
    // A populated observation history must not be scanned once for every publication.
    await pool.query(`INSERT INTO metric_observations
      (id, series_hash, stage, observed_at, stored_at, valid_value, payload, payload_hash)
      SELECT CONCAT('unrelated-', n), series_hash, stage, observed_at, stored_at, valid_value, payload, payload_hash
      FROM metric_observations CROSS JOIN JSON_TABLE(?, '$[*]' COLUMNS(n INT PATH '$')) numbers
      WHERE id = ?`, [JSON.stringify(Array.from({ length: 2048 }, (_, i) => i)), accepted.id]);
    await pool.query('ANALYZE TABLE metric_observations, metric_publications, metric_rollout');
    const execute = vi.spyOn(pool, 'execute'); // Calls through to the real MySQL pool.
    try {
      const formal = new MysqlFormalMetricStore(pool);
      expect(await formal.dimensions({ type: 'instance', id: 1 }, definition,
        '2026-09-01T00:00:00Z', '2026-09-01T00:02:00Z')).toEqual([{}]);
      const [sql, params] = execute.mock.calls[0];
      const [plan] = await pool.execute<RowDataPacket[]>(`EXPLAIN FORMAT=TRADITIONAL ${sql}`, params);
      expect(plan.find(row => row.table === 'o')).toMatchObject({ key: 'PRIMARY', type: 'eq_ref', rows: 1 });
    } finally { execute.mockRestore(); }
  });
  it.each(['uppercase', 'trailing-space', 'non-ascii'] as const)('rejects %s publication identifiers rather than matching a different byte sequence', async variant => {
    await control.switch(series, 1, { ...target, source: 'semantic', read: 'semantic', revision: 2 });
    const t = { source: 'semantic', generation: 2, revision: 2 };
    await control.applied(series, t);
    const accepted = observation(1, 2);
    await control.publish(accepted, definition, t);
    const id = variant === 'uppercase' ? accepted.id.toUpperCase()
      : variant === 'trailing-space' ? `${accepted.id} ` : `${accepted.id}é`;
    await pool.execute('UPDATE metric_publications SET observation_id = ?', [id]);
    const formal = new MysqlFormalMetricStore(pool);
    expect(await formal.dimensions({ type: 'instance', id: 1 }, definition,
      '2026-09-01T00:00:00Z', '2026-09-01T00:02:00Z')).toEqual([]);
  });
  it('20 concurrent repeats create one real alert; recovery and old-window replay cannot refire', async () => {
    await control.publish(series, definition, ticket, async () => {});
    const input = { rule: 'rule-1', ruleVersion: '1', observationId: series.id, windowEnd: Date.parse(series.observed_at),
      state: 'firing' as const, value: 3600, title: 'isolated test', level: 'warning' as const };
    const result = await Promise.all(Array.from({ length: 20 }, () => control.transition(series, ticket, input)));
    expect(result.filter(Boolean)).toHaveLength(1);
    expect(await control.transition(series, ticket, { ...input, state: 'unknown', windowEnd: input.windowEnd + 1000 })).toBe(false);
    expect(await control.transition(series, ticket, { ...input, state: 'healthy', windowEnd: input.windowEnd + 2000 })).toBe(true);
    expect(await control.transition(series, ticket, input)).toBe(false);
    const [alerts] = await pool.query<RowDataPacket[]>('SELECT status FROM alerts');
    expect(alerts).toHaveLength(1); expect(alerts[0].status).toBe('resolved');
    const [transitions] = await pool.query<RowDataPacket[]>('SELECT * FROM metric_alert_transitions');
    expect(transitions).toHaveLength(2);
  });
  it('holds cutover behind an in-flight alert publication and rejects the queued old generation afterwards', async () => {
    await control.publish(series, definition, ticket, async () => {});
    await control.transition(series, ticket, { rule: 'notify', ruleVersion: '1', observationId: series.id,
      windowEnd: Date.parse(series.observed_at), state: 'firing', value: 3600, title: 'notify', level: 'warning' });
    const [alerts] = await pool.query<RowDataPacket[]>('SELECT id, source, tags FROM alerts');
    const alertId = Number(alerts[0].id);
    const fence = parseRolloutAlertFence({ source: alerts[0].source, tags: alerts[0].tags })!;
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const gate = new MysqlRolloutAlertPublicationGate(() => pool);
    const publication = gate.run(alertId, fence, async () => { started(); await held; });
    await entered;
    let switched = false;
    const cutover = control.switch(series, 1, { ...target, source: 'semantic', read: 'semantic', revision: 2 })
      .then(result => { switched = true; return result; });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(switched).toBe(false);
    release();
    await expect(publication).resolves.toBe('published');
    await expect(cutover).resolves.toBe(2);
    const staleSend = vi.fn(async () => {});
    await expect(gate.run(alertId, fence, staleSend)).resolves.toBe('stale');
    expect(staleSend).not.toHaveBeenCalled();
  });
  it('rejects wrong revision and shadow evidence; rule versions have independent identities', async () => {
    await expect(control.publish(observation(0, 2), definition, ticket, async () => {})).rejects.toThrow('OBSERVATION_REVISION');
    await control.publish(series, definition, ticket, async () => {});
    const input = { rule: 'r', ruleVersion: '1', observationId: 'shadow', windowEnd: Date.parse(series.observed_at),
      state: 'firing' as const, value: 3600, title: 'isolated', level: 'warning' as const };
    await expect(control.transition(series, ticket, input)).rejects.toThrow('STALE_EVIDENCE');
    expect(await control.transition(series, ticket, { ...input, observationId: series.id })).toBe(true);
    expect(await control.transition(series, ticket, { ...input, observationId: series.id, ruleVersion: '2' })).toBe(true);
  });
  it('uses formal history and semantic evaluator; high shadow and missing quality cannot fire or recover', async () => {
    await control.switch(series, 1, { ...target, source: 'semantic', read: 'semantic', revision: 2 });
    const t = { source: 'semantic', generation: 2, revision: 2 }; await control.applied(series, t);
    const o = observation(0, 2); await control.publish(o, definition, t);
    const shadow = identify({ ...observation(1, 2), value: { encoding: 'float64' as const, value: 9999 } });
    await storage.write(shadow, definition);
    const query = { definition, from: o.observed_at, to: '2026-09-01T00:01:02.000Z', now: '2026-09-01T00:01:02.000Z',
      interval_ms: 60000, max_gap_ms: 300000, stale_after_ms: 120000, mode: 'last' as const, space: 'none' as const };
    const policy = { metric_id: definition.id, unit: definition.unit, operator: '>' as const, threshold: 3000,
      duration_seconds: 0, recovery_seconds: 0 };
    const rule = { id: 'semantic-rule', version: '1', title: 'semantic alert', level: 'warning' as const };
    const result = await control.evaluate(o, t, query, policy, rule);
    expect(result).toMatchObject({ state: 'firing', value: 3600, transitioned: true });
    expect(await control.evaluate(o, t, query, policy, rule)).toMatchObject({ transitioned: false });
    const history = await control.range(o, query.from, query.to, async () => []);
    expect(history).toHaveLength(1);
    const missing = identify({ ...observation(3, 2), value: null,
      quality: { status: 'unknown' as const, reason: 'missing_input' as const } });
    await control.publish(missing, definition, t);
    expect(await control.evaluate(o, t, { ...query, from: missing.observed_at, to: '2026-09-01T00:01:04.000Z', now: '2026-09-01T00:01:04.000Z' }, policy, rule))
      .toMatchObject({ state: 'unknown', recovery: false, transitioned: false });
  });
  it('retention removes expired evidence/history, preserves watermark and rejects replay after ledger pruning', async () => {
    await control.publish(series, definition, ticket, async () => {});
    const input = { rule: 'retained', ruleVersion: '1', observationId: series.id, windowEnd: Date.parse(series.observed_at),
      state: 'firing' as const, value: 3600, title: 'retention', level: 'warning' as const };
    expect(await control.transition(series, ticket, input)).toBe(true);
    // The evaluation watermark advances even when no new state transition is emitted.
    expect(await control.transition(series, ticket, { ...input, windowEnd: input.windowEnd + 1000 })).toBe(false);
    const future = () => new Date('2030-01-01T00:00:00Z');
    await new MysqlMetricStorage(pool, future).prune();
    const later = new RolloutControl(pool, undefined, future); await later.prune(); await later.prune();
    expect((await pool.query<RowDataPacket[]>('SELECT * FROM metric_publications'))[0]).toHaveLength(1);
    expect((await pool.query<RowDataPacket[]>('SELECT * FROM metric_alert_transitions'))[0]).toHaveLength(1);
    expect(await new MysqlMetricStorage(pool, future).evidence(series.id)).toMatchObject({ status: 'available' });
    expect(await later.transition(series, ticket, input)).toBe(false);
  });
  it('applies current retention independently by item and resource, with safe trend archiving and expiry', async () => {
    const clock = () => new Date('2026-09-01T03:00:00Z');
    const short = new MysqlMetricStorage(pool, clock, { ...DEFAULT_RETENTION, valueTypeMs: { uint64: 86400000 } });
    const formalTicket = { source: 'semantic', generation: 2, revision: 2 } as const;
    await control.switch(series, 1, { ...target, source: 'semantic', read: 'semantic', revision: 2 });
    await control.applied(series, formalTicket);
    const old = observation(0, 2), protectedLatest = observation(60, 2);
    await control.publish(old, definition, formalTicket);
    await control.publish(protectedLatest, definition, formalTicket);
    const otherResource = identify({ ...old, resource_id: '2' });
    const otherDefinition = definitions.find(entry => entry.id === 'mysql.cpu.heuristic_percent')!;
    const otherItem = identify({ ...sample(otherDefinition.id), resource_id: '1' });
    await storage.write(otherResource, definition);
    await storage.write(otherItem, otherDefinition);
    const [updated] = await pool.execute('UPDATE metric_observations SET stored_at = ?', ['2026-09-01 00:01:30.000']);
    expect(updated).toMatchObject({ affectedRows: 4 });

    const setPolicies = async (trends_ms?: number) => {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        await conn.query('SELECT id FROM metric_policy_lock WHERE id=1 FOR UPDATE');
        await applyItemRetention(conn, 'instance:1', [old.metric, otherItem.metric],
          trends_ms === undefined ? [] : [{ metric: old.metric, history_ms: 3600000, trends_ms }]);
        await conn.commit();
      } finally { conn.release(); }
    };
    await setPolicies(86400000);
    const formalStore = new MysqlFormalMetricStore(pool);
    const readHistory = () => formalStore.readObservationPage(series, '2026-09-01T00:00:00Z', clock().toISOString(), { limit: 20, after: null });
    const liveTrendPoints = () => formalStore.readStudyWindow(series, '2026-09-01T00:00:00Z', clock().toISOString(), clock());
    expect(await readHistory()).toMatchObject({ total: 0, observations: [] });
    expect(await liveTrendPoints()).toHaveLength(2);
    expect(await short.preview()).toMatchObject({ normalized: { count: 1 }, retainedTrends: { count: 0 } });
    await short.prune();
    expect(await short.evidence(old.id)).toEqual({ status: 'not_retained' });
    for (const item of [protectedLatest, otherResource, otherItem]) {
      expect(await short.evidence(item.id)).toMatchObject({ status: 'available' });
    }
    const retained = new RetainedTrendStore(pool, () => clock().getTime());
    const readTrends = () => retained.read(series, '2026-09-01T00:00:00Z', clock().toISOString());
    expect(await readTrends()).toMatchObject([{ bucket: { count: 1 } }]);

    await setPolicies(0);
    expect(await readTrends()).toEqual([]);
    expect(await liveTrendPoints()).toEqual([]);
    expect(await formalStore.latestObservations({ type: 'instance', id: 1 }, clock().toISOString()))
      .toMatchObject([{ id: protectedLatest.id }]);
    expect(await formalStore.readWindow(series, '2026-09-01T00:00:00Z', clock().toISOString()))
      .toMatchObject([{ id: protectedLatest.id }]);
    expect(await retained.withoutPreserved([old])).toEqual([old]);
    await short.prune();
    expect((await pool.query('SELECT 1 FROM metric_retained_trends'))[0]).toEqual([]);
    expect((await pool.query('SELECT 1 FROM metric_trend_receipts'))[0]).toEqual([]);
    await setPolicies();
    expect(await readHistory()).toMatchObject({ total: 1, observations: [{ id: protectedLatest.id }] });
  });
  it('alert write failure rolls back transition and state, permitting safe retry', async () => {
    const o = identify({ ...series, resource_id: '999999' });
    await control.initialize(o, target); await control.applied(o, ticket); await control.publish(o, definition, ticket, async () => {});
    await pool.query("CREATE TRIGGER max76_alert_fault BEFORE INSERT ON alerts FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected alert failure'");
    try {
      await expect(control.transition(o, ticket, { rule: 'fault', ruleVersion: '1', observationId: o.id,
        windowEnd: Date.parse(o.observed_at), state: 'firing', value: 3600, title: 'fault', level: 'warning' })).rejects.toThrow('ROLLOUT_ALERT_WRITE');
    } finally { await pool.query('DROP TRIGGER max76_alert_fault'); }
    expect((await pool.query<RowDataPacket[]>('SELECT * FROM metric_alert_transitions'))[0]).toHaveLength(0);
    expect((await pool.query<RowDataPacket[]>('SELECT * FROM metric_alert_state'))[0]).toHaveLength(0);
  });
});
