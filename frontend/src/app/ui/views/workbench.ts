import { LitElement, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';
import { hasSlidePermission } from '../app-settings.ts';
import type { DirectGatewayClient } from '../direct-gateway.ts';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { tabKeydown } from './workspace-ui.ts';
import './investigations.ts';
import '../components/app-card.ts';
import '../components/app-empty-state.ts';
import '../components/investigation-attention.ts';
import '../components/investigation-create.ts';
import '../components/workbench-active-alerts.ts';

@customElement('workbench-page')
export class WorkbenchPage extends LitElement {
  @property({ attribute: false }) permissions: Set<string> | null = null;
  @property({ attribute: false }) client: DirectGatewayClient | null = null;
  @state() private home = (!new URL(location.href).search || new URL(location.href).searchParams.get('workspaceTab') === 'home');
  @state() private epoch = 0;
  @state() private expired = false;
  @state() private createOpen = false;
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
    // Home reads its active alerts and attention context when mounted.
    if (this.home || previous !== this.home) this.epoch++;
  };
  private authority = (event: Event) => {
    this.permissions = new Set((event as CustomEvent<{permissions: string[]}>).detail.permissions);
    this.createOpen = false;
    this.savedListSearch = '';
    this.epoch++;
  };
  private expire = () => {
    this.expired = true;
    this.permissions = null;
    this.createOpen = false;
    this.savedListSearch = '';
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
    if (!wasSameTab || leavingSubView) this.epoch++;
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
  render() {
    const can = (p: string) => !this.expired && hasSlidePermission(this.permissions, p);
    const allowed = can('chat:view');
    const showActiveAlerts = can('alert:view');
    const showSqlLink = can('instance:query');
    const currentTab: 'home' | 'investigations' = this.home ? 'home' : 'investigations';
    return html`<style>${sharedBtnStyles.cssText}
      workbench-page { display:block; min-width:0; max-width:1660px; margin:auto; }
      workbench-page > nav { display:flex; gap:var(--space-xs); border-bottom:1px solid var(--border); margin-bottom:var(--space-md); }
      workbench-page > nav button { border-radius:0; border:0; border-bottom:2px solid transparent; padding:var(--space-sm) var(--space-lg); background:transparent; color:var(--muted); font:inherit; cursor:pointer; }
      workbench-page > nav button:hover:not(:disabled) { color:var(--text); }
      workbench-page > nav button:focus-visible { outline:2px solid var(--ring); outline-offset:-2px; }
      workbench-page > nav button[aria-selected=true] { color:var(--accent-text); border-bottom-color:var(--accent); font-weight:600; }
      workbench-page > nav button:disabled { opacity:.5; cursor:default; }
      workbench-page investigations-page .workspace-header h2, workbench-page investigations-page .workspace-header p { display:none; }
      workbench-page investigations-page .workspace-header { justify-content:flex-end; }
      workbench-page > header { margin-bottom:var(--space-md); }
      workbench-page > header h1 { font-size:var(--text-xl); font-weight:700; line-height:1.35; margin:0 0 var(--space-xs); color:var(--text-strong); }
      workbench-page > header p { color:var(--muted); font-size:var(--text-sm); margin:0; }
      workbench-page .workbench-home-bar {
        display:flex; align-items:center; justify-content:space-between; gap:var(--space-md); flex-wrap:wrap;
        padding:var(--space-md) var(--space-lg); margin-bottom:var(--space-md);
        background:var(--card); border:1px solid var(--border); border-radius:var(--radius-md); box-shadow:var(--shadow-sm);
      }
      workbench-page .workbench-home-title { min-width:0; }
      workbench-page .workbench-home-title h1 { margin:0; font-size:var(--text-xl); font-weight:700; line-height:1.35; color:var(--text-strong); }
      workbench-page .workbench-home-title p { margin:2px 0 0; font-size:var(--text-sm); color:var(--muted); }
      workbench-page .workbench-home-actions { display:flex; align-items:center; gap:var(--space-sm); flex-wrap:wrap; }
      workbench-page .workbench-home-grid {
        display:grid; grid-template-columns:minmax(0,1.3fr) minmax(360px,1fr); gap:var(--space-lg); align-items:start;
      }
      workbench-page .workbench-home-grid--single { grid-template-columns:minmax(0,1fr); }
      workbench-page .workbench-home-card::part(footer) { display:none; }
      workbench-page .workbench-home-card > investigation-attention { display:block; }
      @media(max-width:1120px) {
        workbench-page .workbench-home-grid { grid-template-columns:minmax(0,1fr); }
      }
      workbench-page:has(investigations-page .workspace-detail) > header,
      workbench-page:has(investigations-page .workspace-entry-only) > header { display:none; }
    </style>
      <nav role="tablist" aria-label="工作台页签" @keydown=${tabKeydown}>
        <button role="tab" type="button" aria-selected=${String(currentTab === 'home')} tabindex=${currentTab === 'home' ? 0 : -1} ?disabled=${!can('chat:view')} @click=${() => this.choose(true)}>待处理</button>
        <button role="tab" type="button" aria-selected=${String(currentTab === 'investigations')} tabindex=${currentTab === 'investigations' ? 0 : -1} ?disabled=${!can('chat:view')} @click=${() => this.choose(false)}>调查</button>
      </nav>
      ${!this.home ? html`<header>
        <h1>调查</h1>
      </header>` : nothing}
      ${!allowed ? html`<app-empty-state title="无访问权限" description="当前页签需要独立授权，请选择可访问页签或联系管理员。"></app-empty-state>` : keyed(`${this.home}:${this.epoch}`, this.home
        ? html`
          <section class="workbench-home-bar" aria-label="值班快速入口">
            <div class="workbench-home-title">
              <h1>待处理</h1>
              <p>集中跟进待处理调查、查看实时活跃告警并按需发起只读排查。</p>
            </div>
            <div class="workbench-home-actions">
              <button type="button" class="btn-primary" @click=${() => { this.createOpen = true; }}>新建调查</button>
              ${showActiveAlerts ? html`<a class="btn" href="/events?view=active">告警事件中心</a>` : nothing}
              ${showSqlLink ? html`<a class="btn-ghost" href="/sql-console">SQL 工作台</a>` : nothing}
            </div>
          </section>
          <div class="workbench-home-grid ${showActiveAlerts ? '' : 'workbench-home-grid--single'}">
            <app-card class="workbench-home-card" aria-label="待处理事项">
              <span slot="header">待处理事项</span>
              <investigation-attention></investigation-attention>
            </app-card>
            ${showActiveAlerts ? html`
              <workbench-active-alerts
                .canInvestigate=${can('chat:view')}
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
