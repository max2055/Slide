import mysql, { type Pool, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { transpileModule } from 'typescript';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeEfficientMysqlFixtureSchema } from './testing/mysql-schema-fixture.js';
import { strictBody } from './utils/strict-body.js';
import { actorContextService, signAccessToken, type ActorContext } from './auth/actor-context.js';
import { createVerifyToken } from './auth-middleware.js';
import { registerEventReadRoutes } from './alert-event-access.js';
import { compileTriggerSnapshot } from './metrics/triggers/compile.js';
import { nextTriggerEpisode } from './metrics/triggers/episode.js';
import { hashOf } from './metrics/triggers/model.js';

const connection = vi.hoisted(() => ({ pool: null as Pool | null }));
vi.mock('./db-connection', () => ({ dbConnection: { getPool: () => connection.pool } }));
vi.mock('./alert-rca-service', () => ({ alertRCAService: {} }));
import { alertEventService as service } from './alert-event-service.js';

// Explicit disposable localhost port only; never application .env or production data.
const port = Number(process.env.ALERT_EVENT_TEST_MYSQL_PORT);
describe.skipIf(!port)('event transitions / isolated MySQL', () => {
  let admin: Pool, pool: Pool;
  let eventId: number, alertId: number;
  const database = `max118_events_${process.pid}`;

  beforeAll(async () => {
    const options = { host: '127.0.0.1', port, user: 'root', password: '' };
    admin = mysql.createPool(options);
    await admin.query(`CREATE DATABASE ${database}`);
    pool = mysql.createPool({ ...options, database, connectionLimit: 8 });
    await initializeEfficientMysqlFixtureSchema(pool, { ...options, database });
    connection.pool = pool;
  }, 120_000);

  afterAll(async () => {
    connection.pool = null;
    await pool?.end();
    if (admin) {
      await admin.query(`DROP DATABASE IF EXISTS ${database}`);
      await admin.end();
    }
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await pool.query('DROP TRIGGER IF EXISTS fail_log');
    await pool.query('DROP TRIGGER IF EXISTS fail_alert');
    for (const table of ['alert_event_logs', 'alert_event_members', 'alert_events', 'alerts']) await pool.query(`DELETE FROM ${table}`);
    const [event] = await pool.execute<any>("INSERT INTO alert_events (event_id, title, severity) VALUES (UUID(), 'fixture', 'warning')");
    eventId = event.insertId;
    const [alert] = await pool.execute<any>("INSERT INTO alerts (alert_type, level, title, message) VALUES ('performance', 'warning', 'fixture', 'fixture')");
    alertId = alert.insertId;
    await pool.execute('INSERT INTO alert_event_members (event_id, alert_id) VALUES (?, ?)', [eventId, alertId]);
  });

  async function snapshot() {
    const [events] = await pool.query<any[]>('SELECT * FROM alert_events WHERE id = ?', [eventId]);
    const [alerts] = await pool.query<any[]>('SELECT * FROM alerts WHERE id = ?', [alertId]);
    const [logs] = await pool.query<any[]>('SELECT * FROM alert_event_logs WHERE event_id = ? ORDER BY id', [eventId]);
    return { event: events[0], alert: alerts[0], logs };
  }

  async function resolved(verified = false) {
    expect(await service.resolveEvent(eventId, 'fixed', 41)).toMatchObject({ success: true });
    if (verified) expect(await service.verifyRecovery(eventId, 'operator checked the dashboard', 42)).toMatchObject({ success: true });
  }

  async function routeApp() {
    const app = Fastify();
    // Execute the actual server route registrations without booting unrelated jobs or user services.
    const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
    const routes = source.slice(source.indexOf("  fastify.post('/api/alerts/events/:id/investigate'"), source.indexOf("  if (!hertzBeatMonitoringCutover) fastify.post('/api/alerts/aggregate'"));
    expect(routes).toContain('/verify-recovery');
    expect(routes).toContain('/postmortem');
    const register = new Function('fastify', 'verifyToken', 'requirePermission', 'requireAlertEventAccess', 'alertEventService', 'strictBody', transpileModule(routes, {}).outputText);
    register(app, async (request: any) => { request.user = { userId: 77 }; }, () => async () => {}, async () => true, service, strictBody);
    return app;
  }

  it('HTTP routes preserve authenticated actor for investigate, resolve, verify and close; retries return 409', async () => {
    const app = await routeApp();
    try {
      for (const [action, payload] of [['investigate', undefined], ['resolve', { resolution_notes: 'fixed' }], ['verify-recovery', { reason: 'manual check' }], ['close', undefined]] as const) {
        const response = await app.inject({ method: 'POST', url: `/api/alerts/events/${eventId}/${action}`, payload });
        expect(response.statusCode).toBe(200);
        expect(response.json().success).toBe(true);
        const conflict = await app.inject({ method: 'POST', url: `/api/alerts/events/${eventId}/${action}`, payload });
        expect(conflict.statusCode).toBe(409);
        if (action === 'verify-recovery' || action === 'close') expect(conflict.json()).toMatchObject({ success: false, error: expect.any(String) });
      }
      const postmortemUrl = `/api/alerts/events/${eventId}/postmortem`;
      const invalid = await app.inject({ method: 'POST', url: postmortemUrl, payload: { postmortem: 'wrong', extra: true } });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toMatchObject({ error: expect.any(String) });
      const report = await app.inject({ method: 'POST', url: postmortemUrl, payload: { postmortem: 'reviewed recovery' } });
      expect(report.statusCode).toBe(200);
      expect(report.json()).toEqual({ success: true });
      const state = await snapshot();
      expect(state.event.status).toBe('closed');
      expect(state.logs.map(log => log.actor_id)).toEqual([77, 77, 77, 77, 77]);
      expect(state.logs.at(-1)?.details).toMatchObject({ action: 'postmortem_added', postmortem: 'reviewed recovery' });
    } finally { await app.close(); }
  });

  it.each([null, 1, {}, '', ' ', 'x'.repeat(1025)])('HTTP rejects invalid manual basis before mutating', async reason => {
    await resolved();
    const before = await snapshot();
    const app = await routeApp();
    try {
      expect((await app.inject({ method: 'POST', url: `/api/alerts/events/${eventId}/verify-recovery`, payload: { reason } })).statusCode).toBe(400);
      expect(await snapshot()).toEqual(before);
    } finally { await app.close(); }
  });

  const actions = {
    investigate: () => service.startInvestigation(eventId, 41),
    resolve: () => service.resolveEvent(eventId, 'fixed', 41),
    verify: () => service.verifyRecovery(eventId, 'operator checked the dashboard', 42),
    close: () => service.closeEvent(eventId, 43),
  };

  it.each(['investigate', 'resolve', 'verify', 'close'] as const)('%s rolls back event changes when its log fails', async action => {
    if (action === 'verify' || action === 'close') await resolved(action === 'close');
    const before = await snapshot();
    await pool.query("CREATE TRIGGER fail_log BEFORE INSERT ON alert_event_logs FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected log failure'");
    const result = await actions[action]();
    expect(result.success).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it('rolls back event and log when the associated alert update fails', async () => {
    const before = await snapshot();
    await pool.query("CREATE TRIGGER fail_alert BEFORE UPDATE ON alerts FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected alert failure'");
    expect((await actions.resolve()).success).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it.each(['investigate', 'resolve', 'verify', 'close'] as const)('two concurrent %s requests accept exactly one; retry conflicts without extra log', async action => {
    if (action === 'verify' || action === 'close') await resolved(action === 'close');
    const before = await snapshot();
    const results = await Promise.all([actions[action](), actions[action]()]);
    expect(results.filter(r => r.success)).toHaveLength(1);
    expect((await actions[action]()).success).toBe(false);
    expect((await snapshot()).logs).toHaveLength(before.logs.length + 1);
  });

  it('concurrent resolutions with different actors/bases preserve only the accepted result', async () => {
    const results = await Promise.all([service.resolveEvent(eventId, 'operator A', 41), service.resolveEvent(eventId, 'operator B', 42)]);
    expect(results.filter(r => r.success)).toHaveLength(1);
    const winner = results[0].success ? { actor: 41, notes: 'operator A' } : { actor: 42, notes: 'operator B' };
    const state = await snapshot();
    expect(state.event).toMatchObject({ resolved_by: winner.actor, resolution_notes: winner.notes });
    expect(state.logs).toHaveLength(1);
    expect(state.logs[0]).toMatchObject({ actor_id: winner.actor, details: { resolution_notes: winner.notes } });
  });

  it('automatic resolution commits atomically, keeps system actor null and still requires manual confirmation', async () => {
    await pool.execute("UPDATE alerts SET status = 'resolved' WHERE id = ?", [alertId]);
    const before = await snapshot();
    await pool.query("CREATE TRIGGER fail_log BEFORE INSERT ON alert_event_logs FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected log failure'");
    await service.autoResolveByAlert(alertId);
    expect(await snapshot()).toEqual(before);
    await pool.query('DROP TRIGGER fail_log');
    await service.autoResolveByAlert(alertId);
    const after = await snapshot();
    expect(after.event.status).toBe('resolved');
    expect(after.logs).toHaveLength(1);
    expect(after.logs[0]).toMatchObject({ actor_id: null, details: { action: 'auto_resolved' } });
    expect(after.event.verification_passed_at).toBeNull();
    expect((await actions.close()).success).toBe(false);
  });

  it('legacy confirmation fields remain readable and can satisfy the existing close gate without inventing an actor', async () => {
    await pool.execute("UPDATE alert_events SET status = 'resolved', verification_passed_at = NOW(), verification_reason = 'legacy' WHERE id = ?", [eventId]);
    expect(await actions.close()).toMatchObject({ success: true });
    expect((await snapshot()).event).toMatchObject({ status: 'closed', verification_actor_id: null, verification_reason: 'legacy' });
    expect((await snapshot()).logs[0].actor_id).toBe(43);
  });

  it('requires resolution then manual confirmation; preserves actor, reason and timestamp after close', async () => {
    expect((await actions.close()).success).toBe(false);
    expect((await actions.verify()).success).toBe(false);
    await resolved();
    expect((await actions.close()).success).toBe(false);
    expect(await actions.verify()).toMatchObject({ success: true });
    expect(await actions.close()).toMatchObject({ success: true });
    const state = await snapshot();
    expect(state.event).toMatchObject({ status: 'closed', resolved_by: 41, verification_actor_id: 42, verification_reason: 'operator checked the dashboard' });
    expect(state.event.verification_passed_at).toBeInstanceOf(Date);
    expect(state.alert.status).toBe('resolved');
    expect(state.logs.map(l => l.actor_id)).toEqual([41, 42, 43]);
    expect(state.logs[1].details).toMatchObject({ action: 'manual_recovery_confirmed', confirmation_type: 'manual', reason: state.event.verification_reason });
    expect((await actions.verify()).success).toBe(false);
    expect((await actions.resolve()).success).toBe(false);
    expect(await snapshot()).toEqual(state);
  });

  it('does not overwrite an earlier manual confirmation, even with another actor/reason', async () => {
    await resolved(true);
    const before = await snapshot();
    expect((await service.verifyRecovery(eventId, 'different', 43)).success).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it.each(['', '   ', 'x'.repeat(1025)])('rejects missing/oversized confirmation basis instead of silently truncating it', async reason => {
    await resolved();
    const before = await snapshot();
    expect((await service.verifyRecovery(eventId, reason, 42)).success).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it('requires a real actor for manual confirmation', async () => {
    await resolved();
    const before = await snapshot();
    expect((await service.verifyRecovery(eventId, 'checked')).success).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it('a delayed automatic resolution cannot reopen an event manually closed in the meantime', async () => {
    await pool.execute("UPDATE alerts SET status = 'resolved' WHERE id = ?", [alertId]);
    let selected!: () => void, release!: () => void;
    const selectedSignal = new Promise<void>(resolve => { selected = resolve; });
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const execute = pool.execute.bind(pool);
    vi.spyOn(pool, 'execute').mockImplementation((async (...args: any[]) => {
      const result = await (execute as any)(...args);
      if (String(args[0]).includes('SELECT DISTINCT m.event_id')) { selected(); await barrier; }
      return result;
    }) as any);
    const automatic = service.autoResolveByAlert(alertId);
    await selectedSignal;
    try {
      await resolved(true);
      expect(await actions.close()).toMatchObject({ success: true });
    } finally { release(); }
    await automatic;
    expect((await snapshot()).event.status).toBe('closed');
    expect((await snapshot()).logs).toHaveLength(3);
  });

  it('startup history inspection is dry-run and cannot infer historical resolution from current alert status', async () => {
    await pool.execute("UPDATE alerts SET status = 'resolved' WHERE id = ?", [alertId]);
    const before = await snapshot();
    expect(await service.retroactiveResolve()).toMatchObject({ resolved: 0, candidates: [eventId] });
    expect(await snapshot()).toEqual(before);
  });

  it('the delivered read-only audit lists current candidates and unproven legacy records without repairing them', async () => {
    const sql = readFileSync(new URL('../sql/audits/max118-alert-events-dry-run.sql', import.meta.url), 'utf8');
    await pool.execute("UPDATE alerts SET status = 'resolved' WHERE id = ?", [alertId]);
    const before = await snapshot();
    expect((await pool.query<any[]>(sql))[0]).toMatchObject([{ event_id: eventId, finding: 'current_members_resolved_history_unknown' }]);
    expect(await snapshot()).toEqual(before);
    await pool.execute("UPDATE alert_events SET status = 'closed', verification_passed_at = NOW() WHERE id = ?", [eventId]);
    const legacy = await snapshot();
    const [findings] = await pool.query<any[]>(sql);
    expect(findings.map(f => f.finding)).toEqual(['closed_without_close_log', 'confirmation_basis_or_actor_missing', 'confirmation_log_missing_or_mismatched', 'resolved_without_resolution_log']);
    expect(await snapshot()).toEqual(legacy);
  });

  it('#1122 searches template events by the authorized target name across pages', async () => {
    const addServer = async (port: number, label = 'Rack_17 server') => (await pool.execute<ResultSetHeader>(
      "INSERT INTO servers (host, port, label, os_type, credential_type, credential_encrypted) VALUES ('events-node.invalid', ?, ?, 'Other', 'key', 'fixture')",
      [port, label],
    ))[0].insertId;
    const addDevice = async (host: string) => (await pool.execute<ResultSetHeader>(
      "INSERT INTO network_devices (name, host) VALUES ('Rack_17 switch', ?)", [host],
    ))[0].insertId;
    const serverId = await addServer(22);
    const deniedServerId = await addServer(2222);
    const differentLabelServerId = await addServer(2223, 'RackX17 server');
    const deviceId = await addDevice('events-switch.invalid');
    const deniedDeviceId = await addDevice('other-switch.invalid');
    const openTemplateEvent = async (type: 'server' | 'network_device', id: number) => {
      const resource = { type, id: String(id) };
      const item = { template_id: 'event-search', item_id: 'metric', item_version: 1 };
      const metric = { id: type === 'server' ? 'linux.cpu.user_system_percent' : 'snmp.agent.uptime_seconds', semantic_version: '1.0.0' };
      const unit = type === 'server' ? '%' : 's';
      const identity = { resource, rule_id: 'test-threshold', version: 1, body_hash: hashOf('test-threshold'), scope: 'item:metric' };
      const snapshot = compileTriggerSnapshot({
        kind: 'trigger_candidate', internal: true, persisted: false, applied: false, effective: false, status: 'candidate',
        resource, config_revision: 1, plan_identity: hashOf(resource),
        templates: [{ template_id: item.template_id, version: 1, content_hash: hashOf(item) }],
        rules: [{
          rule_id: identity.rule_id, version: identity.version, body_hash: identity.body_hash, scope: identity.scope, item, metric, unit,
          dimensions: {}, decision: 'collect', parameters: [],
          problem: { node: 'compare', select: { aggregation: 'last' }, operator: '>', threshold: { kind: 'constant', value: 80 } },
          recovery_mode: 'problem_expression',
          quality: { accepted_quality: ['good'], min_coverage: 1, allow_estimated: false },
          clock: { stale_after_ms: 1000, nodata: { enabled: false } },
        }],
      });
      const episode = nextTriggerEpisode({
        identity, previous: null, evaluation: {
          rule: { rule_id: identity.rule_id, version: 1 }, scope: identity.scope, item, metric,
          business: 'problem', quality: 'good', problem_open: true, recovery: false, nodata: false, reason: 'problem',
          value: 91, dimensions: {}, series_count: 1, evaluated_at: new Date().toISOString(),
        },
      });
      if (!episode) throw new Error('Expected open template episode');
      const writer = await pool.getConnection();
      try {
        await writer.beginTransaction();
        await service.persistTemplateTransition(writer, null, episode, snapshot, { sample_ids: [], attempt_ids: [], unit, dimensions: {}, samples: [] });
        await writer.commit();
      } catch (error) {
        await writer.rollback();
        throw error;
      } finally { writer.release(); }
      const [[event]] = await pool.execute<RowDataPacket[]>(
        'SELECT e.id, e.server_id, e.network_device_id FROM metric_trigger_episodes ep JOIN alert_events e ON e.id = ep.event_id WHERE ep.episode_id = ?',
        [episode.episode_id],
      );
      expect(event).toMatchObject({ server_id: null, network_device_id: null });
      return Number(event.id);
    };
    const serverEvent = await openTemplateEvent('server', serverId);
    const deviceEvent = await openTemplateEvent('network_device', deviceId);
    const deniedServerEvent = await openTemplateEvent('server', deniedServerId);
    const deniedDeviceEvent = await openTemplateEvent('network_device', deniedDeviceId);
    const legacy = (await pool.execute<ResultSetHeader>(
      "INSERT INTO alert_events(event_id, title, severity, status, server_id) VALUES (UUID(), 'Legacy server event', 'critical', 'handled', ?)", [serverId],
    ))[0].insertId;
    const otherLabel = (await pool.execute<ResultSetHeader>(
      "INSERT INTO alert_events(event_id, title, severity, server_id) VALUES (UUID(), 'Other legacy server event', 'warning', ?)", [differentLabelServerId],
    ))[0].insertId;

    const [user] = await pool.execute<ResultSetHeader>("INSERT INTO users(username,password_hash) VALUES('event-search-reader','fixture')");
    const [role] = await pool.execute<ResultSetHeader>("INSERT INTO roles(name) VALUES('event-search-reader')");
    await pool.execute("INSERT INTO role_permissions(role_id, permission_id) SELECT ?, id FROM permissions WHERE code IN ('alert:view', 'servers:view', 'network_devices:view')", [role.insertId]);
    await pool.execute('INSERT INTO user_roles(user_id, role_id) VALUES (?, ?)', [user.insertId, role.insertId]);
    const actor = await actorContextService.loadActiveActor(user.insertId);
    const secret = randomUUID();
    const verifyToken = createVerifyToken(secret);
    const app = Fastify();
    await registerEventReadRoutes(app, async (request, reply) => {
      await verifyToken(request, reply);
      const authenticated = (request as typeof request & { user?: ActorContext }).user;
      if (authenticated && request.headers['x-test-restrict-resources'] === '1') {
        (request as typeof request & { user: ActorContext }).user = { ...authenticated,
          resourceBoundary: { instanceIds: [], serverIds: [serverId, differentLabelServerId], networkDeviceIds: [deviceId] } };
      }
    });
    const search = async (keyword: string, extra: Record<string, string> = {}, restricted = true) => {
      const query = new URLSearchParams({ keyword, ...extra });
      const response = await app.inject({ method: 'GET', url: `/api/alerts/events?${query}`, headers: {
        authorization: `Bearer ${signAccessToken(actor, secret)}`, ...(restricted ? { 'x-test-restrict-resources': '1' } : {}),
      } });
      expect(response.statusCode, response.body).toBe(200);
      const { items, total } = response.json<{ items: Array<{ id: number }>; total: number }>();
      return { ids: items.map(row => Number(row.id)), total: Number(total) };
    };
    try {
      const pages = [];
      for (const offset of ['0', '1', '2', '3']) pages.push(await search('Rack_17', { limit: '1', offset }));
      expect(pages.map(page => page.total)).toEqual([3, 3, 3, 3]);
      expect(pages.flatMap(page => page.ids)).toEqual([legacy, deviceEvent, serverEvent]);
      expect(pages[3].ids).toEqual([]);
      expect(await search('Rack_17 server', { severity: 'warning', status: 'open' })).toEqual({ ids: [serverEvent], total: 1 });
      expect(await search('events-node.invalid')).toEqual({ ids: [otherLabel, legacy, serverEvent], total: 3 });
      expect(await search('Rack_17 switch')).toEqual({ ids: [deviceEvent], total: 1 });
      expect(await search('Rack_17', {}, false)).toEqual({ ids: [legacy, deniedDeviceEvent, deniedServerEvent, deviceEvent, serverEvent], total: 5 });
      // A historical denormalized target cannot override the episode's authorized resource.
      await pool.execute('UPDATE alert_events SET server_id=? WHERE id=?', [serverId, deviceEvent]);
      const window = { from: new Date(Date.now() - 60_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() };
      expect(await search('events-node.invalid', { ...window, resource: `server:${serverId}` })).toEqual({ ids: [legacy, serverEvent], total: 2 });
      expect(await search('Rack_17 switch', { ...window, resource: `network_device:${deviceId}` })).toEqual({ ids: [deviceEvent], total: 1 });
    } finally { await app.close(); }
  });
});
