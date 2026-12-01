import { LitElement, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { InvestigationEvidence, InvestigationResultPage } from '../controllers/investigation-api.ts';
import { OperationsResource, authorizedJson } from '../controllers/operations-api.ts';
import { displayTime } from '../views/diagnosis-presentation.ts';
import './app-card.ts';
import './app-badge.ts';
import './app-empty-state.ts';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';

const GENERIC_OBSERVATION_DISCLAIMER = '只读工具返回的原始观察；引用关联不代表根因已验证。';

function isGenericSummary(summary: string | null | undefined): boolean {
  const trimmed = (summary ?? '').trim();
  return !trimmed || trimmed === GENERIC_OBSERVATION_DISCLAIMER;
}

function evidenceTitle(evidence: InvestigationEvidence, index: number): string {
  const summary = (evidence.summary ?? '').trim();
  if (!isGenericSummary(summary)) {
    const firstSentence = summary.split(/[。！？\n]/)[0]?.trim() || summary;
    const chars = Array.from(firstSentence);
    return chars.length > 26 ? `${chars.slice(0, 26).join('')}…` : firstSentence;
  }
  if (!evidence.source.startsWith('tool:')) return evidence.source;
  const raw = evidence.source.slice(5);
  if (raw && !raw.startsWith('call_') && raw.length <= 36) return raw;
  return `只读工具检查记录 ${index + 1}`;
}

function evidenceSourceCaption(source: string): string {
  if (!source.startsWith('tool:')) return source;
  const id = source.slice(5);
  return id.length > 24 ? `tool:${id.slice(0, 20)}…` : source;
}

@customElement('investigation-context')
export class InvestigationContext extends LitElement {
  @property({ attribute: false }) results: InvestigationResultPage = { items: [], nextBefore: null };
  @property({ attribute: false }) evidence: InvestigationEvidence[] = [];
  @property() evidenceState: 'pending' | 'unavailable' | 'ready' = 'pending';
  @property({ type: Boolean }) embedded = false;
  @property() selectedEvidenceId = '';
  @property({ attribute: false }) onMore = () => {};
  @state() private selected = '';
  @state() private activeEvidenceId = '';
  @state() private filter: 'all' | 'available' | 'expired' = 'all';
  @state() private rawId = '';
  private raw = new OperationsResource<InvestigationEvidence>(this, undefined, authorizedJson);

  createRenderRoot() { return this; }

  protected willUpdate(changed: Map<string, unknown>) {
    if (changed.has('selectedEvidenceId') && this.selectedEvidenceId) {
      this.activeEvidenceId = this.selectedEvidenceId;
      const target = this.evidence.find(item => item.id === this.selectedEvidenceId);
      if (target && this.filter !== 'all' && target.status !== this.filter) {
        this.filter = 'all';
      }
    }
    if (changed.has('evidence') && !this.activeEvidenceId && this.evidence.length > 0) {
      this.activeEvidenceId = this.evidence[0].id;
    }
  }

  protected updated(changed: Map<string, unknown>) {
    if (changed.has('selectedEvidenceId') && this.selectedEvidenceId) {
      const card = this.querySelector<HTMLElement>(`[data-evidence="${CSS.escape(this.selectedEvidenceId)}"]`);
      card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  showEvidence(id: string) {
    const target = this.evidence.find(item => item.id === id);
    if (target && this.filter !== 'all' && target.status !== this.filter) {
      this.filter = 'all';
    }
    this.activeEvidenceId = id;
    void this.updateComplete.then(() => {
      const card = this.querySelector<HTMLElement>(`[data-evidence="${CSS.escape(id)}"]`);
      card?.querySelector<HTMLElement>('button.ev-card-trigger')?.focus({ preventScroll: true });
      card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }

  private toggleEvidence(id: string) {
    this.activeEvidenceId = this.activeEvidenceId === id ? '' : id;
    this.dispatchEvent(new CustomEvent('evidence-select', { detail: { id: this.activeEvidenceId }, bubbles: true, composed: true }));
  }

  private readRaw(evidence: InvestigationEvidence) {
    if (this.rawId === evidence.id && this.raw.data?.id === evidence.id && !this.raw.loading) {
      this.rawId = '';
      return;
    }
    this.rawId = evidence.id;
    void this.raw.load(`/api/investigations/${encodeURIComponent(evidence.investigationId)}/evidence/${encodeURIComponent(evidence.id)}?raw=true`);
  }

  private renderEvidenceBody() {
    const availableCount = this.evidence.filter(e => e.status === 'available').length;
    const expiredCount = this.evidence.filter(e => e.status === 'expired').length;
    const visible = this.evidence
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => this.filter === 'all' || item.status === this.filter);

    return html`
      <div class="ev-panel-head">
        <div class="ev-panel-title-row">
          <h3 class="ev-panel-title">证据索引${this.evidence.length ? `（${this.evidence.length}）` : ''}</h3>
          ${this.evidence.length > 0 ? html`
            <div class="ev-filter-pills" role="group" aria-label="按原文状态筛选证据">
              <button type="button" class=${this.filter === 'all' ? 'active' : ''} @click=${() => { this.filter = 'all'; }}>全部 ${this.evidence.length}</button>
              <button type="button" class=${this.filter === 'available' ? 'active' : ''} @click=${() => { this.filter = 'available'; }}>可用 ${availableCount}</button>
              <button type="button" class=${this.filter === 'expired' ? 'active' : ''} @click=${() => { this.filter = 'expired'; }}>已过期 ${expiredCount}</button>
            </div>
          ` : nothing}
        </div>
        <p class="ev-panel-hint">仅展示只读工具返回的原始观察；原文过期后仍保留摘要与内容哈希供追溯。</p>
      </div>

      <div class="ev-list-scroll" aria-label="证据记录">
        ${this.evidenceState === 'pending' ? html`<p class="ev-status-text" role="status">正在核对可访问的证据…</p>`
          : this.evidenceState === 'unavailable' ? html`<p class="ev-error-text" role="alert">证据清单暂不可用，请刷新调查核对。</p>` : nothing}

        ${visible.length ? visible.map(({ item: evidence, index }) => {
          const isSelected = this.activeEvidenceId === evidence.id;
          const generic = isGenericSummary(evidence.summary);
          const hasWindow = Boolean(evidence.observedFrom && evidence.observedTo);
          const showingRaw = this.rawId === evidence.id && this.raw.data?.id === evidence.id;
          return html`
            <article class="ev-card ${isSelected ? 'selected' : ''}" data-evidence=${evidence.id}>
              <button type="button" class="ev-card-trigger" aria-expanded=${String(isSelected)} @click=${() => this.toggleEvidence(evidence.id)}>
                <div class="ev-card-main">
                  <div class="ev-card-top">
                    <span class="ev-num">#${index + 1}</span>
                    <span class="ev-title">${evidenceTitle(evidence, index)}</span>
                    ${evidence.status === 'available'
                      ? html`<app-badge variant="ok">原文可用</app-badge>`
                      : html`<app-badge variant="warn">原文已过期</app-badge>`}
                  </div>
                  ${!generic ? html`<p class="ev-summary ${isSelected ? 'expanded' : ''}">${evidence.summary}</p>` : nothing}
                  <div class="ev-meta">
                    <span class="ev-mono">${evidenceSourceCaption(evidence.source)}</span>
                    <span>·</span>
                    <time datetime=${evidence.collectedAt}>采集于 ${displayTime(evidence.collectedAt)}</time>
                    ${hasWindow ? html`<span>·</span><span>窗口 ${displayTime(evidence.observedFrom)} — ${displayTime(evidence.observedTo)}</span>` : nothing}
                  </div>
                </div>
                <span class="ev-chevron" aria-hidden="true">${isSelected ? '▾' : '▸'}</span>
              </button>

              ${isSelected ? html`
                <div class="ev-card-detail">
                  ${evidence.status === 'available' ? html`
                    <div class="ev-raw-bar">
                      <span class="ev-raw-ok">可按需读取只读原始返回内容</span>
                      <button class="btn btn-sm" type="button" ?disabled=${this.raw.locked} @click=${() => this.readRaw(evidence)}>
                        ${showingRaw ? '收起原文' : '读取证据原文'}
                      </button>
                    </div>
                    ${this.rawId === evidence.id ? html`
                      ${this.raw.loading ? html`<p class="ev-status-text" role="status">正在读取证据原文…</p>` : nothing}
                      ${this.raw.error ? html`<p class="ev-error-text" role="alert">${this.raw.error}</p>` : nothing}
                      ${this.raw.data?.id === evidence.id ? this.raw.data.raw !== undefined
                        ? html`<pre class="ev-raw-pre">${JSON.stringify(this.raw.data.raw, null, 2)}</pre>`
                        : html`<p class="ev-status-text">当前记录未返回原文。</p>` : nothing}
                    ` : nothing}
                  ` : html`
                    <div class="ev-expired-note">
                      原文已超过留存周期被清理，当前保留可追溯摘要与内容哈希；如需重新核验可发起新一轮分析。
                    </div>
                  `}

                  <details class="ev-tech-details">
                    <summary>技术标识与哈希</summary>
                    <dl class="ev-tech-grid">
                      <div><dt>证据标识</dt><dd class="ev-mono">${evidence.id}</dd></div>
                      <div><dt>来源标识</dt><dd class="ev-mono">${evidence.source}</dd></div>
                      <div><dt>运行标识</dt><dd class="ev-mono">${evidence.runId}</dd></div>
                      <div><dt>采集时间（UTC）</dt><dd class="ev-mono">${evidence.collectedAt}</dd></div>
                      <div class="ev-tech-wide"><dt>内容哈希</dt><dd class="ev-mono">${evidence.contentHash}</dd></div>
                      ${hasWindow ? html`<div class="ev-tech-wide"><dt>观察窗口（UTC）</dt><dd class="ev-mono">${evidence.observedFrom} — ${evidence.observedTo}</dd></div>` : nothing}
                    </dl>
                  </details>
                </div>
              ` : nothing}
            </article>
          `;
        }) : this.evidenceState === 'ready' ? html`
          <p class="ev-empty-text">${this.evidence.length ? '当前筛选下暂无证据记录。' : '暂无可查看证据。'}</p>
        ` : nothing}
      </div>
    `;
  }

  render() {
    const latest = this.results.items.reduce<(typeof this.results.items)[number] | undefined>((found, item) =>
      !found || item.version > found.version ? item : found, undefined);
    const version = this.results.items.find(row => row.id === this.selected) ?? latest;

    const styles = html`<style>${sharedBtnStyles.cssText}
      investigation-context { display:block; min-width:0; overflow-wrap:anywhere; }
      investigation-context .ev-panel { border:1px solid var(--border); border-radius:var(--radius-md); background:#f8fafc; display:flex; flex-direction:column; overflow:hidden; }
      investigation-context .ev-panel-head { padding:12px 14px; border-bottom:1px solid var(--border); background:var(--card); }
      investigation-context .ev-panel-title-row { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; margin-bottom:6px; }
      investigation-context .ev-panel-title { margin:0; font-size:14px; font-weight:600; color:var(--text-strong); }
      investigation-context .ev-panel-hint { margin:0; font-size:11.5px; color:var(--muted); line-height:1.45; }
      investigation-context .ev-filter-pills { display:inline-flex; gap:2px; padding:2px; border-radius:var(--radius-sm); border:1px solid var(--border); background:#f8fafc; }
      investigation-context .ev-filter-pills button { border:0; background:transparent; color:var(--muted); font-size:11.5px; font-weight:500; padding:2px 8px; border-radius:4px; cursor:pointer; }
      investigation-context .ev-filter-pills button:hover { color:var(--text-strong); }
      investigation-context .ev-filter-pills button.active { background:var(--card); color:var(--text-strong); font-weight:600; box-shadow:0 1px 2px rgba(15,23,42,0.06); }
      investigation-context .ev-list-scroll { padding:10px 12px; display:grid; gap:8px; max-height:580px; overflow-y:auto; }
      investigation-context .ev-card { border:1px solid var(--border); border-radius:8px; background:var(--card); transition:border-color 140ms ease, box-shadow 140ms ease; scroll-margin-top:12px; }
      investigation-context .ev-card:hover { border-color:var(--border-hover); }
      investigation-context .ev-card.selected { border-color:var(--accent); box-shadow:0 0 0 2px color-mix(in srgb, var(--accent) 14%, transparent); background:#fbfdff; }
      investigation-context .ev-card-trigger { width:100%; border:0; background:transparent; text-align:left; padding:10px 12px; display:flex; align-items:flex-start; justify-content:space-between; gap:8px; cursor:pointer; color:inherit; font:inherit; }
      investigation-context .ev-card-main { min-width:0; flex:1 1 auto; }
      investigation-context .ev-card-top { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
      investigation-context .ev-num { font-family:var(--font-mono, monospace); font-size:12px; font-weight:700; color:var(--accent-text); }
      investigation-context .ev-title { font-size:13px; font-weight:600; color:var(--text-strong); }
      investigation-context .ev-summary { margin:5px 0 0; font-size:12.5px; color:var(--muted-strong); line-height:1.5; white-space:pre-wrap; overflow-wrap:anywhere; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
      investigation-context .ev-summary.expanded { display:block; -webkit-line-clamp:unset; overflow:visible; }
      investigation-context .ev-meta { margin-top:6px; display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:11px; color:var(--muted); }
      investigation-context .ev-mono { font-family:var(--font-mono, monospace); }
      investigation-context .ev-chevron { color:var(--muted); font-size:12px; flex-shrink:0; margin-top:2px; }
      investigation-context .ev-card-detail { padding:10px 12px 12px; border-top:1px solid var(--border); display:grid; gap:8px; background:#fbfdff; border-radius:0 0 8px 8px; }
      investigation-context .ev-raw-bar { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
      investigation-context .ev-raw-ok { font-size:11.5px; color:var(--ok); }
      investigation-context .ev-raw-pre { margin:0; padding:10px 12px; border-radius:var(--radius-sm); background:#0f172a; color:#f1f5f9; font-family:var(--font-mono, monospace); font-size:11.5px; overflow:auto; max-height:240px; white-space:pre-wrap; overflow-wrap:anywhere; }
      investigation-context .ev-expired-note { font-size:11.5px; color:var(--warn); background:var(--warn-subtle); border:1px solid color-mix(in srgb, var(--warn) 24%, transparent); border-radius:var(--radius-sm); padding:6px 10px; line-height:1.5; }
      investigation-context .ev-tech-details { font-size:11.5px; color:var(--muted); }
      investigation-context .ev-tech-details summary { cursor:pointer; color:var(--accent-text); padding:2px 0; user-select:none; }
      investigation-context .ev-tech-grid { margin:6px 0 0; padding:8px 10px; border-radius:var(--radius-sm); background:var(--bg-muted); display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); gap:6px 12px; }
      investigation-context .ev-tech-grid dt { font-size:10.5px; color:var(--muted); margin:0; }
      investigation-context .ev-tech-grid dd { font-size:11px; color:var(--text); margin:2px 0 0; overflow-wrap:anywhere; }
      investigation-context .ev-tech-wide { grid-column:1 / -1; }
      investigation-context .ev-status-text, investigation-context .ev-empty-text { margin:8px 0; font-size:12.5px; color:var(--muted); text-align:center; }
      investigation-context .ev-error-text { margin:8px 0; font-size:12.5px; color:var(--danger); }
      investigation-context .ev-dialog-version { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:12px; font-size:12.5px; color:var(--muted-strong); }
      investigation-context .ev-dialog-version select { width:auto; max-width:100%; background:var(--input-bg); color:var(--text-strong); border:1px solid var(--border-strong); border-radius:var(--radius-sm); padding:5px 10px; font-size:12.5px; }
    </style>`;

    if (this.embedded) {
      return html`${styles}<div class="ev-panel">${this.renderEvidenceBody()}</div>`;
    }

    return html`${styles}
      ${version ? html`
        <div class="ev-dialog-version">
          <label>结果版本
            <select aria-label="结果版本" .value=${version.id} @change=${(e: Event) => { this.selected = (e.target as HTMLSelectElement).value; }}>
              ${this.results.items.map(row => html`<option value=${row.id}>V${row.version} · ${displayTime(row.result.createdAt)}</option>`)}
            </select>
          </label>
          ${this.results.nextBefore ? html`<button class="btn btn-sm" @click=${this.onMore}>加载更早结果版本</button>` : nothing}
        </div>
      ` : nothing}
      <div class="ev-panel">${this.renderEvidenceBody()}</div>`;
  }
}
