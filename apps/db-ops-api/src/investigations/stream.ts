import type { PoolConnection } from 'mysql2/promise';
import { projectionDocuments, createMessageProjection, hydrateMessageProjection, reduceMessageProjection, type MessageProjection, type ProjectionDocument } from '@slide/agent-core/message-projection';
import type { MessageParts } from '@slide/agent-core';
import type { ActorContext } from '../auth/actor-context.js';
import { evidenceHash, redactEvidence } from '../analysis/analysis-evidence.js';
import { CanonicalStore } from '../adapter/canonical-store.js';
import { freezeInvestigationCaller } from './authorization.js';
import { validateInvestigationStreamEvent, type InvestigationStreamEvent } from './contracts.js';
import { InvestigationObservationDatabase, captureObservation, observationRows, decode, invalidObservation } from './observation-db.js';
import { InvestigationStoreError } from './store.js';

export function publicDocument(document: MessageParts): ProjectionDocument {
  const allowlisted: ProjectionDocument = {
    version: document.version,
    id: document.id,
    role: document.role,
    source: document.source,
    status: document.status,
    ...(document.runId !== undefined ? { runId: document.runId } : {}),
    ...(document.turnId !== undefined ? { turnId: document.turnId } : {}),
    ...(document.projectionMessageId !== undefined ? { projectionMessageId: document.projectionMessageId } : {}),
    ...(document.runTerminal !== undefined ? { runTerminal: document.runTerminal } : {}),
    ...(document.durable !== undefined ? { durable: structuredClone(document.durable) } : {}),
    ...(document.attempt !== undefined ? { attempt: document.attempt } : {}),
    ...(document.sourceRequestId !== undefined ? { sourceRequestId: document.sourceRequestId } : {}),
    parts: structuredClone(document.parts).filter(p => p.type !== 'reasoning'),
  };
  const safe = redactEvidence(allowlisted) as ProjectionDocument;
  for (const p of safe.parts) {
    if (p.type === 'tool_call') {
      try { p.call.function.arguments = JSON.stringify(redactEvidence(JSON.parse(p.call.function.arguments))); } catch { p.call.function.arguments = '{}'; }
    } else if (p.type === 'tool_result' && typeof p.content === 'string') {
      try { p.content = JSON.stringify(redactEvidence(JSON.parse(p.content))); } catch { p.content = redactEvidence(p.content) as string; }
    }
    if ('text' in p && typeof p.text === 'string') p.text = p.text.slice(-8192);
  }
  return projectionDocuments([safe])[0];
}

export interface InvestigationProjection {
  investigationId: string; sequence: number; runs: Record<string, MessageProjection>; documents: ProjectionDocument[];
  evidenceIds: string[]; results: Array<{ resultId: string; resultVersion: number; schemaVersion: 2 }>;
  metadata?: { version: number; lifecycle: string; problemStatus: string };
}
export const emptyInvestigationProjection = (id: string): InvestigationProjection => ({ investigationId: id, sequence: 0, runs: {}, documents: [], evidenceIds: [], results: [] });

export function reduceInvestigationEvents(state: InvestigationProjection, batch: readonly InvestigationStreamEvent[]): InvestigationProjection {
  const next = structuredClone(state);
  for (const ev of [...batch].sort((a, b) => a.sequence - b.sequence)) {
    if (ev.investigationId !== state.investigationId || !validateInvestigationStreamEvent(ev).ok) throw new Error('INVALID_INVESTIGATION_EVENT');
    if (ev.sequence <= next.sequence) continue;
    if (ev.sequence !== next.sequence + 1) throw new Error('REPLAY_REQUIRED');
    if (ev.type === 'parts.operation') {
      const operations = ev.payload.operations.map(op => {
        if (op.type !== 'parts.persisted') return op;
        for (const doc of op.documents) { const i = next.documents.findIndex(d => d.id === doc.id); if (i < 0) next.documents.push(doc); else next.documents[i] = doc; }
        return { ...op, documents: op.documents.filter(d => d.role !== 'user' && d.role !== 'system') };
      });
      next.runs[ev.runId] = reduceMessageProjection(next.runs[ev.runId] ?? createMessageProjection(ev.runId), { ...ev.payload, operations });
    } else if (ev.type === 'evidence.added' && !next.evidenceIds.includes(ev.payload.evidenceId)) next.evidenceIds.push(ev.payload.evidenceId);
    else if (ev.type === 'result.persisted' && !next.results.some(r => r.resultId === ev.payload.resultId)) next.results.push(ev.payload);
    else if (ev.type === 'investigation.changed') next.metadata = ev.payload;
    else if (ev.type === 'run.terminal') {
      const s = next.runs[ev.runId] ?? createMessageProjection(ev.runId);
      s.runState = ev.payload.state; s.terminal = ev.payload.state; s.durable = { kind: 'mysql', reference: ev.runId };
      next.runs[ev.runId] = s;
    }
    next.sequence = ev.sequence;
  }
  return next;
}

const at = (v: any) => new Date(v).toISOString();
export async function captureCanonicalDocument(c: PoolConnection, id: string, requestId: string, document: MessageParts, occurredAt: string): Promise<void> {
  const doc = publicDocument(document);
  if (!doc.runId) throw invalidObservation();
  await captureObservation(c, id, `parts:${evidenceHash(doc.id)}`, {
    type: 'parts.operation', requestId, runId: doc.runId, occurredAt,
    payload: { version: 1, runId: doc.runId, sequence: 0, attempt: 0, operations: [{ type: 'parts.persisted', documents: projectionDocuments([doc]) }] },
  });
}

export interface InvestigationSnapshot {
  investigationId: string; watermark: number; projectionHash: string; documents: MessageParts[];
  metadata: { version: number; lifecycle: string; problemStatus: string };
  runs: Array<{ requestId: string; runId: string; state: string; resolution: 'known' | 'outcome_unknown' }>;
  projection: InvestigationProjection; evidenceIds: string[];
  results: Array<{ resultId: string; resultVersion: number; schemaVersion: 2 }>; truncated: boolean; nextBefore: string | null;
}
export interface InvestigationReplay { events: InvestigationStreamEvent[]; nextCursor: number; hasMore: boolean; replayRequired: boolean; watermark: number; }

export class InvestigationStreamStore extends InvestigationObservationDatabase {
  private canonical = new CanonicalStore(this.poolProvider as never, this.authorization);
  private async capture(c: PoolConnection, inv: any, actor: ActorContext): Promise<Omit<InvestigationSnapshot, 'watermark' | 'projectionHash'>> {
    const id = inv.id;
    const [rec] = await observationRows(c, 'SELECT * FROM investigations WHERE id = ?', [id]);
    const requests = await observationRows(c, 'SELECT * FROM investigation_requests WHERE investigation_id = ? ORDER BY created_at, id', [id]);
    for (const r of requests) await captureObservation(c, id, `request:${r.id}`, { type: 'request.accepted', requestId: r.id, occurredAt: at(r.created_at), payload: { jobId: r.job_id, version: Number(r.accepted_version) } });
    const rows = await observationRows(c, `SELECT ar.id, ar.state, ar.created_at, ar.finished_at, JSON_EXTRACT(ar.result_json, '$.resolution') AS resolution_json, ir.id AS request_id
      FROM agent_runs ar JOIN investigation_requests ir ON ir.investigation_id = ? AND ar.session_id = ? AND ar.message_id = ir.message_id AND ar.actor_id = ir.actor_id AND ar.idempotency_key = CONCAT('investigation:', ir.id)
      ORDER BY ir.accepted_version, ar.created_at, ar.id`, [id, inv.sessionId]);
    const runs: InvestigationSnapshot['runs'] = [];
    for (const run of rows) {
      await captureObservation(c, id, `run:${run.id}:started`, { type: 'run.started', requestId: run.request_id, runId: run.id, occurredAt: at(run.created_at), payload: {} });
      const res = decode(run.resolution_json), unknown = run.state === 'partial' && (/UNKNOWN/.test(res?.reasonCode ?? '') || res?.kind === 'outcome_unknown');
      runs.push({ requestId: run.request_id, runId: run.id, state: unknown ? 'partial' : run.state, resolution: unknown ? 'outcome_unknown' : 'known' });
    }
    const page = await this.canonical.getObservationPage(c as never, actor, id, 200);
    const documents = page.messages.flatMap(m => m.messageParts ? [publicDocument(m.messageParts)] : []);
    for (const doc of documents) { const r = requests.find(x => x.message_id === doc.turnId || x.message_id === doc.id); if (r) await captureCanonicalDocument(c, id, r.id, doc, at(r.created_at)); }
    let omitted = false;
    while (documents.length > 1 && Buffer.byteLength(JSON.stringify(documents)) > 48 * 1024) { documents.shift(); omitted = true; }
    for (const run of rows) if (run.state !== 'running') {
      const pub = runs.find(r => r.runId === run.id)!;
      await captureObservation(c, id, `run:${run.id}:terminal`, { type: 'run.terminal', requestId: run.request_id, runId: run.id, occurredAt: at(run.finished_at ?? run.created_at), payload: { state: pub.state, resolution: pub.resolution } as any });
    }
    const metadata = { version: Number(rec.version), lifecycle: rec.lifecycle, problemStatus: rec.problem_status };
    await captureObservation(c, id, 'metadata', { type: 'investigation.changed', occurredAt: at(rec.updated_at), payload: metadata });
    const evRows = await observationRows(c, 'SELECT id, metadata_json FROM investigation_evidence WHERE investigation_id = ? ORDER BY id', [id]);
    for (const r of evRows) await this.authorization.authorize(c as never, actor, inv, 'content', decode(r.metadata_json).resources);
    const results = await observationRows(c, 'SELECT id, version FROM investigation_results WHERE investigation_id = ? ORDER BY version', [id]);
    const projection = emptyInvestigationProjection(id);
    projection.documents = projectionDocuments(documents); projection.metadata = metadata;
    projection.evidenceIds = evRows.map(e => e.id);
    projection.results = results.map(r => ({ resultId: r.id, resultVersion: Number(r.version), schemaVersion: 2 }));
    for (const runId of new Set(documents.flatMap(d => d.runId ? [d.runId] : []))) projection.runs[runId] = hydrateMessageProjection(runId, documents);
    for (const run of runs) if (run.state !== 'running') {
      const s = projection.runs[run.runId] ?? createMessageProjection(run.runId);
      s.runState = run.state as any; s.terminal = run.state as any; s.durable = { kind: 'mysql', reference: run.runId };
      projection.runs[run.runId] = s;
    }
    return { investigationId: id, documents, metadata, runs, projection, evidenceIds: projection.evidenceIds, results: projection.results, truncated: omitted || page.nextBefore !== null, nextBefore: page.nextBefore };
  }

  async snapshot(caller: ActorContext, id: string): Promise<InvestigationSnapshot> {
    return this.transaction(caller, id, async (c, inv, actor) => {
      const content = await this.capture(c, inv, actor);
      const [head] = await observationRows(c, 'SELECT sequence FROM investigation_stream_heads WHERE investigation_id = ?', [id]);
      const watermark = Number(head?.sequence ?? 0);
      content.projection.sequence = watermark;
      return { ...content, watermark, projectionHash: investigationProjectionHash(content.projection) };
    });
  }

  async replay(caller: ActorContext, id: string, after = 0, limit = 200): Promise<InvestigationReplay> {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw invalidObservation();
    return this.transaction(caller, id, async (c, inv, actor) => {
      await this.capture(c, inv, actor);
      const [head] = await observationRows(c, 'SELECT * FROM investigation_stream_heads WHERE investigation_id = ?', [id]);
      const watermark = Number(head?.sequence ?? 0);
      if (after < Number(head?.retained_after ?? 0) || after > watermark) return { events: [], nextCursor: after, hasMore: false, replayRequired: true, watermark };
      const rows = await observationRows(c, 'SELECT event_json FROM investigation_stream_events WHERE investigation_id = ? AND sequence > ? ORDER BY sequence LIMIT ?', [id, after, limit + 1]);
      const events = rows.slice(0, limit).map(r => decode(r.event_json) as InvestigationStreamEvent);
      return { events, nextCursor: events.at(-1)?.sequence ?? after, hasMore: rows.length > limit, replayRequired: false, watermark };
    });
  }

  async prune(caller: ActorContext, id: string, before: string): Promise<void> {
    if (!Number.isFinite(Date.parse(before)) || Date.parse(before) > Date.now() - 90 * 86_400_000) throw invalidObservation();
    await this.transaction(caller, id, async (c, inv, actor) => {
      await this.authorization.authorize(c as never, actor, inv, 'continue');
      let floor = 0;
      for (const r of await observationRows(c, 'SELECT sequence, occurred_at FROM investigation_stream_events WHERE investigation_id = ? ORDER BY sequence', [id])) {
        if (new Date(r.occurred_at).getTime() >= Date.parse(before)) break;
        floor = Number(r.sequence);
      }
      if (!floor) return;
      await c.execute('DELETE FROM investigation_stream_events WHERE investigation_id = ? AND sequence <= ?', [id, floor]);
      await c.execute('UPDATE investigation_stream_heads SET retained_after = GREATEST(retained_after, ?) WHERE investigation_id = ?', [floor, id]);
    });
  }
}

export const investigationProjectionHash = (p: InvestigationProjection): string => evidenceHash([...p.documents].sort((a, b) => a.id.localeCompare(b.id)));
export type InvestigationWatchFailure = 'authority_revoked' | 'observation_unavailable';
export const investigationWatchFailure = (e: unknown): InvestigationWatchFailure =>
  e instanceof InvestigationStoreError && ['INVESTIGATION_NOT_FOUND', 'INVESTIGATION_OPERATION_FORBIDDEN'].includes(e.code) ? 'authority_revoked' : 'observation_unavailable';

interface WatchPeer { send(value: Record<string, unknown>): boolean; close(reason: InvestigationWatchFailure): void; }
interface Watch { generation: number; cursor: number; actor: ActorContext; ready: boolean; }

export class InvestigationWatchService {
  private peers = new Map<WatchPeer, Map<string, Watch>>();
  private timer?: ReturnType<typeof setInterval>;
  private inFlight = new Set<WatchPeer>();
  constructor(private readonly store = new InvestigationStreamStore(), private readonly intervalMs = 1000) {}

  async watch(peer: WatchPeer, caller: ActorContext, id: string, afterSequence?: number): Promise<void> {
    if (afterSequence !== undefined && (!Number.isSafeInteger(afterSequence) || afterSequence < 0)) throw invalidObservation();
    let watches = this.peers.get(peer);
    if (!watches) this.peers.set(peer, watches = new Map());
    if (!watches.has(id) && watches.size >= 8) throw invalidObservation();
    caller = freezeInvestigationCaller(caller);
    const watch: Watch = { generation: (watches.get(id)?.generation ?? 0) + 1, cursor: 0, actor: caller, ready: false };
    watches.set(id, watch);
    try {
      const snapshot = await this.store.snapshot(caller, id);
      if (this.peers.get(peer)?.get(id) !== watch) return;
      const check = await this.store.replay(caller, id, snapshot.watermark, 1);
      if (this.peers.get(peer)?.get(id) !== watch) return;
      if (afterSequence !== undefined) {
        const prev = await this.store.replay(caller, id, afterSequence, 1);
        if (this.peers.get(peer)?.get(id) !== watch) return;
        if (prev.replayRequired) peer.send({ type: 'investigation.replay_required', investigationId: id });
      }
      await this.store.transaction(caller, id, async () => {
        if (this.peers.get(peer)?.get(id) !== watch) return;
        if (!peer.send({ type: 'investigation.snapshot', ...snapshot })) { this.unwatch(peer, id); return; }
        watch.cursor = snapshot.watermark; watch.ready = !check.replayRequired;
      });
      if (!this.timer && this.peers.size) { this.timer = setInterval(() => { void this.tick(); }, this.intervalMs); this.timer.unref(); }
    } catch (e) { if (this.peers.get(peer)?.get(id) === watch) this.unwatch(peer, id); throw e; }
  }

  async tick(): Promise<void> {
    await Promise.all([...this.peers].map(async ([peer, watches]) => {
      if (this.inFlight.has(peer)) return;
      this.inFlight.add(peer);
      try {
        for (const [id, watch] of watches) {
          if (!watch.ready) continue;
          try {
            const replay = await this.store.replay(watch.actor, id, watch.cursor);
            if (this.peers.get(peer)?.get(id) !== watch) continue;
            if (replay.replayRequired) { peer.send({ type: 'investigation.replay_required', investigationId: id }); this.unwatch(peer, id); continue; }
            if (!replay.events.length) continue;
            await this.store.transaction(watch.actor, id, async () => {
              if (this.peers.get(peer)?.get(id) !== watch) return;
              for (const event of replay.events) { if (!peer.send({ type: 'investigation.event', event })) { this.unwatch(peer, id); break; } watch.cursor = event.sequence; }
            });
          } catch (e) { if (this.peers.get(peer)?.get(id) === watch) { this.unwatch(peer); peer.close(investigationWatchFailure(e)); break; } }
        }
      } finally { this.inFlight.delete(peer); }
    }));
  }

  unwatch(peer: WatchPeer, id?: string): void {
    if (id === undefined) this.peers.delete(peer);
    else { const w = this.peers.get(peer); w?.delete(id); if (!w?.size) this.peers.delete(peer); }
    if (!this.peers.size) { clearInterval(this.timer); this.timer = undefined; }
  }
  dispose(): void { clearInterval(this.timer); this.timer = undefined; this.peers.clear(); }
}
