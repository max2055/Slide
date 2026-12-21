// This suite isolates delivery leases/fences; real maintenance persistence is exercised by e2e/max244-maintenance.ts.
vi.mock('../maintenance-notification.js', () => ({ notificationSuppressionReason: async () => null }));
import { readFileSync } from 'node:fs';
import * as https from 'node:https';
import * as http from 'node:http';
import * as outbound from '../security/outbound-policy.js';
import { randomUUID } from 'node:crypto';
import mysql, { type Pool } from 'mysql2/promise';
import Fastify from 'fastify';
import nodemailer from 'nodemailer';
import * as smtpOAuth from '../smtp-oauth2.js';
import { encryptData } from '../db-connection.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MysqlDeliveryStore } from './delivery-store.js';
import { MysqlWorkflowStore, WorkerRuntime, type ClaimedJob, type JobExecutionContext } from './worker-runtime.js';
import { JobRegistry } from './job-registry.js';
import { registerNotificationHandlers } from './notification-handlers.js';
import { registerDeliveryRoutes } from './delivery-routes.js';
import { requirePermission } from '../auth/require-permission.js';
import { actorContextService } from '../auth/actor-context.js';
import { NotificationService } from '../notification-service.js';
import { splitSqlStatements } from '../migrations/runner.js';
import { smtpRecipient, deferred } from './delivery-test-recipients.js';

vi.mock('node:https', async importOriginal => {
  const actual = await importOriginal<typeof import('node:https')>();
  return { ...actual, request: vi.fn(actual.request) };
});

// Explicit opt-in dedicated localhost MySQL, never application .env or real recipients.
const port = Number(process.env.DELIVERY_TEST_MYSQL_PORT);
describe.skipIf(!port)('delivery recovery with isolated MySQL and SMTP', () => {
  let admin: Pool;
  let pool: Pool;
  let secondPool: Pool;
  let gate: MysqlDeliveryStore;
  let workflows: MysqlWorkflowStore;
  const password = process.env.DELIVERY_TEST_MYSQL_PASSWORD ?? '';
  const database = `delivery_recovery_${process.pid}`;
  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_KEY', '0123456789abcdef0123456789abcdef');
    admin = mysql.createPool({ host: '127.0.0.1', timezone: 'Z', port, user: 'root', password });
    await admin.query(`CREATE DATABASE ${database}`);
    pool = mysql.createPool({ host: '127.0.0.1', timezone: 'Z', port, user: 'root', password, database, connectionLimit: 8 });
    secondPool = mysql.createPool({ host: '127.0.0.1', timezone: 'Z', port, user: 'root', password, database, connectionLimit: 8 });
    await pool.query('CREATE TABLE report_configs (id INT PRIMARY KEY, format VARCHAR(32))');
    await pool.query('CREATE TABLE notification_records (id INT AUTO_INCREMENT PRIMARY KEY, alert_id BIGINT, channel_id INT, status VARCHAR(32), sent_at DATETIME)');
    // The HTTP routes revalidate the actor and source resource on this real pool.
    for (const sql of [
      "CREATE TABLE users (id INT PRIMARY KEY, username VARCHAR(100), password_hash VARCHAR(255), status VARCHAR(20), session_version BIGINT)",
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
      'INSERT INTO reports VALUES (1,9)',
      'INSERT INTO alerts VALUES (1,9)',
    ]) await pool.query(sql);
    for (const file of ['032_workflow_outbox_jobs.sql', '036_notification_delivery_audit.sql', '041_report_notification_delivery.sql', '093_delivery_recovery.sql', '093_delivery_recovery.sql']) {
      for (const sql of splitSqlStatements(readFileSync(new URL(`../../sql/migrations/${file}`, import.meta.url), 'utf8'))) await pool.query(sql);
    }
  });
  beforeEach(async () => {
    await pool.query('DROP TRIGGER IF EXISTS fail_delivery_audit');
    for (const table of ['notification_delivery_replays', 'notification_delivery_attempts', 'report_notification_deliveries', 'notification_delivery_states', 'notification_records', 'workflow_jobs']) await pool.query(`DELETE FROM ${table}`);
    await pool.query('DELETE FROM instance_permissions');
    await pool.query("INSERT INTO instance_permissions VALUES (8,9,'read-only',NULL),(9,9,'read-only',NULL)");
    gate = new MysqlDeliveryStore(() => pool);
    workflows = new MysqlWorkflowStore(() => pool as any);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });
  afterAll(async () => { await pool?.end(); await secondPool?.end(); if (admin) { await admin.query(`DROP DATABASE ${database}`); await admin.end(); } vi.unstubAllEnvs(); });
  async function enqueue(type = 'report.notify', channelId = 1) {
    const id = randomUUID();
    await workflows.enqueue({ id, type, schemaVersion: 1, payload: { reportId: 1, alertId: 1, channelId }, idempotencyKey: id, availableAt: new Date(Date.now() - 10000) });
    return id;
  }
  async function claim(owner = 'a'): Promise<[ClaimedJob, JobExecutionContext]> {
    const job = (await workflows.claim(owner, 30))!;
    expect(job).not.toBeNull();
    return [job, { workerId: owner, fencingToken: job.fencingToken, signal: new AbortController().signal }];
  }
  function registry(channel: any, store = gate) {
    const registry = new JobRegistry();
    registerNotificationHandlers(registry, {
      getAlertById: async () => ({ id: 1, level: 'warning', title: 'isolated', message: 'isolated', created_at: new Date() }) as any,
      getChannelById: async () => channel,
    }, new NotificationService(), {
      getReportById: async () => ({ id: 1, name: 'isolated', type: 'health', format: 'html', status: 'completed' }) as any,
    }, store);
    return registry;
  }
  const frozen = { channel: { id: 1, type: 'webhook', config: { webhook_url: 'https://receiver.example.test' }, enabled: true }, message: { text: 'frozen' } } as any;

  it('two independent connections grant only one send right, and cancelled acquisition sends nothing', async () => {
    const id = await enqueue();
    const [job, context] = await claim();
    const other = new MysqlDeliveryStore(() => secondPool);
    const results = await Promise.allSettled([gate.acquire(job, context, frozen), other.acquire(job, context, frozen)]);
    expect(results.filter(r => r.status === 'fulfilled' && r.value)).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
    const cancelled = new AbortController(); cancelled.abort();
    await expect(gate.acquire(job, { ...context, signal: cancelled.signal }, frozen)).rejects.toThrow();
    const view = await gate.inspect(id);
    expect(view?.attempts).toHaveLength(1);
    expect(JSON.stringify(view)).not.toContain('receiver.example.test');
  });

  it.each(['report.notify'])('%s never resends after accepted SMTP then audit failure, including restart and occurrence replay', async type => {
    const smtp = await smtpRecipient();
    try {
      const id = await enqueue(type);
      const [job, context] = await claim();
      await pool.query(type === 'notification.deliver'
        ? "CREATE TRIGGER fail_delivery_audit BEFORE INSERT ON notification_records FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'INJECTED_AUDIT_FAILURE'"
        : "CREATE TRIGGER fail_delivery_audit BEFORE UPDATE ON report_notification_deliveries FOR EACH ROW BEGIN IF NEW.status = 'sent' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'INJECTED_AUDIT_FAILURE'; END IF; END");
      await expect(registry(smtp.channel).execute(job, context)).rejects.toThrow('INJECTED_AUDIT_FAILURE');
      expect(smtp.messages).toHaveLength(1);
      expect((await gate.inspect(id))?.delivery.state).toBe('unknown');
      await pool.execute("UPDATE workflow_jobs SET state = 'dead_letter', lease_expires_at = NULL WHERE id = ?", [id]);
      const adminActor = await actorContextService.revalidateActorOn(pool as any, { userId: 7, sessionVersion: 1 } as any, 'test-replay-unknown');
      await expect(gate.replay(id, adminActor, 'attempted replay on unknown')).rejects.toMatchObject({ code: 'DELIVERY_RECOVERY_CONFLICT', status: 409 });
      // Independent job for the same business occurrence cannot bypass the gate either.
      const duplicate = await enqueue(type);
      const [retry, retryContext] = await claim('b');
      await expect(registry(smtp.channel, new MysqlDeliveryStore(() => secondPool)).execute(retry, retryContext)).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
      expect(smtp.messages).toHaveLength(1);
      expect((await gate.inspect(duplicate))?.delivery.state).toBe('unknown');
    } finally { await smtp.close(); }
  });

  it.each(['report.notify'])('two real workers: %s lease takeover during accepted SMTP cannot resend or let old worker finish', async type => {
    const acknowledgement = deferred<void>();
    const smtp = await smtpRecipient(acknowledgement.promise);
    const id = await enqueue(type);
    const a = new WorkerRuntime(workflows, 'a', 30);
    const b = new WorkerRuntime(new MysqlWorkflowStore(() => secondPool as any), 'b', 30);
    const production = registry(smtp.channel);
    const first = a.runOnce((job, context) => production.execute(job, context));
    try {
      await Promise.race([smtp.received.promise, first.then(result => { throw new Error(`Worker ended before receipt: ${result}`); })]);
      await pool.execute('UPDATE workflow_jobs SET lease_expires_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE id = ?', [id]);
      expect(await b.runOnce((job, context) => production.execute(job, context))).toBe('retry');
      acknowledgement.resolve();
      await first;
      expect(smtp.messages).toHaveLength(1);
      const view = await gate.inspect(id);
      expect(view?.delivery.state).toBe('unknown');
      expect(view?.attempts.map(a => a.status)).toEqual(['unknown']);
    } finally { acknowledgement.resolve(); await first; await a.shutdown(); await b.shutdown(); await smtp.close(); }
  });

  it('SMTP accepted but response timeout is unknown and not retried', async () => {
    const acknowledgement = deferred<void>();
    const smtp = await smtpRecipient(acknowledgement.promise);
    const original = nodemailer.createTransport.bind(nodemailer);
    vi.spyOn(nodemailer, 'createTransport').mockImplementation(((options: any) => original({ ...options, socketTimeout: 100 })) as any);
    try {
      const id = await enqueue();
      const [job, context] = await claim();
      await expect(registry(smtp.channel).execute(job, context)).rejects.toThrow('DELIVERY_TRANSPORT_UNCERTAIN');
      await expect(registry(smtp.channel).execute(job, context)).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
      expect(smtp.messages).toHaveLength(1);
      expect((await gate.inspect(id))?.delivery.state).toBe('unknown');
    } finally { acknowledgement.resolve(); await smtp.close(); }
  });

  it('sending committed then process crash is unknown, and stale completion cannot overwrite recovery', async () => {
    const id = await enqueue();
    const [job, context] = await claim();
    const send = (await gate.acquire(job, context, frozen))!;
    await pool.execute('UPDATE workflow_jobs SET lease_expires_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE id = ?', [id]);
    const view = (await gate.inspect(id))!;
    expect(view.delivery.state).toBe('unknown');
    await gate.recover(id, 7, { version: view.delivery.version, decision: 'sent', reason: 'confirmed', reconciliation: 'isolated receiver receipt' });
    await expect(gate.finish(job, context, send, 'sent')).rejects.toThrow('DELIVERY_LEASE_LOST');
    expect((await gate.inspect(id))?.decisions).toHaveLength(1);
  });

  it('pre-send failure is safely retryable and invokes no SMTP request', async () => {
    const smtp = await smtpRecipient();
    try {
      await enqueue();
      const [job, context] = await claim();
      await expect(registry({ ...smtp.channel, config: {} }).execute(job, context)).rejects.toThrow('EMAIL_CONFIGURATION_INVALID');
      expect(smtp.messages).toHaveLength(0);
      expect((await gate.inspect(job.id))?.delivery.state).toBe('retryable');
      expect((await gate.inspect(job.id))?.attempts[0].error_code).toBe('DELIVERY_PREPARATION_FAILED');
      await pool.execute("UPDATE workflow_jobs SET state = 'retry', lease_expires_at = NULL WHERE id = ?", [job.id]);
      const [retry, retryContext] = await claim('b');
      await registry(smtp.channel).execute(retry, retryContext);
      expect(smtp.messages).toHaveLength(1);
    } finally { await smtp.close(); }
  });

  // MAX-598 / #700: real SQL acquire/finish and real SMTP receive after OAuth recovers.
  it.each(['report.notify'].flatMap(type => [false, true].map(cancel => ({ type, cancel }))))('OAuth preparation permits a later real SMTP send: $type cancelled=$cancel', async ({ type, cancel }) => {
    const smtp = await smtpRecipient();
    const channel = { ...smtp.channel, config: { ...smtp.channel.config, password: undefined,
      smtp_auth: 'oauth2' as const, oauth2_tenant: 'consumers', oauth2_client_id: 'test-client',
      oauth2_refresh_token_encrypted: encryptData('test-refresh') } };
    const controller = new AbortController();
    const code = cancel ? 'SEND_CANCELLED' : 'EMAIL_DELIVERY_FAILED';
    const oauth = vi.spyOn(smtpOAuth, 'exchangeMicrosoftSmtpRefreshToken')
      .mockImplementationOnce(async () => {
        if (cancel) { controller.abort(new Error(code)); return { accessToken: 'test-access' } as any; }
        throw new Error('isolated OAuth failure');
      })
      .mockResolvedValue({ accessToken: 'test-access' } as any);
    try {
      const id = await enqueue(type);
      const [job, context] = await claim();
      await expect(registry(channel).execute(job, { ...context, signal: controller.signal })).rejects.toThrow(code);
      expect(smtp.messages).toHaveLength(0);
      expect((await gate.inspect(id))?.delivery).toMatchObject({ state: 'retryable', error_code: code });
      await pool.execute("UPDATE workflow_jobs SET state = 'retry', lease_expires_at = NULL WHERE id = ?", [id]);
      const [retry, retryContext] = await claim('b');
      await registry(channel).execute(retry, retryContext);
      expect(oauth).toHaveBeenCalledTimes(2);
      expect(smtp.messages).toHaveLength(1);
      expect((await gate.inspect(id))?.delivery.state).toBe('sent');
      expect((await gate.inspect(id))?.attempts.map(a => a.status)).toEqual(['sent', 'failed']);
    } finally { await smtp.close(); }
  });

  it.each([false, true])('DNS preparation failure/cancellation retries through real HTTP: cancelled=%s', async cancel => {
    const received: string[] = [];
    const server = http.createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => { received.push(body); response.end('{}'); });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const localPort = (server.address() as { port: number }).port;
    const controller = new AbortController();
    const realResolve = outbound.resolveOutboundTarget;
    const resolve = vi.spyOn(outbound, 'resolveOutboundTarget').mockImplementationOnce(value =>
      realResolve(value, { allowedHosts: ['receiver.example.test'], lookup: async () => {
        if (cancel) controller.abort(new Error('SEND_CANCELLED'));
        throw new Error('isolated resolver unavailable');
      } })).mockImplementation(async value => ({ url: new URL(value), addresses: ['127.0.0.1'] }));
    vi.mocked(https.request).mockImplementation(((options: any, callback: any) =>
      http.request({ ...options, protocol: 'http:', hostname: '127.0.0.1', port: localPort }, callback)) as any);
    try {
      const id = await enqueue();
      const [job, context] = await claim();
      const code = cancel ? 'SEND_CANCELLED' : 'DNS_FAILED';
      await expect(registry(frozen.channel).execute(job, { ...context, signal: controller.signal })).rejects.toThrow(code);
      expect(received).toHaveLength(0);
      expect(https.request).not.toHaveBeenCalled();
      expect((await gate.inspect(id))?.delivery).toMatchObject({ state: 'retryable', error_code: code, idempotent_until: null });
      await pool.execute("UPDATE workflow_jobs SET state = 'retry', lease_expires_at = NULL WHERE id = ?", [id]);
      const [retry, retryContext] = await claim('b');
      await registry(frozen.channel).execute(retry, retryContext);
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(received).toHaveLength(1);
      expect((await gate.inspect(id))?.delivery.state).toBe('sent');
      expect((await gate.inspect(id))?.attempts.map(a => a.status)).toEqual(['sent', 'failed']);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  // #630: actual preparation failure must agree in workflow and delivery audit, and retired alert delivery stays unclaimed.
  it('a real preparation failure records neutral error in job and delivery, while retired alert delivery stays idle', async () => {
    const smtp = await smtpRecipient();
    try {
      const retiredId = await enqueue('notification.deliver');
      const runtime = new WorkerRuntime(workflows, 'fence-test', 30);
      expect(await runtime.runOnce((job, context) => registry(smtp.channel, gate).execute(job, context))).toBe('idle');
      expect(smtp.messages).toHaveLength(0);
      const [retiredRows] = await pool.execute<any[]>('SELECT state, attempts FROM workflow_jobs WHERE id = ?', [retiredId]);
      expect(retiredRows[0]).toEqual({ state: 'queued', attempts: 0 });

      const id = await enqueue('report.notify');
      const failingService = new NotificationService();
      vi.spyOn(failingService, 'send').mockResolvedValueOnce({ success: false, error: 'raw transient smtp preparation failure' });
      const failingRegistry = new JobRegistry();
      registerNotificationHandlers(failingRegistry, {
        getAlertById: async () => null,
        getChannelById: async () => smtp.channel,
      }, failingService, {
        getReportById: async () => ({ id: 1, name: 'isolated', type: 'health', format: 'html', status: 'completed' }) as any,
      }, gate);
      expect(await runtime.runOnce((job, context) => failingRegistry.execute(job, context))).toBe('retry');
      const view = (await gate.inspect(id))!;
      expect(view.delivery).toMatchObject({ state: 'retryable', error_code: 'DELIVERY_PREPARATION_FAILED' });
      expect(view.attempts[0].error_code).toBe('DELIVERY_PREPARATION_FAILED');
      const [jobs] = await pool.execute<any[]>('SELECT last_error FROM workflow_jobs WHERE id = ?', [id]);
      expect(jobs[0].last_error).toBe(view.delivery.error_code);
      expect(smtp.messages).toHaveLength(0);
    } finally { await smtp.close(); }
  });

  it('recovery API enforces admin, reason, reconciliation, CAS and explicit duplicate risk; replay does not reset audit identity', async () => {
    const id = await enqueue();
    const [job, context] = await claim();
    const send = (await gate.acquire(job, context, frozen))!;
    await gate.finish(job, context, send, 'unknown');
    await pool.execute("UPDATE workflow_jobs SET state = 'dead_letter', lease_expires_at = NULL WHERE id = ?", [id]);
    const app = Fastify();
    registerDeliveryRoutes(app, {
      verifyToken: async request => {
        if (request.headers['x-role'] !== 'anonymous') (request as any).user = await actorContextService.revalidateActorOn(
          pool as any, { userId: request.headers['x-role'] === 'admin' ? 7 : 8, sessionVersion: 1 } as any, request.id,
        );
      },
      requirePermission,
    }, gate);
    try {
      const url = `/api/notification/jobs/${id}/recover`;
      const response = await app.inject({ method: 'GET', url: `/api/notification/jobs/${id}/delivery` });
      expect(response.statusCode, response.body).toBe(200);
      const view = response.json();
      const payload = { version: view.delivery.version, decision: 'retry', reason: 'reviewed', reconciliation: 'receiver could not confirm', acceptDuplicateRisk: true };
      expect((await app.inject({ method: 'POST', url, payload, headers: { 'x-role': 'anonymous' } })).statusCode).toBe(401);
      expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url, payload: { ...payload, reason: '' }, headers: { 'x-role': 'admin' } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url, payload: { ...payload, acceptDuplicateRisk: false }, headers: { 'x-role': 'admin' } })).statusCode).toBe(400);
      const replies = await Promise.all([1, 2].map(() => app.inject({ method: 'POST', url, payload, headers: { 'x-role': 'admin' } })));
      expect(replies.map(r => r.statusCode).sort()).toEqual([200, 409]);
      const [retry, retryContext] = await claim('b');
      const next = await gate.acquire(retry, retryContext, { ...frozen, message: { text: 'changed' } });
      expect(next?.request.message).toEqual({ text: 'frozen' });
      expect(next?.attemptId).not.toBe(send.attemptId);
      expect((await gate.inspect(id))?.attempts.map(a => a.attempt_number)).toEqual([2, 1]);
      expect((await gate.inspect(id))?.decisions).toHaveLength(1);
      await pool.execute('DELETE FROM instance_permissions WHERE user_id=8');
      expect((await app.inject({ method: 'GET', url: `/api/notification/jobs/${id}/delivery` })).statusCode).toBe(403);
    } finally { await app.close(); }
  });

  it('formal replay route enforces auth, resource scope, blocks non-replayable/retired dead-letters, and audits valid report replay', async () => {
    const unknownReport = await enqueue('report.notify', 1);
    const [unknownJob, unknownContext] = await claim('a');
    const send = (await gate.acquire(unknownJob, unknownContext, frozen))!;
    await gate.finish(unknownJob, unknownContext, send, 'unknown');
    await pool.execute("UPDATE workflow_jobs SET state = 'dead_letter', lease_expires_at = NULL WHERE id = ?", [unknownReport]);

    const retryableReport = await enqueue('report.notify', 2);
    const [retryableJob, retryableContext] = await claim('a');
    await gate.preflightFailed(retryableJob, retryableContext);
    await pool.execute("UPDATE workflow_jobs SET state = 'dead_letter', lease_expires_at = NULL WHERE id = ?", [retryableReport]);

    const blockedStates = ['sending', 'sent', 'skipped', 'failed'] as const;
    const blockedJobs: Array<{ id: string; state: (typeof blockedStates)[number] }> = [];
    for (const [index, blockedState] of blockedStates.entries()) {
      const channelId = 10 + index;
      const blockedId = await enqueue('report.notify', channelId);
      await pool.execute("UPDATE workflow_jobs SET state = 'dead_letter', lease_expires_at = NULL WHERE id = ?", [blockedId]);
      await pool.execute(
        `INSERT INTO notification_delivery_states (business_key,kind,source_id,channel_id,state,workflow_job_id,fencing_token)
         VALUES (?,'report',1,?,?,?,1)`,
        [`report:1:${channelId}`, channelId, blockedState, blockedId],
      );
      blockedJobs.push({ id: blockedId, state: blockedState });
    }

    const deadAlert = await enqueue('notification.deliver', 3);
    await pool.execute("UPDATE workflow_jobs SET state = 'dead_letter', lease_expires_at = NULL WHERE id = ?", [deadAlert]);

    const app = Fastify();
    registerDeliveryRoutes(app, {
      verifyToken: async request => {
        const role = request.headers['x-role'];
        if (role !== 'anonymous') {
          const userId = role === 'admin' ? 7 : role === 'scoped-manager' ? 9 : 8;
          (request as any).user = await actorContextService.revalidateActorOn(
            pool as any, { userId, sessionVersion: 1 } as any, request.id,
          );
        }
      },
      requirePermission,
    }, gate);
    try {
      const replayUrl = (jobId: string) => `/api/notification/jobs/${jobId}/replay`;
      const reason = { reason: 'destination recovered before send' };

      expect((await app.inject({ method: 'POST', url: replayUrl(retryableReport), payload: reason, headers: { 'x-role': 'anonymous' } })).statusCode).toBe(401);
      expect((await app.inject({ method: 'POST', url: replayUrl(retryableReport), payload: reason })).statusCode).toBe(403);
      // Passes route middleware (notification:manage) but is blocked by resource write boundary (read-only on instance 9).
      const scopedReadOnlyReply = await app.inject({ method: 'POST', url: replayUrl(retryableReport), payload: reason, headers: { 'x-role': 'scoped-manager' } });
      expect(scopedReadOnlyReply.statusCode).toBe(403);
      expect(scopedReadOnlyReply.json()).toEqual({ error: 'DELIVERY_FORBIDDEN' });

      expect((await app.inject({ method: 'POST', url: replayUrl(retryableReport), payload: { reason: '   ' }, headers: { 'x-role': 'admin' } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: replayUrl(retryableReport), payload: { ...reason, extra: true }, headers: { 'x-role': 'admin' } })).statusCode).toBe(400);

      const unknownReply = await app.inject({ method: 'POST', url: replayUrl(unknownReport), payload: reason, headers: { 'x-role': 'admin' } });
      expect(unknownReply.statusCode).toBe(409);
      expect(unknownReply.json()).toEqual({ error: 'DELIVERY_RECOVERY_CONFLICT' });

      for (const { id: blockedId } of blockedJobs) {
        const reply = await app.inject({ method: 'POST', url: replayUrl(blockedId), payload: reason, headers: { 'x-role': 'admin' } });
        expect(reply.statusCode).toBe(409);
        expect(reply.json()).toEqual({ error: 'DELIVERY_RECOVERY_CONFLICT' });
      }

      const cutoverReply = await app.inject({ method: 'POST', url: replayUrl(deadAlert), payload: reason, headers: { 'x-role': 'admin' } });
      expect(cutoverReply.statusCode).toBe(409);
      expect(cutoverReply.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });

      // Upgrading resource grant to read-write permits replay and writes actor-attributed audit.
      await pool.execute("UPDATE instance_permissions SET access_level = 'read-write' WHERE user_id = 9 AND instance_id = 9");
      const okReply = await app.inject({ method: 'POST', url: replayUrl(retryableReport), payload: reason, headers: { 'x-role': 'scoped-manager' } });
      expect(okReply.statusCode, okReply.body).toBe(200);
      expect(okReply.json()).toEqual({ success: true, job_id: retryableReport, state: 'queued' });

      const duplicateReply = await app.inject({ method: 'POST', url: replayUrl(retryableReport), payload: reason, headers: { 'x-role': 'scoped-manager' } });
      expect(duplicateReply.statusCode).toBe(409);
      expect(duplicateReply.json()).toEqual({ error: 'DELIVERY_RECOVERY_CONFLICT' });

      const [jobRows] = await pool.execute<any[]>(
        `SELECT id, state, attempts FROM workflow_jobs WHERE id IN (${[unknownReport, retryableReport, deadAlert, ...blockedJobs.map(b => b.id)].map(() => '?').join(', ')})`,
        [unknownReport, retryableReport, deadAlert, ...blockedJobs.map(b => b.id)],
      );
      expect(jobRows).toEqual(expect.arrayContaining([
        { id: unknownReport, state: 'dead_letter', attempts: 1 },
        { id: retryableReport, state: 'queued', attempts: 0 },
        { id: deadAlert, state: 'dead_letter', attempts: 0 },
        ...blockedJobs.map(({ id }) => ({ id, state: 'dead_letter', attempts: 0 })),
      ]));
      const [auditRows] = await pool.execute<any[]>('SELECT workflow_job_id, actor_id, reason FROM notification_delivery_replays');
      expect(auditRows).toEqual([{ workflow_job_id: retryableReport, actor_id: 9, reason: 'destination recovered before send' }]);
    } finally { await app.close(); }
  });

  it('freezes the legacy claim and replay paths while still claiming a business report', async () => {
    const alert = await enqueue('notification.deliver');
    const deadAlert = await enqueue('notification.deliver', 2);
    const report = await enqueue();
    await pool.execute("UPDATE workflow_jobs SET state = 'dead_letter' WHERE id = ?", [deadAlert]);
    vi.stubEnv('SLIDE_HERTZBEAT_MONITORING_CUTOVER', 'true');
    try {
      expect((await workflows.claim('cutover-worker', 30))?.id).toBe(report);
      const adminActor = await actorContextService.revalidateActorOn(pool as any, { userId: 7, sessionVersion: 1 } as any, 'test-replay-cutover');
      await expect(gate.replay(deadAlert, adminActor, 'attempted replay on retired alert')).rejects.toMatchObject({ code: 'SLIDE_MONITORING_CUTOVER', status: 409 });
      const [rows] = await pool.execute<any[]>('SELECT id,state,attempts FROM workflow_jobs WHERE id IN (?, ?)', [alert, deadAlert]);
      expect(rows).toEqual(expect.arrayContaining([
        { id: alert, state: 'queued', attempts: 0 }, { id: deadAlert, state: 'dead_letter', attempts: 0 },
      ]));
      expect((await workflows.observeQueue()).types.find(r => r.jobType === 'notification.deliver')?.ready).toBe(0);
    } finally {
      vi.stubEnv('SLIDE_HERTZBEAT_MONITORING_CUTOVER', undefined);
    }
  });

  it('legacy successful and uncertain sends remain protected after migration', async () => {
    const id = await enqueue();
    await pool.execute("INSERT INTO report_notification_deliveries (workflow_job_id,report_id,channel_id,attempt_number,status) VALUES (?,1,1,1,'failed')", [id]);
    const [job, context] = await claim();
    await expect(gate.acquire(job, context, frozen)).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
    expect((await gate.inspect(id))?.delivery.state).toBe('unknown');
  });
  it.each([true, false])('isolated HTTP receiver: contracted=%s retries freeze payload/key, ordinary webhooks remain unknown', async contracted => {
    const received: Array<{ key: string | undefined; body: string }> = [];
    const effects = new Set<string>();
    const server = http.createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        const key = request.headers['idempotency-key'] as string | undefined;
        received.push({ key, body });
        effects.add(key ?? String(received.length));
        if (received.length === 1) response.destroy(); // applied, response lost
        else { response.writeHead(200); response.end('{}'); }
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const localPort = (server.address() as { port: number }).port;
    // Only test routing is replaced: production request creation, body, headers and response handling remain real.
    vi.spyOn(outbound, 'resolveOutboundTarget').mockImplementation(async value => ({ url: new URL(value), addresses: ['127.0.0.1'] }));
    vi.mocked(https.request).mockImplementation(((options: any, callback: any) => http.request({ ...options, protocol: 'http:', hostname: '127.0.0.1', port: localPort }, callback)) as any);
    const channel = { ...frozen.channel, config: { ...frozen.channel.config,
      ...(contracted ? { idempotency_contract: 'receiver-deduplicates', idempotency_retention_seconds: 60 } : {}) } };
    try {
      const id = await enqueue();
      const [job, context] = await claim();
      await expect(registry(channel).execute(job, context)).rejects.toThrow('DELIVERY_TRANSPORT_UNCERTAIN');
      await pool.execute("UPDATE workflow_jobs SET state = 'retry', lease_expires_at = NULL WHERE id = ?", [id]);
      const [retry, retryContext] = await claim('b');
      const action = registry({ ...channel, config: { webhook_url: 'https://changed.example.test' } }).execute(retry, retryContext);
      if (contracted) {
        await action;
        expect(received).toHaveLength(2);
        expect(received[1]).toEqual(received[0]);
        expect(received[0].key).toBe('report:1:1');
        expect((await gate.inspect(id))?.delivery.state).toBe('sent');
      } else {
        await expect(action).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
        expect(received).toHaveLength(1);
        expect(received[0].key).toBeUndefined();
      }
      expect(effects.size).toBe(1);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it('a pre-send DNS failure on an uncertain contracted retry cannot bypass retention expiry', async () => {
    const received: string[] = [];
    const server = http.createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => { received.push(body); response.destroy(); });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const localPort = (server.address() as { port: number }).port;
    const resolve = vi.spyOn(outbound, 'resolveOutboundTarget').mockImplementation(async value => ({ url: new URL(value), addresses: ['127.0.0.1'] }));
    vi.mocked(https.request).mockImplementation(((options: any, callback: any) =>
      http.request({ ...options, protocol: 'http:', hostname: '127.0.0.1', port: localPort }, callback)) as any);
    const channel = { ...frozen.channel, config: { ...frozen.channel.config,
      idempotency_contract: 'receiver-deduplicates', idempotency_retention_seconds: 60 } };
    try {
      const id = await enqueue();
      const [job, context] = await claim();
      await expect(registry(channel).execute(job, context)).rejects.toThrow('DELIVERY_TRANSPORT_UNCERTAIN');
      expect(received).toHaveLength(1);
      await pool.execute("UPDATE workflow_jobs SET state = 'retry', lease_expires_at = NULL WHERE id = ?", [id]);
      const [retry, retryContext] = await claim('b');
      resolve.mockRejectedValueOnce(new outbound.OutboundPolicyError('DNS_FAILED'));
      await expect(registry(channel).execute(retry, retryContext)).rejects.toThrow('DNS_FAILED');
      expect((await gate.inspect(id))?.delivery.state).toBe('unknown');
      await pool.execute('UPDATE notification_delivery_states SET idempotent_until = DATE_SUB(NOW(), INTERVAL 1 SECOND)');
      await expect(gate.acquire(retry, retryContext, null)).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
      expect(received).toHaveLength(1);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it('contract retention expiry forbids automatic retry', async () => {
    const id = await enqueue();
    const [job, context] = await claim();
    const request = { ...frozen, channel: { ...frozen.channel, config: { ...frozen.channel.config,
      idempotency_contract: 'receiver-deduplicates', idempotency_retention_seconds: 1 } } };
    const sending = (await gate.acquire(job, context, request))!;
    await gate.finish(job, context, sending, 'unknown');
    await pool.execute('UPDATE notification_delivery_states SET idempotent_until = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE business_key = ?', [sending.key]);
    await expect(gate.acquire(job, context, request)).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
    expect((await gate.inspect(id))?.attempts).toHaveLength(1);
  });

  it('cancellation immediately after acquiring the gate never opens SMTP', async () => {
    const smtp = await smtpRecipient();
    try {
      const id = await enqueue();
      const [job, context] = await claim();
      const cancelled = new AbortController();
      const acquire = gate.acquire.bind(gate);
      vi.spyOn(gate, 'acquire').mockImplementation(async (...args) => {
        const result = await acquire(...args);
        cancelled.abort(new Error('LEASE_CANCELLED'));
        return result;
      });
      await expect(registry(smtp.channel).execute(job, { ...context, signal: cancelled.signal })).rejects.toThrow('LEASE_CANCELLED');
      expect(smtp.messages).toHaveLength(0);
      await pool.execute('UPDATE workflow_jobs SET lease_expires_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE id = ?', [id]);
      expect((await gate.inspect(id))?.delivery.state).toBe('retryable');
      expect((await gate.inspect(id))?.delivery.error_code).toBe('LEASE_CANCELLED');
      vi.restoreAllMocks();
      await pool.execute("UPDATE workflow_jobs SET state = 'retry', lease_expires_at = NULL WHERE id = ?", [id]);
      const [retry, retryContext] = await claim('b');
      await registry(smtp.channel).execute(retry, retryContext);
      expect(smtp.messages).toHaveLength(1);
    } finally { await smtp.close(); }
  });

  it.each(['sent', 'abandon'] as const)('recovery %s rejects active lease and settles both delivery and workflow after lease ends', async decision => {
    const id = await enqueue();
    const [job, context] = await claim();
    const sending = (await gate.acquire(job, context, frozen))!;
    await gate.finish(job, context, sending, 'unknown');
    const view = (await gate.inspect(id))!;
    const input = { version: view.delivery.version, decision, reason: 'operator reviewed', reconciliation: 'receiver log checked' };
    await expect(gate.recover(id, 7, input)).rejects.toThrow('DELIVERY_RECOVERY_CONFLICT');
    await pool.execute("UPDATE workflow_jobs SET state = 'dead_letter', lease_expires_at = NULL WHERE id = ?", [id]);
    await gate.recover(id, 7, input);
    const [jobs] = await pool.execute<any[]>('SELECT state FROM workflow_jobs WHERE id = ?', [id]);
    expect(jobs[0].state).toBe(decision === 'sent' ? 'completed' : 'cancelled');
    expect((await gate.inspect(id))?.delivery.state).toBe(decision === 'sent' ? 'sent' : 'failed');
    await expect(gate.recover(id, 7, input)).rejects.toThrow('DELIVERY_RECOVERY_CONFLICT');
  });

  it('preparation failure cannot erase legacy uncertainty on a later configuration fix', async () => {
    const id = await enqueue();
    await pool.execute("INSERT INTO report_notification_deliveries (workflow_job_id,report_id,channel_id,attempt_number,status) VALUES ('old',1,1,1,'started')");
    const [job, context] = await claim();
    await gate.preflightFailed(job, context);
    await pool.execute("UPDATE workflow_jobs SET state = 'retry', lease_expires_at = NULL WHERE id = ?", [id]);
    const [retry, retryContext] = await claim('b');
    await expect(gate.acquire(retry, retryContext, frozen)).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
  });

  it('an explicitly approved retry can recover legacy uncertainty without a prior new-style attempt UUID', async () => {
    const id = await enqueue();
    await pool.execute("INSERT INTO report_notification_deliveries (workflow_job_id,report_id,channel_id,attempt_number,status) VALUES ('legacy',1,1,1,'started')");
    const [job, context] = await claim();
    await expect(gate.acquire(job, context, frozen)).rejects.toThrow('DELIVERY_RECONCILIATION_REQUIRED');
    await pool.execute("UPDATE workflow_jobs SET state = 'dead_letter', lease_expires_at = NULL WHERE id = ?", [id]);
    const view = (await gate.inspect(id))!;
    await gate.recover(id, 7, { version: view.delivery.version, decision: 'retry', reason: 'reviewed migration', reconciliation: 'receiver cannot confirm old attempt', acceptDuplicateRisk: true });
    const [retry, retryContext] = await claim('b');
    expect(await gate.acquire(retry, retryContext, frozen)).not.toBeNull();
  });

});
