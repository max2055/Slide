import { LitElement, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { InvestigationFeedbackRequest, InvestigationFeedbackRecord, InvestigationEvidence } from '../../../api/generated/public-api.ts';
import { investigationApi, InvestigationApiError, investigationErrorText } from '../controllers/investigation-api.ts';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { displayTime } from '../views/diagnosis-presentation.ts';
import { generateUUID } from '../uuid.ts';
import './app-card.ts';
import './app-badge.ts';
import './app-form-field.ts';
import './app-empty-state.ts';

type FeedbackFaultVerification = NonNullable<NonNullable<InvestigationFeedbackRecord['verification']>['faultVerifications']>[number];

interface FaultLinkDraft {
  faultEvidenceIds: string[];
  proofEvidenceIds: string[];
  useActionReport: boolean;
  basis: string;
}

export interface InvestigationFeedbackPrefill {
  token: number;
  kind?: InvestigationFeedbackRequest['kind'];
  problemStatus?: string;
  evidenceId?: string;
  from?: string;
  to?: string;
  method?: string;
  note?: string;
  disposalOperationId?: string | null;
}

function localDate(value: string): string {
  const date = new Date(value);
  return Number.isFinite(+date) ? new Date(+date - date.getTimezoneOffset()*60000).toISOString().slice(0,23) : '';
}

const kindLabels = { rating: '结果反馈', handling: '外部处理记录', root_cause: '人工根因确认', recovery: '业务恢复验证', close: '关闭调查' };
const problemLabels = { unconfirmed: '未确认', in_progress: '处理中', resolved: '已验证恢复', not_applicable: '不适用' };

/** Human feedback bound to the latest result and live investigation revision. */
@customElement('investigation-feedback')
export class InvestigationFeedback extends LitElement {
  @property({attribute:false}) actionReport: {id:string;version:number;contentHash:string;state:string;validUntil:string;observedFrom:string|null;observedUntil:string|null;evidence:Array<{id:string}>} | null = null;
  @state() private useActionReport = false;
  @property({attribute:false}) evidence: InvestigationEvidence[] = [];
  @property({attribute:false}) resultEvidenceIds: string[] = [];
  @property() investigationId = '';
  @property() resultId = '';
  @property({ type: Number }) resultVersion = 0;
  @property({ type: Number }) investigationVersion = 0;
  @property() lifecycle = '';
  @property({ attribute: false }) onReopen?: () => void;
  @property({ type: Boolean }) activeRequest = false;
  @property({ type: Boolean }) readonly = false;
  @property({ attribute: false }) prefill: InvestigationFeedbackPrefill | null = null;
  @state() private kind: InvestigationFeedbackRequest['kind'] = 'rating';
  @state() private prefillNotice = '';
  private lastPrefillToken = 0;
  @state() private rating = 'helpful';
  @state() private problemStatus = 'not_applicable';
  @state() private note = '';
  @state() private method = '';
  @state() private from = '';
  @state() private to = '';
  @state() private fromManual = false;
  @state() private toManual = false;
  @state() private performedAt = '';
  @state() private ids = '';
  @state() private faultLinks: FaultLinkDraft[] = [];
  @state() private items: InvestigationFeedbackRecord[] = [];
  @state() private nextBefore: number | null = null;
  @state() private busy = false;
  @state() private loading = false;
  @state() private error = '';
  @state() private accessWithdrawn = false;
  private epoch = 0;
  private historyEpoch = 0;
  private lifecycleEpoch = 0;
  private autoWindowSource: string | null = null;
  private pending: { body: InvestigationFeedbackRequest; key: string; lifecycleEpoch: number } | null = null;
  createRenderRoot() { return this; }
  private erase() {
    this.useActionReport=false; this.epoch++; this.historyEpoch++; this.pending = null; this.items = []; this.nextBefore = null;
    this.note = ''; this.method = ''; this.from = ''; this.to = ''; this.fromManual = false; this.toManual = false; this.autoWindowSource = null;
    this.performedAt = ''; this.ids = ''; this.faultLinks = []; this.prefillNotice = '';
    this.error = ''; this.busy = false; this.loading = false; this.kind = 'rating'; this.rating = 'helpful'; this.problemStatus = 'not_applicable';
  }
  private authorityChanged = () => { this.erase(); this.accessWithdrawn = true; };
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('slide-session-expired', this.authorityChanged);
    window.addEventListener('slide-permissions-loaded', this.authorityChanged);
  }
  disconnectedCallback() {
    window.removeEventListener('slide-session-expired', this.authorityChanged);
    window.removeEventListener('slide-permissions-loaded', this.authorityChanged);
    this.erase(); super.disconnectedCallback();
  }
  private applyPrefillIfNeeded() {
    const prefill = this.prefill;
    if (!prefill || !prefill.token || prefill.token === this.lastPrefillToken || this.pending || this.accessWithdrawn) return;
    this.lastPrefillToken = prefill.token;
    this.kind = prefill.kind ?? 'close';
    this.problemStatus = prefill.problemStatus ?? 'resolved';
    this.useActionReport = false;
    this.error = '';
    if (prefill.evidenceId) {
      this.ids = prefill.evidenceId;
    }
    if (prefill.from && prefill.to) {
      this.from = prefill.from;
      this.to = prefill.to;
      this.fromManual = false;
      this.toManual = false;
      this.autoWindowSource = prefill.evidenceId ?? 'retest-prefill';
    }
    this.method = prefill.method
      ?? (prefill.disposalOperationId
        ? `处置后指标复测确认（操作 ${prefill.disposalOperationId}）`
        : '基于复测观测回执人工确认恢复');
    if (prefill.note !== undefined) {
      this.note = prefill.note;
    } else if (prefill.evidenceId) {
      this.note = `依据复测恢复回执（证据 ${prefill.evidenceId}）确认恢复并关闭调查`;
    }
    this.prefillNotice = prefill.evidenceId
      ? `已自动带入复测恢复证据（${prefill.evidenceId}）与观测时间窗口，核对无误后点击「保存人工记录」完成确认并关闭调查。`
      : '已切换至恢复验证关单表单，请选择复测证据并核对观测窗口后保存。';
  }
  protected willUpdate(changed: Map<string, unknown>) {
    if (changed.has('actionReport') && changed.get('actionReport') && (changed.get('actionReport') as typeof this.actionReport)?.contentHash !== this.actionReport?.contentHash) {
      this.useActionReport = false;
      this.faultLinks = this.faultLinks.map(link => ({ ...link, useActionReport: false }));
      this.syncAutoWindow();
    }
    if (changed.has('investigationId')) {
      this.erase(); this.accessWithdrawn = false; this.lastPrefillToken = 0;
      if (this.investigationId) void this.load();
      this.applyPrefillIfNeeded();
      return;
    }
    if (changed.has('resultId') || changed.has('resultVersion')) {
      if (changed.get('resultId') !== undefined || changed.get('resultVersion') !== undefined) {
        this.erase(); if (!this.accessWithdrawn && this.investigationId) void this.load();
        this.applyPrefillIfNeeded();
      } else {
        this.applyPrefillIfNeeded();
      }
      return;
    }
    if (changed.has('resultEvidenceIds')) {
      const prev = changed.get('resultEvidenceIds') as string[] | undefined;
      const sameRefs = Boolean(prev)
        && prev!.length === this.resultEvidenceIds.length
        && prev!.every((id, idx) => id === this.resultEvidenceIds[idx]);
      if (!sameRefs) {
        const refSet = new Set(this.resultEvidenceIds);
        const nextLinks = this.resultEvidenceIds.length === 0
          ? []
          : this.faultLinks.map(link => ({
              ...link,
              faultEvidenceIds: link.faultEvidenceIds.filter(id => refSet.has(id)),
            }));
        this.faultLinks = nextLinks;
        this.syncAutoWindow();
      }
    }
    const prevLifecycle = changed.get('lifecycle');
    if (typeof prevLifecycle === 'string' && ['closed', 'archived'].includes(prevLifecycle)
      && ['open', 'waiting'].includes(this.lifecycle) && !this.accessWithdrawn && this.investigationId) {
      this.lifecycleEpoch++;
      this.items = [];
      this.nextBefore = null;
      void this.load();
    }
    this.applyPrefillIfNeeded();
  }
  private selectedProofIds(): string[] {
    return [...new Set(this.ids.split(',').map(id => id.trim()).filter(Boolean))];
  }
  private availableProofCandidates(): InvestigationEvidence[] {
    return this.evidence.filter(item => item.status === 'available' && Date.parse(item.expiresAt) > Date.now());
  }
  private resultFaultCandidates(): InvestigationEvidence[] {
    if (!this.resultEvidenceIds.length) return [];
    const refSet = new Set(this.resultEvidenceIds);
    const now = Date.now();
    return this.evidence.filter(item => {
      if (!refSet.has(item.id)) return false;
      if (item.failureReceipt === false) return false;
      if (item.failureReceipt === true) return true;
      return item.status === 'available' && Date.parse(item.expiresAt) > now;
    });
  }
  private isActionReportValid(): boolean {
    return Boolean(this.actionReport && this.actionReport.state === 'passed' && Date.parse(this.actionReport.validUntil) > Date.now());
  }
  private effectiveSelection() {
    const supportsFaultLinks = this.kind === 'recovery' || (this.kind === 'close' && this.problemStatus === 'resolved');
    const activeLinks = supportsFaultLinks ? this.faultLinks : [];
    const useReport = this.useActionReport || activeLinks.some(link => link.useActionReport);
    const proofIds = [...new Set([
      ...this.selectedProofIds(),
      ...activeLinks.flatMap(link => link.proofEvidenceIds.map(id => id.trim()).filter(Boolean)),
    ])];
    const proofMap = new Map(this.evidence.map(item => [item.id, item]));
    const selectedProofs = proofIds.map(id => proofMap.get(id)).filter((item): item is InvestigationEvidence => Boolean(item));
    return { useReport, proofIds, selectedProofs };
  }
  private computeAutoWindow(): { source: string; from: string; to: string } | null {
    const { useReport, selectedProofs } = this.effectiveSelection();
    if (useReport && this.actionReport?.observedFrom && this.actionReport?.observedUntil) {
      return { source: 'actionReport', from: this.actionReport.observedFrom, to: this.actionReport.observedUntil };
    }
    const windowed = selectedProofs.filter(item =>
      item.observedFrom && item.observedTo && Date.parse(item.observedFrom) < Date.parse(item.observedTo));
    if (!windowed.length) return null;
    if (windowed.length === 1) {
      return { source: windowed[0].id, from: windowed[0].observedFrom!, to: windowed[0].observedTo! };
    }
    const maxFrom = Math.max(...windowed.map(item => Date.parse(item.observedFrom!)));
    const minTo = Math.min(...windowed.map(item => Math.min(Date.parse(item.observedTo!), Date.parse(item.collectedAt))));
    if (Number.isFinite(maxFrom) && Number.isFinite(minTo) && maxFrom < minTo) {
      return {
        source: windowed.map(item => item.id).join(','),
        from: new Date(maxFrom).toISOString(),
        to: new Date(minTo).toISOString(),
      };
    }
    const retained = this.autoWindowSource ? windowed.find(item => item.id === this.autoWindowSource) : undefined;
    if (retained) {
      return { source: retained.id, from: retained.observedFrom!, to: retained.observedTo! };
    }
    const latest = windowed.reduce((best, item) =>
      Date.parse(item.observedTo!) >= Date.parse(best.observedTo!) ? item : best);
    return { source: latest.id, from: latest.observedFrom!, to: latest.observedTo! };
  }
  private syncAutoWindow(force = false) {
    const auto = this.computeAutoWindow();
    this.autoWindowSource = auto?.source ?? null;
    if (force || !this.fromManual) {
      this.from = auto ? auto.from : '';
      if (force) this.fromManual = false;
    }
    if (force || !this.toManual) {
      this.to = auto ? auto.to : '';
      if (force) this.toManual = false;
    }
    if (auto && !this.method.trim()) {
      this.method = auto.source === 'actionReport' ? '人工核对行动效果报告' : '人工核对所选观测证据';
    }
  }
  private windowMismatchWarning(): string {
    const verified = this.kind === 'root_cause' || this.kind === 'recovery' || (this.kind === 'close' && this.problemStatus === 'resolved');
    if (!verified || (!this.from && !this.to)) return '';
    const fromMs = Date.parse(this.from);
    const toMs = Date.parse(this.to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
      return '当前观察时间窗口无效（开始时间须早于结束时间），请修正。';
    }
    const { useReport, selectedProofs } = this.effectiveSelection();
    if (useReport && this.actionReport?.observedFrom && this.actionReport?.observedUntil) {
      if (fromMs < Date.parse(this.actionReport.observedFrom) || toMs > Date.parse(this.actionReport.observedUntil)) {
        return '当前填写的观察窗口超出所选行动效果报告的观测范围，请修正时间或同步窗口。';
      }
      return '';
    }
    if (selectedProofs.length > 0) {
      const covered = selectedProofs.some(item =>
        item.observedFrom !== null && item.observedTo !== null
        && Date.parse(item.observedFrom) <= fromMs
        && Date.parse(item.observedTo) >= toMs
        && Date.parse(item.collectedAt) >= toMs);
      if (!covered) {
        return '当前填写的观察窗口未被所选复测证据的观测时段覆盖，请修正时间或点击同步所选证据窗口。';
      }
    }
    return '';
  }
  private toggleTopProofId(id: string) {
    const current = new Set(this.selectedProofIds());
    if (current.has(id)) current.delete(id);
    else current.add(id);
    this.ids = [...current].join(',');
    this.syncAutoWindow();
  }
  private addFaultLink() {
    if (!this.resultFaultCandidates().length) return;
    this.faultLinks = [
      ...this.faultLinks,
      {
        faultEvidenceIds: [],
        proofEvidenceIds: this.selectedProofIds(),
        useActionReport: this.useActionReport && this.isActionReportValid(),
        basis: '',
      },
    ];
    this.syncAutoWindow();
  }
  private updateFaultLink(index: number, patch: Partial<FaultLinkDraft>) {
    this.faultLinks = this.faultLinks.map((link, idx) => idx === index ? { ...link, ...patch } : link);
  }
  private removeFaultLink(index: number) {
    this.faultLinks = this.faultLinks.filter((_, idx) => idx !== index);
    this.syncAutoWindow();
  }
  private toggleLinkEvidence(index: number, field: 'faultEvidenceIds' | 'proofEvidenceIds', id: string) {
    const target = this.faultLinks[index];
    if (!target) return;
    const wasPresent = target[field].includes(id);
    const next = new Set(target[field]);
    if (wasPresent) next.delete(id);
    else next.add(id);
    this.updateFaultLink(index, { [field]: [...next] });
    if (field === 'proofEvidenceIds') {
      if (wasPresent && !this.faultLinks.some(link => link.proofEvidenceIds.includes(id))) {
        const remainingTop = this.selectedProofIds().filter(pid => pid !== id);
        this.ids = remainingTop.join(',');
      }
      this.syncAutoWindow(false);
    }
  }
  private failure(error: unknown) {
    if (error instanceof InvestigationApiError && (error.status === 401 || error.status === 404
      || error.status === 403 && error.code !== 'INVESTIGATION_OPERATION_FORBIDDEN')) this.authorityChanged();
    this.error = investigationErrorText(error);
  }
  private async load(more = false) {
    if (this.accessWithdrawn || (this.loading && more)) return;
    const epoch = this.epoch, historyEpoch = ++this.historyEpoch; this.loading = true;
    try {
      const page = await investigationApi<{ items: InvestigationFeedbackRecord[]; nextBefore: number | null }>(
        `/${encodeURIComponent(this.investigationId)}/feedback${more && this.nextBefore ? `?before=${this.nextBefore}` : ''}`);
      if (epoch !== this.epoch || historyEpoch !== this.historyEpoch) return;
      this.items = more ? [...this.items, ...page.items] : page.items; this.nextBefore = page.nextBefore;
    } catch (error) { if (epoch === this.epoch && historyEpoch === this.historyEpoch) this.failure(error); }
    finally { if (epoch === this.epoch && historyEpoch === this.historyEpoch) this.loading = false; }
  }
  private async submit() {
    const directLifecycleClose = !this.resultId && this.kind === 'close';
    if (this.accessWithdrawn || this.readonly || this.busy || !this.investigationVersion
      || (!directLifecycleClose && (!this.resultId || !this.resultVersion))
      || this.activeRequest && this.kind === 'close') return;
    this.error = '';
    if (directLifecycleClose) {
      if (this.problemStatus === 'resolved') {
        this.error = '尚无已保存分析结果，无法标记为已验证恢复；请选择“未确认”或“不适用”以直接关闭调查。';
        return;
      }
      const epoch = this.epoch;
      this.busy = true;
      try {
        const updated = await investigationApi<{ version?: number }>(`/${encodeURIComponent(this.investigationId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ expectedVersion: this.investigationVersion, lifecycle: 'closed' }),
        });
        if (epoch !== this.epoch) return;
        this.note = '';
        this.prefillNotice = '';
        if (typeof updated?.version === 'number') this.investigationVersion = updated.version;
        this.dispatchEvent(new CustomEvent('investigation-feedback-saved', { bubbles: true, composed: true, detail: updated }));
      } catch (error) {
        if (epoch === this.epoch) this.failure(error);
      } finally {
        if (epoch === this.epoch) this.busy = false;
      }
      return;
    }
    if (!this.pending) {
      const base = { resultId: this.resultId, resultVersion: this.resultVersion, expectedVersion: this.investigationVersion, note: this.note.trim() || `人工提交：${kindLabels[this.kind]}${this.kind === 'rating' ? `（${this.rating}）` : '；依据所选记录，仍保留原始证据与缺口'}` };
      const topEvidenceIds = this.selectedProofIds();
      const supportsFaultLinks = this.kind === 'recovery' || (this.kind === 'close' && this.problemStatus === 'resolved');
      const activeFaultLinks = supportsFaultLinks ? this.faultLinks : [];
      const faultVerifications: FeedbackFaultVerification[] = [];
      const currentResultRefs = new Set(this.resultEvidenceIds);
      const allowedFaultIds = new Set(this.resultFaultCandidates().map(item => item.id));
      for (const link of activeFaultLinks) {
        const faultIds = [...new Set(link.faultEvidenceIds.map(id => id.trim()).filter(Boolean))];
        const proofIds = [...new Set(link.proofEvidenceIds.map(id => id.trim()).filter(Boolean))];
        const basis = link.basis.trim();
        if (!currentResultRefs.size || faultIds.some(id => !currentResultRefs.has(id) || (this.evidence.length > 0 && !allowedFaultIds.has(id)))) {
          this.error = '当前结果没有可关联的原失败证据，或所选证据不属于当前结果的原失败回执。'; return;
        }
        if (!faultIds.length) {
          this.error = '请为每条故障关联至少选择一份原失败回执。'; return;
        }
        if (faultIds.length > 1 && !basis) {
          this.error = '同一故障关联多份原失败回执时，请填写关联依据。'; return;
        }
        if (proofIds.some(id => faultIds.includes(id))) {
          this.error = '同一份证据不能同时作为原失败与复测依据。'; return;
        }
        if (!link.useActionReport && !proofIds.length) {
          this.error = '请为每条故障关联选择有效的复测证据或勾选当前效果报告。'; return;
        }
        if (link.useActionReport && !this.isActionReportValid()) {
          this.error = '当前效果报告已失效或未通过，不能用于故障关联。'; return;
        }
        for (const pid of proofIds) {
          const ev = this.evidence.find(item => item.id === pid);
          if (ev && (ev.status !== 'available' || Date.parse(ev.expiresAt) <= Date.now())) {
            this.error = '所选复测证据已过期或不可用，不能用于确认恢复。'; return;
          }
        }
        faultVerifications.push({
          faultEvidenceIds: faultIds,
          proofEvidenceIds: link.useActionReport && !proofIds.length ? [] : proofIds,
          ...(basis ? { basis } : {}),
        });
      }
      const evidenceIds = [...new Set([...topEvidenceIds, ...faultVerifications.flatMap(l => l.proofEvidenceIds ?? [])])];
      const useEffectiveActionReport = this.useActionReport || activeFaultLinks.some(l => l.useActionReport);
      let body: InvestigationFeedbackRequest;
      try {
        const requiresVerification = this.kind === 'root_cause' || this.kind === 'recovery' || this.kind === 'close' && this.problemStatus === 'resolved';
        if (requiresVerification && (!this.method.trim() || (!useEffectiveActionReport && !evidenceIds.length) || !this.from || !this.to || Date.parse(this.from) >= Date.parse(this.to))) throw new Error();
        const report = useEffectiveActionReport ? this.actionReport : null;
        if (report && (report.state !== 'passed' || Date.parse(report.validUntil) <= Date.now())) throw new Error();
        const verification = requiresVerification ? {
          ...(report ? { actionReport: { id: report.id, version: report.version, hash: report.contentHash } } : {}),
          ...(faultVerifications.length > 0 ? { faultVerifications } : {}),
          method: this.method.trim(),
          evidenceIds,
          from: new Date(this.from).toISOString(),
          to: new Date(this.to).toISOString(),
        } : undefined;
        if (this.kind === 'rating') body = { ...base, kind: 'rating', rating: this.rating as 'helpful' | 'unhelpful' | 'incorrect' };
        else if (this.kind === 'handling') body = { ...base, kind: 'handling', performedAt: new Date(this.performedAt).toISOString(), evidenceIds };
        else if (this.kind === 'close') body = { ...base, kind: 'close', lifecycle: 'closed', problemStatus: this.problemStatus as 'not_applicable' | 'resolved' | 'unconfirmed' | 'in_progress', ...(verification ? { verification } : {}) };
        else body = { ...base, kind: this.kind, verification: verification! };
      } catch { this.error = '请填写有效时间窗口、验证方法与证据 ID。'; return; }
      this.pending = { body, key: generateUUID(), lifecycleEpoch: this.lifecycleEpoch };
    }
    const epoch = this.epoch, pending = this.pending;
    this.busy = true;
    try {
      const record = await investigationApi<InvestigationFeedbackRecord>(`/${encodeURIComponent(this.investigationId)}/feedback`, {
        method: 'POST', headers: { 'Idempotency-Key': pending.key }, body: JSON.stringify(pending.body) });
      if (epoch !== this.epoch || this.pending !== pending) return;
      this.pending = null; this.note = ''; this.method = ''; this.ids = ''; this.from = ''; this.to = ''; this.fromManual = false; this.toManual = false; this.autoWindowSource = null; this.performedAt = ''; this.faultLinks = []; this.useActionReport = false; this.prefillNotice = '';
      if (pending.lifecycleEpoch !== this.lifecycleEpoch) return;
      this.investigationVersion = record.version;
      this.historyEpoch++; this.loading = false;
      this.items = [record, ...this.items.filter(item => item.id !== record.id)];
      this.dispatchEvent(new CustomEvent('investigation-feedback-saved', { bubbles: true, composed: true, detail: record }));
    } catch (error) {
      if (epoch !== this.epoch) return;
      // Unknown acceptance retains the exact command/key. An explicit rejection
      // lets the user correct a draft without pretending it was accepted.
      if (error instanceof InvestigationApiError && error.status < 500) this.pending = null;
      this.failure(error);
    } finally { if (epoch === this.epoch) this.busy = false; }
  }
  render() {
    if (this.accessWithdrawn) return html`<p role="status">反馈内容已清空，请重新核验访问权限。</p>`;
    const verified = this.kind === 'root_cause' || this.kind === 'recovery' || this.kind === 'close' && this.problemStatus === 'resolved';
    const supportsFaultLinks = this.kind === 'recovery' || this.kind === 'close' && this.problemStatus === 'resolved';
    const disabled = this.busy || !!this.pending;
    const proofCandidates = this.availableProofCandidates();
    const faultCandidates = this.resultFaultCandidates();
    const actionValid = this.isActionReportValid();
    const selectedProofs = new Set(this.selectedProofIds());
    const singleSelectedProofId = selectedProofs.size <= 1 ? (this.ids.split(',').map(v => v.trim()).find(Boolean) ?? '') : '';
    const extraPrefilledOption = singleSelectedProofId && !proofCandidates.some(item => item.id === singleSelectedProofId)
      ? singleSelectedProofId : '';
    const windowWarn = this.windowMismatchWarning();
    const hasAutoWindow = Boolean(this.computeAutoWindow());
    const field = (label: string, value: string, setter: (value: string) => void, type = 'text') => html`<app-form-field label=${label}><input aria-label=${label} type=${type} step="0.001" .value=${type === 'datetime-local' && value ? localDate(value) : value}
      ?disabled=${disabled} @input=${(e: Event) => setter((e.target as HTMLInputElement).value)}></app-form-field>`;
    return html`<style>${sharedBtnStyles.cssText}
      investigation-feedback { display:block; min-width:0; }
      investigation-feedback input, investigation-feedback textarea, investigation-feedback select { box-sizing:border-box; width:100%; min-width:0; background:var(--input-bg); color:var(--text); border:1px solid var(--border-strong); border-radius:var(--radius-sm); padding:8px 10px; font:inherit; font-size:var(--text-base); }
      investigation-feedback input[type=checkbox] { width:auto; margin:3px 0 0; accent-color:var(--accent); }
      investigation-feedback .fb-intro { margin:0 0 12px; font-size:12.5px; color:var(--muted); line-height:1.55; }
      investigation-feedback form { display:grid; gap:12px; }
      investigation-feedback .fb-pair { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; }
      investigation-feedback .fb-check { display:inline-flex; align-items:flex-start; gap:8px; font-size:12.5px; color:var(--text); cursor:pointer; }
      investigation-feedback .fb-link-box { border:1px solid var(--border); border-radius:var(--radius-md); background:#fafbfd; padding:10px 12px; display:grid; gap:10px; }
      investigation-feedback .fb-link-group { border:1px solid var(--border); border-radius:var(--radius-sm); background:#fff; padding:10px; display:grid; gap:8px; }
      investigation-feedback .fb-check-list { display:grid; gap:6px; }
      investigation-feedback .fb-actions { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; padding-top:2px; }
      investigation-feedback .fb-section-head { margin:18px 0 10px; padding-top:14px; border-top:1px solid var(--border); display:flex; align-items:center; justify-content:space-between; font-size:13px; font-weight:600; color:var(--text-strong); }
      investigation-feedback .feedback-history { display:grid; gap:10px; padding:0; margin:0; list-style:none; }
      investigation-feedback .feedback-history li { border:1px solid var(--border); border-radius:8px; background:#fafbfd; padding:10px 12px; display:grid; gap:6px; overflow-wrap:anywhere; }
      investigation-feedback .fb-item-head { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
      investigation-feedback .fb-item-tags { display:inline-flex; align-items:center; gap:6px; flex-wrap:wrap; }
      investigation-feedback .fb-item-meta { font-size:11.5px; color:var(--muted); }
      investigation-feedback .fb-item-note { margin:0; font-size:13px; color:var(--text-strong); line-height:1.55; }
      investigation-feedback .fb-item-sub { margin:0; font-size:12px; color:var(--muted-strong); }
      investigation-feedback .fb-item-warn { margin:0; font-size:12px; color:var(--warn); }
      investigation-feedback [role=alert] { color:var(--danger); margin:4px 0; font-size:12.5px; }
      @media(max-width:720px) { investigation-feedback .fb-pair { grid-template-columns:minmax(0,1fr); } }
    </style><app-card><span slot="header">人工反馈与关闭验证</span>
      <p class="fb-intro">当前结果版本 ${this.resultVersion ? `V${this.resultVersion}` : '暂无（选择「关闭调查」可直接关闭生命周期）'} · 根因确认与业务恢复分别记录，外部处理不自动执行，旧证据不覆盖更新记录；仅指标复测恢复不能单独替代故障操作验证关单。</p>
      ${this.prefillNotice ? html`<p class="fb-intro" role="status" style="padding:8px 10px;border-radius:6px;background:var(--ok-subtle, #ecfdf5);border:1px solid color-mix(in srgb,var(--ok) 30%,var(--border));color:var(--text-strong);">${this.prefillNotice}</p>` : nothing}
      ${['closed', 'archived'].includes(this.lifecycle) ? html`<div class="fb-actions" style="margin-bottom:10px;">
        <span class="fb-item-warn">当前调查已${this.lifecycle === 'closed' ? '关闭' : '归档'}；若为误关单或问题复发，可先重新打开调查（旧恢复验证将被标为失效）。</span>
        ${!this.readonly && this.onReopen ? html`<button class="btn btn-sm" type="button" ?disabled=${this.busy || this.activeRequest} @click=${() => this.onReopen?.()}>重新打开调查</button>` : nothing}
      </div>` : nothing}
      ${this.readonly ? html`<p class="fb-intro">当前为只读查看。</p>` : html`<form @submit=${(e: Event) => { e.preventDefault(); void this.submit(); }}>
        <div class=${this.kind === 'rating' || this.kind === 'close' ? 'fb-pair' : ''}>
          <app-form-field label="记录类型"><select aria-label="记录类型" .value=${this.kind} ?disabled=${disabled}
            @change=${(e: Event) => { this.kind = (e.target as HTMLSelectElement).value as InvestigationFeedbackRequest['kind']; this.syncAutoWindow(); }}>
            ${Object.entries(kindLabels).map(([value, label]) => html`<option value=${value} ?selected=${value === this.kind}>${label}</option>`)}</select></app-form-field>
          ${this.kind === 'rating' ? html`<app-form-field label="反馈评价"><select aria-label="反馈评价" .value=${this.rating} ?disabled=${disabled}
            @change=${(e: Event) => this.rating = (e.target as HTMLSelectElement).value}><option value="helpful" ?selected=${this.rating === 'helpful'}>有帮助</option><option value="unhelpful" ?selected=${this.rating === 'unhelpful'}>无帮助</option><option value="incorrect" ?selected=${this.rating === 'incorrect'}>判断有误</option></select></app-form-field>` : nothing}
          ${this.kind === 'close' ? html`<app-form-field label="业务问题状态"><select aria-label="业务问题状态" .value=${this.problemStatus} ?disabled=${disabled}
            @change=${(e: Event) => { this.problemStatus = (e.target as HTMLSelectElement).value; this.syncAutoWindow(); }}>${Object.entries(problemLabels).map(([value, label]) => html`<option value=${value} ?selected=${value === this.problemStatus}>${label}</option>`)}</select></app-form-field>` : nothing}
        </div>
        <app-form-field label="反馈与处理依据（选填）"><textarea aria-label="反馈与处理依据" rows="3" maxlength="4000" placeholder="记录人工核验结论、处理方式或反馈原因…" .value=${this.note} ?disabled=${disabled}
          @input=${(e: Event) => this.note = (e.target as HTMLTextAreaElement).value}></textarea></app-form-field>
        ${this.kind === 'handling' ? field('外部处理时间', this.performedAt, value => this.performedAt = value, 'datetime-local') : nothing}
        ${verified && this.actionReport ? html`<label class="fb-check"><input aria-label="使用当前效果报告" type="checkbox" .checked=${this.useActionReport} ?disabled=${disabled} @change=${(e:Event)=>{this.useActionReport=(e.target as HTMLInputElement).checked;if(this.useActionReport){this.ids='';}this.syncAutoWindow(false);}}><span>使用当前效果报告 v${this.actionReport.version}（仍需人工确认）</span></label>` : nothing}
        ${verified ? html`${field('验证方法', this.method, value => this.method = value)}<div class="fb-pair">${field('观察开始时间', this.from, value => { this.from = value; this.fromManual = Boolean(value.trim()); }, 'datetime-local')}${field('观察结束时间', this.to, value => { this.to = value; this.toManual = Boolean(value.trim()); }, 'datetime-local')}</div>${windowWarn ? html`<div class="fb-actions"><span class="fb-item-warn" role="status">${windowWarn}</span>${hasAutoWindow ? html`<button class="btn-ghost btn-sm" type="button" ?disabled=${disabled} @click=${() => this.syncAutoWindow(true)}>同步所选证据窗口</button>` : nothing}</div>` : nothing}` : nothing}
        ${(verified || this.kind === 'handling') && !this.useActionReport ? html`
          <app-form-field label="验证证据" hint="从已授权证据选择；时间只从该证据的实际窗口带入，缺失时需核对原记录。">
            <select aria-label="验证证据" .value=${singleSelectedProofId} ?disabled=${disabled} @change=${(e:Event)=>{
              this.ids=(e.target as HTMLSelectElement).value;
              const proof=this.evidence.find(item=>item.id===this.ids);
              if(!this.fromManual && !this.toManual) this.autoWindowSource=proof?.id??null;
              const sel=this.effectiveSelection();
              if(!proof && !sel.proofIds.length && !sel.useReport && this.method==='人工核对所选观测证据') this.method='';
              this.syncAutoWindow(false);
            }}><option value="" ?selected=${singleSelectedProofId === ''}>请选择证据</option>${extraPrefilledOption ? html`<option value=${extraPrefilledOption} ?selected=${extraPrefilledOption === singleSelectedProofId}>复测恢复证据 · ${extraPrefilledOption}</option>` : nothing}${proofCandidates.map(item=>html`<option value=${item.id} ?selected=${item.id === singleSelectedProofId}>${item.summary}${item.observedFrom && item.observedTo ? ` · ${item.observedFrom} — ${item.observedTo}` : ' · 未记录观察窗口'}</option>`)}</select>
          </app-form-field>
          ${verified && proofCandidates.length > 1 ? html`<div class="fb-check-list" aria-label="复测证据多选">
            <span class="fb-item-sub">多故障一次关单可勾选多份复测证据（仍需逐项匹配每项故障）：</span>
            ${proofCandidates.map(item => html`<label class="fb-check">
              <input type="checkbox" aria-label=${`选择复测证据 ${item.id}`} .checked=${selectedProofs.has(item.id)} ?disabled=${disabled}
                @change=${() => this.toggleTopProofId(item.id)}>
              <span>${item.summary} · ${item.id}</span>
            </label>`)}
          </div>` : nothing}
          <details><summary>兼容旧证据标识输入（高级）</summary>${field('证据 ID（逗号分隔）', this.ids, value => { this.ids = value; this.syncAutoWindow(); })}</details>` : nothing}
        ${supportsFaultLinks ? html`<div class="fb-link-box" aria-label="故障与复测关联">
          <div class="fb-actions">
            <span class="fb-item-sub">故障与复测关联（旧文本回执或多个失败回执共属同一故障时，在此显式关联原失败与本次复测）：</span>
            <button class="btn btn-sm" type="button" ?disabled=${disabled || faultCandidates.length === 0} @click=${() => this.addFaultLink()}>添加故障关联</button>
          </div>
          ${faultCandidates.length === 0 ? html`<p class="fb-item-warn" role="status">当前结果没有可关联的原失败证据，不能使用历史版本的证据建立关联；若证据不足，可选择「关闭调查 → 未确认」。</p>` : nothing}
          ${this.faultLinks.map((link, index) => html`<div class="fb-link-group" data-fault-link-index=${index}>
            <div class="fb-actions">
              <span class="fb-item-sub">故障关联 #${index + 1}</span>
              <button class="btn-ghost btn-sm" type="button" ?disabled=${disabled} @click=${() => this.removeFaultLink(index)}>移除</button>
            </div>
            <div class="fb-check-list">
              <span class="fb-item-sub">原失败回执（来自当前结果已授权记录；同一故障的多份失败回执可一并勾选）：</span>
              ${faultCandidates.length > 0 ? faultCandidates.map(item => html`<label class="fb-check">
                <input type="checkbox" aria-label=${`原失败证据 ${item.id}`} .checked=${link.faultEvidenceIds.includes(item.id)} ?disabled=${disabled}
                  @change=${() => this.toggleLinkEvidence(index, 'faultEvidenceIds', item.id)}>
                <span>${item.summary} · ${item.id}</span>
              </label>`) : html`<p class="fb-item-warn" role="status">当前结果无可用原失败证据。</p>`}
            </div>
            <div class="fb-check-list">
              <span class="fb-item-sub">对应复测证据或行动效果报告：</span>
              ${actionValid && this.actionReport ? html`<label class="fb-check">
                <input type="checkbox" aria-label=${`故障关联使用效果报告 #${index + 1}`} .checked=${link.useActionReport} ?disabled=${disabled}
                  @change=${(e: Event) => {
                    const checked = (e.target as HTMLInputElement).checked;
                    this.updateFaultLink(index, { useActionReport: checked });
                    if (checked) this.useActionReport = true;
                    this.syncAutoWindow();
                  }}>
                <span>使用当前效果报告 v${this.actionReport.version}</span>
              </label>` : nothing}
              ${proofCandidates.filter(item => !link.faultEvidenceIds.includes(item.id)).map(item => html`<label class="fb-check">
                <input type="checkbox" aria-label=${`复测证据 ${item.id}`} .checked=${link.proofEvidenceIds.includes(item.id)} ?disabled=${disabled}
                  @change=${() => this.toggleLinkEvidence(index, 'proofEvidenceIds', item.id)}>
                <span>${item.summary} · ${item.id}</span>
              </label>`)}
            </div>
            <app-form-field label=${`关联依据 #${index + 1}${link.faultEvidenceIds.length > 1 ? '（多回执必填）' : '（选填）'}`}>
              <input type="text" maxlength="2000" aria-label=${`故障关联依据 #${index + 1}`}
                placeholder=${link.faultEvidenceIds.length > 1 ? '必填：说明多份原失败回执同属一项故障的依据…' : '说明原失败与本次复测对应的依据…'}
                .value=${link.basis} ?disabled=${disabled}
                @input=${(e: Event) => this.updateFaultLink(index, { basis: (e.target as HTMLInputElement).value })}>
            </app-form-field>
          </div>`)}
        </div>` : nothing}
        ${this.activeRequest && this.kind === 'close' ? html`<p class="fb-item-warn">执行进行中，结束后才能关闭调查。</p>` : nothing}
        <div class="fb-actions">
          <button class="btn-primary btn-sm" type="submit" ?disabled=${this.busy || (!this.resultId && this.kind !== 'close') || this.activeRequest && this.kind === 'close'}>${this.busy ? '正在保存…' : this.pending ? '核对原提交' : (!this.resultId && this.kind === 'close') ? '直接关闭调查' : '保存人工记录'}</button>
        </div>
      </form>`}
      ${this.error ? html`<p role="alert">${this.error}</p>` : nothing}
      ${this.loading ? html`<p class="fb-intro" role="status">正在加载人工记录…</p>` : nothing}
      <div class="fb-section-head"><span>历史人工记录${this.items.length ? `（${this.items.length}）` : ''}</span></div>
      <ul class="feedback-history" aria-label="人工记录">${this.items.map(item => {
        const faultLinks = item.verification?.faultVerifications ?? ('verification' in item.command ? item.command.verification?.faultVerifications : undefined);
        return html`<li>
        <div class="fb-item-head">
          <div class="fb-item-tags">
            <app-badge variant="info">${kindLabels[item.command.kind]}</app-badge>
            <app-badge variant="muted">结果 V${item.command.resultVersion}</app-badge>
            ${item.command.kind === 'rating' ? html`<app-badge variant=${item.command.rating === 'helpful' ? 'ok' : item.command.rating === 'incorrect' ? 'danger' : 'muted'}>${{ helpful: '有帮助', unhelpful: '无帮助', incorrect: '判断有误' }[item.command.rating]}</app-badge>` : nothing}
            ${item.command.kind === 'close' ? html`<app-badge variant=${item.command.problemStatus === 'resolved' ? 'ok' : 'muted'}>${problemLabels[item.command.problemStatus]}</app-badge>` : nothing}
          </div>
          <span class="fb-item-meta">记录人 #${item.actorId} · ${displayTime(item.createdAt)}</span>
        </div>
        ${item.staleResult || item.command.resultId !== this.resultId ? html`<p class="fb-item-warn">旧结果引用，不能用于当前结论。</p>` : nothing}
        ${item.staleVerification ? html`<p class="fb-item-warn">验证依据已被后续记录取代或失效，仅保留历史人工确认，不能证明当前恢复。</p>` : nothing}
        <p class="fb-item-note">${item.command.note}</p>
        ${item.verification ? html`<p class="fb-item-sub">人工确认 · ${item.verification.method} · ${displayTime(item.verification.from)} 至 ${displayTime(item.verification.to)} · 确认人 #${item.verification.verifiedBy} · ${displayTime(item.verification.verifiedAt)}</p>` : nothing}
        ${faultLinks?.map(link => html`<p class="fb-item-sub">故障核验关联 · 原失败 ${link.faultEvidenceIds.join(', ')} → 复测 ${link.proofEvidenceIds?.length ? link.proofEvidenceIds.join(', ') : '行动效果报告'}${link.basis ? `（依据：${link.basis}）` : ''}</p>`) ?? nothing}
        ${item.references.map(ref => html`<p class="fb-item-sub">证据 ${ref.id} · ${ref.status === 'expired' ? '已过期，不能作为新验证依据' : '可用'}</p>`)}
      </li>`; })}</ul>
      ${!this.loading && !this.items.length ? html`<app-empty-state title="暂无人工记录"></app-empty-state>` : nothing}
      ${this.nextBefore ? html`<div style="margin-top:10px;"><button class="btn btn-sm" ?disabled=${this.loading} @click=${() => void this.load(true)}>加载更早记录</button></div>` : nothing}
    </app-card>`;
  }
}
