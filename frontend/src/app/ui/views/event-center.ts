import '../components/resource-event-context.js';
import { LitElement, css, html } from "lit";
import { SESSION_EXPIRED_EVENT } from '../../../api/index.js';
import { customElement, property, state } from "lit/decorators.js";
import { keyed } from 'lit/directives/keyed.js';
import { hasSlidePermission } from '../app-settings.ts';
import './event-management.ts';
import './alerts.ts';
import '../components/hertzbeat-event-list.js';
import '../components/hertzbeat-delivery-receipts.js';
import { readEventId } from '../controllers/event-investigation-api.js';
import type { EventListStatus } from '../controllers/monitoring-events-api.js';
import type { MonitoringMode } from '../controllers/monitoring-mode.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';

type EventCenterView = "active" | "history" | "aggregate" | "notifications";

const EVENT_VIEWS: readonly { id: EventCenterView; label: string }[] = [
  { id: "active", label: "活动告警" },
  { id: "history", label: "历史告警" },
  { id: "aggregate", label: "聚合事件" },
  { id: "notifications", label: "通知投递" },
];

@customElement("event-center-page")
export class EventCenterPage extends LitElement {
  @property({ attribute: false }) permissions: Set<string> | null = null;
  @property({ attribute: false }) monitoringMode: MonitoringMode = 'slide';
  @property({ attribute: false }) loadMonitoringMode?: () => Promise<void>;
  @state() private authorityEpoch = 0;
  private authority = (event: Event) => {
    const permissions = (event as CustomEvent<{ permissions?: string[] }>).detail?.permissions;
    this.permissions = Array.isArray(permissions) ? new Set(permissions) : null;
    this.authorityEpoch++;
  };
  private sessionExpired = () => {
    this.permissions = null;
    this.monitoringEnabled = undefined;
    this.authorityEpoch++;
  };
  @state() private activeView: EventCenterView = "active";
  @state() private eventId = 0;
  @state() private alertId = 0;
  @state() private eventReturnTo = '';
  @state() private hasResourceContext = false;
  @state() private monitoringEnabled?: boolean;
  @state() private hertzBeatId = 0;
  @state() private listStatus: EventListStatus = 'open';
  private readonly popStateHandler = () => this.syncFromLocation();

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("popstate", this.popStateHandler);
    window.addEventListener("slide-url-sync", this.popStateHandler);
    window.addEventListener('slide-permissions-loaded', this.authority);
    window.addEventListener(SESSION_EXPIRED_EVENT, this.sessionExpired);
    this.syncFromLocation();
  }

  override disconnectedCallback() {
    window.removeEventListener("popstate", this.popStateHandler);
    window.removeEventListener("slide-url-sync", this.popStateHandler);
    window.removeEventListener('slide-permissions-loaded', this.authority);
    window.removeEventListener(SESSION_EXPIRED_EVENT, this.sessionExpired);
    super.disconnectedCallback();
  }

  static styles = [sharedBtnStyles, css`
    :host { display: block; min-width: 0; }
    .tabs {
      display: flex;
      gap: var(--space-xs);
      margin-bottom: var(--space-xl);
      overflow-x: auto;
      border-bottom: 1px solid var(--border);
    }
    .tab {
      flex: 0 0 auto;
      padding: var(--space-sm) var(--space-lg);
      border: 0;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: var(--muted);
      font: inherit;
      cursor: pointer;
    }
    .tab:hover { color: var(--text); }
    .tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .monitoring-notifications { display: block; margin-bottom: var(--space-lg); }
    .tab.active { border-bottom-color: var(--accent); color: var(--accent-text); font-weight: 600; }
  `];

  private syncFromLocation() {
    const url = new URL(window.location.href);
    const params = url.searchParams;
    this.hasResourceContext = params.has('resource');
    let requested = params.get('view');
    if (!this.hasResourceContext && (requested === 'active' || requested === null) && params.get('alertStatus') === 'resolved') {
      requested = 'history';
      params.set('view', requested);
      params.delete('alertStatus');
      window.history.replaceState(window.history.state, '', url);
    }
    this.activeView = requested === 'rules' ? 'aggregate'
      : EVENT_VIEWS.find(view => view.id === requested)?.id ?? 'active';
    const groups = this.activeView === 'aggregate';
    const external = params.get('hertzbeat') ?? '';
    const matched = /^(alert|group):([1-9]\d*)$/.exec(external);
    this.eventId = groups ? readEventId(params.get('eventId')) : 0;
    const alerts = this.activeView === 'active' || this.activeView === 'history';
    this.alertId = alerts ? readEventId(params.get('alertId')) : 0;
    this.hertzBeatId = (groups || alerts) && !this.eventId && !this.alertId && matched?.[1] === (groups ? 'group' : 'alert')
      ? readEventId(matched[2]) : 0;
    const status = params.get('eventList');
    this.listStatus = this.activeView === 'history' ? 'resolved'
      : groups && (status === 'resolved' || status === 'other') ? status : 'open';
    this.eventReturnTo = this.eventId || this.hertzBeatId ? params.get('returnTo') ?? '' : '';
  }

  private selectView(view: EventCenterView) {
    this.hasResourceContext = false;
    this.activeView = view;
    this.eventId = 0;
    this.alertId = 0;
    this.hertzBeatId = 0;
    this.listStatus = view === 'history' ? 'resolved' : 'open';
    this.eventReturnTo = '';
    const url = new URL(window.location.href);
    url.searchParams.set("view", view);
    url.searchParams.delete("tab");
    url.searchParams.delete("resource");
    url.searchParams.delete("from");
    url.searchParams.delete("to");
    url.searchParams.delete('eventId');
    url.searchParams.delete('alertId');
    url.searchParams.delete('hertzbeat');
    url.searchParams.delete('alertStatus');
    url.searchParams.delete('eventList');
    url.searchParams.delete('eventSource');
    url.searchParams.delete('returnTo');
    window.history.pushState({}, "", url);
  }

  private canView(view: EventCenterView, permissions: Set<string>) {
    if (view === 'notifications') return hasSlidePermission(permissions, 'notification:view')
      || this.monitoringMode === 'hertzbeat' && hasSlidePermission(permissions, 'alert:view');
    return hasSlidePermission(permissions, 'alert:view');
  }

  private renderMonitoringGate() {
    if (this.monitoringMode === 'checking') return html`<p role="status">正在确认监控来源…</p>`;
    if (this.monitoringMode === 'unavailable') return html`<app-empty-state title="监控来源暂不可用">
      <button slot="actions" type="button" class="btn btn-refresh" @click=${() => void this.loadMonitoringMode?.()}>重试</button>
    </app-empty-state>`;
    return null;
  }

  override render() {
    const permissions = this.permissions;
    if (!permissions) return html`<p role="status">正在确认访问权限</p>`;
    if (this.hasResourceContext) {
      return this.canView('active', permissions)
        ? this.renderMonitoringGate() ?? keyed(this.authorityEpoch, html`<resource-event-context
            .monitoringCutover=${this.monitoringMode === 'hertzbeat'}></resource-event-context>`)
        : html`<app-empty-state title="无访问权限"></app-empty-state>`;
    }
    const views = EVENT_VIEWS.filter(view => this.canView(view.id, permissions));
    return html`
      <div class="tabs" role="tablist" aria-label="事件中心">
        ${views.map((view) => html`
          <button
            type="button"
            role="tab"
            class="tab ${this.activeView === view.id ? "active" : ""}"
            aria-selected=${this.activeView === view.id}
            @click=${() => this.selectView(view.id)}
          >${view.label}</button>
        `)}
      </div>
      ${this.canView(this.activeView, permissions)
        ? keyed(`${this.authorityEpoch}:${this.activeView}`, this.renderView())
        : (this.activeView === 'notifications' && hasSlidePermission(permissions, 'alert:view') ? this.renderMonitoringGate() : null)
          ?? html`<app-empty-state title="无访问权限"></app-empty-state>`}
    `;
  }

  private selectStatus(status: EventListStatus) {
    if (this.activeView !== 'aggregate') return;
    this.listStatus = status;
    const url = new URL(location.href);
    const key = 'eventList';
    if (status === 'open') url.searchParams.delete(key);
    else url.searchParams.set(key, status);
    url.searchParams.delete('eventSource');
    window.history.replaceState(window.history.state, '', url);
  }

  private renderView() {
    if (this.activeView === 'notifications') {
      const cutover = this.monitoringMode === 'hertzbeat';
      return html`
        ${cutover && hasSlidePermission(this.permissions, 'alert:view') ? html`
          <hertzbeat-delivery-receipts class="monitoring-notifications"></hertzbeat-delivery-receipts>` : ''}
        ${hasSlidePermission(this.permissions, 'notification:view') ? html`
          <alerts-page mode="notifications" .monitoringCutover=${cutover}
            .canReplayNotification=${(this.monitoringMode === 'hertzbeat' || this.monitoringMode === 'slide')
              && hasSlidePermission(this.permissions, 'notification:manage')}></alerts-page>` : ''}
      `;
    }
    const groups = this.activeView === 'aggregate';
    if (groups && this.eventId) {
      return html`<event-management-page .eventId=${this.eventId} .returnTo=${this.eventReturnTo}
        .canViewInvestigations=${hasSlidePermission(this.permissions,'chat:view')}></event-management-page>`;
    }
    if (!groups && this.alertId) {
      const back = '/events?view=' + this.activeView;
      return html`<alerts-page mode="detail" .recordId=${this.alertId} .listHref=${back} @alert-record-close=${() => {
        window.history.pushState({}, '', back);
        this.syncFromLocation();
      }}></alerts-page>`;
    }
    const modeGate = this.renderMonitoringGate();
    if (modeGate) return modeGate;
    const monitoringCutover = this.monitoringMode === 'hertzbeat';
    const legacyOnly = !monitoringCutover && this.monitoringEnabled === false && !this.hertzBeatId;
    if (groups && legacyOnly) {
      return html`<event-management-page .canViewInvestigations=${hasSlidePermission(this.permissions,'chat:view')}></event-management-page>`;
    }
    if (legacyOnly) {
      return html`
        <alerts-page
          mode="active"
          .eventCenterList=${this.activeView === 'history' ? 'recovered' : 'active'}
          @event-center-view=${(event: CustomEvent<{ view: EventCenterView; action?: string }>) => {
            if ((event.detail.view as string) === 'rules' || event.detail.action === 'create-rule') {
              window.location.assign('/?tab=instances-db');
            } else this.selectView(event.detail.view);
          }}
        ></alerts-page>
      `;
    }
    return html`<hertzbeat-event-list
      .kind=${groups ? 'group' : 'alert'}
      .eventId=${this.hertzBeatId}
      .monitoringCutover=${monitoringCutover}
      .returnTo=${this.eventReturnTo}
      .status=${monitoringCutover && this.listStatus === 'other' ? 'open' : this.listStatus}
      .canManage=${hasSlidePermission(this.permissions, 'config:manage')}
      .canInvestigate=${hasSlidePermission(this.permissions, 'chat:view')}
      @hertzbeat-events-availability=${(event: CustomEvent<boolean>) => { this.monitoringEnabled = event.detail; }}
      @event-list-status=${(event: CustomEvent<EventListStatus>) => this.selectStatus(event.detail)}
    ></hertzbeat-event-list>`;
  }
}
