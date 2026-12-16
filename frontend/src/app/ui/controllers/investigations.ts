import { authFetch } from '../../../api/index.ts';
import { generateUUID } from '../uuid.ts';
import { createMessageProjection, reduceMessageProjection, projectionMessageParts } from '../../../../../packages/agent-core/src/message-projection.ts';
import type { InvestigationStreamEvent, InvestigationResult } from '../../../api/generated/public-api.ts';
import type { DirectGatewayClient } from '../direct-gateway.ts';
import { investigationApi, InvestigationApiError, investigationErrorText, factMessages, type InvestigationMessage,
  type InvestigationRecord, type InvestigationList, type InvestigationSnapshot, type FactPage,
  type InvestigationAccepted, type InvestigationCreateRequest, type InvestigationEvidence, type InvestigationResultPage } from './investigation-api.ts';

export function resultEvidenceIdsOf(result?: InvestigationResult | null): string[] {
  if (!result) return [];
  return [...new Set([
    ...(result.facts ?? []).flatMap(f => f.evidenceIds ?? []),
    ...(result.claims ?? []).flatMap(c => [...(c.supportingEvidenceIds ?? []), ...(c.contradictingEvidenceIds ?? [])]),
    ...(result.hypotheses ?? []).flatMap(h => [...(h.supportingEvidenceIds ?? []), ...(h.contradictingEvidenceIds ?? [])]),
    ...(result.rootCauseVerification?.status && result.rootCauseVerification.status !== 'unverified'
      ? (result.rootCauseVerification.evidenceIds ?? []) : []),
    ...(result.recoveryVerification?.evidenceIds ?? []),
  ].filter((eid): eid is string => typeof eid === 'string' && eid.length > 0))];
}

export type WorkspaceResourceType = 'instance' | 'server' | 'network_device';
export const workspaceResourceLabels: Record<WorkspaceResourceType, string> = { instance: '数据库实例', server: '服务器', network_device: '网络设备' };
export interface WorkspaceResource { resource: { type: WorkspaceResourceType; id: number }; label: string; status: string; }
export interface WorkspaceInventory { items: WorkspaceResource[]; truncated?: boolean; unavailableTypes?: WorkspaceResourceType[]; dataQuality: 'complete' | 'partial' | 'empty'; }
export const workspaceResourceKey = (item: WorkspaceResource['resource']) => `${item.type}:${item.id}`;
export function friendlyResourceName(
  ref: { type: WorkspaceResourceType; id: number },
  names?: Record<string, string>,
): string {
  const key = workspaceResourceKey(ref);
  const resolved = names?.[key]?.trim();
  if (resolved) return resolved;
  return `${workspaceResourceLabels[ref.type] ?? ref.type} #${ref.id}`;
}
export async function loadWorkspaceResources(): Promise<WorkspaceInventory> {
  const response = await authFetch('/api/resources', { cache: 'no-store' });
  if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? '资源访问受限，请重新确认权限。' : '资源列表读取失败，请重试。');
  const value = await response.json() as WorkspaceInventory;
  if (!Array.isArray(value.items)) throw new Error('资源列表返回无效，请重试。');
  return value;
}

/** Server-owned facts only. Missing ordinals require a new authorized snapshot. */
export function applyInvestigationEvent(snapshot: InvestigationSnapshot, event: InvestigationStreamEvent): InvestigationSnapshot {
  if (event.investigationId !== snapshot.investigationId || event.sequence <= snapshot.watermark) return snapshot;
  if (event.sequence !== snapshot.watermark + 1) throw new Error('REPLAY_REQUIRED');
  const next = structuredClone(snapshot);
  switch (event.type) {
    case 'parts.operation': {
      if (next.projection.runs[event.runId]?.terminal) break;
      const operations = event.payload.operations.map(op => {
        if (op.type !== 'parts.persisted') return op;
        for (const doc of op.documents) {
          const index = next.documents.findIndex(d => d.id === doc.id);
          // Preserve exact fact ID; live process projection is never an extra message.
          const fact = { ...doc, legacy: { id: doc.id, role: doc.role, content: '' } };
          if (index < 0) next.documents.push(fact); else next.documents[index] = fact;
        }
        return { ...op, documents: op.documents.filter(d => d.role !== 'user' && d.role !== 'system') };
      });
      next.projection.runs[event.runId] = reduceMessageProjection(next.projection.runs[event.runId] ?? createMessageProjection(event.runId), { ...event.payload, operations });
      break;
    }
    case 'run.started':
      if (!next.runs.some(r => r.runId === event.runId)) next.runs.push({ requestId: event.requestId ?? '', runId: event.runId, state: 'running', resolution: 'known' });
      break;
    case 'run.terminal': {
      const run = next.runs.find(r => r.runId === event.runId);
      if (run && run.state === 'running') Object.assign(run, event.payload);
      const projection = next.projection.runs[event.runId] ?? createMessageProjection(event.runId);
      if (!projection.terminal) { projection.terminal = event.payload.state; projection.runState = event.payload.state; }
      next.projection.runs[event.runId] = projection;
      break;
    }
    case 'investigation.changed': next.metadata = event.payload; break;
    case 'evidence.added': if (!next.evidenceIds.includes(event.payload.evidenceId)) next.evidenceIds.push(event.payload.evidenceId); break;
  }
  next.watermark = event.sequence;
  return next;
}

export function investigationMessages(snapshot: InvestigationSnapshot | null, history: InvestigationMessage[] = []): InvestigationMessage[] {
  const messages = new Map(history.map(m => [m.id, m]));
  for (const doc of snapshot?.documents ?? []) messages.set(doc.id, { ...doc.legacy, id: doc.id, role: doc.role, runId: doc.runId, messageParts: doc });
  for (const projection of Object.values(snapshot?.projection.runs ?? {})) {
    for (const id of new Set(projection.parts.map(row => row.messageId))) {
      const factId = projection.parts.find(row => row.messageId === id)?.factMessageId ?? id;
      const saved = messages.get(factId);
      const doc = projectionMessageParts(projection, id, { id: factId, role: 'assistant', content: '',
        turnId: saved?.runId === projection.runId ? saved?.messageParts?.turnId : undefined });
      messages.set(factId, { ...saved, id: doc.id, role: doc.role, runId: doc.runId, messageParts: doc });
    }
  }
  const documents = snapshot?.documents ?? [];
  const ids = new Set(documents.map(d => d.id));
  const firstShared = history.findIndex(m => ids.has(m.id));
  const ordered = firstShared < 0 ? [...history.map(m => m.id), ...documents.map(d => d.id)]
    : [...history.slice(0, firstShared).map(m => m.id), ...documents.map(d => d.id), ...history.slice(firstShared).map(m => m.id)];
  return [...new Set([...ordered, ...messages.keys()])].map(id => messages.get(id)!);
}

export function investigationRunMessages(messages: InvestigationMessage[], runId: string): InvestigationMessage[] {
  const promptIds = new Set<string>();
  for (const message of messages) {
    const doc = message.messageParts;
    if (doc?.runId === runId && (doc.role === 'assistant' || doc.role === 'tool') && doc.turnId) promptIds.add(doc.turnId);
  }
  // The stored user prompt can have a legacy run ID. Canonical output links
  // to that prompt by document ID, even when the rest of its history is paged out.
  return messages.filter(message => message.runId === runId || (message.role === 'user'
    && typeof message.runId === 'string' && message.runId.startsWith('legacy_run_') && promptIds.has(message.id)));
}

export class InvestigationsController {
  list: InvestigationList = { items: [], authorizedCounts: { total: 0 }, nextCursor: null };
  detail: InvestigationRecord | null = null;
  snapshot: InvestigationSnapshot | null = null;
  history: InvestigationMessage[] = [];
  historyBefore: string | null = null;
  results: InvestigationResultPage = { items: [], nextBefore: null };
  evidence: InvestigationEvidence[] = [];
  loading = false; detailLoading = false; busy = false; cancelRequested = false;
  error = ''; forbidden = false; operationForbidden = false; online = false;
  private generation = 0; private listGeneration = 0; private disposed = false;
  private contentEpoch = 0; private refreshOrdinal = 0;
  private refreshing?: Promise<void>;
  private refreshAgain = false;
  private workflowRefreshing = false;
  async refreshAfterWorkflow() {
    const generation=this.generation;this.workflowRefreshing=true;this.update();
    try {await this.refreshFacts();} finally {if(generation===this.generation){this.workflowRefreshing=false;this.update();}}
  }
  private unsubscribe?: () => void;
  private submission?: { kind: 'request' | 'reopen' };
  private pending?: { signature: string; key: string; path: string; body: unknown };
  get acceptanceUnknown() { return !!this.pending && !this.busy; }
  private filters = '';
  private resourceFilters: string[] = [];
  private resourceCursors = new Map<string, string | null>();
  listLoaded = false;
  listError = '';
  get multiResourceFilter() { return this.resourceFilters.length > 1; }
  private id = '';
  private hooks?: {
    onDisconnected?: (info: { investigationId: string; revoked: boolean }) => void;
    onFactsRestored?: (investigationId: string) => void;
  };
  private disconnected = false;
  private disconnectedWaitingRestore = false;
  constructor(
    private update: () => void,
    private client: DirectGatewayClient | null,
    hooks?: {
      onDisconnected?: (info: { investigationId: string; revoked: boolean }) => void;
      onFactsRestored?: (investigationId: string) => void;
    },
  ) {
    this.hooks = hooks;
  }

  private fail(error: unknown) {
    this.error = investigationErrorText(error);
    if (error instanceof InvestigationApiError && [401, 403, 404].includes(error.status)) this.clearSensitive();
    this.update();
  }
  clearSensitive() {
    this.generation++; this.contentEpoch++; this.listGeneration++; this.detail = null; this.snapshot = null; this.history = [];
    this.results = { items: [], nextBefore: null }; this.evidence = [];
    this.list = { items: [], authorizedCounts: { total: 0 }, nextCursor: null };
    this.listLoaded = false; this.listError = ''; this.resourceCursors.clear();
    this.forbidden = true; this.loading = false; this.detailLoading = false; this.online = false; this.busy = false; this.cancelRequested = false; this.pending = undefined; this.submission = undefined;
    this.historyBefore = null; this.unsubscribe?.(); this.unsubscribe = undefined;
    this.refreshAgain = false; this.disconnected = false; this.disconnectedWaitingRestore = false;
  }
  dispose() { this.disposed = true; this.clearSensitive(); }
  async loadList(filters = this.filters, more = false, resources = this.resourceFilters) {
    const generation = ++this.listGeneration;
    this.filters = filters; this.resourceFilters = [...new Set(resources)];
    this.loading = true; this.listError = ''; this.error = ''; this.update();
    try {
      const scopes = this.resourceFilters.length ? this.resourceFilters : [''];
      const cursors = new Map(this.resourceCursors);
      const pages = await Promise.all(scopes.filter(ref => !more || !cursors.has(ref) || cursors.get(ref)).map(async ref => {
        const query = new URLSearchParams(filters); query.set('limit', '20');
        if (ref) query.set('resource', ref);
        if (more && cursors.get(ref)) query.set('cursor', cursors.get(ref)!);
        return { ref, page: await investigationApi<InvestigationList>(`?${query}`) };
      }));
      if (generation !== this.listGeneration || this.disposed) return;
      if (!more) this.resourceCursors.clear();
      for (const { ref, page } of pages) this.resourceCursors.set(ref, page.nextCursor);
      const items = [...new Map([...(more ? this.list.items : []), ...pages.flatMap(({ page }) => page.items)].map(row => [row.id, row])).values()]
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || b.id.localeCompare(a.id));
      // Multi-scope totals overlap. Show the distinct loaded count, never a fabricated global total.
      this.list = { items, authorizedCounts: { total: scopes.length > 1 ? items.length : pages[0]?.page.authorizedCounts.total ?? items.length },
        nextCursor: [...this.resourceCursors.values()].find(Boolean) ?? null };
      this.listLoaded = true;
    } catch (error) { if (generation === this.listGeneration) { this.fail(error); this.listError = investigationErrorText(error); } }
    finally { if (generation === this.listGeneration) { this.loading = false; this.update(); } }
  }
  private releaseReopen() {
    if (this.submission?.kind === 'reopen') { this.submission = undefined; this.busy = false; }
  }
  deselect() {
    this.releaseReopen();
    this.generation++; this.contentEpoch++; this.id = ''; this.unsubscribe?.(); this.unsubscribe = undefined;
    this.detail = null; this.snapshot = null; this.history = []; this.evidence = []; this.historyBefore = null;
    this.results = { items: [], nextBefore: null }; this.detailLoading = false; this.online = false; this.cancelRequested = false;
    this.refreshAgain = false; this.disconnected = false; this.disconnectedWaitingRestore = false;
    this.update();
  }
  async select(id: string, targetResultVersion?: number | null) {
    if (id !== this.id) this.releaseReopen();
    this.unsubscribe?.(); this.unsubscribe = undefined;
    const generation = ++this.generation; this.id = id;
    this.detail = null; this.snapshot = null; this.history = []; this.evidence = []; this.historyBefore = null;
    this.results = { items: [], nextBefore: null }; this.cancelRequested = false;
    this.refreshAgain = false; this.disconnected = false; this.disconnectedWaitingRestore = false;
    this.detailLoading = true; this.forbidden = false; this.operationForbidden = false; this.error = ''; this.update();
    try {
      const [detail, facts, results] = await Promise.all([
        investigationApi<InvestigationRecord>(`/${id}`), investigationApi<FactPage>(`/${id}/facts`),
        investigationApi<InvestigationResultPage>(`/${id}/results`),
      ]);
      if (generation !== this.generation || this.disposed) return;
      this.detail = detail; this.operationForbidden=detail.canOperate===false; this.history = factMessages(facts); this.historyBefore = facts.nextBefore; this.results = results;
      this.unsubscribe = this.client?.observeInvestigation(id, event => this.receive(event, generation));
      if (targetResultVersion && Number.isSafeInteger(targetResultVersion) && targetResultVersion > 0) {
        await this.ensureResultVersion(targetResultVersion, generation);
      }
    } catch (error) { if (generation === this.generation) this.fail(error); }
    finally { if (generation === this.generation) { this.detailLoading = false; this.update(); } }
  }
  async ensureResultVersion(version: number, expectedGeneration = this.generation) {
    if (!Number.isSafeInteger(version) || version <= 0) return;
    let guard = 0;
    while (guard++ < 25 && expectedGeneration === this.generation && !this.disposed
      && !this.results.items.some(item => item.version === version) && this.results.nextBefore) {
      const beforeCursor = this.results.nextBefore;
      await this.loadResults();
      if (this.results.nextBefore === beforeCursor) break;
    }
  }
  private get offlineHidden(): boolean {
    return this.disconnected || (Boolean(this.unsubscribe) && (!this.online || !this.snapshot));
  }
  private receive(event: Record<string, unknown>, generation: number) {
    if (generation !== this.generation || this.disposed) return;
    if (event.type === 'investigation.disconnected') {
      const disconnectedId = this.id;
      const revoked = Boolean(event.revoked);
      this.hooks?.onDisconnected?.({ investigationId: disconnectedId, revoked });
      this.contentEpoch++; this.listGeneration++;
      this.refreshAgain = false;
      this.disconnected = true;
      this.online = false;
      // A transport outage cannot prove continued authority. Drop content immediately.
      this.snapshot = null; this.history = []; this.evidence = []; this.results = { items: [], nextBefore: null };
      this.detail = null; this.list = { items: [], authorizedCounts: { total: 0 }, nextCursor: null };
      if (revoked) { this.clearSensitive(); this.error = '访问权限已撤销，请重新确认权限。'; }
      else { this.disconnectedWaitingRestore = Boolean(disconnectedId); this.error = '连接中断，内容已隐藏；重新连接后从服务器恢复。'; }
    } else if (event.type === 'investigation.error') {
      this.fail(new InvestigationApiError(event.code === 'INVESTIGATION_NOT_FOUND' ? 404 : 503, String(event.code)));
    } else if (event.type === 'investigation.replay_required') {
      this.client?.refreshInvestigation(this.id);
    } else if (event.type === 'investigation.snapshot') {
      if (event.investigationId !== this.id) return;
      // An authorized snapshot updates facts within the same content lifetime.
      // Only disconnect/revocation invalidate pending pages; otherwise an initial
      // or refreshed snapshot can discard a legitimate older HTTP page forever.
      this.disconnected = false;
      this.snapshot = event as unknown as InvestigationSnapshot; this.online = true; this.error = '';
      void this.refreshFacts(generation);
    } else if (event.type === 'investigation.event' && this.snapshot) {
      const fact = event.event as InvestigationStreamEvent;
      try {
        const previous = this.snapshot; this.snapshot = applyInvestigationEvent(previous, fact);
        if (this.snapshot !== previous && ['run.terminal', 'result.persisted', 'investigation.changed', 'request.accepted', 'evidence.added'].includes(fact.type)) void this.refreshFacts(generation);
      } catch { this.client?.refreshInvestigation(this.id); }
    }
    this.update();
  }
  refreshFacts(generation = this.generation): Promise<void> {
    if (generation !== this.generation || this.disposed || this.forbidden || this.offlineHidden) return Promise.resolve();
    if (this.refreshing) { this.refreshAgain = true; return this.refreshing; }
    this.refreshing = (async () => {
      do { this.refreshAgain = false; await this.readFacts(this.generation); }
      while (this.refreshAgain && !this.disposed && !this.forbidden && !this.offlineHidden);
    })().finally(() => this.refreshing = undefined);
    return this.refreshing;
  }
  private async readFacts(generation: number) {
    const id = this.id;
    if (!id || this.disposed || this.forbidden || this.offlineHidden) return;
    const epoch = this.contentEpoch, ordinal = ++this.refreshOrdinal;
    try {
      const [detail, results, facts] = await Promise.all([
        investigationApi<InvestigationRecord>(`/${id}`), investigationApi<InvestigationResultPage>(`/${id}/results`),
        investigationApi<FactPage>(`/${id}/facts`),
      ]);
      const latestRes = (results.items[0]?.result ?? (detail as InvestigationRecord & { latestResult?: { result?: InvestigationResult } }).latestResult?.result) ?? null;
      const evidenceIds = [...new Set([...(this.snapshot?.evidenceIds ?? []), ...resultEvidenceIdsOf(latestRes)])];
      const evidence = await Promise.all(evidenceIds.map(eid => investigationApi<InvestigationEvidence>(`/${id}/evidence/${eid}`)));
      if (generation !== this.generation || epoch !== this.contentEpoch || ordinal !== this.refreshOrdinal || this.disposed || this.forbidden || this.offlineHidden) return;
      this.detail = detail; this.operationForbidden=detail.canOperate===false; this.evidence = evidence;
      this.results = this.results.items.length ? {
        items: [...new Map([...results.items, ...this.results.items].map(r => [r.id, r])).values()],
        nextBefore: this.results.nextBefore,
      } : results;
      if (!this.history.length) this.historyBefore = facts.nextBefore;
      this.history = [...new Map([...this.history, ...factMessages(facts)].map(m => [m.id, m])).values()];
      if (!detail.activeRequestId) this.cancelRequested = false;
      const restored = this.disconnectedWaitingRestore && this.online;
      if (restored) this.disconnectedWaitingRestore = false;
      this.update();
      if (restored) this.hooks?.onFactsRestored?.(id);
    } catch (error) { if (generation === this.generation && epoch === this.contentEpoch) this.fail(error); }
  }
  async loadHistory() {
    if (!this.historyBefore || !this.detail) return;
    const generation = this.generation;
    const epoch = this.contentEpoch, cursor = this.historyBefore;
    try {
      const facts = await investigationApi<FactPage>(`/${this.id}/facts?before=${encodeURIComponent(cursor)}`);
      if (generation !== this.generation || epoch !== this.contentEpoch || cursor !== this.historyBefore) return;
      this.history = [...new Map([...factMessages(facts), ...this.history].map(m => [m.id, m])).values()]; this.historyBefore = facts.nextBefore; this.update();
    } catch (error) { if (generation === this.generation && epoch === this.contentEpoch) this.fail(error); }
  }
  async loadResults() {
    if (!this.results.nextBefore) return;
    const generation = this.generation;
    const epoch = this.contentEpoch, cursor = this.results.nextBefore;
    try {
      const page = await investigationApi<InvestigationResultPage>(`/${this.id}/results?before=${cursor}`);
      if (generation !== this.generation || epoch !== this.contentEpoch || cursor !== this.results.nextBefore) return;
      this.results = { ...page, items: [...new Map([...this.results.items, ...page.items].map(r => [r.id, r])).values()] }; this.update();
    } catch (error) { if (generation === this.generation && epoch === this.contentEpoch) this.fail(error); }
  }
  async retryPending() {
    const pending = this.pending;
    if (!pending) return;
    const result = await this.submit<InvestigationAccepted>(pending.path, pending.body);
    if (result?.id) { await this.select(result.id); await this.loadList(); }
    else if (result) await this.refreshFacts();
    return result;
  }
  private async submit<T>(path: string, body: unknown): Promise<T | undefined> {
    if (this.busy || this.disposed || this.forbidden) return;
    const signature = JSON.stringify([path, body]);
    // Until an ambiguous response is resolved, another body must not create a new execution.
    if (this.pending && this.pending.signature !== signature) { this.error = '上一请求接受结果尚未确认，请核对原请求后再修改目标。'; this.update(); return; }
    this.pending ??= { signature, key: generateUUID(), path, body: structuredClone(body) };
    const generation = this.generation;
    const pending = this.pending;
    const submission = this.submission = { kind: 'request' };
    this.busy = true; this.error = ''; this.update();
    try {
      const result = await investigationApi<T>(path, { method: 'POST', headers: { 'Idempotency-Key': this.pending.key }, body: JSON.stringify(body) });
      if (this.pending === pending) this.pending = undefined;
      if (generation !== this.generation || this.disposed) return;
      return result;
    } catch (error) {
      if (error instanceof InvestigationApiError && error.status < 500 && this.pending === pending) this.pending = undefined;
      if (generation === this.generation) {
        if (error instanceof InvestigationApiError && error.code === 'INVESTIGATION_OPERATION_FORBIDDEN') { this.operationForbidden = true; this.error = investigationErrorText(error); this.update(); }
        else this.fail(error);
      }
    } finally { if (this.submission === submission) { this.submission = undefined; this.busy = false; this.update(); } }
  }
  async create(body: InvestigationCreateRequest, observe = true) {
    const result = await this.submit<InvestigationAccepted>('', body);
    if (result && observe) { await this.select(result.id); await this.loadList(); }
    return result;
  }
  get partialContinuation() {
    const detail = this.detail, snapshot = this.snapshot;
    if (detail?.derivedRunState !== 'partial' || !snapshot || snapshot.investigationId !== detail.id
      || snapshot.metadata.version !== detail.version) return;
    const run = snapshot.runs.at(-1);
    const result = this.results.items.reduce<(typeof this.results.items)[number] | undefined>((latest, item) =>
      !latest || item.version > latest.version ? item : latest, undefined);
    if (!run || run.state !== 'partial' || run.resolution !== 'known' || !result
      || result.requestId !== run.requestId || result.runId !== run.runId) return;
    return { requestId: run.requestId, runId: run.runId, resultVersion: result.version };
  }
  get continuationUnavailable() {
    return this.workflowRefreshing || this.detail?.derivedRunState === 'unknown' || this.snapshot?.runs.at(-1)?.resolution === 'outcome_unknown'
      || (this.detail?.derivedRunState === 'partial' && !this.partialContinuation);
  }
  async continue(message: string, supplement?: import('../../../api/generated/public-api.ts').InvestigationRequest['supplement']) {
    if (!this.detail || this.detail.activeRequestId || !message.trim()) return;
    if (this.continuationUnavailable) {
      this.error = '当前结果尚未确认或关联信息未就绪，请刷新核对后再继续。'; this.update(); return;
    }
    const continuationOf = this.partialContinuation;
    const result = await this.submit<InvestigationAccepted>(`/${this.id}/runs`, { message, expectedVersion: this.detail.version,
      ...(supplement ? { supplement } : {}),
      ...(continuationOf ? { continuationOf } : {}) });
    if (result) await this.refreshFacts();
    return result;
  }
  async cancel() {
    if (!this.detail?.activeRequestId || this.cancelRequested) return;
    const result = await this.submit(`/${this.id}/requests/${this.detail.activeRequestId}/cancel`, {});
    if (result) { this.cancelRequested = true; this.update(); }
  }
  async reopen() {
    const detail = this.detail;
    if (!detail || detail.activeRequestId || !['closed', 'archived'].includes(detail.lifecycle) || this.busy || this.disposed) return;
    const generation = this.generation;
    const submission = this.submission = { kind: 'reopen' };
    this.busy = true; this.error = ''; this.update();
    try {
      await investigationApi(`/${detail.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ expectedVersion: detail.version, lifecycle: 'open' }),
      });
      if (generation !== this.generation || this.disposed) return;
      await Promise.all([this.refreshFacts(generation), this.loadList()]);
    } catch (error) {
      if (generation === this.generation) {
        if (error instanceof InvestigationApiError && error.code === 'INVESTIGATION_OPERATION_FORBIDDEN') {
          this.operationForbidden = true;
          this.error = investigationErrorText(error);
          this.update();
        } else this.fail(error);
      }
    } finally {
      if (this.submission === submission) { this.submission = undefined; this.busy = false; this.update(); }
    }
  }
}
