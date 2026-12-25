import { createHash, randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { OutboxService, type TransactionConnection, type TransactionPool, type OutboxInput } from '../workflows/outbox-service.js';
import { INVESTIGATION_ERROR_STATUS, type InvestigationSubject } from './contracts.js';
import { assertKnownPartial, type InvestigationContinuation } from './continuation.js';
import type { InvestigationEntryContext } from './entry-contracts.js';
import { notifyInvestigationRequestWake } from './execution-wake.js';
import { InvestigationSupplementAnswerSchema, type InvestigationSupplementAnswer } from './supplement-contracts.js';

type ErrorCode = keyof typeof INVESTIGATION_ERROR_STATUS;
export class InvestigationStoreError extends Error {
  readonly statusCode: number;
  readonly detail?: string;
  constructor(readonly code: ErrorCode, cause?: unknown, detail?: string) {
    super(code, { cause });
    this.statusCode = INVESTIGATION_ERROR_STATUS[code];
    if (detail) this.detail = detail;
  }
}

export type InvestigationActor = { kind: 'user' | 'service'; id: number };
export interface InvestigationAdmission {
  continuationOf?: InvestigationContinuation;
  supplement?: { resultId: string; resultVersion: number; observation: string; answer?: InvestigationSupplementAnswer };
  investigationId: string; actor: InvestigationActor; idempotencyKey: string; message: string; expectedVersion: number;
}
export interface InvestigationAcceptance { investigationId: string; sessionId: string; requestId: string; jobId: string; version: number; }
export interface InvestigationResource { type: 'instance' | 'server' | 'network_device'; id: number; role: 'primary' | 'related'; }
export interface InvestigationAdmissionResult { acceptance: InvestigationAcceptance; isNew: boolean; }
export interface AdmissionInvestigation {
  id: string; sessionId: string; profileId: string; profileVersion: number; scopeVersion: string; scopeRevision?: number;
  externalSource?: 'hertzbeat'; lifecycle: 'open' | 'waiting' | 'closed' | 'archived'; version: number;
  owner: Readonly<InvestigationActor>; resources: readonly Readonly<InvestigationResource>[];
}
interface InvestigationContext {
  subject: InvestigationSubject; from?: string; to?: string; entry?: InvestigationEntryContext;
  externalSource?: 'hertzbeat'; hertzbeatEventIds?: number[];
}
export interface InvestigationRecord extends AdmissionInvestigation {
  title: string; goal: string; context?: InvestigationContext;
  problemStatus: 'unconfirmed' | 'in_progress' | 'resolved' | 'not_applicable';
  activeRequestId: string | null; createdAt: Date; updatedAt: Date;
}
export interface InvestigationCreate {
  idempotencyKey?: string; context?: InvestigationContext; actor: InvestigationActor; title: string; goal: string;
  sessionId?: string; profileId: 'ops' | 'system'; profileVersion: number; resources: readonly InvestigationResource[];
}
export interface InvestigationPatch { expectedVersion: number; title?: string; goal?: string; lifecycle?: AdmissionInvestigation['lifecycle']; }
export interface InvestigationList {
  lifecycle?: AdmissionInvestigation['lifecycle']; profileId?: 'ops' | 'system';
  resource?: Pick<InvestigationResource, 'type' | 'id'>; query?: string; limit?: number; offset?: number;
}
export type InvestigationOperation = 'create' | 'read' | 'patch' | 'admit' | 'cancel';
export interface AdmissionAuthorizer {
  (connection: TransactionConnection, actor: Readonly<InvestigationActor>, investigation: Readonly<AdmissionInvestigation>, operation: InvestigationOperation): Promise<void>;
  prepareReadList?(connection: TransactionConnection, actor: Readonly<InvestigationActor>, investigations: readonly Readonly<AdmissionInvestigation>[]): Promise<void>;
  clearReadList?(connection: TransactionConnection): void;
}
export interface InvestigationCancellation {
  investigation: Readonly<InvestigationRecord>; requestId: string; actor: Readonly<InvestigationActor>; messageId: string | null;
  snapshot: unknown; job: { id: string; state: string; attempts: number; fencingToken: number; leaseActive: boolean };
}
export type InvestigationCancellationHook = (connection: TransactionConnection, cancellation: Readonly<InvestigationCancellation>) => Promise<void>;

const requireCancellationHook: InvestigationCancellationHook = async (c, v) => {
  const snap = typeof v.snapshot === 'string' ? JSON.parse(v.snapshot) : v.snapshot;
  const [allocs] = await c.execute('SELECT id FROM investigation_budget_ledger WHERE request_id = ? FOR UPDATE', [v.requestId]) as [RowDataPacket[], unknown];
  if (v.actor.kind === 'service' || snap?.budgetReceipt || allocs.length) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
};

const invalid = () => new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const validActor = (a: InvestigationActor) => !!a && ['user', 'service'].includes(a.kind) && Number.isSafeInteger(a.id) && a.id > 0 && a.id <= 4_294_967_295;
const validText = (v: unknown, max: number): v is string => typeof v === 'string' && !!v.trim() && v.length <= max;
const validKey = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && Buffer.byteLength(v) <= 255;
const select = async <T extends RowDataPacket>(c: TransactionConnection, sql: string, values: unknown[]): Promise<T[]> => (await c.execute(sql, values) as [T[], unknown])[0];
const RESOURCE_TYPES = ['instance', 'server', 'network_device'];
const lifecycles = ['open', 'waiting', 'closed', 'archived'];
export const maxInvestigationResources = 20;

export const admissionMessage = (input: Pick<InvestigationAdmission, 'message' | 'supplement'>): string =>
  input.supplement ? `基于已保存结果 V${input.supplement.resultVersion} 的结构化补充（用户陈述，尚未验证）：\n${input.supplement.observation}\n本轮问题：\n${input.message}` : input.message;

function validateAdmission(input: InvestigationAdmission): void {
  if (!input || !uuid.test(input.investigationId) || !validActor(input.actor) || !validKey(input.idempotencyKey)
    || !validText(input.message, 2_000) || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) throw invalid();
  const s = input.supplement;
  if (s && (!uuid.test(s.resultId) || !Number.isSafeInteger(s.resultVersion) || s.resultVersion < 1 || !validText(s.observation, 1_000)
    || Object.keys(s).some(k => !['resultId', 'resultVersion', 'observation', 'answer'].includes(k))
    || (s.answer !== undefined && !Value.Check(InvestigationSupplementAnswerSchema, s.answer)))) throw invalid();
}

export class MysqlInvestigationStore {
  constructor(private readonly poolProvider: () => Pool | null, private readonly authorize: AdmissionAuthorizer,
    private readonly cancelBudget: InvestigationCancellationHook = requireCancellationHook) {}

  async transaction<T>(work: (connection: TransactionConnection, append: (event: OutboxInput) => Promise<string>) => Promise<T>): Promise<T> {
    if (typeof this.authorize !== 'function') throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
    const pool = this.poolProvider();
    if (!pool) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
    try { return await new OutboxService(pool as unknown as TransactionPool).transaction(work); }
    catch (err) { if (err instanceof InvestigationStoreError) throw err; throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE', err); }
  }

  private toRecord(row: RowDataPacket, resources: readonly RowDataPacket[], creation?: RowDataPacket): InvestigationRecord {
    const context = creation?.command_snapshot?.context;
    return {
      ...(context ? { context } : {}), id: row.id, sessionId: row.session_id, title: row.title, goal: row.goal,
      profileId: row.profile_id, profileVersion: Number(row.profile_version), scopeVersion: row.scope_version, scopeRevision: Number(row.scope_revision ?? 0),
      ...(row.external_source === 'hertzbeat' ? { externalSource: 'hertzbeat' as const } : {}),
      lifecycle: row.lifecycle, problemStatus: row.problem_status, version: Number(row.version),
      owner: Object.freeze({ kind: row.owner_kind, id: Number(row.owner_id) }),
      resources: Object.freeze(resources.map(r => Object.freeze({ type: r.resource_type, id: Number(r.resource_id), role: r.role }))),
      activeRequestId: row.active_request_id, createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  private async map(c: TransactionConnection, row: RowDataPacket): Promise<InvestigationRecord> {
    const resources = await select(c, `SELECT resource_type, resource_id, role FROM investigation_resources WHERE investigation_id = ? ORDER BY resource_type, resource_id FOR SHARE`, [row.id]);
    const [creation] = await select(c, 'SELECT command_snapshot FROM investigation_create_keys WHERE investigation_id = ?', [row.id]);
    return this.toRecord(row, resources, creation);
  }

  private async load(c: TransactionConnection, id: string, lock: 'UPDATE' | 'SHARE'): Promise<InvestigationRecord> {
    const [row] = await select(c, `SELECT * FROM investigations WHERE id = ? FOR ${lock}`, [id]);
    if (!row) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
    return this.map(c, row);
  }

  async create(input: InvestigationCreate): Promise<InvestigationRecord> {
    input = input && { ...input, actor: { ...input.actor }, resources: Array.isArray(input.resources) ? input.resources.map(r => ({ ...r })) : input.resources };
    return this.transaction(c => this.createInTransaction(c, input));
  }

  async createInTransaction(c: TransactionConnection, input: InvestigationCreate): Promise<InvestigationRecord> {
    if (typeof this.authorize !== 'function') throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
    if (!input || !validActor(input.actor) || !validText(input.title, 200) || !validText(input.goal, 2_000)
      || !['ops', 'system'].includes(input.profileId) || !Number.isSafeInteger(input.profileVersion) || input.profileVersion < 1
      || (input.idempotencyKey !== undefined && !validKey(input.idempotencyKey))
      || (input.sessionId !== undefined && !validText(input.sessionId, 100))
      || !Array.isArray(input.resources) || input.resources.length > maxInvestigationResources
      || input.resources.some(r => !r || !RESOURCE_TYPES.includes(r.type) || !Number.isSafeInteger(r.id) || r.id <= 0 || r.id > 4_294_967_295 || !['primary', 'related'].includes(r.role))) throw invalid();
    if ((input.profileId === 'ops' && !input.resources.length) || (input.profileId === 'system' && input.resources.length)) throw new InvestigationStoreError('PROFILE_SUBJECT_UNSUPPORTED');
    input = { ...input, actor: { ...input.actor }, resources: input.resources.map(r => ({ ...r })) };
    const resources = input.resources.map(({ type, id, role }) => ({ type, id, role })).sort((a, b) => a.type.localeCompare(b.type) || a.id - b.id);
    if (new Set(resources.map(r => `${r.type}:${r.id}`)).size !== resources.length) throw invalid();
    const command = { title: input.title, goal: input.goal, profileId: input.profileId, profileVersion: input.profileVersion, resources, sessionId: input.sessionId ?? null, context: input.context ?? null };
    const commandHash = createHash('sha256').update(JSON.stringify(command)).digest('hex');
    const createKey = input.idempotencyKey === undefined ? undefined : [input.actor.kind, input.actor.id, Buffer.from(input.idempotencyKey)];

    if (createKey) {
      await c.execute(`INSERT INTO investigation_create_keys (actor_kind, actor_id, idempotency_key, command_hash, command_snapshot) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE investigation_id = investigation_id`, [...createKey, commandHash, JSON.stringify(command)]);
      const [prev] = await select(c, `SELECT * FROM investigation_create_keys WHERE actor_kind = ? AND actor_id = ? AND idempotency_key = ? FOR UPDATE`, createKey);
      await c.execute(`INSERT INTO investigation_admission_keys (actor_kind, actor_id, idempotency_key) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE request_id = request_id`, createKey);
      await c.execute(`SELECT request_id FROM investigation_admission_keys WHERE actor_kind = ? AND actor_id = ? AND idempotency_key = ? FOR UPDATE`, createKey);
      if (prev.investigation_id) {
        const [binding] = await select(c, 'SELECT session_id FROM investigations WHERE id = ?', [prev.investigation_id]);
        if (!binding) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
        await c.execute('SELECT id FROM chat_sessions WHERE session_id = ? FOR UPDATE', [binding.session_id]);
        const record = await this.load(c, prev.investigation_id, 'UPDATE');
        await this.authorize(c, Object.freeze(input.actor), Object.freeze(record), 'create');
        if (prev.command_hash !== commandHash) throw new InvestigationStoreError('IDEMPOTENCY_PAYLOAD_MISMATCH');
        return { ...record, version: 1 };
      }
    }

    const scopeVersion = createHash('sha256').update(JSON.stringify(resources)).digest('hex'), sessionId = input.sessionId ?? randomUUID();
    if (input.sessionId) {
      const [session] = await select(c, 'SELECT user_id FROM chat_sessions WHERE session_id = ? FOR UPDATE', [sessionId]);
      if (!session || Number(session.user_id) !== input.actor.id) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
      if ((await select(c, 'SELECT id FROM investigations WHERE session_id = ? FOR UPDATE', [sessionId])).length) throw new InvestigationStoreError('INVESTIGATION_SESSION_ALREADY_LINKED');
      if ((await select(c, "SELECT id FROM agent_runs WHERE session_id = ? AND state = 'running' FOR UPDATE", [sessionId])).length) throw new InvestigationStoreError('INVESTIGATION_ACTIVE_REQUEST');
    } else {
      await c.execute(`INSERT INTO chat_sessions (session_id, user_id, title, message_count, last_message_at) VALUES (?, ?, ?, 0, NOW())`, [sessionId, input.actor.id, input.title]);
    }
    const now = new Date();
    const record: InvestigationRecord = {
      id: randomUUID(), sessionId, title: input.title, goal: input.goal, profileId: input.profileId, profileVersion: input.profileVersion, scopeVersion,
      ...(input.context?.externalSource ? { externalSource: input.context.externalSource } : {}), lifecycle: 'open', problemStatus: 'unconfirmed', version: 1,
      owner: Object.freeze({ ...input.actor }), resources: Object.freeze(resources.map(r => Object.freeze(r))), activeRequestId: null, createdAt: now, updatedAt: now,
    };
    await this.authorize(c, Object.freeze(input.actor), Object.freeze(record), 'create');
    await c.execute(`INSERT INTO investigations (id, title, goal, profile_id, profile_version, session_id, owner_kind, owner_id, scope_version, external_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [record.id, record.title, record.goal, record.profileId, record.profileVersion, sessionId, record.owner.kind, record.owner.id, scopeVersion, record.externalSource ?? null]);
    for (const r of resources) await c.execute(`INSERT INTO investigation_resources (investigation_id, resource_type, resource_id, role) VALUES (?, ?, ?, ?)`, [record.id, r.type, r.id, r.role]);
    if (createKey) await c.execute(`UPDATE investigation_create_keys SET investigation_id = ? WHERE actor_kind = ? AND actor_id = ? AND idempotency_key = ?`, [record.id, ...createKey]);
    return this.load(c, record.id, 'UPDATE');
  }

  async detail(actor: InvestigationActor, id: string): Promise<InvestigationRecord> {
    if (!validActor(actor) || !uuid.test(id)) throw invalid();
    actor = Object.freeze({ ...actor });
    return this.transaction(async c => { const rec = await this.load(c, id, 'SHARE'); await this.authorize(c, actor, Object.freeze(rec), 'read'); return rec; });
  }

  async list(actor: InvestigationActor, options: InvestigationList = {}): Promise<{ items: InvestigationRecord[]; total: number }> {
    const { limit = 20, offset = 0, lifecycle, profileId, query, resource } = { ...options, resource: options.resource ? { ...options.resource } : undefined };
    if (!validActor(actor) || !Number.isSafeInteger(limit) || limit < 1 || limit > 50 || !Number.isSafeInteger(offset) || offset < 0
      || (lifecycle !== undefined && !lifecycles.includes(lifecycle)) || (profileId !== undefined && !['ops', 'system'].includes(profileId))
      || (query !== undefined && !validText(query, 200)) || (resource !== undefined && (!RESOURCE_TYPES.includes(resource.type) || !Number.isSafeInteger(resource.id) || resource.id <= 0))) throw invalid();
    actor = Object.freeze({ ...actor });
    const legacy = process.env.NODE_ENV === 'test' && process.env.INVESTIGATION_LIST_AGGREGATION === '0';
    return this.transaction(async c => {
      const rows = await select(c, `SELECT * FROM investigations ${lifecycle ? 'WHERE lifecycle = ?' : ''} ORDER BY updated_at DESC, id DESC FOR SHARE`, lifecycle ? [lifecycle] : []);
      if (legacy) {
        const visible: InvestigationRecord[] = [];
        for (const row of rows) { const rec = await this.map(c, row); if (await this.keepReadable(c, actor, rec, profileId, query, resource)) visible.push(rec); }
        return { total: visible.length, items: visible.slice(offset, offset + limit) };
      }
      const resRows = await select(c, `SELECT r.investigation_id, r.resource_type, r.resource_id, r.role FROM investigations i STRAIGHT_JOIN investigation_resources r ON r.investigation_id = i.id ${lifecycle ? 'WHERE i.lifecycle = ?' : ''} ORDER BY r.investigation_id, r.resource_type, r.resource_id FOR SHARE`, lifecycle ? [lifecycle] : []);
      const grouped = new Map<string, RowDataPacket[]>();
      for (const rr of resRows) { const b = grouped.get(rr.investigation_id) ?? []; b.push(rr); grouped.set(rr.investigation_id, b); }
      const records = rows.map(row => this.toRecord(row, grouped.get(row.id) ?? []));
      try {
        if (this.authorize.prepareReadList) await this.authorize.prepareReadList(c, actor, records);
        const visible: InvestigationRecord[] = [];
        for (const rec of records) if (await this.keepReadable(c, actor, rec, profileId, query, resource)) visible.push(rec);
        const page = visible.slice(offset, offset + limit);
        if (!page.length) return { total: visible.length, items: page };
        const snaps = await select(c, `SELECT investigation_id, command_snapshot FROM investigation_create_keys WHERE investigation_id IN (${page.map(() => '?').join(',')})`, page.map(i => i.id));
        const contexts = new Map<string, InvestigationRecord['context']>();
        for (const s of snaps) if (!contexts.has(s.investigation_id) && s.command_snapshot?.context) contexts.set(s.investigation_id, s.command_snapshot.context);
        return { total: visible.length, items: page.map(i => { const ctx = contexts.get(i.id); return ctx ? { ...i, context: ctx } : i; }) };
      } finally { this.authorize.clearReadList?.(c); }
    });
  }

  private async keepReadable(c: TransactionConnection, actor: Readonly<InvestigationActor>, record: InvestigationRecord,
    profileId: InvestigationList['profileId'], query: string | undefined, resource: InvestigationList['resource']): Promise<boolean> {
    try { await this.authorize(c, actor, Object.freeze(record), 'read'); }
    catch (err) { if (err instanceof InvestigationStoreError && err.code === 'INVESTIGATION_NOT_FOUND') return false; throw err; }
    return !(profileId && record.profileId !== profileId)
      && !(resource && !record.resources.some(r => r.type === resource.type && r.id === resource.id))
      && !(query && !`${record.id} ${record.title} ${record.goal}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  }

  async patch(actor: InvestigationActor, id: string, patch: InvestigationPatch): Promise<InvestigationRecord> {
    if (!validActor(actor) || !uuid.test(id) || !patch || !Number.isSafeInteger(patch.expectedVersion) || patch.expectedVersion < 1
      || Object.keys(patch).some(k => !['expectedVersion', 'title', 'goal', 'lifecycle'].includes(k))
      || (patch.title !== undefined && !validText(patch.title, 200)) || (patch.goal !== undefined && !validText(patch.goal, 2_000))
      || (patch.lifecycle !== undefined && !lifecycles.includes(patch.lifecycle))
      || (patch.title === undefined && patch.goal === undefined && patch.lifecycle === undefined)) throw invalid();
    patch = { ...patch }; actor = Object.freeze({ ...actor });
    return this.transaction(async c => {
      const rec = await this.load(c, id, 'UPDATE');
      await this.authorize(c, actor, Object.freeze(rec), 'patch');
      if (rec.version !== patch.expectedVersion || !Number.isSafeInteger(rec.version + 1)) throw new InvestigationStoreError('VERSION_CONFLICT');
      if (rec.activeRequestId && ((patch.goal !== undefined && patch.goal !== rec.goal) || (patch.lifecycle !== undefined && patch.lifecycle !== rec.lifecycle))) throw new InvestigationStoreError('INVESTIGATION_ACTIVE_REQUEST');
      const reopening = ['closed', 'archived'].includes(rec.lifecycle) && patch.lifecycle !== undefined && ['open', 'waiting'].includes(patch.lifecycle);
      const nextLifecycle = patch.lifecycle ?? rec.lifecycle, nextVersion = rec.version + 1;
      await c.execute(`UPDATE investigations SET title = ?, goal = ?, lifecycle = ?, problem_status = ?, version = ? WHERE id = ?`,
        [patch.title ?? rec.title, patch.goal ?? rec.goal, nextLifecycle, reopening ? 'unconfirmed' : rec.problemStatus, nextVersion, id]);
      if (reopening) {
        const [clock] = await select(c, 'SELECT CURRENT_TIMESTAMP(3) AS now', []);
        const reopenedAt = new Date(clock?.now ?? Date.now()).toISOString();
        await c.execute('INSERT INTO investigation_stream_heads (investigation_id) VALUES (?) ON DUPLICATE KEY UPDATE sequence = sequence', [id]);
        const [head] = await select(c, 'SELECT sequence FROM investigation_stream_heads WHERE investigation_id = ? FOR UPDATE', [id]);
        const seq = Number(head?.sequence ?? 0) + 1;
        const ev = { schemaVersion: 1, investigationId: id, sequence: seq, type: 'investigation.changed', occurredAt: reopenedAt, payload: { version: nextVersion, lifecycle: nextLifecycle, problemStatus: 'unconfirmed' } };
        await c.execute('INSERT INTO investigation_stream_events (investigation_id, sequence, source_key, event_json, occurred_at) VALUES (?, ?, ?, ?, ?)', [id, seq, Buffer.from(`reopen:${nextVersion}`), JSON.stringify(ev), new Date(reopenedAt)]);
        await c.execute('UPDATE investigation_stream_heads SET sequence = ? WHERE investigation_id = ?', [seq, id]);
      }
      return this.load(c, id, 'UPDATE');
    });
  }

  async cancel(actor: InvestigationActor, id: string, requestId: string): Promise<{ accepted: true }> {
    if (!validActor(actor) || !uuid.test(id) || !uuid.test(requestId)) throw invalid();
    let result: { accepted: true };
    for (let attempt = 0; ; attempt++) {
      try {
        result = await this.transaction(async c => {
          const [binding] = await select(c, 'SELECT session_id FROM investigations WHERE id = ?', [id]);
          if (!binding) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
          await c.execute('SELECT id FROM chat_sessions WHERE session_id = ? FOR UPDATE', [binding.session_id]);
          const rec = await this.load(c, id, 'UPDATE');
          await this.authorize(c, Object.freeze({ ...actor }), Object.freeze(rec), 'cancel');
          const [req] = await select(c, 'SELECT * FROM investigation_requests WHERE id = ? AND investigation_id = ? FOR UPDATE', [requestId, id]);
          if (!req) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
          const [job] = await select(c, `SELECT *, (lease_expires_at > NOW() AND lease_owner IS NOT NULL) AS lease_active FROM workflow_jobs WHERE id = ? FOR UPDATE`, [req.job_id]);
          if (!job) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
          await c.execute('UPDATE investigation_requests SET cancel_requested_at = COALESCE(cancel_requested_at, NOW()) WHERE id = ?', [requestId]);
          if (['queued', 'retry'].includes(job.state)) {
            await this.cancelBudget(c, { investigation: rec, requestId, actor: Object.freeze({ kind: req.actor_kind, id: Number(req.actor_id) }), messageId: req.message_id, snapshot: req.request_snapshot, job: { id: req.job_id, state: job.state, attempts: Number(job.attempts), fencingToken: Number(job.fencing_token), leaseActive: !!job.lease_active } });
            await c.execute("UPDATE workflow_jobs SET state = 'cancelled' WHERE id = ?", [req.job_id]);
            if (rec.activeRequestId === requestId) await c.execute(`UPDATE investigations SET active_request_id = NULL, lifecycle = 'waiting', version = version + 1 WHERE id = ?`, [id]);
          }
          return { accepted: true as const };
        });
        break;
      } catch (err) {
        const cause = err instanceof InvestigationStoreError ? err.cause : err;
        if (attempt >= 2 || (cause as { code?: string })?.code !== 'ER_LOCK_DEADLOCK') throw err;
      }
    }
    notifyInvestigationRequestWake(requestId);
    return result;
  }

  async admit(input: InvestigationAdmission): Promise<InvestigationAcceptance> {
    input = input && { ...input, actor: { ...input.actor } };
    return this.transaction(async (c, append) => (await this.admitInTransaction(c, append, input)).acceptance);
  }

  async admitInTransaction(c: TransactionConnection, append: (event: OutboxInput) => Promise<string>, input: InvestigationAdmission): Promise<InvestigationAdmissionResult> {
    validateAdmission(input);
    input = { ...input, actor: { ...input.actor }, ...(input.supplement ? { supplement: structuredClone(input.supplement) } : {}) };
    if (typeof this.authorize !== 'function') throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
    const requestHash = createHash('sha256').update(JSON.stringify([
      input.investigationId, input.message, input.expectedVersion,
      ...(input.continuationOf ? [input.continuationOf.requestId, input.continuationOf.runId, input.continuationOf.resultVersion, input.continuationOf.notAfter ?? null] : []),
      ...(input.supplement ? [input.supplement.resultId, input.supplement.resultVersion, input.supplement.observation, ...(input.supplement.answer ? [input.supplement.answer.gapIndex, input.supplement.answer.kind, 'value' in input.supplement.answer ? input.supplement.answer.value : null, 'source' in input.supplement.answer ? input.supplement.answer.source : null] : [])] : []),
    ])).digest('hex');
    const keyValues = [input.actor.kind, input.actor.id, Buffer.from(input.idempotencyKey, 'utf8')];
    await c.execute(`INSERT INTO investigation_admission_keys (actor_kind, actor_id, idempotency_key) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE request_id = request_id`, keyValues);
    const [resv] = await select(c, `SELECT request_id FROM investigation_admission_keys WHERE actor_kind = ? AND actor_id = ? AND idempotency_key = ? FOR UPDATE`, keyValues);
    const [binding] = await select(c, 'SELECT session_id FROM investigations WHERE id = ?', [input.investigationId]);
    if (!binding) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
    await c.execute('SELECT id FROM chat_sessions WHERE session_id = ? FOR UPDATE', [binding.session_id]);
    const [row] = await select(c, 'SELECT * FROM investigations WHERE id = ? FOR UPDATE', [input.investigationId]);
    if (!row) throw new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
    const inv = await this.map(c, row);
    await this.authorize(c, Object.freeze(input.actor), Object.freeze(inv), 'admit');
    if (resv.request_id) {
      const [prev] = await select(c, 'SELECT * FROM investigation_requests WHERE id = ? FOR UPDATE', [resv.request_id]);
      if (!prev) throw new InvestigationStoreError('INVESTIGATION_QUEUE_UNAVAILABLE');
      if (prev.request_hash !== requestHash) throw new InvestigationStoreError('IDEMPOTENCY_PAYLOAD_MISMATCH');
      return { isNew: false, acceptance: { investigationId: prev.investigation_id, sessionId: inv.sessionId, requestId: prev.id, jobId: prev.job_id, version: Number(prev.accepted_version) } };
    }
    if (row.active_request_id) throw new InvestigationStoreError('INVESTIGATION_ACTIVE_REQUEST');
    if (inv.version !== input.expectedVersion) throw new InvestigationStoreError('VERSION_CONFLICT');
    if (['closed', 'archived'].includes(inv.lifecycle)) throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
    const [latestRun] = await select(c, `SELECT r.state, r.result_json, l.state AS ledger_state FROM investigation_requests q LEFT JOIN agent_runs r ON CAST(r.idempotency_key AS BINARY)=CAST(CONCAT('investigation:',q.id) AS BINARY) LEFT JOIN investigation_budget_ledger l ON l.request_id=q.id WHERE q.investigation_id=? ORDER BY q.accepted_version DESC LIMIT 1 FOR UPDATE`, [inv.id]);
    if (input.continuationOf) await assertKnownPartial(c, inv.id, input.continuationOf);
    else if (latestRun) {
      const exec = latestRun.result_json ? (typeof latestRun.result_json === 'string' ? JSON.parse(latestRun.result_json) : latestRun.result_json)?.investigationExecution : undefined;
      const unresolved = Boolean(exec?.usageUnknown) || exec?.provider != null || Object.values(exec?.tools ?? {}).some((t: any) => t?.status === 'running') || latestRun.ledger_state === 'sent' || latestRun.ledger_state === 'unknown';
      if (latestRun.state !== 'completed' && unresolved) throw new InvestigationStoreError('INVESTIGATION_PROVIDER_UNKNOWN');
      if (latestRun.state === 'partial') throw new InvestigationStoreError('VERSION_CONFLICT');
    }
    if (input.supplement) {
      const [base] = await select(c, `SELECT id, version, result_json FROM investigation_results WHERE investigation_id = ? ORDER BY version DESC LIMIT 1 FOR UPDATE`, [inv.id]);
      if (!base || base.id !== input.supplement.resultId || Number(base.version) !== input.supplement.resultVersion) throw new InvestigationStoreError('VERSION_CONFLICT');
      if (input.supplement.answer) {
        const res = typeof base.result_json === 'string' ? JSON.parse(base.result_json) : base.result_json;
        const q = res?.unresolvedQuestions?.[input.supplement.answer.gapIndex];
        if (typeof q !== 'string' || !q.trim()) throw invalid();
        const ans = input.supplement.answer;
        const stmt = ans.kind === 'unknown' ? '不清楚；保留此缺口，不推定正常或异常' : ans.kind === 'choice' ? `${ans.value === 'observed' ? '观察到相关现象' : '未观察到相关现象'}；来源：用户观察（未验证）` : `数值：${ans.value}；来源：${ans.source === 'user_measurement' ? '用户测量' : '用户转录监控展示'}（单位与时间以原缺口为准；未验证）`;
        input.message = `核实当前结果中的缺口：${q}\n${stmt}。\n${input.message}`;
      }
    }
    const version = inv.version + 1;
    if (!Number.isSafeInteger(version)) throw new InvestigationStoreError('VERSION_CONFLICT');
    const requestId = randomUUID(), jobId = randomUUID(), jobKey = `investigation.execute:${requestId}`;
    const snapshot = { ...inv, problemStatus: 'unconfirmed' as const, actor: { ...input.actor }, message: admissionMessage(input), ...(input.supplement ? { supplement: structuredClone(input.supplement) } : {}), ...(input.continuationOf ? { continuationOf: structuredClone(input.continuationOf) } : {}) };
    await c.execute(`INSERT INTO investigation_requests (id, investigation_id, actor_kind, actor_id, idempotency_key, request_hash, request_snapshot, job_id, accepted_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [requestId, input.investigationId, ...keyValues, requestHash, JSON.stringify(snapshot), jobId, version]);
    const eventId = await append({ eventType: 'investigation.request.accepted', schemaVersion: 1, aggregateType: 'investigation', aggregateId: inv.id, aggregateVersion: version, payload: { requestId, jobId, version }, idempotencyKey: jobKey });
    await c.execute(`INSERT INTO workflow_jobs (id, job_type, schema_version, payload, idempotency_key) VALUES (?, 'investigation.execute', 1, ?, ?)`, [jobId, JSON.stringify({ investigationId: inv.id, requestId }), jobKey]);
    await c.execute('UPDATE outbox_events SET published_at = NOW() WHERE id = ?', [eventId]);
    await c.execute(`UPDATE investigations SET active_request_id = ?, version = ?, lifecycle = 'open', problem_status = 'unconfirmed' WHERE id = ?`, [requestId, version, inv.id]);
    await c.execute(`UPDATE investigation_admission_keys SET request_id = ? WHERE actor_kind = ? AND actor_id = ? AND idempotency_key = ?`, [requestId, ...keyValues]);
    return { isNew: true, acceptance: { investigationId: inv.id, sessionId: inv.sessionId, requestId, jobId, version } };
  }
}
