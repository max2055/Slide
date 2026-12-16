import {navigateWorkbenchLink, rememberWorkbenchPosition, restoreWorkbenchPosition} from '../workbench-position.ts';
import '../components/investigation-entry.ts';
import { readInvestigationEntry } from '../controllers/investigation-entry.ts';
import { LitElement, html, nothing } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import { customElement, property, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.ts';
import type { DirectGatewayClient } from '../direct-gateway.ts';
import { friendlyResourceName, investigationMessages, InvestigationsController, loadWorkspaceResources, workspaceResourceKey } from '../controllers/investigations.ts';
import { investigationApi, InvestigationApiError, investigationErrorText, type InvestigationRecord } from '../controllers/investigation-api.ts';
import { renderInvestigationDetail, executionLabels, lifecycleLabels, type InvestigationContinueMode, type InvestigationDetailTab } from './investigation-detail.ts';
import { extractInvestigationSourceEvents } from '../components/investigation-source-events.ts';
import type { RetestRecoveryPrefill } from '../components/investigation-workflow.ts';
import type { InvestigationFeedbackPrefill } from '../components/investigation-feedback.ts';
import { showToast } from '../components/app-toast-container.ts';
import { recordExcerpt } from './record-summary.ts';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { displayTime } from './diagnosis-presentation.ts';
import { icons } from '../../../icons.ts';
import { hasSlidePermission } from '../app-settings.ts';
import '../components/app-card.ts';
import '../components/app-badge.ts';
import '../components/app-form-field.ts';
import '../components/app-dialog.ts';
import '../components/app-data-table.ts';
import '../components/app-empty-state.ts';
import '../components/investigation-create.ts';

// The existing compact nav is fixed at tablet widths; reserve its visible rail.
const workspaceShellStyles = `@media(max-width:1100px) {
  .shell--workspace.shell--nav-collapsed:not(.shell--nav-drawer-open) {
    grid-template-columns:var(--shell-nav-rail-width) minmax(0,1fr);
    grid-template-areas:"nav topbar" "nav content";
  }
  :root[data-sidebar-position="right"] .shell--workspace.shell--nav-collapsed:not(.shell--nav-drawer-open) {
    grid-template-columns:minmax(0,1fr) var(--shell-nav-rail-width);
    grid-template-areas:"topbar nav" "content nav";
  }
}`;

function investigationListState(row: InvestigationRecord, hasGap: boolean) {
  const execution = row.derivedRunState;
  if (execution) {
    const variant = execution === 'failed' || execution === 'timed_out' ? 'danger'
      : execution === 'unknown' || execution === 'partial' ? 'warn'
      : execution === 'completed' ? 'ok' : execution === 'cancelled' ? 'muted' : 'info';
    return { label: executionLabels[execution] ?? '执行状态未知', variant };
  }
  if (row.activeRequestId) return { label: '调查中', variant: 'info' };
  if (hasGap) return { label: '有证据缺口', variant: 'warn' };
  if (row.latestOutcome) return { label: '已有结果', variant: 'info' };
  return { label: '执行状态未提供', variant: 'muted' };
}

function investigationTimeKey(row: InvestigationRecord) {
  return JSON.stringify([row.title, displayTime(row.createdAt)]);
}

@customElement('investigations-page')
export class InvestigationsPage extends LitElement {
  @property({ attribute: false }) client: DirectGatewayClient | null = null;
  @property({ attribute: false }) permissions: Set<string> | null = null;
  @state() private createOpen = false;
  @state() private evidenceOpen = false;
  @state() private handoffOpen = false;
  @state() private caseToolsOpen = false;
  @state() private closeDialogOpen = false;
  @state() private closeBusy = false;
  @state() private closeError = '';
  @state() private feedbackPrefill: InvestigationFeedbackPrefill | null = null;
  @state() private detailTab: InvestigationDetailTab = 'evidence';
  @state() private continueMode: InvestigationContinueMode = 'freeform';
  private prefillSeq = 0;
  @state() private selectedResultVersion: number | null = null;
  @state() private selectedEvidenceId = '';
  @state() private selectedGapIndex: number | undefined = undefined;
  @state() private query = new URL(location.href).searchParams.get('query') ?? '';
  @state() private lifecycle = new URL(location.href).searchParams.get('state') ?? '';
  @state() private execFilter = new URL(location.href).searchParams.get('exec') ?? '';
  @state() private recoveryFilter = new URL(location.href).searchParams.get('recovery') ?? '';
  @state() private profile = new URL(location.href).searchParams.get('profile') ?? '';
  @state() private resource = '';
  @state() private draft = '';
  @state() private resources: string[] = new URL(location.href).searchParams.getAll('resource');
  @state() private resourceNames: Record<string, string> = {};
  @state() private resourceFilterOpen = !!(this.profile || this.resources.length);
  @state() private pendingSavedDraft: { id: string; startAnalysis: boolean } | null = null;
  @state() private entryStartBlockedNotice = '';
  private resourceNamesGeneration = 0;
  private scrollRestoreGeneration = 0;
  private scrollRestoreCleanup: (() => void) | null = null;
  private reconnectBookmark: { investigationId: string; tab: InvestigationDetailTab; scrollY: number; mainScrollTop: number } | null = null;
  private cancelScrollRestore() {
    this.scrollRestoreGeneration++;
    this.scrollRestoreCleanup?.();
    this.scrollRestoreCleanup = null;
  }
  private scheduleReconnectScrollRestore(investigationId: string, bookmark: { tab: InvestigationDetailTab; scrollY: number; mainScrollTop: number }) {
    this.cancelScrollRestore();
    const token = this.scrollRestoreGeneration;
    this.detailTab = bookmark.tab;
    const applyScroll = (): 'done' | 'retry' | 'abort' => {
      if (!this.isConnected || token !== this.scrollRestoreGeneration || this.controller.forbidden || !this.controller.online || this.controller.detail?.id !== investigationId) {
        return 'abort';
      }
      const main = document.querySelector<HTMLElement>('main.content');
      window.scrollTo(0, bookmark.scrollY);
      if (main) main.scrollTop = bookmark.mainScrollTop;
      const mainReady = !main || bookmark.mainScrollTop <= 0 || Math.abs(main.scrollTop - bookmark.mainScrollTop) <= 2;
      const winReady = bookmark.scrollY <= 0 || Math.abs(window.scrollY - bookmark.scrollY) <= 2;
      return mainReady && winReady ? 'done' : 'retry';
    };
    void (async () => {
      await this.updateComplete;
      const children = [...this.querySelectorAll('.workspace-main *')]
        .filter((el): el is HTMLElement & { updateComplete: Promise<unknown> } => 'updateComplete' in el && typeof (el as { updateComplete?: unknown }).updateComplete === 'object');
      if (children.length) await Promise.allSettled(children.map(el => el.updateComplete));
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const initial = applyScroll();
      if (initial !== 'retry') return;
      const target = this.querySelector<HTMLElement>('.workspace-main');
      const main = document.querySelector<HTMLElement>('main.content');
      const stop = () => {
        observer?.disconnect();
        clearTimeout(timer);
        window.removeEventListener('wheel', onUserInteract);
        window.removeEventListener('pointerdown', onUserInteract);
        window.removeEventListener('keydown', onUserInteract);
        if (this.scrollRestoreCleanup === stop) this.scrollRestoreCleanup = null;
      };
      const onUserInteract = () => { this.scrollRestoreGeneration++; stop(); };
      window.addEventListener('wheel', onUserInteract, { passive: true });
      window.addEventListener('pointerdown', onUserInteract, { passive: true });
      window.addEventListener('keydown', onUserInteract, { passive: true });
      const observer = typeof ResizeObserver !== 'undefined' && target
        ? new ResizeObserver(() => {
          if (applyScroll() !== 'retry') stop();
        })
        : null;
      if (observer && target) {
        observer.observe(target);
        if (main) observer.observe(main);
      }
      const timer = setTimeout(() => { applyScroll(); stop(); }, 1500);
      this.scrollRestoreCleanup = stop;
    })();
  }
  private createController(client: DirectGatewayClient | null) {
    return new InvestigationsController(() => this.refreshControllerView(), client, {
      onDisconnected: ({ investigationId, revoked }) => {
        this.cancelScrollRestore();
        if (revoked || !investigationId) {
          this.reconnectBookmark = null;
          return;
        }
        // Preserve the first valid reading position across consecutive disconnects before restore.
        if (this.reconnectBookmark && this.reconnectBookmark.investigationId === investigationId) {
          return;
        }
        if (this.controller.detail?.id !== investigationId) return;
        this.reconnectBookmark = {
          investigationId,
          tab: this.detailTab,
          scrollY: window.scrollY,
          mainScrollTop: document.querySelector<HTMLElement>('main.content')?.scrollTop ?? 0,
        };
      },
      onFactsRestored: (investigationId) => {
        const bookmark = this.reconnectBookmark;
        if (!bookmark || bookmark.investigationId !== investigationId || this.controller.forbidden || !this.controller.online || this.controller.detail?.id !== investigationId) {
          return;
        }
        this.reconnectBookmark = null;
        this.scheduleReconnectScrollRestore(investigationId, bookmark);
      },
    });
  }
  controller = this.createController(null);
  private refreshControllerView() {
    if (this.controller.forbidden) {
      this.cancelScrollRestore();
      this.draft = ''; this.evidenceOpen = false; this.handoffOpen = false; this.caseToolsOpen = false; this.createOpen = false;
      this.closeDialogOpen = false; this.closeError = ''; this.feedbackPrefill = null; this.reconnectBookmark = null;
      this.pendingSavedDraft = null; this.entryStartBlockedNotice = '';
    }
    this.requestUpdate();
  }
  private get canReadResourceInventory(): boolean {
    return hasSlidePermission(this.permissions, 'resources:view')
      || hasSlidePermission(this.permissions, 'instance:view')
      || hasSlidePermission(this.permissions, 'servers:view')
      || hasSlidePermission(this.permissions, 'network_devices:view');
  }
  private async loadResourceNames() {
    if (!this.canReadResourceInventory) return;
    const generation = ++this.resourceNamesGeneration;
    try {
      const inventory = await loadWorkspaceResources();
      if (generation !== this.resourceNamesGeneration || !this.isConnected) return;
      this.resourceNames = Object.fromEntries(inventory.items.map(item => [workspaceResourceKey(item.resource), item.label]));
    } catch {
      // Best-effort friendly naming only; fallback uses resourceLabel without blocking investigation access.
    }
  }
  private restoringList = false;
  private listRestoreGeneration = 0;
  private loadedPages = 1;
  private restoreListFocus = true;
  private activeInvestigationId = '';
  private popState = () => {
    const url = new URL(location.href);
    const tab = url.searchParams.get('workspaceTab');
    if (!/\/workbench\/?$/.test(url.pathname) || !url.search || tab === 'home' || tab === 'actions') {
      this.activeInvestigationId = '';
      this.cancelScrollRestore(); this.reconnectBookmark = null;
      this.pendingSavedDraft = null; this.entryStartBlockedNotice = '';
      this.controller.deselect(); this.draft = ''; this.evidenceOpen = false; this.handoffOpen = false; this.caseToolsOpen = false;
      this.closeDialogOpen = false; this.closeError = ''; this.feedbackPrefill = null;
      return;
    }
    this.query = url.searchParams.get('query') ?? ''; this.lifecycle = url.searchParams.get('state') ?? '';
    this.execFilter = url.searchParams.get('exec') ?? ''; this.recoveryFilter = url.searchParams.get('recovery') ?? '';
    this.profile = url.searchParams.get('profile') ?? ''; this.resources = url.searchParams.getAll('resource'); this.resource = '';
    const id = url.searchParams.get('investigation');
    this.restoreListFocus = !id;
    if (!url.searchParams.has('entry')) void this.filter(false);
    if (id) void this.openInvestigation(id, false); else {
      this.activeInvestigationId = ''; this.cancelScrollRestore(); this.reconnectBookmark = null;
      this.pendingSavedDraft = null; this.entryStartBlockedNotice = '';
      this.controller.deselect(); this.draft = ''; this.evidenceOpen = false; this.handoffOpen = false; this.caseToolsOpen = false;
      this.closeDialogOpen = false; this.closeError = ''; this.feedbackPrefill = null;
    }
  };
  private permissionsChanged = (e: Event) => {
    this.permissions = new Set((e as CustomEvent<{ permissions: string[] }>).detail.permissions);
    this.resourceNamesGeneration++; this.resourceNames = {}; this.cancelScrollRestore(); this.reconnectBookmark = null;
    this.pendingSavedDraft = null; this.entryStartBlockedNotice = '';
    this.controller.clearSensitive(); this.draft = ''; this.evidenceOpen = false; this.handoffOpen = false; this.caseToolsOpen = false; this.createOpen = false;
    this.closeDialogOpen = false; this.closeError = ''; this.feedbackPrefill = null; this.resources = []; this.resource = '';
    if (this.canView) this.reload(); this.requestUpdate();
  };
  private sessionExpired = () => {
    this.resourceNamesGeneration++; this.resourceNames = {}; this.cancelScrollRestore(); this.reconnectBookmark = null;
    this.pendingSavedDraft = null; this.entryStartBlockedNotice = '';
    this.controller.clearSensitive(); this.draft = ''; this.evidenceOpen = false; this.handoffOpen = false; this.caseToolsOpen = false; this.createOpen = false;
    this.closeDialogOpen = false; this.closeError = ''; this.feedbackPrefill = null; this.resources = []; this.resource = ''; this.requestUpdate();
  };
  createRenderRoot() { return this; }
  get canView() { return hasSlidePermission(this.permissions, 'chat:view'); }
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('popstate', this.popState);
    window.addEventListener('slide-permissions-loaded', this.permissionsChanged);
    window.addEventListener('slide-session-expired', this.sessionExpired);
  }
  disconnectedCallback() {
    this.listRestoreGeneration++;
    this.resourceNamesGeneration++;
    this.cancelScrollRestore();
    this.reconnectBookmark = null;
    this.controller.dispose();
    window.removeEventListener('popstate', this.popState);
    window.removeEventListener('slide-permissions-loaded', this.permissionsChanged);
    window.removeEventListener('slide-session-expired', this.sessionExpired);
    super.disconnectedCallback();
  }
  protected updated(changed: Map<string, unknown>) {
    if (this.restoreListFocus && !this.restoringList && this.controller.listLoaded && !this.controller.loading
      && !this.controller.detail && !this.controller.detailLoading) {
      this.restoreListFocus = false;
      void restoreWorkbenchPosition(this, undefined, { preserveHistory: true });
    }
    if (changed.has('client')) {
      this.controller.dispose(); this.controller = this.createController(this.client);
      if (this.canView) this.reload();
    } else if (changed.has('permissions')) {
      if (!this.canView) this.sessionExpired();
      else if (!this.controller.detail && !this.controller.loading) this.reload();
    }
  }
  private reload() {
    this.controller.forbidden = false;
    void this.loadResourceNames();
    const params = new URL(location.href).searchParams;
    if (!params.has('entry')) void this.filter(false);
    const id = params.get('investigation');
    if (id) void this.openInvestigation(id, false);
  }
  private async filter(push = true) {
    const query = new URLSearchParams();
    if (this.query.trim()) query.set('query', this.query.trim());
    if (this.lifecycle) query.set('state', this.lifecycle);
    if (this.profile) query.set('profile', this.profile);
    const resources = [...new Set([...this.resources, ...this.resource.split(',').map(value => value.trim()).filter(Boolean)])];
    if (resources.some(ref => !/^(instance|server|network_device):[1-9]\d*$/.test(ref) || !Number.isSafeInteger(Number(ref.split(':')[1])))) {
      this.controller.error = '请填写有效资源标识，例如 instance:1, server:3。'; this.requestUpdate(); return;
    }
    if (push) {
      const url = new URL(location.href);
      for (const key of ['query', 'state', 'profile', 'resource', 'exec', 'recovery']) url.searchParams.delete(key);
      query.forEach((value, key) => url.searchParams.set(key, value)); resources.forEach(ref => url.searchParams.append('resource', ref));
      if (this.execFilter) url.searchParams.set('exec', this.execFilter);
      if (this.recoveryFilter) url.searchParams.set('recovery', this.recoveryFilter);
      if (url.href !== location.href) history.pushState({}, '', url);
    }
    const generation = ++this.listRestoreGeneration;
    const pages = push ? 1 : history.state?.investigationPages;
    const targetPages = Number.isSafeInteger(pages) && pages > 0 ? Math.min(pages, 100) : 1;
    this.restoringList = true;
    this.loadedPages = 1;
    await this.controller.loadList(query.toString(), false, resources);
    while (generation === this.listRestoreGeneration && this.loadedPages < targetPages
      && this.controller.list.nextCursor && !this.controller.listError && !this.controller.forbidden) {
      await this.controller.loadList(undefined, true);
      this.loadedPages++;
    }
    if (generation !== this.listRestoreGeneration || !this.isConnected) return;
    this.restoringList = false;
    history.replaceState({...history.state, investigationPages:this.loadedPages}, '', location.href);
    this.requestUpdate();
  }
  private async loadMore() {
    const generation = this.listRestoreGeneration;
    await this.controller.loadList(undefined, true);
    if (generation !== this.listRestoreGeneration || !this.isConnected || this.controller.listError || this.controller.forbidden) return;
    this.loadedPages++;
    history.replaceState({...history.state, investigationPages:this.loadedPages}, '', location.href);
  }
  private async openInvestigation(id: string, push = true) {
    const currentUrl = new URL(location.href);
    const rawVersion = !push ? currentUrl.searchParams.get('resultVersion') : null;
    const initialVersion = rawVersion && /^[1-9]\d*$/.test(rawVersion) ? Number(rawVersion) : null;
    const sameInvestigation = !push && this.activeInvestigationId === id;
    this.activeInvestigationId = id;
    if (!sameInvestigation) {
      this.cancelScrollRestore();
      this.reconnectBookmark = null;
      this.entryStartBlockedNotice = '';
      this.draft = ''; this.evidenceOpen = false; this.handoffOpen = false; this.caseToolsOpen = false; this.closeDialogOpen = false; this.closeError = ''; this.feedbackPrefill = null; this.detailTab = 'evidence'; this.continueMode = 'freeform';
      this.selectedResultVersion = initialVersion; this.selectedEvidenceId = ''; this.selectedGapIndex = undefined;
    }
    if (push) {
      this.dispatchEvent(new CustomEvent('workbench-remember-list-search', {
        bubbles: true,
        composed: true,
        detail: { search: location.search },
      }));
      history.replaceState({...history.state, investigationPages:this.loadedPages}, '', location.href);
      const origin=rememberWorkbenchPosition(id);
      const url = new URL(location.href);
      url.searchParams.set('returnTo', origin);
      url.searchParams.set('investigation', id);
      url.searchParams.delete('resultVersion');
      history.pushState({workbenchOrigin:origin}, '', url);
    }
    await this.controller.select(id, initialVersion);
    await this.updateComplete;
    if (this.isConnected && this.controller.detail?.id === id) {
      const previousFocus = history.state?.workbenchPosition?.key;
      if (typeof previousFocus === 'string' && previousFocus.startsWith('source-event-')) await restoreWorkbenchPosition(this);
      else this.querySelector<HTMLElement>('.investigation-detail-title')?.focus();
    }
    const url=new URL(location.href),d=this.controller.detail,r=this.controller.results.items[0];
    if(d && url.searchParams.has('attentionVersion') && url.searchParams.get('attentionVersion')===String(d.version)
      && (!url.searchParams.has('attentionResult') || url.searchParams.get('attentionResult')===r?.id)
      && (!url.searchParams.has('attentionResultVersion') || url.searchParams.get('attentionResultVersion')===String(r?.version))) {
      for(const name of ['attentionVersion','attentionResult','attentionResultVersion'])url.searchParams.delete(name);
      history.replaceState(history.state,'',url);
    }
  }
  private listRows(records: InvestigationRecord[]) {
    const counts = new Map<string, number>();
    const keys = records.map(investigationTimeKey);
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    return records.map((row, index) => this.listRow(row, (counts.get(keys[index]) ?? 0) > 1));
  }
  private matchesLocalFilters(row: InvestigationRecord): boolean {
    if (this.execFilter) {
      const hasGap = Boolean(row.latestOutcome?.gaps?.some(q => q.trim()));
      const state = row.derivedRunState;
      if (this.execFilter === 'running' && !(row.activeRequestId || state === 'running' || state === 'queued')) return false;
      if (this.execFilter === 'needs_input' && !(hasGap || state === 'partial' || state === 'unknown')) return false;
      if (this.execFilter === 'completed' && state !== 'completed') return false;
      if (this.execFilter === 'failed' && !['failed', 'timed_out', 'cancelled'].includes(state ?? '')) return false;
      if (this.execFilter === 'unknown' && !(state === 'unknown' || (!state && !row.activeRequestId))) return false;
    }
    if (this.recoveryFilter && row.problemStatus !== this.recoveryFilter) return false;
    return true;
  }
  private resourcesMatchConfirmed(
    actual: readonly { type: string; id: number; role: string }[],
    confirmed: readonly { type: string; id: number; role: string }[],
  ): boolean {
    if (actual.length !== confirmed.length) return false;
    const key = (r: { type: string; id: number; role: string }) => `${r.type}:${r.id}:${r.role}`;
    const expected = new Set(confirmed.map(key));
    return expected.size === actual.length && actual.every(ref => expected.has(key(ref)));
  }
  private syncLocalFilterUrl() {
    const url = new URL(location.href);
    if (this.execFilter) url.searchParams.set('exec', this.execFilter); else url.searchParams.delete('exec');
    if (this.recoveryFilter) url.searchParams.set('recovery', this.recoveryFilter); else url.searchParams.delete('recovery');
    if (url.href !== location.href) history.replaceState(history.state, '', url);
  }
  private listRow(row: InvestigationRecord, timeClash: boolean) {
    const events = extractInvestigationSourceEvents(row, { permissions: this.permissions });
    const resources = row.resources ?? [];
    const primary = resources.find(ref => ref.role === 'primary') ?? resources[0];
    const primaryName = primary ? friendlyResourceName(primary, this.resourceNames) : '';
    const gap = row.latestOutcome?.gaps?.find(question => question.trim());
    const outcomeSummary = row.latestOutcome?.summary?.trim() || '';
    const state = investigationListState(row, Boolean(gap));
    const precision = timeClash ? 'milliseconds' : undefined;
    const eventHeading = events.length
      ? (() => {
          const allLegacy = events.every(ev => ev.source === 'legacy');
          const allHertzBeat = events.every(ev => ev.source === 'hertzbeat');
          const prefix = allLegacy ? '事件 ' : allHertzBeat ? '告警 ' : '';
          const body = events.slice(0, 2).map(ev => (prefix ? `#${ev.id}` : ev.label)).join('、');
          return `${prefix}${body}${events.length > 2 ? ` 等 ${events.length} 项` : ''}`;
        })()
      : '';
    return {
      subject: html`<div class="investigation-list-cell">
        <strong>${eventHeading || (primaryName || row.title)}</strong>
        ${events.length && primary ? html`<small title=${`${primary.type}:${primary.id}`}>${primaryName}${resources.length > 1 ? ` 等 ${resources.length} 项资源` : ''}</small>`
          : resources.length > 1 ? html`<small>共 ${resources.length} 项资源</small>` : nothing}
        ${events.length || primary ? html`<small>${row.title}</small>` : nothing}
      </div>`,
      state: html`<div class="investigation-list-cell"><app-badge variant=${state.variant}>${state.label}</app-badge>
        <small>${lifecycleLabels[row.lifecycle] ?? '记录状态未知'}</small></div>`,
      time: html`<div class="investigation-list-cell">
        <span>创建 ${displayTime(row.createdAt, precision)}</span>
        <small>更新 ${displayTime(row.updatedAt, precision)}</small>
        ${timeClash ? html`<small class="investigation-record-id" title=${row.id}>记录 #${row.id.slice(0, 8)}</small>` : nothing}
      </div>`,
      gap: html`<div class="investigation-list-cell">
        ${row.activeRequestId
          ? html`<span>${gap ? recordExcerpt(gap, 100) : '本次待保存结果'}</span>${gap ? html`<small>来自上次已保存结果</small>` : nothing}`
          : outcomeSummary
            ? html`<span>${recordExcerpt(outcomeSummary, 96)}</span>${gap ? html`<small>缺口：${recordExcerpt(gap, 72)}</small>` : html`<small>无未决缺口</small>`}`
            : html`<span>${gap ? recordExcerpt(gap, 100) : row.latestOutcome ? '未记录具体缺口' : '暂无已保存结果'}</span>`}
      </div>`,
      open: html`<button class="btn-ghost btn-sm" data-investigation=${row.id} data-workbench-key=${row.id}
        aria-label=${timeClash ? `查看调查 ${row.id}` : nothing}
        @click=${() => void this.openInvestigation(row.id)}>查看调查</button>`,
    };
  }
  private async closeInvestigationDirect() {
    const detail = this.controller.detail;
    if (!detail || detail.activeRequestId || ['closed', 'archived'].includes(detail.lifecycle) || this.closeBusy) return;
    this.closeBusy = true;
    this.closeError = '';
    try {
      await investigationApi(`/${encodeURIComponent(detail.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ expectedVersion: detail.version, lifecycle: 'closed' }),
      });
      this.closeDialogOpen = false;
      this.closeError = '';
      showToast('调查已关闭。', 'success');
      await Promise.all([this.controller.refreshFacts(), this.controller.loadList()]);
    } catch (error) {
      if (error instanceof InvestigationApiError && error.code === 'INVESTIGATION_OPERATION_FORBIDDEN') {
        this.controller.operationForbidden = true;
      }
      this.closeError = investigationErrorText(error);
    } finally {
      this.closeBusy = false;
    }
  }
  private openGuidedRecoveryClose(prefill?: RetestRecoveryPrefill) {
    this.closeDialogOpen = false;
    this.closeError = '';
    this.feedbackPrefill = {
      token: ++this.prefillSeq,
      kind: 'close',
      problemStatus: 'resolved',
      ...(prefill ? {
        evidenceId: prefill.evidenceId,
        from: prefill.from,
        to: prefill.to,
        disposalOperationId: prefill.disposalOperationId ?? null,
      } : {}),
    };
    this.detailTab = 'notes';
    if (prefill?.evidenceId && !this.controller.evidence.some(ev => ev.id === prefill.evidenceId)) {
      void this.controller.refreshFacts();
    }
  }
  render() {
    const c = this.controller;
    const evidencePending = !c.snapshot || c.snapshot.evidenceIds.some(id => !c.evidence.some(evidence => evidence.id === id));
    const evidenceState = evidencePending ? c.error ? 'unavailable' : 'pending' : 'ready';
    const reminder=new URL(location.href).searchParams;
    const reminderStale=!!c.detail && (reminder.has('attentionVersion') && reminder.get('attentionVersion')!==String(c.detail.version)
      || reminder.has('attentionResult') && reminder.get('attentionResult')!==c.results.items[0]?.id
      || reminder.has('attentionResultVersion') && reminder.get('attentionResultVersion')!==String(c.results.items[0]?.version));
    if(reminderStale)c.operationForbidden=true;
    let entry; let entryError = '';
    try { entry = readInvestigationEntry(location.search); } catch (e) { entryError = (e as Error).message; }
    const entryOnlyMode = Boolean((entry || entryError) && !c.detail && !c.detailLoading);
    const localFiltered = Boolean(this.execFilter || this.recoveryFilter);
    const filtered = !!(this.query.trim() || this.lifecycle || this.profile || this.resources.length || this.resource.trim() || localFiltered);
    const advancedCount = Number(!!this.profile) + this.resources.length + Number(!!this.resource.trim());
    const visibleListItems = localFiltered ? c.list.items.filter(item => this.matchesLocalFilters(item)) : c.list.items;
    const firstUse = !entryOnlyMode && c.listLoaded && !c.loading && !c.listError && !c.error && !c.list.items.length && !filtered && !c.detail && !c.detailLoading;
    const listFilters = html`<form class="workspace-filters" aria-label="调查筛选" @submit=${(e: Event) => { e.preventDefault(); void this.filter(); }}>
      <div class="workspace-filter-common">
        <label class="workspace-search"><span>调查名称或问题</span><input aria-label="搜索调查" placeholder="按调查名称或问题搜索" .value=${this.query} @input=${(e: Event) => this.query = (e.target as HTMLInputElement).value}></label>
        <label class="workspace-status"><span>记录状态</span><select aria-label="调查状态" .value=${this.lifecycle} @change=${(e: Event) => { this.lifecycle = (e.target as HTMLSelectElement).value; void this.filter(); }}><option value="">全部状态</option><option value="open">开放</option><option value="waiting">等待处理</option><option value="closed">已关闭</option><option value="archived">归档</option></select></label>
        <label class="workspace-status"><span>执行态</span><select aria-label="执行态筛选" .value=${this.execFilter} @change=${(e: Event) => { this.execFilter = (e.target as HTMLSelectElement).value; this.syncLocalFilterUrl(); }}><option value="">全部执行态</option><option value="running">调查中</option><option value="needs_input">待补证 / 异常</option><option value="completed">已完成</option><option value="failed">失败 / 已取消</option><option value="unknown">未知 / 未执行</option></select></label>
        <label class="workspace-status"><span>恢复态</span><select aria-label="恢复态筛选" .value=${this.recoveryFilter} @change=${(e: Event) => { this.recoveryFilter = (e.target as HTMLSelectElement).value; this.syncLocalFilterUrl(); }}><option value="">全部恢复态</option><option value="unconfirmed">未确认</option><option value="in_progress">处理中</option><option value="resolved">已恢复</option></select></label>
        <button class="btn" type="submit" ?disabled=${c.loading}>筛选</button>
        <button class="btn btn-refresh" type="button" ?disabled=${c.loading} @click=${() => void this.filter(false)}>刷新</button>
        <button class="btn-ghost workspace-advanced-toggle" type="button" aria-expanded=${this.resourceFilterOpen} aria-controls="workspace-advanced-filters" @click=${() => this.resourceFilterOpen = !this.resourceFilterOpen}>${icons['chevron-right']}高级筛选${advancedCount ? ` · ${advancedCount}` : ''}</button>
        ${filtered ? html`<button class="btn-ghost" type="button" @click=${() => { this.query = ''; this.lifecycle = ''; this.execFilter = ''; this.recoveryFilter = ''; this.profile = ''; this.resources = []; this.resource = ''; void this.filter(); }}>清除筛选</button>` : nothing}
        <p class="workspace-list-count" aria-live="polite">${c.loading ? '正在加载调查…' : c.listError ? '调查列表读取失败' : !c.listLoaded ? '等待读取调查' : localFiltered ? `当前页筛选出 ${visibleListItems.length} / ${c.list.items.length} 项${c.list.nextCursor ? '（可加载更多继续筛选）' : ''}` : c.multiResourceFilter ? `已加载 ${c.list.items.length} 项匹配调查${c.list.nextCursor ? '，可继续加载' : ''}（多资源去重）` : `${c.list.authorizedCounts.total} 项可访问调查`}</p>
      </div>
      <div id="workspace-advanced-filters" class="workspace-filter-advanced" ?hidden=${!this.resourceFilterOpen}>
        <app-form-field class="workspace-profile" label="调查对象"><select aria-label="调查类型" .value=${this.profile} @change=${(e: Event) => { this.profile = (e.target as HTMLSelectElement).value; void this.filter(); }}><option value="">全部对象</option><option value="ops">纳管资源</option><option value="system">Slide 平台</option></select></app-form-field>
        <h3>按资源名称 / 类型筛选${this.resources.length ? ` · 已选 ${this.resources.length} 项（匹配任一）` : ''}</h3>
        ${this.resourceFilterOpen ? html`<investigation-resource-picker .value=${this.resources} @resource-selection-change=${(e: CustomEvent<{ value: string[] }>) => { this.resources = e.detail.value; void this.filter(); }}></investigation-resource-picker>` : nothing}
        <app-form-field label="高级资源筛选" hint="instance:ID / server:ID / network_device:ID，逗号分隔；与所选资源合并。"><input aria-label="资源筛选" .value=${this.resource} @input=${(e: Event) => this.resource = (e.target as HTMLInputElement).value}></app-form-field>
      </div>
    </form>`;
    return html`<style>${sharedBtnStyles.cssText}${workspaceShellStyles}
      investigations-page [hidden] { display:none !important; }
      investigations-page .investigation-decision { --border:color-mix(in srgb,var(--accent) 20%,var(--border)); }
      investigations-page .investigation-decision .investigation-detail-title { margin:0; font-size:18px; font-weight:700; line-height:1.35; letter-spacing:-0.015em; color:var(--text-strong); overflow-wrap:anywhere; }
      investigations-page .inv-hero-top { padding:16px 20px; display:flex; align-items:flex-start; justify-content:space-between; gap:var(--space-md); flex-wrap:wrap; border-bottom:1px solid var(--border); }
      investigations-page .inv-hero-identity { display:flex; align-items:flex-start; gap:12px; min-width:0; flex:1 1 auto; }
      investigations-page .inv-back-btn { width:32px; height:32px; border-radius:8px; border:1px solid var(--border); background:var(--bg); color:var(--muted-strong); display:inline-flex; align-items:center; justify-content:center; text-decoration:none; flex-shrink:0; margin-top:2px; }
      investigations-page .inv-back-btn:hover { background:var(--bg-hover); color:var(--text-strong); }
      investigations-page .inv-title-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
      investigations-page .inv-state-chip { display:inline-flex; align-items:center; gap:4px; }
      investigations-page .inv-state-label { font-size:11.5px; color:var(--muted); font-weight:500; white-space:nowrap; }
      investigations-page .inv-meta { margin-top:5px; display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:var(--text-sm); color:var(--muted); }
      investigations-page .inv-meta a { color:var(--accent-text); text-decoration:none; font-weight:500; }
      investigations-page .inv-meta a:hover { text-decoration:underline; }
      investigations-page .inv-hero-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
      investigations-page .inv-version-picker { display:inline-flex; align-items:center; gap:6px; font-size:12px; color:var(--muted); background:#f8fafc; border:1px solid var(--border); border-radius:var(--radius-sm); padding:3px 4px 3px 10px; }
      investigations-page .inv-version-picker select { width:auto; max-width:220px; background:var(--input-bg); color:var(--text-strong); font-size:12px; font-weight:500; padding:3px 8px; border:1px solid var(--border-strong); border-radius:4px; }
      investigations-page .inv-banner { padding:8px 20px; display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; font-size:12.5px; border-bottom:1px solid var(--border); }
      investigations-page .inv-banner--warn { background:var(--warn-subtle); color:#92400e; border-bottom-color:#fde68a; }
      investigations-page .inv-banner--info { background:var(--info-subtle); color:#1e40af; border-bottom-color:#bfdbfe; justify-content:flex-start; }
      investigations-page .inv-banner-link { border:0; background:transparent; padding:0; color:var(--accent-text); font-size:12.5px; font-weight:600; cursor:pointer; text-decoration:none; }
      investigations-page .inv-banner-link:hover { text-decoration:underline; }
      investigations-page .inv-pulse-dot { width:8px; height:8px; border-radius:50%; background:var(--info); flex-shrink:0; }
      investigations-page .inv-conclusion { padding:18px 20px; display:grid; grid-template-columns:minmax(0,1.75fr) minmax(260px,1fr); gap:20px; align-items:start; }
      investigations-page .inv-conclusion-main { min-width:0; }
      investigations-page .inv-conclusion-head { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:6px; }
      investigations-page .inv-section-label { font-size:12px; font-weight:600; color:var(--muted); letter-spacing:0.02em; }
      investigations-page .investigation-result-summary { margin:0; font-size:14px; line-height:1.7; color:var(--text-strong); max-width:74ch; white-space:pre-wrap; overflow-wrap:anywhere; }
      investigations-page .inv-alert-text { margin:4px 0 8px; color:var(--danger); font-size:13.5px; }
      investigations-page .inv-chips { display:flex; gap:8px; flex-wrap:wrap; margin-top:12px; }
      investigations-page .inv-stat-chip { display:inline-flex; align-items:center; gap:6px; padding:4px 10px; border-radius:6px; border:1px solid var(--border); background:var(--bg-muted); color:var(--text); font-size:12px; font-weight:500; cursor:pointer; }
      investigations-page .inv-stat-chip:hover { background:var(--bg-hover); }
      investigations-page .inv-stat-chip--warn { background:var(--warn-subtle); border-color:#fde68a; color:var(--warn); }
      investigations-page .inv-stat-chip--warn:hover { background:#fef3c7; }
      investigations-page .inv-stat-chip--muted { background:#f8fafc; color:var(--muted); cursor:default; }
      investigations-page .inv-stat-chip--muted:hover { background:#f8fafc; }
      investigations-page .inv-dot { width:6px; height:6px; border-radius:50%; flex-shrink:0; }
      investigations-page .inv-dot--accent { background:var(--accent); }
      investigations-page .inv-dot--warn { background:#d97706; }
      investigations-page .inv-next-box { padding:14px 16px; border-radius:8px; background:#f3f7fc; border:1px solid #d4e3f3; display:flex; flex-direction:column; gap:10px; }
      investigations-page .inv-next-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
      investigations-page .inv-next-label { font-size:11.5px; font-weight:600; color:var(--accent-text); }
      investigations-page .inv-next-tag { font-size:11px; font-weight:500; padding:1px 7px; border-radius:4px; background:var(--card); color:var(--muted-strong); border:1px solid var(--border); }
      investigations-page .inv-next-tag.warn { color:var(--warn); border-color:#fde68a; }
      investigations-page .inv-next-text { font-size:13.5px; font-weight:600; color:var(--text-strong); line-height:1.45; }
      investigations-page .inv-next-btn { background:var(--card); border-color:#bfdbfe; color:#1e40af; }
      investigations-page .inv-next-btn:hover { background:var(--info-subtle); }
      investigations-page .inv-progress { padding-top:10px; border-top:1px solid #d4e3f3; display:flex; align-items:center; justify-content:space-between; gap:4px; flex-wrap:wrap; font-size:11px; color:var(--muted); }
      investigations-page .inv-progress .done { color:var(--ok); font-weight:600; }
      investigations-page .inv-progress .current { color:var(--accent-text); font-weight:600; }
      investigations-page .inv-progress .sep { color:var(--border-strong); }
      investigations-page .inv-tabs-bar { display:flex; align-items:center; justify-content:space-between; gap:12px; border-bottom:1px solid var(--border); padding:0 16px; background:#fafbfd; flex-wrap:wrap; }
      investigations-page .inv-tabs { display:flex; align-items:center; gap:2px; overflow-x:auto; }
      investigations-page .inv-tabs-hint { font-size:12px; color:var(--muted); padding:6px 4px; }
      investigations-page .inv-tab { position:relative; border:0; background:transparent; color:var(--muted); font-size:13.5px; font-weight:500; padding:12px 15px; cursor:pointer; white-space:nowrap; display:inline-flex; align-items:center; gap:6px; }
      investigations-page .inv-tab:hover { color:var(--text-strong); }
      investigations-page .inv-tab.active { color:var(--accent-text); font-weight:600; }
      investigations-page .inv-tab.active::after { content:""; position:absolute; left:10px; right:10px; bottom:0; height:2px; background:var(--accent); border-radius:2px 2px 0 0; }
      investigations-page .inv-tab-count { font-size:11px; padding:1px 6px; border-radius:999px; background:var(--bg-muted); color:var(--muted-strong); font-weight:600; }
      investigations-page .inv-tab.active .inv-tab-count { background:var(--accent-subtle); color:var(--accent-text); }
      investigations-page .inv-tab-count.warn { background:var(--warn-subtle); color:var(--warn); }
      investigations-page .inv-tab-panel { padding:18px 20px; }
      investigations-page .inv-split-grid { display:grid; grid-template-columns:minmax(0,7fr) minmax(320px,5fr); gap:20px; align-items:start; }
      investigations-page .inv-analysis-col { display:grid; gap:18px; min-width:0; }
      investigations-page .inv-evidence-col { min-width:0; }
      investigations-page .inv-two-col { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:18px; align-items:start; }
      investigations-page .inv-tab-stack { display:grid; gap:var(--space-md); min-width:0; }
      investigations-page .inv-gaps-box { border:1px solid #fde68a; border-radius:8px; background:var(--warn-subtle); padding:14px 16px; }
      investigations-page .inv-gaps-head { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; margin-bottom:10px; }
      investigations-page .inv-gaps-head h3 { margin:0; font-size:13.5px; font-weight:600; color:#92400e; }
      investigations-page .inv-gaps-head span { font-size:11.5px; color:var(--warn); }
      investigations-page .inv-gaps-list { margin:0; padding:0; list-style:none; display:grid; gap:8px; }
      investigations-page .inv-gaps-list li { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; padding:8px 12px; border-radius:6px; background:rgba(255,255,255,0.85); border:1px solid rgba(253,230,138,0.85); font-size:13px; color:#78350f; line-height:1.5; }
      investigations-page .inv-gap-action { flex-shrink:0; border:0; background:transparent; padding:0; color:var(--accent-text); font-size:12px; font-weight:600; cursor:pointer; white-space:nowrap; }
      investigations-page .inv-gap-action:hover { text-decoration:underline; }
      investigations-page .inv-block-head { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; margin-bottom:10px; }
      investigations-page .inv-block-head h3 { margin:0; font-size:14px; font-weight:600; color:var(--text-strong); }
      investigations-page .inv-facts-cards { margin:0; padding:0; list-style:none; display:grid; gap:8px; }
      investigations-page .inv-facts-cards li { display:flex; align-items:flex-start; gap:10px; padding:10px 14px; border:1px solid var(--border); border-radius:8px; background:var(--card); }
      investigations-page .inv-fact-idx { width:20px; height:20px; border-radius:50%; background:var(--info-subtle); color:var(--accent-text); font-size:11px; font-weight:700; display:inline-flex; align-items:center; justify-content:center; flex-shrink:0; margin-top:2px; }
      investigations-page .inv-fact-body { min-width:0; flex:1 1 auto; }
      investigations-page .inv-fact-body p { margin:0; font-size:13.5px; color:var(--text-strong); line-height:1.6; }
      investigations-page .inv-cite-row { margin-top:6px; display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
      investigations-page .inv-cite-pill { display:inline-flex; align-items:center; padding:1px 8px; border-radius:5px; font-size:11.5px; font-weight:600; color:var(--accent-text); background:var(--accent-subtle); border:1px solid color-mix(in srgb,var(--accent) 22%,transparent); cursor:pointer; transition:all 120ms ease; }
      investigations-page .inv-cite-pill:hover, investigations-page .inv-cite-pill.active { background:var(--accent); color:#fff; border-color:var(--accent); }
      investigations-page .inv-cite-pill--support { color:var(--ok-text, var(--ok)); background:var(--ok-subtle); border-color:color-mix(in srgb,var(--ok) 28%,transparent); }
      investigations-page .inv-cite-pill--support:hover, investigations-page .inv-cite-pill--support.active { background:var(--ok); color:#fff; border-color:var(--ok); }
      investigations-page .inv-cite-pill--refute { color:var(--danger); background:var(--danger-subtle); border-color:color-mix(in srgb,var(--danger) 30%,transparent); }
      investigations-page .inv-cite-pill--refute:hover, investigations-page .inv-cite-pill--refute.active { background:var(--danger); color:#fff; border-color:var(--danger); }
      investigations-page .inv-cite-missing { font-size:11.5px; color:var(--muted); }
      investigations-page .inv-subgrid { display:grid; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); gap:14px; }
      investigations-page .inv-subpanel { border:1px solid var(--border); border-radius:8px; background:#fafbfd; padding:12px 14px; }
      investigations-page .inv-subpanel h3 { margin:0 0 10px; font-size:13px; font-weight:600; color:var(--text-strong); }
      investigations-page .inv-subitems { display:grid; gap:8px; }
      investigations-page .inv-subitem { padding:8px 10px; border-radius:6px; background:var(--card); border:1px solid var(--border); }
      investigations-page .inv-subitem-top { display:flex; align-items:center; justify-content:space-between; gap:6px; flex-wrap:wrap; margin-bottom:4px; }
      investigations-page .inv-subitem p { margin:0; font-size:12.5px; color:var(--text); line-height:1.55; }
      investigations-page .inv-rec-list { margin:0; padding:0; list-style:none; display:grid; gap:8px; }
      investigations-page .inv-rec-list li { display:flex; align-items:flex-start; gap:8px; padding:8px 10px; border-radius:6px; background:var(--card); border:1px solid var(--border); font-size:12.5px; color:var(--text); line-height:1.5; }
      investigations-page .inv-prio { flex-shrink:0; font-size:11px; font-weight:600; padding:1px 6px; border-radius:4px; }
      investigations-page .inv-prio.prio-high { background:var(--danger-subtle); color:var(--danger); }
      investigations-page .inv-prio.prio-mid { background:var(--warn-subtle); color:var(--warn); }
      investigations-page .inv-prio.prio-low { background:var(--bg-muted); color:var(--muted-strong); }
      investigations-page .inv-context-fold { border:1px solid var(--border); border-radius:8px; background:#fafbfd; padding:0 14px; }
      investigations-page .inv-context-fold > summary { padding:10px 0; font-size:13px; font-weight:500; color:var(--muted-strong); }
      investigations-page .inv-fold-body { padding:0 0 12px; border-top:1px solid var(--border); padding-top:10px; font-size:12.5px; color:var(--text); }
      investigations-page .inv-continue-box { display:grid; gap:12px; justify-items:stretch; }
      investigations-page .inv-continue-box app-form-field { width:100%; }
      investigations-page .inv-continue-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
      investigations-page .inv-mode-switch { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:12px; padding-bottom:10px; border-bottom:1px solid var(--border); }
      investigations-page .inv-mode-switch button.active { background:var(--accent-subtle); color:var(--accent-text); border-color:color-mix(in srgb,var(--accent) 30%,var(--border)); font-weight:600; }
      investigations-page .workspace-entry-header { display:flex; align-items:center; justify-content:space-between; gap:var(--space-md); flex-wrap:wrap; margin-bottom:var(--space-md); }
      investigations-page .workspace-entry-header h2 { margin:0; font-size:var(--text-xl); }
      investigations-page .inv-tech-dl { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:10px 14px; margin:0; padding:12px 14px; border-radius:8px; background:#f8fafc; border:1px solid var(--border); }
      investigations-page .inv-tech-dl dd { font-family:var(--font-mono,monospace); font-size:12px; color:var(--text-strong); margin:2px 0 0; }
      investigations-page .sr-only { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; }
      investigations-page .workspace-context { min-width:0; display:none; }
      @media(max-width:1100px) {
        investigations-page .inv-split-grid, investigations-page .inv-two-col { grid-template-columns:minmax(0,1fr); }
        investigations-page .inv-tabs-hint { display:none; }
      }
      @media(max-width:960px) { investigations-page .inv-conclusion { grid-template-columns:minmax(0,1fr); } }
      investigations-page .workspace.workspace-detail { grid-template-columns:minmax(0,1fr); }
      investigations-page .investigation-next-actions { display:flex; align-items:center; flex-wrap:wrap; gap:var(--space-sm); }
      investigations-page .investigation-source > summary { padding:var(--space-sm) 0; }
      investigations-page { display:block; min-width:0; }
      investigations-page .workspace { display:grid; grid-template-columns:minmax(180px, 240px) minmax(0, 1fr) minmax(240px, 320px); gap:var(--space-md); align-items:start; }
      investigations-page .workspace.workspace-list { display:block; }
      investigations-page .workspace-list .workspace-main, investigations-page .workspace-list .workspace-context { display:none; }
      investigations-page .workspace-detail > aside[aria-label="调查导航"] { display:none; }
      investigations-page .workspace > * { min-width:0; }
      investigations-page .workspace-main { display:grid; gap:var(--space-md); }
      investigations-page .workspace-header, investigations-page .workspace-actions { display:flex; align-items:center; justify-content:space-between; gap:var(--space-sm); flex-wrap:wrap; margin-bottom:var(--space-md); }
      investigations-page h1 { margin:0; font-size:calc(var(--text-lg) * 1.5); font-weight:600; line-height:1.35; color:var(--text-strong); }
      investigations-page h2 { font-size:calc(var(--text-lg) * 1.5); font-weight:600; line-height:1.4; margin:var(--space-sm) 0 var(--space-md); color:var(--text-strong); }
      investigations-page h3 { font-size:var(--text-md); font-weight:600; color:var(--text-strong); margin:0 0 var(--space-sm); }
      investigations-page .workspace-header { margin-bottom:var(--space-lg); }
      investigations-page .workspace-header p { color:var(--muted); font-size:14px; margin:var(--space-xs) 0 0; }
      investigations-page .workspace-filters { padding:var(--space-md); border-bottom:1px solid var(--border); }
      investigations-page .workspace-filter-common { display:flex; align-items:end; flex-wrap:wrap; gap:var(--space-sm); }
      investigations-page .workspace-filter-common label { display:grid; gap:var(--space-xs); color:var(--muted-strong); font-size:var(--text-sm); }
      investigations-page .workspace-search { flex:1 1 180px; max-width:380px; min-width:0; }
      investigations-page .workspace-status { flex:0 1 140px; min-width:0; }
      investigations-page .workspace-filter-common input, investigations-page .workspace-filter-common select { min-height:36px; }
      investigations-page .workspace-filter-common .btn, investigations-page .workspace-filter-common .btn-ghost { min-height:36px; font-size:var(--text-sm); }
      investigations-page .workspace-advanced-toggle { gap:var(--space-xs); }
      investigations-page .workspace-advanced-toggle svg { width:14px; height:14px; transition:transform .15s; }
      investigations-page .workspace-advanced-toggle[aria-expanded=true] svg { transform:rotate(90deg); }
      investigations-page .workspace-filter-advanced { padding:var(--space-lg); margin-top:var(--space-md); border:1px solid var(--border); border-radius:var(--radius-md); background:var(--panel); }
      investigations-page .workspace-filter-advanced app-form-field { max-width:720px; margin-bottom:var(--space-md); }
      investigations-page .workspace-filter-advanced app-form-field:last-child { margin-bottom:0; }
      investigations-page .workspace-filter-advanced .workspace-profile { max-width:220px; }
      investigations-page .workspace-filter-advanced investigation-resource-picker { max-width:720px; margin:var(--space-md) 0; }
      investigations-page .workspace-filter-advanced h3 { font-size:var(--text-sm); }
      investigations-page .investigation-list-panel.is-first-use { margin-bottom:var(--space-md); }
      investigations-page .investigation-list-panel.is-first-use .workspace-filters { border-bottom:0; }
      investigations-page .investigation-list-panel { min-width:0; }
      investigations-page .investigation-list-panel::part(footer) { display:none; }
      investigations-page .investigation-list-table { overflow:auto; }
      investigations-page .investigation-list-table table { min-width:700px; table-layout:fixed; }
      investigations-page .investigation-list-table th { background:var(--bg-muted); border-bottom-width:1px; }
      investigations-page .investigation-list-table td { vertical-align:top; overflow-wrap:anywhere; }
      investigations-page .investigation-list-table tr:last-child td { border-bottom:0; }
      investigations-page .investigation-list-cell { display:grid; justify-items:start; gap:var(--space-xs); }
      investigations-page .investigation-list-cell small { color:var(--muted); font-size:var(--text-xs); }
      investigations-page .investigation-record-id { overflow-wrap:anywhere; }
      investigations-page .investigation-list-cell strong { color:var(--text-strong); }
      investigations-page .investigation-list-footer { padding:var(--space-sm) var(--space-md); border-top:1px solid var(--border); }
      investigations-page app-card::part(header) { font-size:var(--text-lg); font-weight:600; }
      investigations-page .workspace-start { display:grid; grid-template-columns:minmax(0,1fr) 276px; gap:var(--space-lg); align-items:start; }
      investigations-page .workspace-start app-card::part(footer), investigations-page .start-intro::part(header) { display:none; }
      investigations-page .start-panel { padding:calc(var(--space-xl) + var(--space-md)) calc(var(--space-xl) + var(--space-sm)); max-width:720px; }
      investigations-page .start-signature { display:flex; gap:var(--space-sm); align-items:center; color:var(--muted); font-size:12px; }
      investigations-page .start-signature svg { width:18px; height:18px; color:var(--accent); }
      investigations-page .start-panel > p { max-width:510px; font-size:14px; line-height:1.7; color:var(--muted); margin-bottom:var(--space-lg); }
      investigations-page .start-steps { display:grid; gap:var(--space-xl); list-style:none; padding:0; margin:var(--space-lg) 0; }
      investigations-page .start-steps li { display:flex; gap:var(--space-md); align-items:start; }
      investigations-page .step-number { display:grid; place-items:center; width:26px; height:26px; flex-shrink:0; color:var(--accent-text); background:var(--accent-subtle); border-radius:var(--radius-sm); font-size:12px; }
      investigations-page .start-steps p, investigations-page .start-note p { color:var(--muted); font-size:12px; line-height:1.7; margin:0; }
      investigations-page .start-steps p { margin:var(--space-md) 0 var(--space-lg); }
      investigations-page .start-note + .start-note { border-top:1px solid var(--border); margin-top:var(--space-md); padding-top:var(--space-md); }
      investigations-page .workspace-list-count { font-size:12px; color:var(--muted); margin:0; }
      @media(max-width:850px) { investigations-page .workspace-start { grid-template-columns:minmax(0,1fr); } }
      @media(max-width:600px) { investigations-page .start-panel { padding:var(--space-xl) 0; } investigations-page .workspace-search { flex-basis:100%; max-width:none; } investigations-page .workspace-status { flex:1 1 130px; } }
      investigations-page input, investigations-page select, investigations-page textarea { box-sizing:border-box; width:100%; min-width:0; background:var(--input-bg); color:var(--text); font:inherit; font-size:var(--text-md); padding:var(--space-sm); border:1px solid var(--border-strong); border-radius:var(--radius-sm); }
      investigations-page input:focus-visible, investigations-page select:focus-visible, investigations-page textarea:focus-visible { outline:2px solid var(--ring); outline-offset:2px; }
      investigations-page .investigation-list { display:grid; gap:var(--space-sm); }
      investigations-page .investigation-list button { display:block; white-space:normal; text-align:left; width:100%; overflow-wrap:anywhere; }
      investigations-page .investigation-list [aria-current=true] { border-color:var(--accent); }
      investigations-page .investigation-states { display:flex; flex-wrap:wrap; gap:var(--space-md); }
      investigations-page dt, investigations-page .muted { color:var(--muted); font-size:var(--text-sm); }
      investigations-page dd { margin:var(--space-xs) 0; }
      investigations-page p, investigations-page .investigation-messages { overflow-wrap:anywhere; }
      investigations-page .investigation-messages { min-width:0; }
      investigations-page .investigation-result-summary { white-space:pre-wrap; line-height:1.7; }
      investigations-page details summary { cursor:pointer; color:var(--accent); padding:var(--space-sm) 0; }
      investigations-page details dd { overflow-wrap:anywhere; }
      investigations-page .investigation-messages .chat-group { max-width:100%; }
      investigations-page .investigation-messages pre { max-width:100%; overflow:auto; }
      investigations-page .workspace-error { margin:var(--space-md) 0; color:var(--danger); }
      @media(max-width:1439px) { investigations-page .workspace { grid-template-columns:minmax(160px, 220px) minmax(0, 1fr); } }
      @media(max-width:767px) { investigations-page .workspace { grid-template-columns:minmax(0,1fr); } investigations-page .investigation-list { max-height:220px; overflow:auto; } }
    </style>
    ${!this.canView ? html`<app-empty-state title="无访问权限" description="需要对话读取权限。"></app-empty-state>` : entryOnlyMode ? html`
      <div class="workspace-entry-only">
        <div class="workspace-entry-header">
          <div>
            <h2>确认调查范围与授权事实</h2>
            <p class="muted" style="margin:4px 0 0;">核对来源窗口的只读事实后，可直接保存并开始分析，或仅保存为调查草案。</p>
          </div>
          <a class="btn-ghost btn-sm" href="/workbench?workspaceTab=investigations" @click=${(e: MouseEvent) => navigateWorkbenchLink(e, '/workbench?workspaceTab=investigations')}>查看历史调查列表</a>
        </div>
        ${entryError ? html`<p role="alert">${entryError}</p>` : entry ? html`<investigation-entry
          .context=${entry}
          .resourceNames=${this.resourceNames}
          @investigation-entry-denied=${() => { this.controller.clearSensitive(); this.refreshControllerView(); }}
          @investigation-draft-created=${async (e: CustomEvent<{ id: string; startAnalysis?: boolean; context?: import('../controllers/investigation-entry.ts').InvestigationEntryContext }>) => {
            const { id, startAnalysis, context: confirmedContext } = e.detail;
            this.pendingSavedDraft = null;
            this.entryStartBlockedNotice = '';
            await this.openInvestigation(id, false);
            const loaded = this.controller.detail;
            if (!loaded || loaded.id !== id) {
              this.pendingSavedDraft = { id, startAnalysis: Boolean(startAnalysis) };
              return;
            }
            void this.filter(false);
            if (!startAnalysis) return;
            const exactFreshDraft = loaded.version === 1
              && loaded.lifecycle === 'open'
              && !loaded.activeRequestId
              && !loaded.derivedRunState
              && this.controller.results.items.length === 0
              && !this.controller.operationForbidden
              && (!confirmedContext || (
                this.resourcesMatchConfirmed(loaded.resources ?? [], confirmedContext.resourceRefs)
                && (!loaded.context?.from || loaded.context.from === confirmedContext.from)
                && (!loaded.context?.to || loaded.context.to === confirmedContext.to)
              ));
            if (exactFreshDraft) {
              void this.controller.continue(loaded.goal);
            } else if (!loaded.activeRequestId && !this.controller.operationForbidden) {
              this.entryStartBlockedNotice = '该来源已关联已有调查且资源范围或状态已发生变化，已为你打开原调查（本次未自动调用模型），请核对后再手动决定是否开始分析。';
            }
          }}></investigation-entry>` : nothing}
      </div>
    ` : this.pendingSavedDraft && !c.detail && !c.detailLoading ? html`
      <div class="workspace-entry-only">
        <div class="workspace-entry-bar">
          <div>
            <h2 style="margin:0;font-size:var(--text-xl);color:var(--text-strong);">调查草案已保存，等待读取详情</h2>
            <p class="muted" style="margin:4px 0 0;">草案编号：<code>${this.pendingSavedDraft.id}</code></p>
          </div>
          <a class="btn-ghost btn-sm" href="/workbench?workspaceTab=investigations" @click=${(e: MouseEvent) => {
            this.pendingSavedDraft = null;
            navigateWorkbenchLink(e, '/workbench?workspaceTab=investigations');
          }}>返回调查列表</a>
        </div>
        <app-card>
          <span slot="header">详情读取暂不可用</span>
          <p role="alert" style="margin:0 0 12px;color:var(--danger);">
            调查草案已保存成功，但读取调查详情失败（${c.error || '服务暂不可用'}），<strong>尚未启动模型分析</strong>。请重试只读读取，核对范围后再手动开始分析。
          </p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn-primary btn-sm" ?disabled=${c.detailLoading} @click=${async () => {
              const savedId = this.pendingSavedDraft?.id;
              if (!savedId) return;
              await this.openInvestigation(savedId, false);
              if (this.controller.detail?.id === savedId) {
                this.pendingSavedDraft = null;
                void this.filter(false);
              }
            }}>重试读取该调查</button>
            <button type="button" class="btn btn-sm" @click=${() => {
              this.pendingSavedDraft = null;
              history.pushState({}, '', '/workbench?workspaceTab=investigations');
              window.dispatchEvent(new PopStateEvent('popstate'));
            }}>查看历史调查列表</button>
          </div>
        </app-card>
      </div>
    ` : html`
      ${!c.detail && !c.detailLoading ? html`<div class="workspace-header"><div><h2>调查</h2></div><button class="btn-primary" @click=${() => this.createOpen = true}>+ 新建调查</button></div>` : nothing}
      ${c.error || c.acceptanceUnknown ? html`<div class="workspace-error" role="alert">${c.error || "提交结果尚未确认，请核对原请求。"}${c.acceptanceUnknown ? html`<button class="btn" ?disabled=${c.busy} @click=${() => void c.retryPending()}>核对原请求</button>` : nothing}<button class="btn" @click=${this.reload}>重试读取</button></div>` : nothing}
      ${reminder.has('attentionSourcePlan')&&reminder.has('attentionExecution')?(() => { const href = `/workbench?workspaceTab=actions&plan=${encodeURIComponent(reminder.get('attentionSourcePlan')!)}&attentionExecution=${encodeURIComponent(reminder.get('attentionExecution')!)}`; return html`<p>续查来源：原行动计划 V${reminder.get('attentionSourcePlanVersion')}。<a href=${href} @click=${(e: MouseEvent) => navigateWorkbenchLink(e, href)}>核对原执行与验证记录</a></p>`; })():nothing}
      ${reminderStale?(() => { const href = `/workbench?investigation=${encodeURIComponent(c.detail!.id)}`; return html`<p role="alert">提醒引用的原版本已变化。请先核对当前记录，再继续处理。<a href=${href} @click=${(e: MouseEvent) => navigateWorkbenchLink(e, href)}>打开当前原调查并重新确认</a></p>`; })():nothing}
      <div class="workspace ${c.detail || c.detailLoading ? 'workspace-detail' : 'workspace-list'}">
        <aside aria-label="调查导航"><app-card class="investigation-list-panel ${firstUse ? 'is-first-use' : ''}" .compact=${true}>
          ${listFilters}
          ${firstUse ? nothing : html`<app-data-table class="investigation-list-table" tabindex="0" role="region" aria-label="调查记录表"
            .striped=${false} .loading=${c.loading} .emptyMessage=${c.listError ? '调查列表暂不可用' : c.listLoaded ? '暂无匹配调查' : '等待读取调查'} .columns=${[
              {key:'subject',label:'事件与资源',width:'25%'}, {key:'time',label:'本地时间',width:'19%'},
              {key:'state',label:'调查阶段',width:'15%'}, {key:'gap',label:'结论与缺口摘要',width:'30%'}, {key:'open',label:'操作',width:'11%'}
            ]} .rows=${c.listError ? [] : this.listRows(visibleListItems)}></app-data-table>`}
          ${c.list.nextCursor && !c.listError ? html`<div class="investigation-list-footer"><button class="btn" ?disabled=${c.loading} @click=${() => void this.loadMore()}>加载更多调查</button></div>` : nothing}
        </app-card></aside>
        <section class="workspace-main" aria-label="执行协作">${renderInvestigationDetail(c, {
          permissions: this.permissions, resourceNames: this.resourceNames, draft: this.draft, onDraft: v => this.draft = v,
          detailTab: this.detailTab, onDetailTab: tab => { this.detailTab = tab; },
          continueMode: this.continueMode, onContinueMode: mode => { this.continueMode = mode; },
          onOpenHandoff: () => { this.handoffOpen = true; },
          onOpenCaseTools: () => { this.caseToolsOpen = true; },
          selectedResultVersion: this.selectedResultVersion,
          onSelectResultVersion: v => {
            this.selectedResultVersion = v;
            const url = new URL(location.href);
            if (v && Number.isSafeInteger(v) && v > 0) url.searchParams.set('resultVersion', String(v));
            else url.searchParams.delete('resultVersion');
            if (url.href !== location.href) history.replaceState(history.state, '', url);
            if (v && !c.results.items.some(item => item.version === v) && c.results.nextBefore) {
              void c.ensureResultVersion(v);
            }
          },
          selectedEvidenceId: this.selectedEvidenceId,
          onSelectEvidence: id => {
            this.detailTab = 'evidence';
            this.selectedEvidenceId = id;
            const ctx = this.querySelector<import('../components/investigation-context.ts').InvestigationContext>('investigation-context');
            ctx?.showEvidence(id);
          },
          selectedGapIndex: this.selectedGapIndex,
          onJumpToGap: index => {
            this.selectedGapIndex = index;
            this.continueMode = 'gap';
            this.detailTab = 'notes';
            void this.updateComplete.then(() => {
              this.querySelector<HTMLElement>('.inv-continue-card')?.scrollIntoView({ behavior: 'auto', block: 'nearest' });
            });
          },
          entryStartBlockedNotice: this.entryStartBlockedNotice,
          onDismissEntryStartBlockedNotice: () => { this.entryStartBlockedNotice = ''; },
          onRequestClose: () => {
            this.closeError = '';
            this.closeDialogOpen = true;
          },
          feedbackPrefill: this.feedbackPrefill,
          onPrefillRecoveryClose: prefill => this.openGuidedRecoveryClose(prefill),
          sourceEvidence: c.detail?.context?.entry && !entryError ? html`<investigation-entry .investigationId=${c.detail.id} .resourceNames=${this.resourceNames}
            @investigation-entry-denied=${() => { this.controller.clearSensitive(); this.refreshControllerView(); }}></investigation-entry>` : undefined,
          contextPanel: c.detail ? keyed(c.detail.id, html`<investigation-context
            .embedded=${true} .selectedEvidenceId=${this.selectedEvidenceId}
            .results=${c.results} .evidence=${c.evidence} .evidenceState=${evidenceState}
            @evidence-select=${(e: CustomEvent<{ id: string }>) => { this.selectedEvidenceId = e.detail.id; }}
            .onMore=${() => void c.loadResults()}></investigation-context>`) : undefined,
          onContinue: () => void c.continue(this.draft).then(result => { if (result) this.draft = ''; }), onEvidence: () => this.evidenceOpen = true })}</section>
      </div>
      ${firstUse ? html`<div class="workspace-start"><app-card class="start-intro"><div class="start-panel">
        <div class="start-signature">${icons.activity}<span>从一个具体问题开始</span></div>
        <h2>让资源证据，汇成可追溯的调查。</h2><p>选择需要关注的资源，描述你观察到的现象。调查将保留执行过程、证据与结论，便于后续核对。</p>
        <button class="btn-primary" @click=${() => this.createOpen = true}>创建第一项调查</button>
        <ol class="start-steps">${[['选择范围', '按名称选择一个或多个有权限的资源。'], ['说明问题', '补充现象与时间窗口，避免泛泛地分析一切。'], ['核对证据', '区分事实、推断与缺口，再决定下一步。']].map(([title, text], index) => html`<li><span class="step-number">${index + 1}</span><div><h3>${title}</h3><p>${text}</p></div></li>`)}</ol>
      </div></app-card><aside><app-card><span slot="header">创建前，先明确范围</span>
        ${[['调查与对话', '临时交流可进入对话；需要保留过程与证据时，创建调查。'], ['不会扩大资源权限', '仅显示当前可读取的资源，提交时仍需核验当前授权与操作权限。'], ['没有证据，不代表正常', '缺失、失效和未知结果会单独提示。']].map(([title, text]) => html`<div class="start-note"><h3>${title}</h3><p>${text}</p></div>`)}
      </app-card></aside></div>` : nothing}
      <app-dialog .open=${this.evidenceOpen && !c.forbidden} title="证据与成果" size="lg" @app-dialog-close=${() => this.evidenceOpen = false}>
        ${this.evidenceOpen && c.detail ? html`<investigation-context .results=${c.results} .evidence=${c.evidence} .evidenceState=${evidenceState}
          .onMore=${() => void c.loadResults()}></investigation-context>` : nothing}
      </app-dialog>
      <app-dialog .open=${this.handoffOpen && !c.forbidden && Boolean(c.detail)} title="交接草案" size="lg" @app-dialog-close=${() => { this.handoffOpen = false; }}>
        ${this.handoffOpen && c.detail ? (() => {
          const sorted = [...c.results.items].sort((a, b) => b.version - a.version);
          const selectedRes = this.selectedResultVersion !== null ? c.results.items.find(r => r.version === this.selectedResultVersion) : sorted[0];
          const messages = investigationMessages(c.snapshot, c.history);
          return html`<investigation-handoff .embedded=${true} .autoLoad=${true} .canViewActions=${hasSlidePermission(this.permissions, 'operations:actions:view')} .detail=${c.detail} .result=${selectedRes} .results=${c.results.items} .historyMessages=${messages}></investigation-handoff>`;
        })() : nothing}
      </app-dialog>
      <app-dialog .open=${this.caseToolsOpen && !c.forbidden && Boolean(c.detail)} title="案例整理与关联分析" size="lg" @app-dialog-close=${() => { this.caseToolsOpen = false; }}>
        ${this.caseToolsOpen && c.detail ? (() => {
          const sorted = [...c.results.items].sort((a, b) => b.version - a.version);
          const selectedRes = this.selectedResultVersion !== null ? c.results.items.find(r => r.version === this.selectedResultVersion) : sorted[0];
          const clarificationOnly = selectedRes?.result.execution?.reasonCode === 'INVESTIGATION_CLARIFICATION_ONLY';
          return html`<investigation-operation-context .investigationId=${c.detail.id} .resultVersion=${clarificationOnly ? 0 : selectedRes?.version ?? 0} .resources=${c.detail.resources}></investigation-operation-context>`;
        })() : nothing}
      </app-dialog>
      <app-dialog .open=${this.closeDialogOpen && !c.forbidden && Boolean(c.detail)} .closable=${!this.closeBusy} title="关闭调查" size="sm"
        @app-dialog-close=${() => { if (!this.closeBusy) { this.closeDialogOpen = false; this.closeError = ''; } }}>
        ${c.detail ? (() => {
          const hasResult = c.results.items.length > 0;
          const alreadyResolved = c.detail.problemStatus === 'resolved';
          return html`
            <p style="margin:0 0 8px;">${alreadyResolved
              ? '该调查已取得恢复验证回执。确认关闭后将保留所有证据与验证记录，后续仍可随时重新打开。'
              : hasResult
                ? '尚未记录恢复验证。你可以前往「补充与协作」提交恢复证据并关单，或在不验证恢复的情况下直接关闭调查。'
                : '当前调查尚未生成分析结果。直接关闭后将标记为“已关闭（未验证恢复）”，后续仍可随时重新打开。'}</p>
            ${this.closeError ? html`<p role="alert" style="color:var(--danger);margin:8px 0 0;">${this.closeError}</p>` : nothing}
            <div slot="footer" style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;">
              <button class="btn" type="button" ?disabled=${this.closeBusy} @click=${() => { this.closeDialogOpen = false; this.closeError = ''; }}>取消</button>
              ${hasResult && !alreadyResolved ? html`<button class="btn" type="button" ?disabled=${this.closeBusy} @click=${() => this.openGuidedRecoveryClose()}>前往恢复验证并关单</button>` : nothing}
              <button class="btn-primary" type="button" ?disabled=${this.closeBusy || Boolean(c.detail.activeRequestId)}
                @click=${() => void this.closeInvestigationDirect()}>${this.closeBusy ? '正在关闭…' : hasResult && !alreadyResolved ? '不验证恢复，直接关闭' : '确认关闭调查'}</button>
            </div>
          `;
        })() : nothing}
      </app-dialog>
      ${c.forbidden ? nothing : html`<investigation-create .open=${this.createOpen} .client=${this.client} @investigation-create-close=${() => this.createOpen = false}
        @investigation-created=${(e: CustomEvent<{ id: string }>) => { void this.openInvestigation(e.detail.id); void c.loadList(); }}></investigation-create>`}
    `}`;
  }
}

interface AttentionItem { id: string | number; title: string; severity: string; status: string; updated_at: string;
  instance_id?: number | null; instance_name?: string; created_at?: string; root_cause?: string | null;
  alert_count?: number; alerts?: Array<{ id: string | number; title: string; metric_name?: string }>;
}
const attentionStatus = (value: string) => ({ open: '待处理', investigating: '调查中', handled: '待验证', resolved: '已恢复', closed: '已关闭' })[value] ?? '未知状态（查看技术详情）';
const attentionSeverity = (value: string) => ({ critical: '严重', warning: '警告', info: '信息' })[value] ?? '未知严重度（查看技术详情）';
const attentionResource = (item: AttentionItem) => item.instance_name || (item.instance_id ? `数据库实例 #${item.instance_id}（名称未提供）` : '资源未提供');
const attentionSummary = (item: AttentionItem) => item.root_cause || (item.alert_count != null ? `聚合了 ${item.alert_count} 条告警；根因尚未确认` : '根因摘要尚未提供，请查看事件详情');
export function sortAttentionItems(items: AttentionItem[]) {
  const severity: Record<string, number> = { critical: 0, warning: 1, info: 2 };
  return [...items].sort((a, b) => (severity[a.severity] ?? 3) - (severity[b.severity] ?? 3)
    || b.updated_at.localeCompare(a.updated_at) || String(a.id).localeCompare(String(b.id)));
}
@customElement('attention-page')
export class AttentionPage extends LitElement {
  @property({ attribute: false }) permissions: Set<string> | null = null;
  @state() private items: AttentionItem[] = [];
  @state() private readState: 'idle' | 'loading' | 'success' | 'error' | 'expired' = 'idle';
  @state() private error = '';
  @state() private query = '';
  @state() private statusFilter = '';
  @state() private selectedId: string | number | null = null;
  @state() private detail: AttentionItem | null = null;
  @state() private detailError = '';
  @state() private detailLoading = false;
  private detailGeneration = 0;
  private closeDetail() { this.detailGeneration++; this.selectedId = null; this.detail = null; this.detailError = ''; this.detailLoading = false; }
  private async openDetail(id: string | number) {
    if (!hasSlidePermission(this.permissions, 'alert:view') || this.readState === 'expired') return;
    this.closeDetail(); this.selectedId = id; this.detailLoading = true;
    const generation = this.detailGeneration;
    try {
      const response = await authFetch(`/api/alerts/events/${encodeURIComponent(id)}`, { cache: 'no-store' });
      if (generation !== this.detailGeneration) return;
      if (response.status === 401) { this.expired(); return; }
      if (!response.ok) throw new Error(response.status === 403 ? '无权访问此事件，请确认当前资源权限。' : response.status === 404 ? '事件不存在或已不可访问，请刷新事项。' : '事件详情读取失败，请重试。');
      const item = await response.json();
      if (generation !== this.detailGeneration) return;
      if (!item || String(item.id) !== String(id) || !['title', 'severity', 'status', 'updated_at'].every(key => typeof item[key] === 'string')) throw new Error('事件详情格式异常，请重试。');
      this.detail = item;
    } catch (error) { if (generation === this.detailGeneration) this.detailError = (error as Error).message; }
    finally { if (generation === this.detailGeneration) this.detailLoading = false; }
  }
  private get loading() { return this.readState === 'loading'; }
  private generation = 0;
  private invalidate() { this.closeDetail(); this.generation++; this.items = []; this.readState = 'idle'; this.error = ''; }
  private expired = () => { this.invalidate(); this.readState = 'expired'; };
  private permissionsChanged = (e: Event) => { this.invalidate(); this.permissions = new Set((e as CustomEvent<{ permissions: string[] }>).detail.permissions); };
  createRenderRoot() { return this; }
  connectedCallback() { super.connectedCallback(); window.addEventListener('slide-session-expired', this.expired); window.addEventListener('slide-permissions-loaded', this.permissionsChanged); }
  disconnectedCallback() { this.invalidate(); window.removeEventListener('slide-session-expired', this.expired); window.removeEventListener('slide-permissions-loaded', this.permissionsChanged); super.disconnectedCallback(); }
  protected updated(changed: Map<string, unknown>) { if (changed.has('permissions')) { this.invalidate(); if (hasSlidePermission(this.permissions, 'alert:view')) void this.load(); } }
  private async load() {
    if (!hasSlidePermission(this.permissions, 'alert:view') || this.readState === 'expired') return;
    this.closeDetail(); const generation = ++this.generation; this.readState = 'loading'; this.error = ''; this.items = [];
    let failureMessage = '事项读取失败，请重试。';
    try {
      const response = await authFetch('/api/alerts/events?limit=20&offset=0&status=open,investigating,handled', { cache: 'no-store' });
      if (generation !== this.generation) return;
      if (response.status === 401) { this.readState = 'expired'; return; }
      if (response.status === 403) failureMessage = '无权访问关注事项，请重新确认权限后重试。';
      if (!response.ok) throw new Error(failureMessage);
      const data = await response.json();
      if (generation !== this.generation) return;
      const items = Array.isArray(data) ? data : data?.items;
      failureMessage = '事项返回格式异常，请重试。';
      if (!Array.isArray(items) || !items.every(item => item
        && (typeof item.id === 'string' || typeof item.id === 'number')
        && ['title', 'severity', 'status', 'updated_at'].every(key => typeof item[key] === 'string'))) throw new Error(failureMessage);
      this.items = sortAttentionItems(items); this.readState = 'success';
    } catch { if (generation === this.generation) { this.items = []; this.error = failureMessage; this.readState = 'error'; } }
  }
  render() {
    const canView = hasSlidePermission(this.permissions, 'alert:view');
    const filtered = this.items.filter(item => (!this.statusFilter || item.status === this.statusFilter) &&
      [item.title, `#${item.id}`, attentionResource(item), attentionSummary(item)].join(' ').toLocaleLowerCase().includes(this.query.trim().toLocaleLowerCase()));
    return html`<style>${sharedBtnStyles.cssText}${workspaceShellStyles}
      attention-page { display:block; min-width:0; } attention-page .attention-actions { display:flex; gap:var(--space-sm); flex-wrap:wrap; margin-top:var(--space-lg); }
      attention-page app-data-table { display:block; overflow:auto; } attention-page td { overflow-wrap:anywhere; }
      attention-page .attention-copy { display:grid; gap:var(--space-xs); min-width:180px; }
      attention-page .attention-meta { color:var(--muted); font-size:var(--text-sm); }
      attention-page .attention-scroll-hint { color:var(--muted); font-size:var(--text-sm); }
      attention-page .attention-filters { display:flex; gap:var(--space-md); flex-wrap:wrap; margin-bottom:var(--space-md); }
      attention-page app-dialog p { overflow-wrap:anywhere; }
    </style>
      <app-card><span slot="header">关注事项</span>
        <p>最近 20 项待处理聚合事件，按严重度、更新时间与编号排序。筛选仅作用于这 20 项。</p>
        ${this.readState === 'expired' ? html`<p role="alert">登录已失效，请重新登录后读取关注事项。</p>` : this.permissions === null ? html`<p role="status">正在确认访问权限…</p>` : canView ? html`
          <div class="attention-filters">
            <app-form-field class="field" label="搜索事项"><input aria-label="搜索事项" placeholder="标题、资源名或事件编号" .value=${this.query} @input=${(e: Event) => this.query = (e.target as HTMLInputElement).value}></app-form-field>
            <app-form-field class="field" label="事项状态"><select aria-label="事项状态" .value=${this.statusFilter} @change=${(e: Event) => this.statusFilter = (e.target as HTMLSelectElement).value}><option value="">全部待处理状态</option><option value="open">待处理</option><option value="investigating">调查中</option><option value="handled">待验证</option></select></app-form-field>
          </div>
          ${this.error ? html`<p role="alert">${this.error}</p>` : nothing}
          <p class="attention-scroll-hint">表格可横向滚动查看全部信息与操作，也可用 Tab 定位“查看详情”。</p>
          ${this.loading || this.readState === 'success' ? html`<app-data-table tabindex="0" role="region" aria-label="关注事项，可横向滚动" .loading=${this.loading}
            .columns=${[{ key: 'identity', label: '事项与摘要' }, { key: 'resource', label: '资源与时间' }, { key: 'severityLabel', label: '严重度' }, { key: 'statusLabel', label: '状态' }, { key: 'action', label: '操作' }]}
            .rows=${filtered.map(item => ({ identity: html`<div class="attention-copy"><strong>${item.title}</strong><span class="attention-meta">事件 #${item.id}</span><span>${attentionSummary(item)}</span></div>`, resource: html`<div class="attention-copy"><span>${attentionResource(item)}</span><span class="attention-meta">更新于 ${displayTime(item.updated_at)}</span></div>`, severityLabel: attentionSeverity(item.severity), statusLabel: attentionStatus(item.status), action: html`<button class="btn btn-sm" aria-label=${`查看事件 #${item.id} 详情`} @click=${() => void this.openDetail(item.id)}>查看详情</button>` }))}
            emptyMessage=${this.query || this.statusFilter ? '暂无匹配事项' : '暂无关注事项'}></app-data-table>` : nothing}
          <div class="attention-actions"><button aria-busy=${String(this.loading)} class="btn btn-refresh" ?disabled=${this.loading} @click=${() => void this.load()}>刷新事项</button><button class="btn" @click=${() => window.dispatchEvent(new CustomEvent('slide-navigate', { detail: { tab: 'events' } }))}>打开事件中心</button></div>
        ` : html`<app-empty-state title="无访问权限" description="需要告警读取权限。"></app-empty-state>`}
      </app-card>
      <app-dialog .open=${canView && this.selectedId !== null} title=${`事件 #${this.selectedId ?? ''} 详情`} size="lg" @app-dialog-close=${() => this.closeDetail()}>
        ${this.detailLoading ? html`<p role="status">正在核验权限并读取事件详情…</p>` : this.detailError ? html`<p role="alert">${this.detailError}</p><button class="btn" @click=${() => this.selectedId !== null && void this.openDetail(this.selectedId)}>重试详情</button>` : this.detail ? html`
          <h2>${this.detail.title}</h2><p>事件 #${this.detail.id} · ${attentionResource(this.detail)}</p>
          <p>${attentionSeverity(this.detail.severity)} · ${attentionStatus(this.detail.status)}</p>
          <p>创建于 ${displayTime(this.detail.created_at)} · 更新于 ${displayTime(this.detail.updated_at)}</p>
          <h3>原因摘要</h3><p>${attentionSummary(this.detail)}</p>
          <h3>关联告警</h3>${this.detail.alerts?.length ? html`<ul>${this.detail.alerts.map(alert => html`<li>告警 #${alert.id}：${alert.title}</li>`)}</ul>` : html`<p>当前事件未返回关联告警；可在事件中心核对关联记录。</p>`}
          <details><summary>技术详情</summary><p>资源标识：${this.detail.instance_id ?? '未提供'} · 原始严重度：${this.detail.severity} · 原始状态：${this.detail.status}</p></details>
        ` : nothing}
        <button slot="footer" class="btn" @click=${() => this.closeDetail()}>返回关注事项</button>
      </app-dialog>`;
  }
}
