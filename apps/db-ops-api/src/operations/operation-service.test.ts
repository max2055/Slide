import { describe, expect, it, vi } from 'vitest';
import { OperationService, PersistentOperationService } from './operation-service.js';

const baseIn = (idempotencyKey = 'key', extra: Record<string, unknown> = {}) => ({
  actorId: 7, origin: 'api', resource: { type: 'instance', id: '12' }, commandType: 'read', risk: 'low' as const, idempotencyKey, correlationId: 'corr', ...extra,
});

class FakeOperationPool {
  policy: unknown = null; policyReads = 0; transactionActive = false; rows: any[] = []; events: any[] = []; commits = 0; rollbacks = 0;
  async getConnection() { return this; }
  async beginTransaction() { this.transactionActive = true; }
  async commit() { this.commits++; this.transactionActive = false; }
  async rollback() { this.rollbacks++; this.transactionActive = false; }
  release() {}
  async query(sql: string, v: any[] = []): Promise<any> {
    if (sql.includes('FROM system_config')) { expect(this.transactionActive).toBe(true); this.policyReads++; return [this.policy ? [{ config_value: JSON.stringify(this.policy) }] : []]; }
    if (sql.includes('INSERT INTO operations')) {
      const [id, actorId, origin, resourceType, resourceId, commandType, risk, idempotencyKey, approvalId, correlationId, attempt] = v;
      if (!this.rows.some(r => r.actor_id === actorId && r.idempotency_key === idempotencyKey)) {
        this.rows.push({ id, actor_id: actorId, origin, resource_type: resourceType, resource_id: resourceId, command_type: commandType, risk, idempotency_key: idempotencyKey, approval_id: approvalId, correlation_id: correlationId, state: 'queued', attempt, created_at: new Date(), updated_at: new Date() });
      }
      return [{}];
    }
    if (sql.includes('FROM operations WHERE actor_id')) return [[this.rows.find(r => r.actor_id === v[0] && r.idempotency_key === v[1])]];
    if (sql.includes('BINARY idempotency_key')) return [[this.rows.find(r => r.actor_id === v[0] && r.idempotency_key === v[1] && r.origin === v[2] && r.resource_type === v[3] && r.resource_id === v[4] && r.command_type === v[5] && r.risk === v[6] && r.correlation_id === v[7] && r.attempt === v[8] && r.created_at >= v[9])]];
    if (sql.includes('FROM operations WHERE id = ? AND actor_id = ?')) return [[this.rows.find(r => r.id === v[0] && r.actor_id === v[1])]];
    if (sql.includes('FROM operations WHERE id = ? FOR UPDATE') || sql.includes('SELECT * FROM operations WHERE id = ?')) return [[this.rows.find(r => r.id === v[0])]];
    if (sql.includes('UPDATE operations SET state')) { const row = this.rows.find(r => r.id === v.at(-1)); row.state = v[0]; row.updated_at = new Date(); return [{}]; }
    if (sql.includes("UPDATE operations SET approval_id = ?, state = 'waiting_approval'")) { Object.assign(this.rows.find(r => r.id === v[1]), { approval_id: v[0], state: 'waiting_approval' }); return [{}]; }
    if (sql.includes('SELECT metadata FROM operation_events')) { const ev = this.events.find(([id, , , k]) => id === v[0] && k === 'RETRY_CREATED'); return [ev ? [{ metadata: ev[5] }] : []]; }
    if (sql.includes('INSERT INTO operation_events')) { this.events.push(v); return [{}]; }
    throw new Error(`Unexpected SQL ${sql}`);
  }
}

describe('OperationService & PersistentOperationService', () => {
  it('enforces in-memory idempotency, legal transitions, single claim, and lease expiry', () => {
    const svc = new OperationService();
    const op = svc.create(baseIn());
    expect(svc.create(baseIn())).toBe(op);
    expect(() => svc.transition(op.id, 'succeeded', 'SKIP')).toThrow('Illegal operation transition');
    svc.transition(op.id, 'waiting_approval', 'NEEDS_APPROVAL', 7);
    expect(svc.eventsFor(op.id).map(e => e.toState)).toEqual(['queued', 'waiting_approval']);
    const claimOp = svc.create(baseIn('claim'));
    expect([svc.claim(claimOp.id, 'worker-a', 1, 7)?.state, svc.claim(claimOp.id, 'worker-b', 1, 7)]).toEqual(['claimed', null]);
    expect(svc.expireLease(claimOp.id, new Date(Date.now() + 10))).toMatchObject({ state: 'unknown' });
  });

  it('persists transactions, rolls back illegal/failing writes, and governs retries safely', async () => {
    const p1 = new FakeOperationPool(), s1 = new PersistentOperationService(() => p1 as any);
    const first = await s1.create(baseIn('same')), second = await s1.create(baseIn('same'));
    expect([second.id, p1.events.length, p1.events[0][5]]).toEqual([first.id, 1, null]);
    await s1.transition(first.id, 'waiting_approval', 'NEEDS_APPROVAL', 7);
    expect([p1.events.length, p1.commits]).toEqual([2, 3]);

    const p2 = new FakeOperationPool(), s2 = new PersistentOperationService(() => p2 as any);
    const op2 = await s2.create(baseIn('one'));
    await expect(s2.transition(op2.id, 'succeeded', 'INVALID')).rejects.toThrow('Illegal operation transition');
    expect([p2.rollbacks, p2.events.length]).toEqual([1, 1]);

    const pFail = new (class extends FakeOperationPool { override async query(sql: string, v: any[] = []) { if (sql.includes('INSERT INTO operation_events')) throw new Error('event unavailable'); return super.query(sql, v); } })();
    await expect(new PersistentOperationService(() => pFail as any).create(baseIn('one'))).rejects.toThrow('event unavailable');
    expect([pFail.rollbacks, pFail.commits]).toEqual([1, 0]);

    const p3 = new FakeOperationPool(), s3 = new PersistentOperationService(() => p3 as any);
    const wOp = await s3.create(baseIn('write', { commandType: 'write', risk: 'high' }));
    for (const [st, code] of [['waiting_approval', 'NEEDS_APPROVAL'], ['claimed', 'CLAIMED'], ['running', 'STARTED'], ['failed', 'FAILED']] as const) await s3.transition(wOp.id, st, code);
    const retry = await s3.retryForActor(wOp.id, 7);
    expect(retry).toMatchObject({ state: 'queued', attempt: 2, correlationId: 'corr' });
    expect(retry?.id).not.toBe(wOp.id);
    expect(JSON.parse(p3.events.find(([id, , , k]) => id === retry?.id && k === 'CREATED')[5])).toEqual({ previousOperationId: wOp.id });
    await expect(s3.retryForActor(wOp.id, 7)).resolves.toMatchObject({ id: retry?.id, attempt: 2 });

    const p4 = new FakeOperationPool(), s4 = new PersistentOperationService(() => p4 as any);
    const orig = await s4.create(baseIn('a'.repeat(128), { origin: 'sql-approval', resource: { type: 'database-instance', id: '12' }, commandType: 'write', risk: 'high', approvalId: 11 }));
    await s4.transition(orig.id, 'failed', 'FAILED');
    const authorize = vi.fn(async () => { expect(p4.transactionActive).toBe(true); });
    const create = vi.fn(async () => { expect(p4.transactionActive).toBe(true); return 12; });
    const next = await s4.retryForActor(orig.id, 7, { authorize, create });
    expect([next, next!.idempotencyKey.length]).toEqual([expect.objectContaining({ attempt: 2, state: 'waiting_approval', approvalId: 12 }), 36]);
    await expect(s4.retryForActor(orig.id, 7, { authorize, create })).resolves.toMatchObject({ id: next?.id });
    expect([create.mock.calls.length, authorize.mock.calls.length, p4.rows[0], JSON.parse(p4.events.at(-1)[5])]).toEqual([1, 2, expect.objectContaining({ state: 'failed', attempt: 1, approval_id: 11 }), { retryOperationId: next?.id, retryAttempt: 2, retryApprovalId: 12 }]);
    authorize.mockRejectedValueOnce(new Error('scope denied'));
    await expect(s4.retryForActor(orig.id, 7, { authorize, create })).rejects.toThrow('scope denied');
    expect(p4.rows).toHaveLength(2);

    const p5 = new FakeOperationPool(), s5 = new PersistentOperationService(() => p5 as any);
    const legOrig = await s5.create(baseIn('one')); await s5.transition(legOrig.id, 'cancelled', 'CANCELLED');
    const legacy = await s5.create(baseIn('one:retry:2')); p5.rows[1].attempt = 2;
    await expect(s5.retryForActor(legOrig.id, 7)).resolves.toMatchObject({ id: legacy.id, attempt: 2 });
    expect(p5.rows).toHaveLength(2);

    const p6 = new FakeOperationPool(), s6 = new PersistentOperationService(() => p6 as any);
    const unk = await s6.create(baseIn('write', { origin: 'sql-approval', resource: { type: 'database-instance', id: '12' }, commandType: 'write', risk: 'high' }));
    await s6.transition(unk.id, 'claimed', 'CLAIMED'); await s6.transition(unk.id, 'unknown', 'OUTCOME_UNCONFIRMED');
    await expect(s6.retryForActor(unk.id, 7)).rejects.toThrow('Operation cannot be retried');
    expect([p6.rows.length, p6.rows[0].state]).toEqual([1, 'unknown']);
  });
});
