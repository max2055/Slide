import { LitElement, html, nothing, svg } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';
import { hasSlidePermission } from '../app-settings.ts';
import type { DirectGatewayClient } from '../direct-gateway.ts';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { tabKeydown } from './workspace-ui.ts';
import { PULSE_TREND_META } from './workbench-telemetry.ts';
import './investigations.ts';
import '../components/app-card.ts';
import '../components/app-empty-state.ts';
import '../components/investigation-attention.ts';
import type { AttentionStatusFilter, AttentionSummaryEventDetail } from '../components/investigation-attention.ts';
import '../components/investigation-create.ts';
import '../components/workbench-active-alerts.ts';
import type { AlertSeverityFilter, AlertsSummaryEventDetail } from '../components/workbench-active-alerts.ts';

@customElement('workbench-page')
export class WorkbenchPage extends LitElement {
  @property({ attribute: false }) permissions: Set<string> | null = null;
  @property({ attribute: false }) client: DirectGatewayClient | null = null;
  @state() private home = (!new URL(location.href).search || new URL(location.href).searchParams.get('workspaceTab') === 'home');
  @state() private epoch = 0;
  @state() private expired = false;
  @state() private createOpen = false;
  @state() private homeInvFilter: AttentionStatusFilter = 'all';
  @state() private homeAlertSeverity: AlertSeverityFilter = 'all';
  @state() private attentionSummary: AttentionSummaryEventDetail | null = null;
  @state() private alertsSummary: AlertsSummaryEventDetail | null = null;
  private savedListSearch = '';
  createRenderRoot() { return this; }

  private rememberListSearch = (event: Event) => {
    const raw = (event as CustomEvent<{ search?: string }>).detail?.search;
    if (typeof raw !== 'string') return;
    try {
      const url = new URL(`/workbench${raw}`, location.origin);
      if (url.searchParams.has('investigation') || url.searchParams.has('entry')) return;
      url.searchParams.set('workspaceTab', 'investigations');
      this.savedListSearch = url.search;
    } catch { /* ignore */ }
  };
  private rememberCurrentTabSearch() {
    const url = new URL(location.href);
    if (!/\/workbench\/?$/.test(url.pathname)) return;
    if (!this.home && !url.searchParams.has('investigation') && !url.searchParams.has('entry')) {
      url.searchParams.set('workspaceTab', 'investigations');
      this.savedListSearch = url.search;
    }
  }
  private pop = () => {
    const url = new URL(location.href);
    if (!/\/workbench\/?$/.test(url.pathname)) return;
    const previous = this.home;
    this.createOpen = false;
    this.home = !url.search || url.searchParams.get('workspaceTab') === 'home';
    if (this.home || previous !== this.home) {
      this.homeInvFilter = 'all';
      this.homeAlertSeverity = 'all';
      this.epoch++;
    }
  };
  private authority = (event: Event) => {
    this.permissions = new Set((event as CustomEvent<{ permissions: string[] }>).detail.permissions);
    this.createOpen = false;
    this.savedListSearch = '';
    this.attentionSummary = null;
    this.alertsSummary = null;
    this.homeInvFilter = 'all';
    this.homeAlertSeverity = 'all';
    this.epoch++;
  };
  private expire = () => {
    this.expired = true;
    this.permissions = null;
    this.createOpen = false;
    this.savedListSearch = '';
    this.attentionSummary = null;
    this.alertsSummary = null;
    this.epoch++;
  };
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('popstate', this.pop);
    window.addEventListener('slide-permissions-loaded', this.authority);
    window.addEventListener('slide-session-expired', this.expire);
  }
  disconnectedCallback() {
    window.removeEventListener('popstate', this.pop);
    window.removeEventListener('slide-permissions-loaded', this.authority);
    window.removeEventListener('slide-session-expired', this.expire);
    super.disconnectedCallback();
  }
  private choose(home = false, replace = false) {
    this.rememberCurrentTabSearch();
    const wasSameTab = this.home === home;
    const currentUrl = new URL(location.href);
    const leavingSubView = currentUrl.searchParams.has('investigation') || currentUrl.searchParams.has('entry');
    this.createOpen = false;
    const u = new URL(location.href);
    u.search = home ? '' : (this.savedListSearch || '?workspaceTab=investigations');
    if (u.href !== location.href) history[replace ? 'replaceState' : 'pushState']({}, '', u);
    this.home = home;
    if (!wasSameTab || leavingSubView) {
      this.homeInvFilter = 'all';
      this.homeAlertSeverity = 'all';
      this.epoch++;
    }
  }
  private openInvestigation(id: string) {
    if (!id) return;
    this.rememberCurrentTabSearch();
    this.createOpen = false;
    const u = new URL(location.href);
    u.search = '';
    u.searchParams.set('investigation', id);
    u.searchParams.set('returnTo', '/workbench');
    history.pushState({ workbenchOrigin: '/workbench' }, '', u);
    this.home = false;
    this.epoch++;
  }

  private renderPulseIsland() {
    const summary = this.alertsSummary;
    const pulse = summary?.enabled && summary.upstreamStatus !== 'unavailable' ? summary.pulse12h : null;
    if (!pulse || !Array.isArray(pulse.buckets) || pulse.buckets.length !== 12) return nothing;
    const maxVal = Math.max(pulse.peak, 1);
    const trendMeta = PULSE_TREND_META[pulse.trend] ?? PULSE_TREND_META.steady;
    return html`<div class="wb-pulse-island" title="过去 12 小时每小时活跃告警数分布：左侧为最高小时峰值，右侧为近 2 小时对比趋势">
      <div class="wb-pulse-peak">
        <span class="wb-pulse-label">12h 峰值</span>
        <span class="wb-pulse-num">${pulse.peak}</span>
      </div>
      <svg class="wb-pulse-bars" width="70" height="20" viewBox="0 0 70 20" aria-label="12 小时告警脉搏">
        ${pulse.buckets.map((val, i) => {
          const h = val <= 0 ? 3 : Math.max(4, Math.round((val / maxVal) * 16));
          const y = 20 - h;
          const fill = val <= 0 ? '#dbe4f0' : i >= 10 ? '#0d9488' : i >= 6 ? '#265f99' : '#60a5fa';
          return svg`<rect x=${i * 6} y=${y} width="4" height=${h} rx="1.5" fill=${fill}><title>${12 - i} 小时前：${val} 条活跃告警</title></rect>`;
        })}
      </svg>
      <span class="wb-pulse-trend ${trendMeta.cls}">${trendMeta.label}</span>
    </div>`;
  }

  render() {
    const can = (p: string) => !this.expired && hasSlidePermission(this.permissions, p);
    const allowed = can('chat:view');
    const showActiveAlerts = can('alert:view');
    const currentTab: 'home' | 'investigations' = this.home ? 'home' : 'investigations';
    const att = this.attentionSummary;
    const al = this.alertsSummary;
    const verifyCount = att?.loaded ? att.verifyCount : null;
    const partialCount = att?.loaded ? att.partialCount : null;
    const criticalCount = showActiveAlerts && al?.loaded && al.enabled && al.upstreamStatus !== 'unavailable' ? al.criticalCount : null;
    const warningCount = showActiveAlerts && al?.loaded && al.enabled && al.upstreamStatus !== 'unavailable' ? al.warningCount : null;

    return html`<style>${sharedBtnStyles.cssText}
      workbench-page { display:block; min-width:0; max-width:1660px; margin:auto; }
      workbench-page > nav { display:flex; gap:var(--space-xs); border-bottom:1px solid var(--border); margin-bottom:var(--space-md); }
      workbench-page > nav button { border-radius:0; border:0; border-bottom:2px solid transparent; padding:var(--space-sm) var(--space-lg); background:transparent; color:var(--muted); font:inherit; cursor:pointer; }
      workbench-page > nav button:hover:not(:disabled) { color:var(--text); }
      workbench-page > nav button:focus-visible { outline:2px solid var(--ring); outline-offset:-2px; }
      workbench-page > nav button[aria-selected=true] { color:var(--accent-text); border-bottom-color:var(--accent); font-weight:600; }
      workbench-page > nav button:disabled { opacity:.5; cursor:default; }
      workbench-page .wb-telemetry-strip {
        position:relative; overflow:hidden; margin-bottom:var(--space-md); padding:12px var(--space-lg);
        border-radius:var(--radius-md);
        border:1px solid color-mix(in srgb, var(--accent) 18%, var(--border));
        background:
          linear-gradient(to right, rgba(38,95,153,0.03) 1px, transparent 1px) 0 0 / 24px 24px,
          linear-gradient(to bottom, rgba(38,95,153,0.03) 1px, transparent 1px) 0 0 / 24px 24px,
          linear-gradient(135deg, #ffffff 0%, #f6faff 62%, #f3faf9 100%);
        box-shadow:var(--shadow-sm);
      }
      workbench-page .wb-telemetry-strip::before {
        content:""; position:absolute; inset:0 0 auto 0; height:2px;
        background:linear-gradient(90deg, var(--accent) 0%, #3b82f6 52%, var(--accent-2) 100%);
      }
      workbench-page .wb-telemetry-inner {
        display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px;
      }
      @media(min-width:1280px) {
        workbench-page .wb-telemetry-inner { display:grid; grid-template-columns:1fr auto 1fr; align-items:center; }
      }
      workbench-page .wb-telemetry-brand { display:flex; align-items:center; gap:10px; min-width:0; justify-self:start; }
      workbench-page .wb-telemetry-icon {
        width:32px; height:32px; border-radius:8px; flex-shrink:0;
        display:inline-flex; align-items:center; justify-content:center;
        background:color-mix(in srgb, var(--accent) 10%, transparent);
        color:var(--accent-text); border:1px solid color-mix(in srgb, var(--accent) 18%, transparent);
      }
      workbench-page .wb-telemetry-brand h1 { margin:0; font-size:15px; font-weight:700; line-height:1.3; color:var(--text-strong); letter-spacing:-0.01em; }
      workbench-page .wb-telemetry-brand p { margin:2px 0 0; font-size:11.5px; color:var(--muted); }
      workbench-page .wb-telemetry-center {
        display:flex; flex-wrap:wrap; align-items:center; justify-content:center; gap:10px; flex:1 1 auto; justify-self:center;
      }
      @media(min-width:1280px) {
        workbench-page .wb-telemetry-center--split { display:grid; grid-template-columns:minmax(188px,1fr) auto minmax(188px,1fr); align-items:center; }
      }
      workbench-page .wb-chip-group { display:inline-flex; align-items:center; gap:6px; flex-wrap:wrap; }
      workbench-page .wb-chip-group--left { justify-content:flex-end; }
      workbench-page .wb-chip-group--right { justify-content:flex-start; }
      workbench-page .wb-kpi-chip {
        display:inline-flex; align-items:center; gap:6px; padding:6px 10px; border-radius:8px;
        border:1px solid var(--border); background:rgba(255,255,255,0.95); color:var(--text);
        font:inherit; font-size:12px; cursor:pointer; transition:all 130ms ease; white-space:nowrap;
      }
      workbench-page .wb-kpi-chip:hover { border-color:color-mix(in srgb, var(--accent) 45%, var(--border)); box-shadow:0 2px 6px rgba(38,95,153,0.08); }
      workbench-page .wb-kpi-chip[aria-pressed="true"] {
        border-color:var(--accent); box-shadow:0 0 0 2px color-mix(in srgb, var(--accent) 16%, transparent); font-weight:600;
      }
      workbench-page .wb-kpi-chip--info { border-color:#bfdbfe; }
      workbench-page .wb-kpi-chip--warn { border-color:#fde68a; background:#fffdf5; }
      workbench-page .wb-kpi-chip--danger { border-color:#fecaca; background:#fff7f7; }
      workbench-page .wb-kpi-dot { width:7px; height:7px; border-radius:50%; flex-shrink:0; }
      workbench-page .wb-kpi-dot--info { background:var(--info); }
      workbench-page .wb-kpi-dot--warn { background:var(--warn); }
      workbench-page .wb-kpi-dot--danger { background:var(--danger); }
      workbench-page .wb-kpi-val { font-family:var(--mono); font-variant-numeric:tabular-nums; font-size:13.5px; font-weight:700; color:var(--text-strong); }
      workbench-page .wb-kpi-val--info { color:var(--accent-text); }
      workbench-page .wb-kpi-val--warn { color:var(--warn); }
      workbench-page .wb-kpi-val--danger { color:var(--danger); }
      workbench-page .wb-pulse-island {
        display:inline-flex; align-items:center; gap:10px; padding:5px 12px; border-radius:8px;
        border:1px solid var(--border); background:rgba(255,255,255,0.96); box-shadow:var(--shadow-sm);
      }
      workbench-page .wb-pulse-peak { display:inline-flex; align-items:baseline; gap:4px; white-space:nowrap; }
      workbench-page .wb-pulse-label { font-size:11px; color:var(--muted); }
      workbench-page .wb-pulse-num { font-family:var(--mono); font-variant-numeric:tabular-nums; font-size:12.5px; font-weight:700; color:var(--text-strong); }
      workbench-page .wb-pulse-bars { flex-shrink:0; display:block; }
      workbench-page .wb-pulse-trend {
        font-size:11px; font-weight:600; padding:1px 6px; border-radius:4px; white-space:nowrap; border:1px solid var(--border);
      }
      workbench-page .pulse-trend--steady { background:var(--accent-2-subtle); color:var(--accent-2); border-color:color-mix(in srgb, var(--accent-2) 25%, transparent); }
      workbench-page .pulse-trend--rising { background:var(--danger-subtle); color:var(--danger); border-color:#fecaca; }
      workbench-page .pulse-trend--falling { background:var(--ok-subtle); color:var(--ok); border-color:#bbf7d0; }
      workbench-page .pulse-trend--quiet { background:var(--bg-muted); color:var(--muted); border-color:var(--border); }
      workbench-page .wb-telemetry-actions { display:flex; align-items:center; gap:var(--space-sm); flex-shrink:0; justify-self:end; }
      workbench-page .wb-create-btn { display:inline-flex; align-items:center; gap:6px; }
      workbench-page .workbench-home-grid {
        display:grid; grid-template-columns:minmax(0,1.3fr) minmax(360px,1fr); gap:var(--space-lg); align-items:start;
      }
      workbench-page .workbench-home-grid--single { grid-template-columns:minmax(0,1fr); }
      workbench-page .workbench-home-grid > investigation-attention { display:block; min-width:0; }
      @media(max-width:1120px) {
        workbench-page .workbench-home-grid { grid-template-columns:minmax(0,1fr); }
      }
    </style>
      <nav role="tablist" aria-label="工作台页签" @keydown=${tabKeydown}>
        <button role="tab" type="button" aria-selected=${String(currentTab === 'home')} tabindex=${currentTab === 'home' ? 0 : -1} ?disabled=${!can('chat:view')} @click=${() => this.choose(true)}>待处理</button>
        <button role="tab" type="button" aria-selected=${String(currentTab === 'investigations')} tabindex=${currentTab === 'investigations' ? 0 : -1} ?disabled=${!can('chat:view')} @click=${() => this.choose(false)}>调查</button>
      </nav>
      ${!allowed ? html`<app-empty-state title="无访问权限" description="当前页签需要独立授权，请选择可访问页签或联系管理员。"></app-empty-state>` : keyed(`${this.home}:${this.epoch}`, this.home
        ? html`
          <section class="wb-telemetry-strip" aria-label="AI 值班态势">
            <div class="wb-telemetry-inner">
              <div class="wb-telemetry-brand">
                <span class="wb-telemetry-icon" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
                </span>
                <div>
                  <h1>AI 值班态势</h1>
                  <p>${showActiveAlerts ? '左筛调查 · 右筛告警' : '集中跟进待处理只读调查'}</p>
                </div>
              </div>

              <div class="wb-telemetry-center ${showActiveAlerts ? 'wb-telemetry-center--split' : ''}">
                <div class="wb-chip-group wb-chip-group--left" role="group" aria-label="筛选待跟进调查">
                  <button type="button" class="wb-kpi-chip wb-kpi-chip--info"
                    aria-pressed=${String(this.homeInvFilter === 'verify')}
                    title="点击仅看左栏待核实调查，再次点击恢复全部"
                    @click=${() => { this.homeInvFilter = this.homeInvFilter === 'verify' ? 'all' : 'verify'; }}>
                    <span class="wb-kpi-dot wb-kpi-dot--info" aria-hidden="true"></span>
                    <span>待核实</span>
                    <span class="wb-kpi-val wb-kpi-val--info">${verifyCount ?? '—'}</span>
                  </button>
                  <button type="button" class="wb-kpi-chip wb-kpi-chip--warn"
                    aria-pressed=${String(this.homeInvFilter === 'partial')}
                    title="点击仅看左栏部分完成调查，再次点击恢复全部"
                    @click=${() => { this.homeInvFilter = this.homeInvFilter === 'partial' ? 'all' : 'partial'; }}>
                    <span class="wb-kpi-dot wb-kpi-dot--warn" aria-hidden="true"></span>
                    <span>部分完成</span>
                    <span class="wb-kpi-val wb-kpi-val--warn">${partialCount ?? '—'}</span>
                  </button>
                </div>

                ${showActiveAlerts ? this.renderPulseIsland() : nothing}

                ${showActiveAlerts ? html`<div class="wb-chip-group wb-chip-group--right" role="group" aria-label="筛选近期活跃告警">
                  <button type="button" class="wb-kpi-chip wb-kpi-chip--danger"
                    aria-pressed=${String(this.homeAlertSeverity === 'critical')}
                    title="点击仅看右栏严重告警，再次点击恢复全部"
                    @click=${() => { this.homeAlertSeverity = this.homeAlertSeverity === 'critical' ? 'all' : 'critical'; }}>
                    <span class="wb-kpi-dot wb-kpi-dot--danger" aria-hidden="true"></span>
                    <span>严重告警</span>
                    <span class="wb-kpi-val wb-kpi-val--danger">${criticalCount ?? '—'}</span>
                  </button>
                  <button type="button" class="wb-kpi-chip wb-kpi-chip--warn"
                    aria-pressed=${String(this.homeAlertSeverity === 'warning')}
                    title="点击仅看右栏警告告警，再次点击恢复全部"
                    @click=${() => { this.homeAlertSeverity = this.homeAlertSeverity === 'warning' ? 'all' : 'warning'; }}>
                    <span class="wb-kpi-dot wb-kpi-dot--warn" aria-hidden="true"></span>
                    <span>警告告警</span>
                    <span class="wb-kpi-val wb-kpi-val--warn">${warningCount ?? '—'}</span>
                  </button>
                </div>` : nothing}
              </div>

              <div class="wb-telemetry-actions">
                <button type="button" class="btn-primary wb-create-btn" @click=${() => { this.createOpen = true; }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                  新建调查
                </button>
              </div>
            </div>
          </section>

          <div class="workbench-home-grid ${showActiveAlerts ? '' : 'workbench-home-grid--single'}">
            <investigation-attention
              .statusFilter=${this.homeInvFilter}
              @attention-summary=${(e: CustomEvent<AttentionSummaryEventDetail>) => { this.attentionSummary = e.detail; }}
              @attention-clear-filter=${() => { this.homeInvFilter = 'all'; }}
            ></investigation-attention>
            ${showActiveAlerts ? html`
              <workbench-active-alerts
                .canInvestigate=${can('chat:view')}
                .severityFilter=${this.homeAlertSeverity}
                @alerts-summary=${(e: CustomEvent<AlertsSummaryEventDetail>) => { this.alertsSummary = e.detail; }}
                @alerts-clear-filter=${() => { this.homeAlertSeverity = 'all'; }}
                @workbench-open-investigation=${(e: CustomEvent<{ id: string }>) => this.openInvestigation(e.detail.id)}
              ></workbench-active-alerts>
            ` : nothing}
          </div>

          <investigation-create
            .open=${this.createOpen}
            .client=${this.client}
            @investigation-create-close=${() => { this.createOpen = false; }}
            @investigation-created=${(e: CustomEvent<{ id: string }>) => this.openInvestigation(e.detail.id)}
          ></investigation-create>
        `
        : html`<investigations-page .client=${this.client} .permissions=${this.permissions} @workbench-remember-list-search=${this.rememberListSearch}></investigations-page>`)}${nothing}`;
  }
}
