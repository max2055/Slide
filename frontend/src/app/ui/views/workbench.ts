import { LitElement, html, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';
import { hasSlidePermission } from '../app-settings.ts';
import type { DirectGatewayClient } from '../direct-gateway.ts';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import './investigations.ts';
import '../components/investigation-attention.ts';
import '../components/workbench-event-queue.ts';
import './operations-actions.ts';

@customElement('workbench-page')
export class WorkbenchPage extends LitElement {
  @property({ attribute: false }) permissions: Set<string> | null = null;
  @property({ attribute: false }) client: DirectGatewayClient | null = null;
  @state() private actions = new URL(location.href).searchParams.get('workspaceTab') === 'actions';
  @state() private home = (!new URL(location.href).search || new URL(location.href).searchParams.get('workspaceTab') === 'home');
  @state() private epoch = 0;
  @state() private expired = false;
  @state() private followUpExpanded = false;
  private selectedTab = false;
  createRenderRoot() { return this; }
  private pop = () => {
    const url = new URL(location.href);
    if (!/\/workbench\/?$/.test(url.pathname)) return;
    const previous = `${this.home}:${this.actions}`;
    this.selectedTab = false;
    this.actions = url.searchParams.get('workspaceTab') === 'actions';
    this.home = !url.search || url.searchParams.get('workspaceTab') === 'home';
    this.selectDefault();
    // Home reads its event and attention context when mounted.
    if (this.home || previous !== `${this.home}:${this.actions}`) this.epoch++;
  };
  private authority = (event: Event) => {
    this.permissions = new Set((event as CustomEvent<{permissions: string[]}>).detail.permissions);
    this.epoch++;
  };
  private expire = () => { this.expired = true; this.permissions = null; this.epoch++; };
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('popstate', this.pop);
    window.addEventListener('slide-permissions-loaded', this.authority);
    window.addEventListener('slide-session-expired', this.expire);
    this.selectDefault();
  }
  protected override willUpdate(changed: PropertyValues) {
    if (changed.has('permissions')) this.selectDefault();
  }
  private selectDefault() {
    // Resolve the plain entry after either cached or asynchronous authority arrives.
    // Queries carry explicit context; a user's tab choice also survives later grants.
    if (!this.expired && !this.selectedTab && !location.search && this.permissions
      && !hasSlidePermission(this.permissions, 'chat:view')
      && hasSlidePermission(this.permissions, 'operations:actions:view')) this.choose(true, true);
  }
  disconnectedCallback() {
    window.removeEventListener('popstate', this.pop);
    window.removeEventListener('slide-permissions-loaded', this.authority);
    window.removeEventListener('slide-session-expired', this.expire);
    super.disconnectedCallback();
  }
  private choose(actions: boolean, replace = false, home = false) {
    this.selectedTab = true;
    const u = new URL(location.href);
    u.search = '';
    if (!home) u.searchParams.set('workspaceTab', actions ? 'actions' : 'investigations');
    history[replace ? 'replaceState' : 'pushState']({}, '', u);
    this.actions = actions; this.home = home; this.epoch++;
  }
  render() {
    const can = (p: string) => !this.expired && hasSlidePermission(this.permissions, p);
    const allowed = can(this.actions ? 'operations:actions:view' : 'chat:view');
    return html`<style>${sharedBtnStyles.cssText}
      workbench-page { display:block; min-width:0; max-width:1660px; margin:auto; }
      workbench-page > nav { display:flex; gap:var(--space-xs); border-bottom:1px solid var(--border); margin-bottom:var(--space-lg); }
      workbench-page > nav button { border-radius:0; border:0; border-bottom:2px solid transparent; padding:var(--space-sm) var(--space-lg); background:transparent; color:var(--muted); font:inherit; cursor:pointer; }
      workbench-page > nav button:hover:not(:disabled) { color:var(--text); }
      workbench-page > nav button:focus-visible { outline:2px solid var(--ring); outline-offset:-2px; }
      workbench-page > nav button[aria-pressed=true] { color:var(--accent-text); border-bottom-color:var(--accent); font-weight:600; }
      workbench-page > nav button:disabled { opacity:.5; cursor:default; }
      workbench-page investigations-page .workspace-header h2, workbench-page investigations-page .workspace-header p { display:none; }
      workbench-page investigations-page .workspace-header { justify-content:flex-end; }
      workbench-page > header { margin-bottom:var(--space-lg); }
      workbench-page > header h1 { font-size:var(--text-2xl); font-weight:700; line-height:1.35; margin:var(--space-xs) 0; color:var(--text-strong); }
      workbench-page > header p { color:var(--muted); margin:0; }
      workbench-page > .workbench-followup {
        margin-top:var(--space-lg); background:var(--card); border:1px solid var(--border);
        border-radius:var(--radius-md); box-shadow:var(--shadow-sm); overflow:hidden;
      }
      workbench-page > .workbench-followup > summary {
        cursor:pointer; color:var(--text-strong); font-weight:600; font-size:var(--text-md);
        padding:12px 16px; background:#fafbfd; list-style:none;
        display:flex; align-items:center; justify-content:space-between;
      }
      workbench-page > .workbench-followup > summary::-webkit-details-marker { display:none; }
      workbench-page > .workbench-followup > summary:hover { background:var(--bg-muted); }
      workbench-page > .workbench-followup[open] > summary { border-bottom:1px solid var(--border); }
      workbench-page > .workbench-followup > investigation-attention { display:block; padding:var(--space-md) var(--space-lg); }
      workbench-page:has(investigations-page .workspace-detail) > header { display:none; }
    </style>
      <nav aria-label="工作台页签">
        <button type="button" aria-pressed=${String(this.home)} ?disabled=${!can('chat:view')} @click=${() => this.choose(false, false, true)}>工作台</button>
        <button type="button" aria-pressed=${String(!this.actions && !this.home)} ?disabled=${!can('chat:view')} @click=${() => this.choose(false)}>调查列表</button>
        <button type="button" aria-pressed=${String(this.actions)} ?disabled=${!can('operations:actions:view')} @click=${() => this.choose(true)}>行动列表</button>
      </nav>
      ${!this.home ? html`<header><h1>${this.actions ? '行动计划' : '调查列表'}</h1></header>` : nothing}
      ${!allowed ? html`<app-empty-state title="无访问权限" description="当前页签需要独立授权，请选择可访问页签或联系管理员。"></app-empty-state>` : keyed(`${this.home}:${this.actions}:${this.epoch}`, this.home
        ? can('alert:view') && !new URLSearchParams(location.search).has('attentionCursor') ? html`
          <workbench-event-queue></workbench-event-queue>
          <details class="workbench-followup" ?open=${this.followUpExpanded}
            @toggle=${(e:Event) => {this.followUpExpanded = (e.target as HTMLDetailsElement).open;}}>
            <summary><span>待处理事项</span><span style="font-size:12px;color:var(--muted);font-weight:400;">${this.followUpExpanded ? '收起' : '展开'}</span></summary>
            ${this.followUpExpanded ? html`<investigation-attention .canViewActions=${can('operations:actions:view')}></investigation-attention>` : nothing}
          </details>` : html`<investigation-attention .canViewActions=${can('operations:actions:view')}></investigation-attention>`
        : this.actions ? html`<operations-actions .permissions=${this.permissions}></operations-actions>`
        : html`<investigations-page .client=${this.client} .permissions=${this.permissions}></investigations-page>`)}${nothing}`;
  }
}
