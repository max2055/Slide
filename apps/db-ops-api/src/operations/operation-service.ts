import { randomUUID } from 'node:crypto';
import type { Operation, OperationEvent, OperationState } from './types.js';

interface QueryExecutor { query<T = any>(sql: string, values?: unknown[]): Promise<[T, unknown?]>; }
interface Transaction extends QueryExecutor { beginTransaction(): Promise<void>; commit(): Promise<void>; rollback(): Promise<void>; release(): void; }
interface OperationPool extends QueryExecutor { getConnection(): Promise<Transaction>; }
type OperationInput = Omit<Operation, 'id' | 'state' | 'attempt' | 'createdAt' | 'updatedAt'>;
interface ApprovalRetry {
  authorize(connection: QueryExecutor, previous: Operation): Promise<void>;
  create(connection: QueryExecutor, previous: Operation, operationId: string): Promise<number>;
}

export class OperationRetryUnavailableError extends Error {}

const TRANSITIONS: Readonly<Record<OperationState, readonly OperationState[]>> = {
  queued: ['waiting_approval', 'claimed', 'cancelled', 'failed'],
  waiting_approval: ['claimed', 'cancelled'],
  claimed: ['waiting_approval', 'running', 'succeeded', 'failed', 'queued', 'unknown', 'cancelled'],
  running: ['succeeded', 'failed', 'unknown'],
  succeeded: [], failed: [], cancelled: [], unknown: [],
};

function bounded(value: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!value) return undefined;
  const text = JSON.stringify(value);
  return text.length <= 16_384 ? JSON.parse(text) : { truncated: true };
}

export class OperationService {
  private readonly operations = new Map<string, Operation>();
  private readonly byIdempotency = new Map<string, string>();
  private readonly events = new Map<string, OperationEvent[]>();

  create(input: OperationInput): Operation {
    const key = `${input.actorId}:${input.idempotencyKey}`;
    const existing = this.byIdempotency.get(key);
    if (existing) return this.require(existing);
    const now = new Date();
    const operation: Operation = { ...input, id: randomUUID(), state: 'queued', attempt: 1, createdAt: now, updatedAt: now };
    this.operations.set(operation.id, operation);
    this.byIdempotency.set(key, operation.id);
    this.append(operation, null, 'queued', 'CREATED', operation.actorId);
    return operation;
  }

  transition(id: string, toState: OperationState, reasonCode: string, actorId?: number, metadata?: Record<string, unknown>): Operation {
    const op = this.require(id);
    if (!TRANSITIONS[op.state].includes(toState)) throw new Error(`Illegal operation transition ${op.state} -> ${toState}`);
    const fromState = op.state;
    op.state = toState; op.updatedAt = new Date();
    if (toState === 'succeeded' && metadata) op.result = bounded(metadata);
    if ((toState === 'failed' || toState === 'unknown') && metadata) op.error = bounded(metadata);
    if (['succeeded', 'failed', 'cancelled', 'unknown'].includes(toState)) op.finishedAt = op.updatedAt;
    this.append(op, fromState, toState, reasonCode, actorId, metadata);
    return op;
  }

  claim(id: string, owner: string, leaseMs: number, actorId?: number): Operation | null {
    const op = this.require(id);
    if (!['queued', 'waiting_approval'].includes(op.state)) return null;
    this.transition(id, 'claimed', 'CLAIMED', actorId);
    op.leaseOwner = owner; op.leaseExpiresAt = new Date(Date.now() + leaseMs);
    return op;
  }

  expireLease(id: string, now = new Date()): Operation | null {
    const op = this.require(id);
    return op.state === 'claimed' && op.leaseExpiresAt && op.leaseExpiresAt <= now ? this.transition(id, 'unknown', 'LEASE_EXPIRED') : null;
  }

  eventsFor(id: string): readonly OperationEvent[] { return this.events.get(id) ?? []; }
  private require(id: string): Operation { const op = this.operations.get(id); if (!op) throw new Error('Operation not found'); return op; }
  private append(op: Operation, fromState: OperationState | null, toState: OperationState, reasonCode: string, actorId?: number, metadata?: Record<string, unknown>): void {
    const list = this.events.get(op.id) ?? [];
    list.push({ operationId: op.id, fromState, toState, reasonCode, actorId, metadata: bounded(metadata), createdAt: new Date() });
    this.events.set(op.id, list);
  }
}

export class PersistentOperationService {
  constructor(private readonly poolProvider: () => OperationPool | null) {}
  private pool(): OperationPool { const p = this.poolProvider(); if (!p) throw new Error('Operation database unavailable'); return p; }
  private async tx<T>(fn: (c: Transaction) => Promise<T>): Promise<T> {
    const c = await this.pool().getConnection();
    try { await c.beginTransaction(); const r = await fn(c); await c.commit(); return r; }
    catch (error) { await c.rollback(); throw error; } finally { c.release(); }
  }

  create(input: OperationInput): Promise<Operation> { return this.tx(c => this.insert(c, input)); }

  private async insert(c: QueryExecutor, input: OperationInput, retry?: Operation): Promise<Operation> {
    const id = randomUUID();
    await c.query(
      `INSERT INTO operations (id, actor_id, origin, resource_type, resource_id, command_type, risk, idempotency_key, approval_id, correlation_id, state, attempt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?) ON DUPLICATE KEY UPDATE id = id`,
      [id, input.actorId, input.origin, input.resource.type, input.resource.id, input.commandType, input.risk, input.idempotencyKey, input.approvalId ?? null, input.correlationId, retry ? retry.attempt + 1 : 1],
    );
    const [[row]] = await c.query<any[]>('SELECT * FROM operations WHERE actor_id = ? AND idempotency_key = ? FOR UPDATE', [input.actorId, input.idempotencyKey]);
    if (!row || (retry && row.id !== id)) throw new Error('Operation insert failed');
    if (row.id === id) await this.append(c, id, null, 'queued', 'CREATED', input.actorId, retry ? { previousOperationId: retry.id } : undefined);
    return this.map(row);
  }

  transition(id: string, toState: OperationState, reasonCode: string, actorId?: number, metadata?: Record<string, unknown>): Promise<Operation> {
    return this.tx(async c => {
      const [[row]] = await c.query<any[]>('SELECT * FROM operations WHERE id = ? FOR UPDATE', [id]);
      if (!row) throw new Error('Operation not found');
      const fromState = row.state as OperationState;
      if (!TRANSITIONS[fromState].includes(toState)) throw new Error(`Illegal operation transition ${fromState} -> ${toState}`);
      await c.query(
        `UPDATE operations SET state = ?, result_json = COALESCE(?, result_json), error_json = COALESCE(?, error_json), finished_at = CASE WHEN ? IN ('succeeded','failed','cancelled','unknown') THEN NOW() ELSE finished_at END WHERE id = ?`,
        [toState, toState === 'succeeded' ? JSON.stringify(bounded(metadata) ?? {}) : null, toState === 'failed' || toState === 'unknown' ? JSON.stringify(bounded(metadata) ?? {}) : null, toState, id],
      );
      await this.append(c, id, fromState, toState, reasonCode, actorId, metadata);
      const [[updated]] = await c.query<any[]>('SELECT * FROM operations WHERE id = ?', [id]);
      return this.map(updated);
    });
  }

  async setApproval(id: string, approvalId: number): Promise<void> { await this.pool().query('UPDATE operations SET approval_id = ? WHERE id = ?', [approvalId, id]); }

  async getForActor(id: string, actorId: number): Promise<Operation | null> {
    const [rows] = await this.pool().query<any[]>('SELECT * FROM operations WHERE id = ? AND actor_id = ?', [id, actorId]);
    return rows[0] ? this.map(rows[0]) : null;
  }

  async listForActor(actorId: number, limit = 50, idempotencyKey?: string): Promise<Operation[]> {
    const boundedLimit = Math.min(Math.max(limit, 1), 200), trimmed = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    const [rows] = trimmed
      ? await this.pool().query<any[]>('SELECT * FROM operations WHERE actor_id = ? AND idempotency_key = ? ORDER BY created_at DESC LIMIT ?', [actorId, trimmed, boundedLimit])
      : await this.pool().query<any[]>('SELECT * FROM operations WHERE actor_id = ? ORDER BY created_at DESC LIMIT ?', [actorId, boundedLimit]);
    return rows.map(r => this.map(r));
  }

  async eventsForActor(id: string, actorId: number): Promise<OperationEvent[] | null> {
    const [rows] = await this.pool().query<any[]>(`SELECT oe.* FROM operation_events oe JOIN operations o ON o.id = oe.operation_id WHERE oe.operation_id = ? AND o.actor_id = ? ORDER BY oe.created_at ASC, oe.id ASC`, [id, actorId]);
    if (!(await this.getForActor(id, actorId))) return null;
    return rows.map(r => ({ operationId: r.operation_id, fromState: r.from_state, toState: r.to_state, reasonCode: r.reason_code, actorId: r.actor_id ?? undefined, metadata: typeof r.metadata === 'string' ? JSON.parse(r.metadata) : r.metadata ?? undefined, createdAt: new Date(r.created_at) }));
  }

  async recoveryBindingForActor(id: string, actorId: number): Promise<unknown> {
    const [rows] = await this.pool().query<any[]>(`SELECT oe.metadata FROM operation_events oe JOIN operations o ON o.id = oe.operation_id WHERE o.id = ? AND o.actor_id = ? AND oe.actor_id = ? AND oe.reason_code = 'CREATED' AND oe.from_state IS NULL ORDER BY oe.id ASC LIMIT 1`, [id, actorId, actorId]);
    try { return (typeof rows[0]?.metadata === 'string' ? JSON.parse(rows[0].metadata) : rows[0]?.metadata)?.recoveryBinding ?? null; } catch { return null; }
  }

  async cancelForActor(id: string, actorId: number): Promise<Operation | null> {
    const op = await this.getForActor(id, actorId);
    if (!op) return null;
    if (!['queued', 'waiting_approval', 'claimed'].includes(op.state)) throw new Error('Operation cannot be cancelled in its current state');
    return this.transition(id, 'cancelled', 'CANCELLED_BY_ACTOR', actorId);
  }

  retryForActor(id: string, actorId: number, approval?: ApprovalRetry): Promise<Operation | null> {
    return this.tx(async c => {
      const [[row]] = await c.query<any[]>('SELECT * FROM operations WHERE id = ? AND actor_id = ? FOR UPDATE', [id, actorId]);
      if (!row) return null;
      const previous = this.map(row);
      if (previous.state !== 'failed' && previous.state !== 'cancelled') throw new OperationRetryUnavailableError('Operation cannot be retried in its current state');
      if (previous.origin === 'sql-approval') {
        if (!approval || previous.state !== 'failed' || !previous.approvalId) throw new OperationRetryUnavailableError('Operation cannot be retried in its current state');
        await approval.authorize(c, previous);
      }
      const [[receipt]] = await c.query<any[]>(`SELECT metadata FROM operation_events WHERE operation_id = ? AND reason_code = 'RETRY_CREATED' ORDER BY id DESC LIMIT 1 FOR SHARE`, [id]);
      if (receipt) {
        const meta = typeof receipt.metadata === 'string' ? JSON.parse(receipt.metadata) : receipt.metadata;
        const [[existing]] = await c.query<any[]>('SELECT * FROM operations WHERE id = ? AND actor_id = ?', [meta?.retryOperationId, actorId]);
        if (!existing) throw new Error('Retry receipt is unavailable');
        return this.map(existing);
      }
      if (previous.origin !== 'sql-approval') {
        const [[legacy]] = await c.query<any[]>(
          `SELECT * FROM operations WHERE actor_id = ? AND BINARY idempotency_key = ? AND origin = ? AND resource_type = ? AND resource_id = ? AND command_type = ? AND risk = ? AND correlation_id = ? AND attempt = ? AND created_at >= ? FOR SHARE`,
          [actorId, `${previous.idempotencyKey}:retry:${previous.attempt + 1}`, previous.origin, previous.resource.type, previous.resource.id, previous.commandType, previous.risk, previous.correlationId, previous.attempt + 1, previous.createdAt],
        );
        if (legacy) return this.map(legacy);
      }
      const next = await this.insert(c, { ...previous, actorId, idempotencyKey: randomUUID(), approvalId: undefined }, previous);
      if (previous.origin === 'sql-approval' && approval) {
        const approvalId = await approval.create(c, previous, next.id);
        await c.query("UPDATE operations SET approval_id = ?, state = 'waiting_approval' WHERE id = ?", [approvalId, next.id]);
        await this.append(c, next.id, 'queued', 'waiting_approval', 'NEEDS_APPROVAL', actorId, { approvalRequestId: approvalId });
        next.state = 'waiting_approval'; next.approvalId = approvalId;
      }
      await this.append(c, previous.id, previous.state, previous.state, 'RETRY_CREATED', actorId, { retryOperationId: next.id, retryApprovalId: next.approvalId, retryAttempt: next.attempt });
      return next;
    });
  }

  private async append(c: QueryExecutor, id: string, fromState: OperationState | null, toState: OperationState, reasonCode: string, actorId?: number, metadata?: Record<string, unknown>): Promise<void> {
    await c.query(`INSERT INTO operation_events (operation_id, from_state, to_state, reason_code, actor_id, metadata) VALUES (?, ?, ?, ?, ?, ?)`,
      [id, fromState, toState, reasonCode, actorId ?? null, metadata ? JSON.stringify(bounded(metadata)) : null]);
  }

  private parseJsonObject(v: unknown): Record<string, unknown> | undefined {
    if (!v) return undefined;
    let parsed: unknown = v;
    if (typeof v === 'string') { try { parsed = JSON.parse(v); } catch { return undefined; } }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  }

  private map(row: any): Operation {
    const result = this.parseJsonObject(row.result_json), error = this.parseJsonObject(row.error_json);
    return {
      id: row.id, actorId: Number(row.actor_id), origin: row.origin, resource: { type: row.resource_type, id: row.resource_id },
      commandType: row.command_type, risk: row.risk, idempotencyKey: row.idempotency_key, correlationId: row.correlation_id,
      state: row.state, attempt: Number(row.attempt), approvalId: row.approval_id ?? undefined,
      ...(result ? { result } : {}), ...(error ? { error } : {}),
      createdAt: new Date(row.created_at), updatedAt: new Date(row.updated_at), finishedAt: row.finished_at ? new Date(row.finished_at) : undefined,
    };
  }
}
