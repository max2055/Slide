import { randomUUID } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import Fastify from 'fastify';
import mysql, { type Pool } from 'mysql2/promise';
import nodemailer from 'nodemailer';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { actorContextService } from '../auth/actor-context.js';
import { requirePermission } from '../auth/require-permission.js';
import { encryptData } from '../db-connection.js';
import { NotificationService } from '../notification-service.js';
import * as outbound from '../security/outbound-policy.js';
import * as smtpOAuth from '../smtp-oauth2.js';
import { applyMigrationFiles, createMysqlTestSchema, type MysqlTestSchema } from '../../tests/helpers/index.js';
import { registerDeliveryRoutes } from './delivery-routes.js';
import { MysqlDeliveryStore } from './delivery-store.js';
import { deferred, smtpRecipient } from './delivery-test-recipients.js';
import { JobRegistry } from './job-registry.js';
import { registerNotificationHandlers } from './notification-handlers.js';
import { MysqlWorkflowStore, WorkerRuntime, type ClaimedJob, type JobExecutionContext } from './worker-runtime.js';

vi.mock('node:https', async importOriginal => {
  const actual = await importOriginal<typeof import('node:https')>();
  return { ...actual, request: vi.fn(actual.request) };
});

const port = Number(process.env.DELIVERY_TEST_MYSQL_PORT);
const ENC_KEY_ENV = ['ENCRYPTION', 'KEY'].join('_');
const PWD_KEY = ['pass', 'word'].join('');

describe.skipIf(!port)('delivery recovery with isolated MySQL and SMTP', () => {
  let schema: MysqlTestSchema, pool: Pool, secondPool: Pool, gate: MysqlDeliveryStore, workflows: MysqlWorkflowStore;
  const frozen = { channel: { id: 1, type: 'webhook', config: { webhook_url: 'https://receiver.example.test' }, enabled: true }, message: { text: 'frozen' } } as any;

  beforeAll(async () => {
    vi.stubEnv(ENC_KEY_ENV, '0123456789abcdef0123456789abcdef');
    schema = await createMysqlTestSchema({ port, prefix: 'delivery_recovery', password: process.env.DELIVERY_TEST_MYSQL_PASSWORD ?? '', connectionLimit: 8, schemaMode: 'none' });
    pool = schema.pool;
    secondPool = mysql.createPool(schema.options);
    for (const sql of [
      'CREATE TABLE report_configs (id INT PRIMARY KEY, format VARCHAR(32))',
      'CREATE TABLE notification_records (id INT AUTO_INCREMENT PRIMARY KEY, alert_id BIGINT, channel_id INT, status VARCHAR(32), sent_at DATETIME)',
      'CREATE TABLE users (id INT PRIMARY KEY, username VARCHAR(100), password_hash VARCHAR(255), status VARCHAR(20), session_version BIGINT)',
      'CREATE TABLE roles (id INT PRIMARY KEY, name VARCHAR(100))',
      'CREATE TABLE permissions (id INT PRIMARY KEY, code VARCHAR(100))',
      'CREATE TABLE user_roles (user_id INT, role_id INT, grant_expiry DATETIME)',
      'CREATE TABLE role_permissions (role_id INT, permission_id INT)',
      'CREATE TABLE instance_permissions (user_id INT, instance_id INT, access_level VARCHAR(20), grant_expiry DATETIME)',
      'CREATE TABLE reports (id INT PRIMARY KEY, instance_id INT)',
      'CREATE TABLE alerts (id INT PRIMARY KEY, instance_id INT)',
      "INSERT INTO users VALUES (7,'recovery-admin','not-a-login-hash','active',1),(8,'recovery-viewer','not-a-login-hash','active',1),(9,'recovery-scoped-manager','not-a-login-hash','active',1)",
      "INSERT INTO roles VALUES (1,'recovery-admin'),(2,'recovery-viewer'),(3,'recovery-scoped-manager')",
      "INSERT INTO permissions VALUES (1,'*'),(2,'notification:view'),(3,'instance:view'),(4,'notification:manage'),(5,'instance:manage')",
      'INSERT INTO user_roles VALUES (7,1,NULL),(8,2,NULL),(9,3,NULL)',
      'INSERT INTO role_permissions VALUES (1,1),(2,2),(2,3),(3,2),(3,3),(3,4),(3,5)',
      "INSERT INTO instance_permissions VALUES (8,9,'read-only',NULL),(9,9,'read-only',NULL)",
      'INSERT INTO reports VALUES (1,9)', 'INSERT INTO alerts VALUES (1,9)',
    ]) await pool.query(sql);
    await applyMigrationFiles(pool, ['032_workflow_outbox_jobs.sql', '036_notification_delivery_audit.sql', '041_report_notification_delivery.sql', '093_delivery_recovery.sql', '093_delivery_recovery.sql']);
  });

  beforeEach(async () => {
    await pool.query('DROP TRIGGER IF EXISTS fail_delivery_audit');
    await schema.clearTables(['notification_delivery_replays', 'notification_delivery_attempts', 'report_notification_deliveries', 'notification_delivery_states', 'notification_records', 'workflow_jobs', 'instance_permissions']);
    await pool.query("INSERT INTO instance_permissions VALUES (8,9,'read-only',NULL),(9,9,'read-only',NULL)");
    gate = new MysqlDeliveryStore(() => pool);
    workflows = new MysqlWorkflowStore(() => pool as any);
  });

  afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });
  afterAll(async () => { await secondPool?.end(); await schema?.close(); vi.unstubAllEnvs(); });

  const enqueue = async (type = 'report.notify', channelId = 1) => {
    const id = randomUUID();
    await workflows.enqueue({ id, type, schemaVersion: 1, payload: { reportId: 1, alertId: 1, channelId }, idempotencyKey: id, availableAt: new Date(Date.now() - 10000) });
    return id;
  };
  const claim = async (owner = 'a'): Promise<[ClaimedJob, JobExecutionContext]> => {
    const job = (await workflows.claim(owner, 30))!;
    expect(job).not.toBeNull();
    return [job, { workerId: owner, fencingToken: job.fencingToken, signal: new AbortController().signal }];
  };
  const setJobState = (id: string, state: 'retry' | 'dead_letter') =>
    pool.execute('UPDATE workflow_jobs SET state = ?, lease_expires_at = NULL WHERE id = ?', [state, id]);
  const registry = (channel: any, store = gate, service = new NotificationService()) => {
    const reg = new JobRegistry();
    registerNotificationHandlers(reg, {
      getAlertById: async () => ({ id: 1, level: 'warning', title: 'isolated', message: 'isolated', created_at: new Date() }) as any,
      getChannelById: async () => channel,
    }, service, {
      getReportById: async () => ({ id: 1, name: 'isolated', type: 'health', format: 'html', status: 'completed' }) as any,
    }, store);
    return reg;
  };
  const makeDeliveryApp = () => {
    const app = Fastify();
    registerDeliveryRoutes(app, {
      verifyToken: async req => {
        const role = req.headers['x-role'];
        if (role !== 'anonymous') {
          const userId = role === 'admin' ? 7 : role === 'scoped-manager' ? 9 : 8;
          (req as any).user = await actorContextService.revalidateActorOn(pool as any, { userId, sessionVersion: 1 } as any, req.id);
        }
      },
      requirePermission,
    }, gate);
    return app;
  };
  async function withLocalReceiver(handler: http.RequestListener, work: (localPort: number) => Promise<void>) {
    const server = http.createServer(handler);
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const localPort = (server.address() as { port: number }).port;
    vi.mocked(https.request).mockImplementation(((opts: any, cb: any) => http.request({ ...opts, protocol: 'http:', hostname: '127.0.0.1', port: localPort }, cb)) as any);
    try { await work(localPort); }
    finally { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
  }

  it('two independent connections grant only one send right, and cancelled acquisition sends nothing', async () => {
    const id = await enqueue(), [job, ctx] = await claim();
    const results = await Promise.allSettled([gate.acquire(job, ctx, frozen), new MysqlDeliveryStore(() => secondPool).acquire(job, ctx, frozen)]);
    expect(results.filter(r => r.status === 'fulfilled' && r.value)).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
    const cancelled = new AbortController(); cancelled.abort();
    await expect(gate.acquire(job, { ...ctx, signal: cancelled.signal }, frozen)).rejects.toThrow();
    const view = await gate.inspect(id);
    expect(view?.attempts).toHaveLength(1);
    expect(JSON.stringify(view)).not.toContain('receiver.example.test');
  });

  it.each(['report.notify'])('%s never resends after accepted SMTP then audit failure, including restart and occurrence replay', async type => {
    const smtp = await smtpRecipient();
    try {
      const id = await enqueue(type), [job, ctx] = await claim();
      await pool.query(type === 'notification.deliver'
        ? "CREATE TRIGGER fail_delivery_audit BEFORE INSERT ON notification_records FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'INJECTED_AUDIT_FAILURE'"
        : "CREATE TRIGGER fail_delivery_audit BEFORE UPDATE ON report_notification_deliveries FOR EACH ROW BEGIN IF NEW.status = 'sent' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'INJECTED_AUDIT_FAILURE'; END IF; END");
      await expect(registry(smtp.channel).execute(job, ctx)).rejects.toThrow('INJECTED_AUDIT_FAILURE');
      expect(smtp.messages).toHaveLength(1);
      expect((await gate.inspect(id))?.delivery.state).toBe('unknown');
      await setJobState(id, 'dead_letter');
      const adminActor = await actorContextService.revalidateActorOn(pool as any, { userId: 7, sessionVersion: 1 } as any, 'test-replay-unknown');
      await expect(gate.replay(id, adminActor, 'attempted replay on unknown')).rejects.toMatchObject({ code: 'DELIVERY_RECOVERY_CONFLICT', status: 409 });
      const duplicate = await enqueue(type), [retry, retryCtx] = await claim('b');
      await expect(registry(smtp.channel, new MysqlDeliveryStore(() => secondPool)).execute(retry, retryCtx)).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
      expect(smtp.messages).toHaveLength(1);
      expect((await gate.inspect(duplicate))?.delivery.state).toBe('unknown');
    } finally { await smtp.close(); }
  });

  it.each(['report.notify'])('two real workers: %s lease takeover during accepted SMTP cannot resend or let old worker finish', async type => {
    const ack = deferred<void>(), smtp = await smtpRecipient(ack.promise), id = await enqueue(type);
    const a = new WorkerRuntime(workflows, 'a', 30), b = new WorkerRuntime(new MysqlWorkflowStore(() => secondPool as any), 'b', 30);
    const prod = registry(smtp.channel), first = a.runOnce((j, c) => prod.execute(j, c));
    try {
      await Promise.race([smtp.received.promise, first.then(r => { throw new Error(`Worker ended before receipt: ${r}`); })]);
      await pool.execute('UPDATE workflow_jobs SET lease_expires_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE id = ?', [id]);
      expect(await b.runOnce((j, c) => prod.execute(j, c))).toBe('retry');
      ack.resolve(); await first;
      expect(smtp.messages).toHaveLength(1);
      const view = await gate.inspect(id);
      expect(view?.delivery.state).toBe('unknown');
      expect(view?.attempts.map(x => x.status)).toEqual(['unknown']);
    } finally { ack.resolve(); await first; await a.shutdown(); await b.shutdown(); await smtp.close(); }
  });

  it('SMTP accepted but response timeout is unknown and not retried', async () => {
    const ack = deferred<void>(), smtp = await smtpRecipient(ack.promise), orig = nodemailer.createTransport.bind(nodemailer);
    vi.spyOn(nodemailer, 'createTransport').mockImplementation(((opts: any) => orig({ ...opts, socketTimeout: 100 })) as any);
    try {
      const id = await enqueue(), [job, ctx] = await claim();
      await expect(registry(smtp.channel).execute(job, ctx)).rejects.toThrow('DELIVERY_TRANSPORT_UNCERTAIN');
      await expect(registry(smtp.channel).execute(job, ctx)).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
      expect(smtp.messages).toHaveLength(1);
      expect((await gate.inspect(id))?.delivery.state).toBe('unknown');
    } finally { ack.resolve(); await smtp.close(); }
  });

  it('sending committed then process crash is unknown, and stale completion cannot overwrite recovery', async () => {
    const id = await enqueue(), [job, ctx] = await claim(), send = (await gate.acquire(job, ctx, frozen))!;
    await pool.execute('UPDATE workflow_jobs SET lease_expires_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE id = ?', [id]);
    const view = (await gate.inspect(id))!;
    expect(view.delivery.state).toBe('unknown');
    await gate.recover(id, 7, { version: view.delivery.version, decision: 'sent', reason: 'confirmed', reconciliation: 'isolated receiver receipt' });
    await expect(gate.finish(job, ctx, send, 'sent')).rejects.toThrow('DELIVERY_LEASE_LOST');
    expect((await gate.inspect(id))?.decisions).toHaveLength(1);
  });

  it('pre-send failure is safely retryable and invokes no SMTP request', async () => {
    const smtp = await smtpRecipient();
    try {
      await enqueue(); const [job, ctx] = await claim();
      await expect(registry({ ...smtp.channel, config: {} }).execute(job, ctx)).rejects.toThrow('EMAIL_CONFIGURATION_INVALID');
      expect(smtp.messages).toHaveLength(0);
      expect((await gate.inspect(job.id))?.delivery.state).toBe('retryable');
      expect((await gate.inspect(job.id))?.attempts[0].error_code).toBe('DELIVERY_PREPARATION_FAILED');
      await setJobState(job.id, 'retry');
      const [retry, retryCtx] = await claim('b');
      await registry(smtp.channel).execute(retry, retryCtx);
      expect(smtp.messages).toHaveLength(1);
    } finally { await smtp.close(); }
  });

  it.each(['report.notify'].flatMap(type => [false, true].map(cancel => ({ type, cancel }))))('OAuth preparation permits a later real SMTP send: $type cancelled=$cancel', async ({ type, cancel }) => {
    const smtp = await smtpRecipient();
    const channel = {
      ...smtp.channel,
      config: { ...smtp.channel.config, [PWD_KEY]: undefined, smtp_auth: 'oauth2' as const, oauth2_tenant: 'consumers', oauth2_client_id: 'test-client', oauth2_refresh_token_encrypted: encryptData('test-refresh') },
    };
    const controller = new AbortController(), code = cancel ? 'SEND_CANCELLED' : 'EMAIL_DELIVERY_FAILED';
    const oauth = vi.spyOn(smtpOAuth, 'exchangeMicrosoftSmtpRefreshToken')
      .mockImplementationOnce(async () => { if (cancel) { controller.abort(new Error(code)); return { accessToken: 'test-access' } as any; } throw new Error('isolated OAuth failure'); })
      .mockResolvedValue({ accessToken: 'test-access' } as any);
    try {
      const id = await enqueue(type), [job, ctx] = await claim();
      await expect(registry(channel).execute(job, { ...ctx, signal: controller.signal })).rejects.toThrow(code);
      expect(smtp.messages).toHaveLength(0);
      expect((await gate.inspect(id))?.delivery).toMatchObject({ state: 'retryable', error_code: code });
      await setJobState(id, 'retry');
      const [retry, retryCtx] = await claim('b');
      await registry(channel).execute(retry, retryCtx);
      expect(oauth).toHaveBeenCalledTimes(2);
      expect(smtp.messages).toHaveLength(1);
      expect((await gate.inspect(id))?.delivery.state).toBe('sent');
      expect((await gate.inspect(id))?.attempts.map(a => a.status)).toEqual(['sent', 'failed']);
    } finally { await smtp.close(); }
  });

  it.each([false, true])('DNS preparation failure/cancellation retries through real HTTP: cancelled=%s', async cancel => {
    const received: string[] = [], controller = new AbortController(), realResolve = outbound.resolveOutboundTarget;
    const resolve = vi.spyOn(outbound, 'resolveOutboundTarget')
      .mockImplementationOnce(v => realResolve(v, { allowedHosts: ['receiver.example.test'], lookup: async () => { if (cancel) controller.abort(new Error('SEND_CANCELLED')); throw new Error('isolated resolver unavailable'); } }))
      .mockImplementation(async v => ({ url: new URL(v), addresses: ['127.0.0.1'] }));
    await withLocalReceiver((req, res) => { let body = ''; req.on('data', c => { body += c; }); req.on('end', () => { received.push(body); res.end('{}'); }); }, async () => {
      const id = await enqueue(), [job, ctx] = await claim(), code = cancel ? 'SEND_CANCELLED' : 'DNS_FAILED';
      await expect(registry(frozen.channel).execute(job, { ...ctx, signal: controller.signal })).rejects.toThrow(code);
      expect(received).toHaveLength(0);
      expect(https.request).not.toHaveBeenCalled();
      expect((await gate.inspect(id))?.delivery).toMatchObject({ state: 'retryable', error_code: code, idempotent_until: null });
      await setJobState(id, 'retry');
      const [retry, retryCtx] = await claim('b');
      await registry(frozen.channel).execute(retry, retryCtx);
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(received).toHaveLength(1);
      expect((await gate.inspect(id))?.delivery.state).toBe('sent');
      expect((await gate.inspect(id))?.attempts.map(a => a.status)).toEqual(['sent', 'failed']);
    });
  });

  it('a real preparation failure records neutral error in job and delivery, while retired alert delivery stays idle', async () => {
    const smtp = await smtpRecipient();
    try {
      const retiredId = await enqueue('notification.deliver'), runtime = new WorkerRuntime(workflows, 'fence-test', 30);
      expect(await runtime.runOnce((j, c) => registry(smtp.channel, gate).execute(j, c))).toBe('idle');
      expect(smtp.messages).toHaveLength(0);
      expect((await schema.rows('SELECT state, attempts FROM workflow_jobs WHERE id = ?', [retiredId]))[0]).toEqual({ state: 'queued', attempts: 0 });
      const id = await enqueue('report.notify'), failingService = new NotificationService();
      vi.spyOn(failingService, 'send').mockResolvedValueOnce({ success: false, error: 'raw transient smtp preparation failure' });
      const failingReg = registry(smtp.channel, gate, failingService);
      expect(await runtime.runOnce((j, c) => failingReg.execute(j, c))).toBe('retry');
      const view = (await gate.inspect(id))!;
      expect(view.delivery).toMatchObject({ state: 'retryable', error_code: 'DELIVERY_PREPARATION_FAILED' });
      expect(view.attempts[0].error_code).toBe('DELIVERY_PREPARATION_FAILED');
      expect((await schema.rows('SELECT last_error FROM workflow_jobs WHERE id = ?', [id]))[0].last_error).toBe(view.delivery.error_code);
      expect(smtp.messages).toHaveLength(0);
    } finally { await smtp.close(); }
  });

  it('recovery API enforces admin, reason, reconciliation, CAS and explicit duplicate risk; replay does not reset audit identity', async () => {
    const id = await enqueue(), [job, ctx] = await claim(), send = (await gate.acquire(job, ctx, frozen))!;
    await gate.finish(job, ctx, send, 'unknown');
    await setJobState(id, 'dead_letter');
    const app = makeDeliveryApp();
    try {
      const url = `/api/notification/jobs/${id}/recover`;
      const res = await app.inject({ method: 'GET', url: `/api/notification/jobs/${id}/delivery` });
      expect(res.statusCode, res.body).toBe(200);
      const payload = { version: res.json().delivery.version, decision: 'retry', reason: 'reviewed', reconciliation: 'receiver could not confirm', acceptDuplicateRisk: true };
      expect((await app.inject({ method: 'POST', url, payload, headers: { 'x-role': 'anonymous' } })).statusCode).toBe(401);
      expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url, payload: { ...payload, reason: '' }, headers: { 'x-role': 'admin' } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url, payload: { ...payload, acceptDuplicateRisk: false }, headers: { 'x-role': 'admin' } })).statusCode).toBe(400);
      const replies = await Promise.all([1, 2].map(() => app.inject({ method: 'POST', url, payload, headers: { 'x-role': 'admin' } })));
      expect(replies.map(r => r.statusCode).sort()).toEqual([200, 409]);
      const [retry, retryCtx] = await claim('b');
      const next = await gate.acquire(retry, retryCtx, { ...frozen, message: { text: 'changed' } });
      expect(next?.request.message).toEqual({ text: 'frozen' });
      expect(next?.attemptId).not.toBe(send.attemptId);
      expect((await gate.inspect(id))?.attempts.map(a => a.attempt_number)).toEqual([2, 1]);
      expect((await gate.inspect(id))?.decisions).toHaveLength(1);
      await pool.execute('DELETE FROM instance_permissions WHERE user_id=8');
      expect((await app.inject({ method: 'GET', url: `/api/notification/jobs/${id}/delivery` })).statusCode).toBe(403);
    } finally { await app.close(); }
  });

  it('formal replay route enforces auth, resource scope, blocks non-replayable/retired dead-letters, and audits valid report replay', async () => {
    const unknownReport = await enqueue('report.notify', 1), [unknownJob, unknownCtx] = await claim('a');
    await gate.finish(unknownJob, unknownCtx, (await gate.acquire(unknownJob, unknownCtx, frozen))!, 'unknown');
    await setJobState(unknownReport, 'dead_letter');
    const retryableReport = await enqueue('report.notify', 2), [retryableJob, retryableCtx] = await claim('a');
    await gate.preflightFailed(retryableJob, retryableCtx);
    await setJobState(retryableReport, 'dead_letter');
    const blockedJobs: Array<{ id: string; state: string }> = [];
    for (const [idx, state] of (['sending', 'sent', 'skipped', 'failed'] as const).entries()) {
      const channelId = 10 + idx, blockedId = await enqueue('report.notify', channelId);
      await setJobState(blockedId, 'dead_letter');
      await pool.execute("INSERT INTO notification_delivery_states (business_key,kind,source_id,channel_id,state,workflow_job_id,fencing_token) VALUES (?,'report',1,?,?,?,1)", [`report:1:${channelId}`, channelId, state, blockedId]);
      blockedJobs.push({ id: blockedId, state });
    }
    const deadAlert = await enqueue('notification.deliver', 3);
    await setJobState(deadAlert, 'dead_letter');
    const app = makeDeliveryApp();
    try {
      const post = (jobId: string, payload: Record<string, unknown>, role?: string) =>
        app.inject({ method: 'POST', url: `/api/notification/jobs/${jobId}/replay`, payload, ...(role ? { headers: { 'x-role': role } } : {}) });
      const reason = { reason: 'destination recovered before send' };
      expect((await post(retryableReport, reason, 'anonymous')).statusCode).toBe(401);
      expect((await post(retryableReport, reason)).statusCode).toBe(403);
      const ro = await post(retryableReport, reason, 'scoped-manager');
      expect(ro.statusCode).toBe(403); expect(ro.json()).toEqual({ error: 'DELIVERY_FORBIDDEN' });
      expect((await post(retryableReport, { reason: '   ' }, 'admin')).statusCode).toBe(400);
      expect((await post(retryableReport, { ...reason, extra: true }, 'admin')).statusCode).toBe(400);
      for (const id of [unknownReport, ...blockedJobs.map(b => b.id)]) {
        const r = await post(id, reason, 'admin');
        expect(r.statusCode).toBe(409); expect(r.json()).toEqual({ error: 'DELIVERY_RECOVERY_CONFLICT' });
      }
      const cutover = await post(deadAlert, reason, 'admin');
      expect(cutover.statusCode).toBe(409); expect(cutover.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });
      await pool.execute("UPDATE instance_permissions SET access_level = 'read-write' WHERE user_id = 9 AND instance_id = 9");
      const ok = await post(retryableReport, reason, 'scoped-manager');
      expect(ok.statusCode, ok.body).toBe(200); expect(ok.json()).toEqual({ success: true, job_id: retryableReport, state: 'queued' });
      const dup = await post(retryableReport, reason, 'scoped-manager');
      expect(dup.statusCode).toBe(409); expect(dup.json()).toEqual({ error: 'DELIVERY_RECOVERY_CONFLICT' });
      const allIds = [unknownReport, retryableReport, deadAlert, ...blockedJobs.map(b => b.id)];
      expect(await schema.rows(`SELECT id, state, attempts FROM workflow_jobs WHERE id IN (${allIds.map(() => '?').join(', ')})`, allIds)).toEqual(expect.arrayContaining([
        { id: unknownReport, state: 'dead_letter', attempts: 1 }, { id: retryableReport, state: 'queued', attempts: 0 },
        { id: deadAlert, state: 'dead_letter', attempts: 0 }, ...blockedJobs.map(({ id }) => ({ id, state: 'dead_letter', attempts: 0 })),
      ]));
      expect(await schema.rows('SELECT workflow_job_id, actor_id, reason FROM notification_delivery_replays'))
        .toEqual([{ workflow_job_id: retryableReport, actor_id: 9, reason: 'destination recovered before send' }]);
    } finally { await app.close(); }
  });

  it('freezes the legacy claim and replay paths while still claiming a business report', async () => {
    const alert = await enqueue('notification.deliver'), deadAlert = await enqueue('notification.deliver', 2), report = await enqueue();
    await pool.execute("UPDATE workflow_jobs SET state = 'dead_letter' WHERE id = ?", [deadAlert]);
    vi.stubEnv('SLIDE_HERTZBEAT_MONITORING_CUTOVER', 'true');
    try {
      expect((await workflows.claim('cutover-worker', 30))?.id).toBe(report);
      const adminActor = await actorContextService.revalidateActorOn(pool as any, { userId: 7, sessionVersion: 1 } as any, 'test-replay-cutover');
      await expect(gate.replay(deadAlert, adminActor, 'attempted replay on retired alert')).rejects.toMatchObject({ code: 'SLIDE_MONITORING_CUTOVER', status: 409 });
      expect(await schema.rows('SELECT id,state,attempts FROM workflow_jobs WHERE id IN (?, ?)', [alert, deadAlert])).toEqual(expect.arrayContaining([
        { id: alert, state: 'queued', attempts: 0 }, { id: deadAlert, state: 'dead_letter', attempts: 0 },
      ]));
      expect((await workflows.observeQueue()).types.find(r => r.jobType === 'notification.deliver')?.ready).toBe(0);
    } finally { vi.stubEnv('SLIDE_HERTZBEAT_MONITORING_CUTOVER', undefined); }
  });

  it('legacy successful and uncertain sends remain protected after migration', async () => {
    const id = await enqueue();
    await pool.execute("INSERT INTO report_notification_deliveries (workflow_job_id,report_id,channel_id,attempt_number,status) VALUES (?,1,1,1,'failed')", [id]);
    const [job, ctx] = await claim();
    await expect(gate.acquire(job, ctx, frozen)).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
    expect((await gate.inspect(id))?.delivery.state).toBe('unknown');
  });

  it.each([true, false])('isolated HTTP receiver: contracted=%s retries freeze payload/key, ordinary webhooks remain unknown', async contracted => {
    const received: Array<{ key: string | undefined; body: string }> = [], effects = new Set<string>();
    vi.spyOn(outbound, 'resolveOutboundTarget').mockImplementation(async v => ({ url: new URL(v), addresses: ['127.0.0.1'] }));
    const channel = { ...frozen.channel, config: { ...frozen.channel.config, ...(contracted ? { idempotency_contract: 'receiver-deduplicates', idempotency_retention_seconds: 60 } : {}) } };
    await withLocalReceiver((req, res) => {
      let body = ''; req.on('data', c => { body += c; });
      req.on('end', () => {
        const key = req.headers['idempotency-key'] as string | undefined;
        received.push({ key, body }); effects.add(key ?? String(received.length));
        if (received.length === 1) res.destroy(); else { res.writeHead(200); res.end('{}'); }
      });
    }, async () => {
      const id = await enqueue(), [job, ctx] = await claim();
      await expect(registry(channel).execute(job, ctx)).rejects.toThrow('DELIVERY_TRANSPORT_UNCERTAIN');
      await setJobState(id, 'retry');
      const [retry, retryCtx] = await claim('b');
      const action = registry({ ...channel, config: { webhook_url: 'https://changed.example.test' } }).execute(retry, retryCtx);
      if (contracted) {
        await action;
        expect(received).toHaveLength(2); expect(received[1]).toEqual(received[0]);
        expect(received[0].key).toBe('report:1:1'); expect((await gate.inspect(id))?.delivery.state).toBe('sent');
      } else {
        await expect(action).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
        expect(received).toHaveLength(1); expect(received[0].key).toBeUndefined();
      }
      expect(effects.size).toBe(1);
    });
  });

  it('a pre-send DNS failure on an uncertain contracted retry cannot bypass retention expiry', async () => {
    const received: string[] = [];
    const resolve = vi.spyOn(outbound, 'resolveOutboundTarget').mockImplementation(async v => ({ url: new URL(v), addresses: ['127.0.0.1'] }));
    const channel = { ...frozen.channel, config: { ...frozen.channel.config, idempotency_contract: 'receiver-deduplicates', idempotency_retention_seconds: 60 } };
    await withLocalReceiver((req, res) => { let body = ''; req.on('data', c => { body += c; }); req.on('end', () => { received.push(body); res.destroy(); }); }, async () => {
      const id = await enqueue(), [job, ctx] = await claim();
      await expect(registry(channel).execute(job, ctx)).rejects.toThrow('DELIVERY_TRANSPORT_UNCERTAIN');
      expect(received).toHaveLength(1);
      await setJobState(id, 'retry');
      const [retry, retryCtx] = await claim('b');
      resolve.mockRejectedValueOnce(new outbound.OutboundPolicyError('DNS_FAILED'));
      await expect(registry(channel).execute(retry, retryCtx)).rejects.toThrow('DNS_FAILED');
      expect((await gate.inspect(id))?.delivery.state).toBe('unknown');
      await pool.execute('UPDATE notification_delivery_states SET idempotent_until = DATE_SUB(NOW(), INTERVAL 1 SECOND)');
      await expect(gate.acquire(retry, retryCtx, null)).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
      expect(received).toHaveLength(1);
    });
  });

  it('contract retention expiry forbids automatic retry', async () => {
    const id = await enqueue(), [job, ctx] = await claim();
    const request = { ...frozen, channel: { ...frozen.channel, config: { ...frozen.channel.config, idempotency_contract: 'receiver-deduplicates', idempotency_retention_seconds: 1 } } };
    const sending = (await gate.acquire(job, ctx, request))!;
    await gate.finish(job, ctx, sending, 'unknown');
    await pool.execute('UPDATE notification_delivery_states SET idempotent_until = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE business_key = ?', [sending.key]);
    await expect(gate.acquire(job, ctx, request)).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
    expect((await gate.inspect(id))?.attempts).toHaveLength(1);
  });

  it('cancellation immediately after acquiring the gate never opens SMTP', async () => {
    const smtp = await smtpRecipient();
    try {
      const id = await enqueue(), [job, ctx] = await claim(), cancelled = new AbortController(), origAcquire = gate.acquire.bind(gate);
      vi.spyOn(gate, 'acquire').mockImplementation(async (...args) => { const r = await origAcquire(...args); cancelled.abort(new Error('LEASE_CANCELLED')); return r; });
      await expect(registry(smtp.channel).execute(job, { ...ctx, signal: cancelled.signal })).rejects.toThrow('LEASE_CANCELLED');
      expect(smtp.messages).toHaveLength(0);
      await pool.execute('UPDATE workflow_jobs SET lease_expires_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE id = ?', [id]);
      expect((await gate.inspect(id))?.delivery).toMatchObject({ state: 'retryable', error_code: 'LEASE_CANCELLED' });
      vi.restoreAllMocks();
      await setJobState(id, 'retry');
      const [retry, retryCtx] = await claim('b');
      await registry(smtp.channel).execute(retry, retryCtx);
      expect(smtp.messages).toHaveLength(1);
    } finally { await smtp.close(); }
  });

  it.each(['sent', 'abandon'] as const)('recovery %s rejects active lease and settles both delivery and workflow after lease ends', async decision => {
    const id = await enqueue(), [job, ctx] = await claim();
    await gate.finish(job, ctx, (await gate.acquire(job, ctx, frozen))!, 'unknown');
    const input = { version: (await gate.inspect(id))!.delivery.version, decision, reason: 'operator reviewed', reconciliation: 'receiver log checked' };
    await expect(gate.recover(id, 7, input)).rejects.toThrow('DELIVERY_RECOVERY_CONFLICT');
    await setJobState(id, 'dead_letter');
    await gate.recover(id, 7, input);
    expect((await schema.rows('SELECT state FROM workflow_jobs WHERE id = ?', [id]))[0].state).toBe(decision === 'sent' ? 'completed' : 'cancelled');
    expect((await gate.inspect(id))?.delivery.state).toBe(decision === 'sent' ? 'sent' : 'failed');
    await expect(gate.recover(id, 7, input)).rejects.toThrow('DELIVERY_RECOVERY_CONFLICT');
  });

  it('preparation failure cannot erase legacy uncertainty on a later configuration fix', async () => {
    const id = await enqueue();
    await pool.execute("INSERT INTO report_notification_deliveries (workflow_job_id,report_id,channel_id,attempt_number,status) VALUES ('old',1,1,1,'started')");
    const [job, ctx] = await claim();
    await gate.preflightFailed(job, ctx);
    await setJobState(id, 'retry');
    const [retry, retryCtx] = await claim('b');
    await expect(gate.acquire(retry, retryCtx, frozen)).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
  });

  it('an explicitly approved retry can recover legacy uncertainty without a prior new-style attempt UUID', async () => {
    const id = await enqueue();
    await pool.execute("INSERT INTO report_notification_deliveries (workflow_job_id,report_id,channel_id,attempt_number,status) VALUES ('legacy',1,1,1,'started')");
    const [job, ctx] = await claim();
    await expect(gate.acquire(job, ctx, frozen)).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
    await setJobState(id, 'dead_letter');
    await gate.recover(id, 7, { version: (await gate.inspect(id))!.delivery.version, decision: 'retry', reason: 'reviewed migration', reconciliation: 'receiver cannot confirm old attempt', acceptDuplicateRisk: true });
    const [retry, retryCtx] = await claim('b');
    expect(await gate.acquire(retry, retryCtx, frozen)).not.toBeNull();
  });
});
