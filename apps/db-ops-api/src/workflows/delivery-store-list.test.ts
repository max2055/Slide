import { afterEach, describe, expect, it, vi } from 'vitest';
import { actorContextService, type ActorContext } from '../auth/actor-context.js';
import { MysqlDeliveryStore } from './delivery-store.js';

describe('MysqlDeliveryStore.list authorized pagination', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('scans past 200 newer unauthorized deliveries to return an older authorized receipt with labels', async () => {
    const actor: ActorContext = {
      userId: 8,
      username: 'viewer',
      roles: ['viewer'],
      permissions: ['notification:view', 'instance:view'],
      instanceScopes: { 9: 'read-only' },
      sessionVersion: 1,
      requestId: 'req-delivery-list',
    };
    vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(actor);
    vi.spyOn(actorContextService, 'revalidateActorOn').mockResolvedValue(actor);

    const unauthorizedBatch = Array.from({ length: 200 }, (_, i) => ({
      id: `unauth-${String(i + 1).padStart(3, '0')}`,
      type: 'notification.deliver',
      payload: JSON.stringify({ alertId: 1000 + i, channelId: 1 }),
      state: 'completed',
      attempts: 1,
      last_error: null,
      created_at: `2026-11-29T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
    }));
    const authorizedJob = {
      id: 'auth-older-1',
      type: 'notification.deliver',
      payload: JSON.stringify({ alertId: 77, channelId: 5 }),
      state: 'completed',
      attempts: 1,
      last_error: null,
      created_at: '2026-11-29T08:00:00.000Z',
    };

    const pool = {
      execute: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes("FROM workflow_jobs WHERE job_type='notification.deliver'")) {
          if (sql.includes('created_at < ?')) return [[authorizedJob]];
          return [unauthorizedBatch];
        }
        if (sql.includes('SELECT job_type AS type, payload FROM workflow_jobs WHERE id = ?')) {
          return [[{ type: 'notification.deliver', payload: authorizedJob.payload }]];
        }
        if (sql.includes('FROM alerts WHERE id=?')) {
          const id = Number(params?.[0]);
          if (id === 77) return [[{ target_type: 'instance', instance_id: 9, server_id: null, network_device_id: null }]];
          return [[{ target_type: 'instance', instance_id: 999, server_id: null, network_device_id: null }]];
        }
        if (sql.includes('FROM notification_delivery_states d')) {
          return [[{
            business_key: 'notify:alert:77:problem:ch:5',
            kind: 'notification',
            source_id: 77,
            channel_id: 5,
            state: 'sent',
            version: 1,
            workflow_job_id: 'auth-older-1',
            attempt_id: 'att-1',
            request_digest: 'abc',
            idempotent_until: '2026-11-30T00:00:00.000Z',
            error_code: null,
            updated_at: '2026-11-29T08:00:05.000Z',
          }]];
        }
        if (sql.includes('FROM notification_delivery_attempts')) {
          return [[{
            workflow_job_id: 'auth-older-1',
            attempt_number: 1,
            status: 'sent',
            error_code: null,
            created_at: '2026-11-29T08:00:01.000Z',
            finished_at: '2026-11-29T08:00:05.000Z',
          }]];
        }
        if (sql.includes('FROM notification_delivery_replays')) {
          return [[]];
        }
        if (sql.includes('SELECT id, title FROM alerts WHERE id IN')) {
          return [[{ id: 77, title: '订单库连接数过高' }]];
        }
        if (sql.includes('SELECT id, name FROM notification_channels WHERE id IN')) {
          return [[{ id: 5, name: '值班飞书群' }]];
        }
        return [[]];
      }),
    };

    const store = new MysqlDeliveryStore(() => pool as any);
    const items = await store.list(actor);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'auth-older-1',
      alert_id: 77,
      alert_title: '订单库连接数过高',
      channel_id: 5,
      channel_name: '值班飞书群',
    });
    expect(items[0].attempts[0].finished_at).toBe('2026-11-29T08:00:05.000Z');
  });

  it('keeps healthy deliveries and dead letters readable alongside anomalous historical records while enforcing permissions', async () => {
    const admin: ActorContext = {
      userId: 1,
      username: 'admin',
      roles: ['admin'],
      permissions: ['*'],
      instanceScopes: {},
      sessionVersion: 1,
      requestId: 'req-admin-anomaly',
    };
    const scopedViewer: ActorContext = {
      userId: 8,
      username: 'viewer',
      roles: ['viewer'],
      permissions: ['notification:view', 'instance:view'],
      instanceScopes: { 9: 'read-only' },
      sessionVersion: 1,
      requestId: 'req-viewer-anomaly',
    };

    const jobs = [
      {
        id: 'healthy-job-1',
        type: 'notification.deliver',
        payload: JSON.stringify({ alertId: 77, channelId: 5 }),
        state: 'dead_letter',
        attempts: 3,
        last_error: 'SMTP_TIMEOUT',
        created_at: '2026-11-29T10:00:00.000Z',
      },
      {
        id: 'orphan-alert-job',
        type: 'notification.deliver',
        payload: JSON.stringify({ alertId: 9999, channelId: 5 }),
        state: 'dead_letter',
        attempts: 3,
        last_error: 'DELIVERY_NOT_FOUND',
        created_at: '2026-11-29T09:30:00.000Z',
      },
      {
        id: 'zero-ref-job',
        type: 'notification.deliver',
        payload: JSON.stringify({ alertId: 0, channelId: 0 }),
        state: 'dead_letter',
        attempts: 1,
        last_error: 'DELIVERY_PAYLOAD_INVALID',
        created_at: '2026-11-29T09:00:00.000Z',
      },
    ];

    const pool = {
      execute: vi.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes("FROM workflow_jobs WHERE job_type='notification.deliver'")) {
          return [jobs];
        }
        if (sql.includes('SELECT job_type AS type, payload FROM workflow_jobs WHERE id = ?')) {
          const match = jobs.find(j => j.id === params?.[0]);
          return [match ? [{ type: match.type, payload: match.payload }] : []];
        }
        if (sql.includes('FROM alerts WHERE id=?')) {
          const id = Number(params?.[0]);
          if (id === 77) return [[{ target_type: 'instance', instance_id: 9, server_id: null, network_device_id: null }]];
          return [[]]; // Missing business reference for 9999
        }
        if (sql.includes('FROM notification_delivery_states d')) {
          return [[{
            business_key: 'notification:77:5',
            kind: 'notification',
            source_id: 77,
            channel_id: 5,
            state: 'retryable',
            version: 1,
            workflow_job_id: 'healthy-job-1',
            attempt_id: 'att-1',
            request_digest: 'abc',
            idempotent_until: null,
            error_code: 'SMTP_TIMEOUT',
            updated_at: '2026-11-29T10:00:05.000Z',
          }]];
        }
        if (sql.includes('FROM notification_delivery_attempts') || sql.includes('FROM notification_delivery_replays')) {
          return [[]];
        }
        if (sql.includes('SELECT id, title FROM alerts WHERE id IN')) {
          return [[{ id: 77, title: '主库延迟告警' }]];
        }
        if (sql.includes('SELECT id, name FROM notification_channels WHERE id IN')) {
          return [[{ id: 5, name: '值班邮件' }]];
        }
        return [[]];
      }),
    };

    const store = new MysqlDeliveryStore(() => pool as any);
    const deadLetterInputs = jobs.map(j => ({
      id: j.id,
      type: j.type,
      payload: JSON.parse(j.payload),
      attempts: j.attempts,
      lastError: j.last_error,
      createdAt: j.created_at,
    }));

    // Unrestricted admin sees the healthy record plus traceable restricted anomalies
    vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(admin);
    vi.spyOn(actorContextService, 'revalidateActorOn').mockResolvedValue(admin);

    const adminReceipts = await store.list(admin);
    expect(adminReceipts).toHaveLength(3);
    expect(adminReceipts[0]).toMatchObject({ id: 'healthy-job-1', alert_id: 77, alert_title: '主库延迟告警' });
    expect(adminReceipts[0].restricted).toBeUndefined();
    expect(adminReceipts[1]).toMatchObject({
      id: 'orphan-alert-job',
      alert_id: 9999,
      channel_id: 5,
      restricted: true,
      restriction_reason: 'DELIVERY_SOURCE_MISSING',
    });
    expect(adminReceipts[2]).toMatchObject({
      id: 'zero-ref-job',
      alert_id: null,
      channel_id: null,
      restricted: true,
      restriction_reason: 'DELIVERY_PAYLOAD_INVALID',
    });

    const adminDeadLetters = await store.filterDeadLetters(deadLetterInputs, admin);
    expect(adminDeadLetters).toHaveLength(3);
    expect(adminDeadLetters[0]).toMatchObject({ id: 'healthy-job-1' });
    expect(adminDeadLetters[0].restricted).toBeUndefined();
    expect(adminDeadLetters[1]).toMatchObject({
      id: 'orphan-alert-job',
      restricted: true,
      restriction_reason: 'DELIVERY_SOURCE_MISSING',
      replayable: false,
    });
    expect(adminDeadLetters[2]).toMatchObject({
      id: 'zero-ref-job',
      restricted: true,
      restriction_reason: 'DELIVERY_PAYLOAD_INVALID',
      replayable: false,
    });

    // Scoped viewer sees only authorized healthy records and never sees restricted anomalies
    vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(scopedViewer);
    vi.spyOn(actorContextService, 'revalidateActorOn').mockResolvedValue(scopedViewer);

    const viewerReceipts = await store.list(scopedViewer);
    expect(viewerReceipts).toHaveLength(1);
    expect(viewerReceipts[0].id).toBe('healthy-job-1');

    const viewerDeadLetters = await store.filterDeadLetters(deadLetterInputs, scopedViewer);
    expect(viewerDeadLetters).toHaveLength(1);
    expect(viewerDeadLetters[0].id).toBe('healthy-job-1');
  });
});
