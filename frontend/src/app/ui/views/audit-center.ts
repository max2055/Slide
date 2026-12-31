import { LitElement, html } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { sharedCenterListStyles, sharedPageTabStyles } from '../../styles/shared-view-styles.ts';
import './agent-tool-audit.js';
import './system-audit.js';

type AuditView = 'system' | 'agent';
type RefreshableAuditView = HTMLElement & { refresh?: () => Promise<void> };

const AUDIT_VIEWS: readonly { id: AuditView; label: string }[] = [
  { id: 'system', label: '系统审计' },
  { id: 'agent', label: 'Agent 审计' },
];

@customElement('audit-center-page')
export class AuditCenterPage extends LitElement {
  @state() private activeView: AuditView = 'system';
  @state() private activeLoading = false;
  private readonly popStateHandler = () => this.syncFromLocation();

  static styles = [sharedBtnStyles, sharedPageTabStyles, sharedCenterListStyles];

  override connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener('popstate', this.popStateHandler);
    this.syncFromLocation();
  }

  override disconnectedCallback(): void {
    window.removeEventListener('popstate', this.popStateHandler);
    super.disconnectedCallback();
  }

  private syncFromLocation(): void {
    const requested = new URL(window.location.href).searchParams.get('view');
    const next: AuditView = requested === 'agent' && !new URL(window.location.href).searchParams.has('resource') ? 'agent' : 'system';
    if (next !== this.activeView) this.activeLoading = false;
    this.activeView = next;
  }

  private selectView(view: AuditView): void {
    if (view === this.activeView) return;
    this.activeView = view;
    this.activeLoading = false;
    const url = new URL(window.location.href);
    url.searchParams.set('view', view);
    window.history.pushState({}, '', url);
  }

  private onChildLoading(event: CustomEvent<{ loading?: boolean }>): void {
    const next = Boolean(event.detail?.loading);
    if (this.activeLoading === next) return;
    queueMicrotask(() => {
      if (this.isConnected) this.activeLoading = next;
    });
  }

  private refreshActive(): void {
    const child = this.renderRoot.querySelector<RefreshableAuditView>('agent-tool-audit-page, system-audit-page');
    void child?.refresh?.();
  }

  override render() {
    const scoped = new URLSearchParams(location.search).has('resource');
    const activeView = scoped ? 'system' : this.activeView;
    return html`
      <div class="center-tabs-row">
        <div class="tabs" role="tablist" aria-label="审计中心">
          ${AUDIT_VIEWS.map(view => html`
            <button
              type="button"
              role="tab"
              class="tab ${activeView === view.id ? 'active' : ''}"
              aria-selected=${activeView === view.id}
              ?disabled=${scoped && view.id === 'agent'} title=${scoped && view.id === 'agent' ? 'Agent审计暂不支持同资源窗口筛选' : view.label}
              @click=${() => this.selectView(view.id)}
            >${view.label}</button>
          `)}
        </div>
        <button
          type="button"
          class="btn btn-refresh"
          title="刷新"
          aria-label="刷新"
          aria-busy=${String(this.activeLoading)}
          ?disabled=${this.activeLoading}
          @click=${this.refreshActive}
        >刷新</button>
      </div>
      ${activeView === 'agent'
        ? html`<agent-tool-audit-page .embedded=${true} @audit-loading-change=${this.onChildLoading}></agent-tool-audit-page>`
        : html`<system-audit-page .embedded=${true} @audit-loading-change=${this.onChildLoading}></system-audit-page>`}
    `;
  }
}

declare global { interface HTMLElementTagNameMap { 'audit-center-page': AuditCenterPage } }
