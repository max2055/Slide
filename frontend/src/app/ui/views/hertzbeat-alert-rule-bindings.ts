import { LitElement, css, html, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import { icons } from '../../../icons.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { sharedFieldStyles } from '../../styles/shared-field-styles.ts';
import { permissionMatches } from '../settings-navigation.ts';
import '../components/app-badge.ts';
import '../components/app-card.js';
import '../components/app-dialog.js';
import '../components/app-empty-state.js';
import '../components/app-form-field.js';
import { showToast } from '../components/app-toast-container.js';
import {
  ALL_ALERT_METRIC_GROUPS,
  MAX_ALERT_RULE_BINDING_ITEMS,
  areAlertRuleBindingsEqual,
  canonicalizeAlertRuleBindings,
  extractMonitorHints,
  findAlertMetricOption,
  formatAlertRuleBindingsError,
  formatMsDisplay,
  formatMsForDateTimeLocal,
  getAlertMetricsForApp,
  isKnownHertzBeatApp,
  isMetricKnownForApp,
  isValidAlertRuleBindingsDto,
  mergeMonitorHints,
  parseDateTimeLocalToMs,
  parsePositiveSafeInt,
  resourceKindLabel,
  validateAlertRuleBindingDraft,
  validateAlertRuleBindingsList,
  type AlertBindingFieldErrors,
  type AlertRuleBindingItemDto,
  type AlertRuleBindingsDto,
  type AlertRuleBindingsSource,
  type MonitorHintOption,
} from './hertzbeat-alert-rule-bindings-catalog.ts';

export type {
  AlertRuleBindingItemDto,
  AlertRuleBindingsDto,
  AlertRuleBindingsSource,
  MonitorHintOption,
};

interface DraftBindingRow extends AlertRuleBindingItemDto {
  _uid: number;
}

const ALERT_RULE_BINDINGS_URL = '/api/monitoring/hertzbeat/alert-rule-bindings';

const SOURCE_BADGES: Readonly<Record<AlertRuleBindingsSource, { label: string; variant: 'ok' | 'info' | 'muted' }>> = {
  db: { label: '数据库覆盖', variant: 'ok' },
  env: { label: '环境变量回退', variant: 'info' },
  none: { label: '未配置', variant: 'muted' },
};

function hasResourceViewPermission(permissions: Set<string> | null, required: string): boolean {
  if (!permissions) return false;
  if (permissions.has('*') || permissions.has('*:view')) return true;
  return permissionMatches(permissions, required);
}

@customElement('hertzbeat-alert-rule-bindings')
export class HertzbeatAlertRuleBindings extends LitElement {
  @property({ attribute: false }) permissions: Set<string> | null = null;

  @state() private saved: AlertRuleBindingsDto | null = null;
  @state() private draftItems: DraftBindingRow[] = [];
  @state() private loading = true;
  @state() private loadError = '';
  @state() private loadErrorCode = '';
  @state() private saving = false;
  @state() private resetting = false;
  @state() private errorMessage = '';

  @state() private monitorHints: MonitorHintOption[] = [];
  @state() private hintsLoaded = false;

  // Add / Edit dialog state
  @state() private editorOpen = false;
  @state() private editingIndex = -1;
  @state() private draftRuleId = '';
  @state() private draftMonitorId = '';
  @state() private draftMetricId = '';
  @state() private draftVerifiedFromMs = '';
  @state() private fieldErrors: AlertBindingFieldErrors = {};

  // Confirmation dialogs
  @state() private resetDialogOpen = false;
  @state() private recoverEmptyDialogOpen = false;

  private nextRowUid = 1;
  private loadSeq = 0;
  private hintsSeq = 0;
  private lastHintPermKey = '';

  static styles = [sharedFieldStyles, sharedBtnStyles, css`
    :host { display: block; min-width: 0; color: var(--text); }
    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-sm);
      flex-wrap: wrap;
      width: 100%;
    }
    .card-head__left {
      display: flex;
      align-items: center;
      gap: var(--space-sm);
      flex-wrap: wrap;
      min-width: 0;
    }
    .card-head__meta {
      font-size: var(--text-xs);
      font-weight: 500;
      color: var(--muted);
    }
    .stack { display: grid; gap: var(--space-md); }
    .banner {
      padding: var(--space-sm) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg-muted, #f8fafc);
      color: var(--text);
      font-size: var(--text-sm);
      line-height: 1.6;
    }
    .banner--info {
      border-color: color-mix(in srgb, var(--info) 30%, var(--border));
      background: var(--info-subtle);
      color: var(--text-strong);
    }
    .banner--warn {
      border-color: color-mix(in srgb, var(--warn) 35%, var(--border));
      background: var(--warn-subtle);
      color: var(--text-strong);
    }
    .banner--error {
      border-color: var(--danger);
      background: var(--danger-subtle);
      color: var(--danger);
    }
    .banner code,
    .mono {
      font-family: var(--mono);
      font-size: var(--text-xs);
    }
    .toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-sm);
      flex-wrap: wrap;
    }
    .toolbar__meta {
      font-size: var(--text-sm);
      color: var(--muted);
    }
    .toolbar__actions {
      display: flex;
      align-items: center;
      gap: var(--space-sm);
      flex-wrap: wrap;
    }
    .table-scroll {
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--card);
    }
    table.bindings-table {
      width: 100%;
      border-collapse: collapse;
      min-width: 40rem;
      font-size: var(--text-sm);
    }
    .bindings-table th,
    .bindings-table td {
      padding: var(--space-sm) var(--space-md);
      border-bottom: 1px solid var(--border);
      text-align: left;
      vertical-align: top;
    }
    .bindings-table thead th {
      background: var(--bg-muted, #f8fafc);
      color: var(--muted-strong);
      font-size: var(--text-xs);
      font-weight: 600;
      white-space: nowrap;
    }
    .bindings-table tbody tr:last-child td {
      border-bottom: 0;
    }
    .bindings-table tbody tr:hover td {
      background: var(--card-highlight);
    }
    .cell-main {
      color: var(--text-strong);
      font-weight: 500;
      word-break: break-word;
    }
    .cell-sub {
      margin-top: 2px;
      color: var(--muted);
      font-size: var(--text-xs);
      line-height: 1.45;
      word-break: break-word;
    }
    .row-actions {
      display: flex;
      align-items: center;
      gap: var(--space-xs);
      white-space: nowrap;
    }
    .card-footer-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-sm);
      flex-wrap: wrap;
      width: 100%;
    }
    .card-footer-group {
      display: flex;
      align-items: center;
      gap: var(--space-sm);
      flex-wrap: wrap;
    }
    .dialog-form {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: var(--space-md);
      align-items: start;
    }
    .dialog-form .span-2 { grid-column: 1 / -1; }
    @media (max-width: 640px) {
      .dialog-form { grid-template-columns: 1fr; }
    }
    .dialog-form app-form-field { margin-bottom: 0; }
    .dialog-form input,
    .dialog-form select {
      box-sizing: border-box;
      width: 100%;
      min-width: 0;
      min-height: 2.5rem;
      padding: var(--space-sm) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--input-bg, var(--card));
      color: var(--text-strong);
      font: inherit;
    }
    .dialog-form input:focus,
    .dialog-form select:focus {
      border-color: var(--accent);
      outline: 2px solid var(--accent-subtle);
    }
    .dialog-form input:disabled,
    .dialog-form select:disabled {
      opacity: 0.65;
      cursor: not-allowed;
    }
    .field-stack {
      display: grid;
      gap: var(--space-xs);
    }
    .datetime-row {
      display: flex;
      align-items: center;
      gap: var(--space-xs);
    }
    .datetime-row input {
      flex: 1 1 auto;
    }
    .inline-note {
      margin: var(--space-xs) 0 0;
      color: var(--muted);
      font-size: var(--text-xs);
      line-height: 1.5;
    }
    .inline-note--warn { color: var(--warn); }
    .confirm-copy {
      margin: 0;
      color: var(--text);
      font-size: var(--text-sm);
      line-height: 1.65;
    }
    .confirm-copy + .confirm-copy { margin-top: var(--space-sm); }
    .confirm-copy code {
      font-family: var(--mono);
      font-size: var(--text-xs);
    }
    .recovery-box {
      display: grid;
      gap: var(--space-sm);
      padding: var(--space-md);
      border: 1px solid color-mix(in srgb, var(--warn) 35%, var(--border));
      border-radius: var(--radius-sm);
      background: var(--warn-subtle);
    }
    .recovery-box__title {
      margin: 0;
      font-size: var(--text-sm);
      font-weight: 600;
      color: var(--text-strong);
    }
    .recovery-box__desc {
      margin: 0;
      font-size: var(--text-xs);
      color: var(--text);
      line-height: 1.55;
    }
    .recovery-box__actions {
      display: flex;
      align-items: center;
      gap: var(--space-sm);
      flex-wrap: wrap;
    }
    .skeleton {
      min-height: 8.5rem;
      border-radius: var(--radius-sm);
      background-image: linear-gradient(90deg, var(--bg-muted, #f1f5f9) 0%, var(--bg-hover, #e8eef5) 50%, var(--bg-muted, #f1f5f9) 100%);
      background-size: 200% 100%;
    }
    .bindings-region:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
      border-radius: var(--radius-md);
    }
  `];

  private get editable(): boolean {
    if (!this.permissions) return false;
    return this.permissions.has('admin:*') || permissionMatches(this.permissions, 'config:manage');
  }

  private get busy(): boolean {
    return this.loading || this.saving || this.resetting;
  }

  private get dirty(): boolean {
    if (!this.saved) return false;
    return !areAlertRuleBindingsEqual(this.draftItems, this.saved.items);
  }

  private get monitorHintById(): Map<number, MonitorHintOption> {
    return new Map(this.monitorHints.map((hint) => [hint.monitorId, hint] as const));
  }

  override connectedCallback(): void {
    super.connectedCallback();
    void this.load();
    void this.maybeLoadMonitorHints();
  }

  override updated(changed: PropertyValues<this>): void {
    super.updated(changed);
    if (changed.has('permissions')) {
      void this.maybeLoadMonitorHints();
    }
  }

  public reload(): Promise<void> {
    void this.maybeLoadMonitorHints(true);
    return this.load();
  }

  private applyDto(dto: AlertRuleBindingsDto): void {
    const canonical = canonicalizeAlertRuleBindings(dto.items);
    this.saved = {
      items: canonical,
      source: dto.source,
      hasDbOverride: dto.hasDbOverride,
    };
    this.draftItems = canonical.map((item) => ({
      ...item,
      _uid: this.nextRowUid++,
    }));
  }

  private async load(focusAfter = false): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading = true;
    this.loadError = '';
    this.loadErrorCode = '';
    this.errorMessage = '';
    try {
      const response = await authFetch(ALERT_RULE_BINDINGS_URL);
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (seq !== this.loadSeq) return;
      if (!response.ok) {
        const code = typeof body?.error === 'string' ? body.error : '';
        this.loadErrorCode = code;
        this.loadError = formatAlertRuleBindingsError(code, response.status, 'load');
        return;
      }
      if (!isValidAlertRuleBindingsDto(body)) {
        this.loadErrorCode = 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID';
        this.loadError = '服务端返回的告警规则绑定数据不完整或格式无效。';
        return;
      }
      this.applyDto(body);
    } catch {
      if (seq !== this.loadSeq) return;
      this.loadErrorCode = 'NETWORK_ERROR';
      this.loadError = '加载告警规则绑定失败，请检查网络或 API 服务状态。';
    } finally {
      if (seq === this.loadSeq) {
        this.loading = false;
        if (focusAfter) {
          await this.updateComplete;
          const retryBtn = this.renderRoot.querySelector<HTMLElement>('button[data-action="retry-bindings"]');
          if (retryBtn) {
            retryBtn.focus();
          } else {
            this.renderRoot.querySelector<HTMLElement>('.bindings-region')?.focus();
          }
        }
      }
    }
  }

  private async maybeLoadMonitorHints(force = false): Promise<void> {
    const canInstances = hasResourceViewPermission(this.permissions, 'instance:view');
    const canServers = hasResourceViewPermission(this.permissions, 'servers:view');
    const canDevices = hasResourceViewPermission(this.permissions, 'network_devices:view');
    const permKey = `${canInstances ? 1 : 0}:${canServers ? 1 : 0}:${canDevices ? 1 : 0}`;
    if (!force && permKey === this.lastHintPermKey) return;
    this.lastHintPermKey = permKey;
    if (!canInstances && !canServers && !canDevices) {
      this.monitorHints = [];
      this.hintsLoaded = false;
      return;
    }
    const seq = ++this.hintsSeq;
    const tasks: Array<Promise<MonitorHintOption[]>> = [];
    const readHints = async (url: string, kind: 'instance' | 'server' | 'network-device'): Promise<MonitorHintOption[]> => {
      try {
        const res = await authFetch(url);
        if (!res.ok) return [];
        const data = await res.json().catch(() => null);
        return extractMonitorHints(data, kind);
      } catch {
        return [];
      }
    };
    if (canInstances) tasks.push(readHints('/api/database/instances', 'instance'));
    if (canServers) tasks.push(readHints('/api/servers', 'server'));
    if (canDevices) tasks.push(readHints('/api/network-devices', 'network-device'));
    const results = await Promise.all(tasks);
    if (seq !== this.hintsSeq) return;
    this.monitorHints = mergeMonitorHints(results);
    this.hintsLoaded = true;
  }

  private openAddDialog(): void {
    if (!this.editable || this.busy || this.draftItems.length >= MAX_ALERT_RULE_BINDING_ITEMS) return;
    this.editingIndex = -1;
    this.draftRuleId = '';
    this.draftMonitorId = '';
    this.draftMetricId = '';
    this.draftVerifiedFromMs = String(Date.now());
    this.fieldErrors = {};
    this.editorOpen = true;
    void this.focusEditorFirstControl();
  }

  private openEditDialog(index: number): void {
    if (!this.editable || this.busy) return;
    const row = this.draftItems[index];
    if (!row) return;
    this.editingIndex = index;
    this.draftRuleId = String(row.ruleId);
    this.draftMonitorId = String(row.monitorId);
    this.draftMetricId = row.metricId;
    this.draftVerifiedFromMs = String(row.verifiedFromMs);
    this.fieldErrors = {};
    this.editorOpen = true;
    void this.focusEditorFirstControl();
  }

  private async focusEditorFirstControl(): Promise<void> {
    await this.updateComplete;
    const target = this.renderRoot.querySelector<HTMLElement>(
      'input[aria-label="告警规则 ID"]',
    );
    target?.focus();
  }

  private closeEditor(): void {
    if (this.saving) return;
    this.editorOpen = false;
    this.fieldErrors = {};
  }

  private handleMonitorQuickSelect(rawValue: string): void {
    if (!rawValue) return;
    const monitorId = parsePositiveSafeInt(rawValue);
    if (monitorId === null) return;
    this.draftMonitorId = String(monitorId);
    this.fieldErrors = { ...this.fieldErrors, monitorId: undefined, duplicate: undefined };
    const matched = this.monitorHintById.get(monitorId);
    if (matched?.app && isKnownHertzBeatApp(matched.app)) {
      const currentMetric = this.draftMetricId.trim();
      if (!currentMetric || !isMetricKnownForApp(matched.app, currentMetric)) {
        const metrics = getAlertMetricsForApp(matched.app);
        if (metrics.length > 0) {
          this.draftMetricId = metrics[0].id;
          this.fieldErrors = { ...this.fieldErrors, metricId: undefined };
        }
      }
    }
  }

  private handleMetricQuickSelect(rawValue: string): void {
    if (!rawValue) return;
    this.draftMetricId = rawValue;
    this.fieldErrors = { ...this.fieldErrors, metricId: undefined };
  }

  private handleDateTimeChange(rawValue: string): void {
    const ms = parseDateTimeLocalToMs(rawValue);
    if (ms !== null) {
      this.draftVerifiedFromMs = String(ms);
      this.fieldErrors = { ...this.fieldErrors, verifiedFromMs: undefined };
    }
  }

  private handleFillNow(): void {
    this.draftVerifiedFromMs = String(Date.now());
    this.fieldErrors = { ...this.fieldErrors, verifiedFromMs: undefined };
  }

  private handleConfirmEditor(event?: Event): void {
    event?.preventDefault();
    if (!this.editable || this.busy) return;
    const result = validateAlertRuleBindingDraft(
      {
        ruleId: this.draftRuleId,
        monitorId: this.draftMonitorId,
        metricId: this.draftMetricId,
        verifiedFromMs: this.draftVerifiedFromMs,
      },
      this.draftItems,
      this.editingIndex,
    );
    if (!result.item) {
      this.fieldErrors = result.errors;
      return;
    }
    const nextRow: DraftBindingRow = {
      ...result.item,
      _uid: this.editingIndex >= 0 ? this.draftItems[this.editingIndex]._uid : this.nextRowUid++,
    };
    const nextList = [...this.draftItems];
    if (this.editingIndex >= 0) {
      nextList[this.editingIndex] = nextRow;
    } else {
      nextList.push(nextRow);
    }
    nextList.sort((a, b) => a.ruleId - b.ruleId || a.monitorId - b.monitorId);
    this.draftItems = nextList;
    this.errorMessage = '';
    this.editorOpen = false;
    this.fieldErrors = {};
  }

  private handleDeleteRow(index: number): void {
    if (!this.editable || this.busy) return;
    this.draftItems = this.draftItems.filter((_, i) => i !== index);
    this.errorMessage = '';
  }

  private handleClearDraft(): void {
    if (!this.editable || this.busy || this.draftItems.length === 0) return;
    this.draftItems = [];
    this.errorMessage = '';
  }

  private handleDiscardDraft(): void {
    if (!this.saved || this.busy) return;
    this.draftItems = this.saved.items.map((item) => ({
      ...item,
      _uid: this.nextRowUid++,
    }));
    this.errorMessage = '';
  }

  private async submitItems(items: AlertRuleBindingItemDto[]): Promise<boolean> {
    const validationError = validateAlertRuleBindingsList(items);
    if (validationError) {
      this.errorMessage = validationError;
      return false;
    }
    this.saving = true;
    this.errorMessage = '';
    const canonical = canonicalizeAlertRuleBindings(items);
    try {
      const response = await authFetch(ALERT_RULE_BINDINGS_URL, {
        method: 'PUT',
        body: JSON.stringify({ items: canonical }),
      });
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok) {
        this.errorMessage = formatAlertRuleBindingsError(body?.error, response.status, 'save');
        showToast(this.errorMessage, 'error');
        return false;
      }
      if (!isValidAlertRuleBindingsDto(body)) {
        this.errorMessage = '保存成功但响应格式异常，请刷新确认当前配置。';
        showToast(this.errorMessage, 'error');
        return false;
      }
      this.loadError = '';
      this.loadErrorCode = '';
      this.applyDto(body);
      showToast(
        canonical.length === 0
          ? '已保存数据库空列表覆盖（环境变量回退已停用）'
          : `告警规则绑定已保存（共 ${body.items.length} 条）`,
        'success',
      );
      return true;
    } catch {
      this.errorMessage = '保存请求失败，请检查网络或 API 服务状态。';
      showToast(this.errorMessage, 'error');
      return false;
    } finally {
      this.saving = false;
    }
  }

  private async handleSave(): Promise<void> {
    if (!this.editable || this.busy) return;
    const payloadItems = this.draftItems.map(({ ruleId, monitorId, metricId, verifiedFromMs }) => ({
      ruleId,
      monitorId,
      metricId,
      verifiedFromMs,
    }));
    await this.submitItems(payloadItems);
  }

  private openResetDialog(): void {
    if (!this.editable || this.busy) return;
    const canReset = Boolean(
      this.saved?.hasDbOverride || this.loadErrorCode === 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID',
    );
    if (!canReset) return;
    this.resetDialogOpen = true;
    void this.focusDialogCancel('button[data-action="cancel-reset"]');
  }

  private closeResetDialog(): void {
    if (this.resetting) return;
    this.resetDialogOpen = false;
  }

  private openRecoverEmptyDialog(): void {
    if (!this.editable || this.busy || this.loadErrorCode !== 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID') return;
    this.recoverEmptyDialogOpen = true;
    void this.focusDialogCancel('button[data-action="cancel-recover-empty"]');
  }

  private closeRecoverEmptyDialog(): void {
    if (this.saving) return;
    this.recoverEmptyDialogOpen = false;
  }

  private async focusDialogCancel(selector: string): Promise<void> {
    await this.updateComplete;
    this.renderRoot.querySelector<HTMLElement>(selector)?.focus();
  }

  private async handleConfirmRecoverEmpty(): Promise<void> {
    if (!this.editable || this.busy) return;
    await this.submitItems([]);
    this.recoverEmptyDialogOpen = false;
  }

  private async handleConfirmReset(): Promise<void> {
    if (!this.editable || this.busy) return;
    this.resetting = true;
    this.errorMessage = '';
    try {
      const response = await authFetch(ALERT_RULE_BINDINGS_URL, { method: 'DELETE' });
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok) {
        this.errorMessage = formatAlertRuleBindingsError(body?.error, response.status, 'reset');
        showToast(this.errorMessage, 'error');
        return;
      }
      if (!isValidAlertRuleBindingsDto(body)) {
        this.errorMessage = '恢复回退响应格式异常，请刷新确认当前配置。';
        showToast(this.errorMessage, 'error');
        return;
      }
      this.loadError = '';
      this.loadErrorCode = '';
      this.applyDto(body);
      showToast(
        body.source === 'env'
          ? '已清除数据库覆盖，恢复环境变量回退'
          : '已清除数据库覆盖（当前无环境变量回退）',
        'success',
      );
    } catch {
      this.errorMessage = '恢复环境变量回退请求失败，请检查网络或 API 服务状态。';
      showToast(this.errorMessage, 'error');
    } finally {
      this.resetting = false;
      this.resetDialogOpen = false;
    }
  }

  private renderSourceBadges() {
    if (!this.saved) return nothing;
    const meta = SOURCE_BADGES[this.saved.source];
    return html`
      <app-badge variant=${meta.variant}>${meta.label}</app-badge>
      ${this.saved.hasDbOverride && this.saved.items.length === 0 ? html`
        <app-badge variant="warn">空列表覆盖</app-badge>
      ` : nothing}
      ${this.dirty ? html`
        <app-badge variant="warn">有未保存修改</app-badge>
      ` : nothing}
    `;
  }

  private renderSourceBanner() {
    if (!this.saved) return nothing;
    if (this.saved.hasDbOverride && this.saved.items.length === 0) {
      return html`
        <div class="banner banner--warn" role="note">
          当前生效来源：<strong>数据库空列表覆盖</strong>（<code>source = db</code>，<code>hasDbOverride = true</code>）。
          已显式以空数组覆盖并停用环境变量 <code>SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS</code> 回退；如需恢复环境变量生效，请点击「恢复环境变量回退」。
        </div>
      `;
    }
    if (this.saved.hasDbOverride) {
      return html`
        <div class="banner" role="note">
          当前生效来源：<strong>数据库覆盖</strong>（<code>source = db</code>，<code>hasDbOverride = true</code>），
          优先于环境变量 <code>SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS</code>。如需改回环境变量，请点击「恢复环境变量回退」。
        </div>
      `;
    }
    if (this.saved.source === 'env') {
      return html`
        <div class="banner banner--info" role="note">
          当前生效来源：<strong>环境变量回退</strong>（<code>source = env</code>，<code>hasDbOverride = false</code>），
          数据来自 <code>SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS</code>。点击「保存为数据库覆盖」或修改后保存将写入数据库覆盖；保存空列表同样会显式覆盖环境变量。
        </div>
      `;
    }
    return html`
      <div class="banner" role="note">
        当前生效来源：<strong>未配置</strong>（<code>source = none</code>，<code>hasDbOverride = false</code>），
        数据库暂无覆盖记录，且未设置环境变量 <code>SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS</code>。
      </div>
    `;
  }

  private renderMonitorCell(monitorId: number) {
    const matched = this.monitorHintById.get(monitorId);
    if (!matched) {
      return html`<div class="cell-main mono">${monitorId}</div>`;
    }
    const detail = [matched.app, matched.endpoint].filter(Boolean).join(' · ');
    return html`
      <div class="cell-main mono">${monitorId}</div>
      <div class="cell-sub">${resourceKindLabel(matched.resourceKind)} · ${matched.name}${detail ? ` (${detail})` : ''}</div>
    `;
  }

  private renderMetricCell(metricId: string) {
    const known = findAlertMetricOption(metricId);
    return html`
      <div class="cell-main mono">${metricId}</div>
      ${known ? html`<div class="cell-sub">${known.label}</div>` : nothing}
    `;
  }

  private renderEmptyState() {
    if (!this.saved) return nothing;
    if (this.dirty) {
      return html`
        <div class="banner banner--warn" role="status">
          当前草稿列表已清空且尚未保存。点击下方「保存空列表覆盖」将以空数组（<code>{"items":[]}</code>）写入数据库并停用环境变量回退；点击「放弃修改」可恢复原列表。
        </div>
        <app-empty-state
          icon="bell-off"
          title="草稿列表已清空"
          description="保存后将写入数据库空列表覆盖；也可重新添加告警规则绑定。"
        >
          ${this.editable ? html`
            <button
              slot="actions"
              type="button"
              class="btn-primary"
              data-action="add-binding-empty"
              ?disabled=${this.busy}
              @click=${() => this.openAddDialog()}
            >${icons.plus} 新增绑定</button>
          ` : nothing}
        </app-empty-state>
      `;
    }
    if (this.saved.hasDbOverride) {
      return html`
        <app-empty-state
          icon="bell-off"
          title="已配置数据库空列表覆盖"
          description="当前数据库显式保存为空数组，环境变量回退已停用。可新增绑定或点击「恢复环境变量回退」恢复。"
        >
          ${this.editable ? html`
            <button
              slot="actions"
              type="button"
              class="btn-primary"
              data-action="add-binding-empty"
              ?disabled=${this.busy}
              @click=${() => this.openAddDialog()}
            >${icons.plus} 新增绑定</button>
          ` : nothing}
        </app-empty-state>
      `;
    }
    if (this.saved.source === 'env') {
      return html`
        <app-empty-state
          icon="bell"
          title="环境变量回退为空列表"
          description="当前环境变量 SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS 解析为空数组。可新增绑定或显式保存空列表覆盖至数据库。"
        >
          ${this.editable ? html`
            <button
              slot="actions"
              type="button"
              class="btn-primary"
              data-action="add-binding-empty"
              ?disabled=${this.busy}
              @click=${() => this.openAddDialog()}
            >${icons.plus} 新增绑定</button>
          ` : nothing}
        </app-empty-state>
      `;
    }
    return html`
      <app-empty-state
        icon="bell"
        title="暂无告警规则绑定"
        description="尚未配置 HertzBeat 告警规则与监控任务/指标的显式绑定。新增并保存后将持久化至数据库。"
      >
        ${this.editable ? html`
          <button
            slot="actions"
            type="button"
            class="btn-primary"
            data-action="add-binding-empty"
            ?disabled=${this.busy}
            @click=${() => this.openAddDialog()}
          >${icons.plus} 新增绑定</button>
        ` : nothing}
      </app-empty-state>
    `;
  }

  private renderEditorDialog() {
    const parsedMonitorId = parsePositiveSafeInt(this.draftMonitorId);
    const matchedMonitor = parsedMonitorId !== null ? this.monitorHintById.get(parsedMonitorId) : undefined;
    const matchedApp = matchedMonitor?.app && isKnownHertzBeatApp(matchedMonitor.app) ? matchedMonitor.app : null;
    const preferredMetrics = matchedApp ? getAlertMetricsForApp(matchedApp) : [];
    const preferredIds = new Set(preferredMetrics.map((metric) => metric.id));
    const trimmedMetric = this.draftMetricId.trim();
    const showAppMetricWarning = Boolean(
      matchedApp && trimmedMetric && !isMetricKnownForApp(matchedApp, trimmedMetric),
    );
    const parsedMs = parsePositiveSafeInt(this.draftVerifiedFromMs);
    const dateTimeValue = parsedMs !== null ? formatMsForDateTimeLocal(parsedMs) : '';

    const knownMonitorIds = new Set(this.monitorHints.map((hint) => hint.monitorId));
    const existingExtraMonitorIds = [...new Set(
      this.draftItems.map((item) => item.monitorId).filter((id) => !knownMonitorIds.has(id)),
    )].sort((a, b) => a - b);
    const hasMonitorQuickOptions = this.monitorHints.length > 0 || existingExtraMonitorIds.length > 0;
    const selectedMonitorQuick = parsedMonitorId !== null
      && (knownMonitorIds.has(parsedMonitorId) || existingExtraMonitorIds.includes(parsedMonitorId))
      ? String(parsedMonitorId)
      : '';
    const selectedMetricQuick = findAlertMetricOption(trimmedMetric) ? trimmedMetric : '';

    return html`
      <app-dialog
        .open=${true}
        size="lg"
        title=${this.editingIndex >= 0 ? '编辑告警规则绑定' : '新增告警规则绑定'}
        .closable=${!this.saving}
        .closeOnOverlay=${false}
        @app-dialog-close=${() => this.closeEditor()}
      >
        <form class="dialog-form" @submit=${(e: Event) => this.handleConfirmEditor(e)}>
          ${hasMonitorQuickOptions ? html`
            <app-form-field
              class="span-2"
              label="快捷选择监控任务（可选）"
              hint="从当前账号可见的已纳管资源或已有绑定中快速带入 monitorId，并自动推荐匹配指标。"
            >
              <select
                aria-label="快捷选择监控任务"
                .value=${selectedMonitorQuick}
                ?disabled=${this.saving}
                @change=${(e: Event) => this.handleMonitorQuickSelect((e.target as HTMLSelectElement).value)}
              >
                <option value="">— 选择监控任务快速填入，或在下方手工输入 —</option>
                ${this.monitorHints.length > 0 ? html`
                  <optgroup label="已纳管资源监控任务">
                    ${this.monitorHints.map((hint) => html`
                      <option value=${String(hint.monitorId)} ?selected=${selectedMonitorQuick === String(hint.monitorId)}>
                        ${resourceKindLabel(hint.resourceKind)} · ${hint.name} (ID: ${hint.monitorId}${hint.app ? ` · ${hint.app}` : ''}${hint.endpoint ? ` · ${hint.endpoint}` : ''})
                      </option>
                    `)}
                  </optgroup>
                ` : nothing}
                ${existingExtraMonitorIds.length > 0 ? html`
                  <optgroup label="当前绑定中的监控任务 ID">
                    ${existingExtraMonitorIds.map((id) => html`
                      <option value=${String(id)} ?selected=${selectedMonitorQuick === String(id)}>
                        监控任务 ID: ${id}
                      </option>
                    `)}
                  </optgroup>
                ` : nothing}
              </select>
            </app-form-field>
          ` : nothing}

          <app-form-field
            label="告警规则 ID（ruleId）"
            hint="HertzBeat 告警规则 defineid，须为正整数。"
            .required=${true}
            .error=${this.fieldErrors.ruleId ?? ''}
          >
            <input
              type="text"
              inputmode="numeric"
              aria-label="告警规则 ID"
              placeholder="例如 10"
              .value=${this.draftRuleId}
              ?disabled=${this.saving}
              @input=${(e: Event) => {
                this.draftRuleId = (e.target as HTMLInputElement).value;
                this.fieldErrors = { ...this.fieldErrors, ruleId: undefined, duplicate: undefined };
              }}
            />
          </app-form-field>

          <app-form-field
            label="监控任务 ID（monitorId）"
            hint="HertzBeat 监控任务 ID，须为正整数；支持手工输入任意任务 ID。"
            .required=${true}
            .error=${this.fieldErrors.monitorId ?? ''}
          >
            <input
              type="text"
              inputmode="numeric"
              aria-label="监控任务 ID"
              placeholder="例如 101"
              .value=${this.draftMonitorId}
              ?disabled=${this.saving}
              @input=${(e: Event) => {
                this.draftMonitorId = (e.target as HTMLInputElement).value;
                this.fieldErrors = { ...this.fieldErrors, monitorId: undefined, duplicate: undefined };
              }}
            />
            ${matchedMonitor ? html`
              <p class="inline-note">
                已匹配已纳管资源：${resourceKindLabel(matchedMonitor.resourceKind)} · ${matchedMonitor.name}${matchedMonitor.app ? `（${matchedMonitor.app}）` : ''}${matchedMonitor.endpoint ? ` · ${matchedMonitor.endpoint}` : ''}
              </p>
            ` : nothing}
          </app-form-field>

          <app-form-field
            label="快捷选择常用指标（可选）"
            hint="按应用类型列出 Slide 指标目录中的告警指标，选择后自动填入右侧指标 ID。"
          >
            <select
              aria-label="快捷选择常用指标"
              .value=${selectedMetricQuick}
              ?disabled=${this.saving}
              @change=${(e: Event) => this.handleMetricQuickSelect((e.target as HTMLSelectElement).value)}
            >
              <option value="">— 快捷选择常用告警指标（可选）—</option>
              ${preferredMetrics.length > 0 ? html`
                <optgroup label="当前任务推荐指标 (${matchedApp})">
                  ${preferredMetrics.map((metric) => html`
                    <option value=${metric.id} ?selected=${selectedMetricQuick === metric.id}>
                      ${metric.id} — ${metric.label}
                    </option>
                  `)}
                </optgroup>
              ` : nothing}
              ${ALL_ALERT_METRIC_GROUPS.map((group) => {
                const options = group.metrics.filter((metric) => !preferredIds.has(metric.id));
                if (options.length === 0) return nothing;
                return html`
                  <optgroup label=${group.label}>
                    ${options.map((metric) => html`
                      <option value=${metric.id} ?selected=${selectedMetricQuick === metric.id}>
                        ${metric.id} — ${metric.label}
                      </option>
                    `)}
                  </optgroup>
                `;
              })}
            </select>
          </app-form-field>

          <app-form-field
            label="指标 ID（metricId）"
            hint="须与 Slide 指标目录一致；可由左侧快捷选择填入，或直接手工输入。"
            .required=${true}
            .error=${this.fieldErrors.metricId ?? ''}
          >
            <input
              type="text"
              aria-label="指标 ID"
              placeholder="例如 mysql.availability"
              .value=${this.draftMetricId}
              ?disabled=${this.saving}
              @input=${(e: Event) => {
                this.draftMetricId = (e.target as HTMLInputElement).value;
                this.fieldErrors = { ...this.fieldErrors, metricId: undefined };
              }}
            />
            ${showAppMetricWarning ? html`
              <p class="inline-note inline-note--warn" role="note">
                当前匹配任务应用类型为 <code>${matchedApp}</code>，标准目录支持：${preferredMetrics.map((m) => m.id).join('、')}；保存时服务端将按实际任务应用校验。
              </p>
            ` : nothing}
          </app-form-field>

          <app-form-field
            label="生效起始日期时间（快捷选择）"
            hint="通过日期选择器自动换算为右侧毫秒时间戳。"
          >
            <input
              type="datetime-local"
              step="1"
              aria-label="生效起始日期时间"
              .value=${dateTimeValue}
              ?disabled=${this.saving}
              @change=${(e: Event) => this.handleDateTimeChange((e.target as HTMLInputElement).value)}
            />
          </app-form-field>

          <app-form-field
            label="生效起始时间戳（verifiedFromMs）"
            hint="仅关联该毫秒时间戳之后的告警记录（正整数，单位 ms）。"
            .required=${true}
            .error=${this.fieldErrors.verifiedFromMs ?? ''}
          >
            <div class="datetime-row">
              <input
                type="text"
                inputmode="numeric"
                aria-label="生效起始时间戳（ms）"
                placeholder="例如 1700000000000"
                .value=${this.draftVerifiedFromMs}
                ?disabled=${this.saving}
                @input=${(e: Event) => {
                  this.draftVerifiedFromMs = (e.target as HTMLInputElement).value;
                  this.fieldErrors = { ...this.fieldErrors, verifiedFromMs: undefined };
                }}
              />
              <button
                type="button"
                class="btn-sm"
                data-action="fill-now"
                ?disabled=${this.saving}
                @click=${() => this.handleFillNow()}
              >填入当前时间</button>
            </div>
          </app-form-field>

          ${this.fieldErrors.duplicate ? html`
            <div class="banner banner--error span-2" role="alert">${this.fieldErrors.duplicate}</div>
          ` : nothing}
        </form>

        <div slot="footer" class="card-footer-group">
          <button
            type="button"
            class="btn"
            data-action="cancel-edit"
            ?disabled=${this.saving}
            @click=${() => this.closeEditor()}
          >取消</button>
          <button
            type="button"
            class="btn-primary"
            data-action="confirm-edit"
            ?disabled=${this.saving}
            @click=${() => this.handleConfirmEditor()}
          >${this.editingIndex >= 0 ? '更新条目' : '添加到列表'}</button>
        </div>
      </app-dialog>
    `;
  }

  private renderResetDialog() {
    return html`
      <app-dialog
        .open=${true}
        size="sm"
        title="确认恢复环境变量回退"
        .closable=${!this.resetting}
        .closeOnOverlay=${false}
        @app-dialog-close=${() => this.closeResetDialog()}
      >
        <p class="confirm-copy">
          将删除数据库中的 <code>hertzbeat.alert_rule_bindings</code> 覆盖记录，改回读取环境变量
          <code>SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS</code>（若未设置环境变量，则恢复为未配置状态）。
        </p>
        ${this.dirty ? html`
          <p class="confirm-copy">当前尚未保存的草稿修改将被丢弃。</p>
        ` : nothing}
        <div slot="footer" class="card-footer-group">
          <button
            type="button"
            class="btn"
            data-action="cancel-reset"
            ?disabled=${this.resetting}
            @click=${() => this.closeResetDialog()}
          >取消</button>
          <button
            type="button"
            class="btn-primary btn-danger"
            data-action="confirm-reset"
            ?disabled=${this.resetting}
            @click=${() => void this.handleConfirmReset()}
          >${this.resetting ? '恢复中…' : '确认恢复'}</button>
        </div>
      </app-dialog>
    `;
  }

  private renderRecoverEmptyDialog() {
    return html`
      <app-dialog
        .open=${true}
        size="sm"
        title="确认重置为空列表覆盖"
        .closable=${!this.saving}
        .closeOnOverlay=${false}
        @app-dialog-close=${() => this.closeRecoverEmptyDialog()}
      >
        <p class="confirm-copy">
          将向数据库写入空数组 <code>{"items":[]}</code> 以覆盖当前无法解析的配置记录，并停用环境变量回退。
        </p>
        <div slot="footer" class="card-footer-group">
          <button
            type="button"
            class="btn"
            data-action="cancel-recover-empty"
            ?disabled=${this.saving}
            @click=${() => this.closeRecoverEmptyDialog()}
          >取消</button>
          <button
            type="button"
            class="btn-primary btn-danger"
            data-action="confirm-recover-empty"
            ?disabled=${this.saving}
            @click=${() => void this.handleConfirmRecoverEmpty()}
          >${this.saving ? '重置中…' : '确认重置'}</button>
        </div>
      </app-dialog>
    `;
  }

  override render() {
    const saveButtonDisabled = this.busy || (!this.dirty && Boolean(this.saved?.hasDbOverride));
    const saveButtonLabel = this.saving
      ? '保存中…'
      : this.draftItems.length === 0
        ? '保存空列表覆盖'
        : !this.saved?.hasDbOverride
          ? '保存为数据库覆盖'
          : '保存绑定';

    return html`
      <section
        class="bindings-region"
        role="region"
        aria-label="告警规则绑定管理"
        aria-busy=${String(this.loading)}
        tabindex="-1"
      >
        <app-card>
          <div slot="header" class="card-head">
            <div class="card-head__left">
              <span>告警规则绑定</span>
              ${this.renderSourceBadges()}
            </div>
            ${this.saved ? html`
              <span class="card-head__meta">
                共 ${this.draftItems.length} / ${MAX_ALERT_RULE_BINDING_ITEMS} 条${this.hintsLoaded && this.monitorHints.length > 0 ? ` · 已加载 ${this.monitorHints.length} 个纳管监控提示` : ''}
              </span>
            ` : nothing}
          </div>

          <div class="stack">
            ${this.loading ? html`
              <div class="skeleton" role="status" aria-label="正在加载告警规则绑定"></div>
            ` : this.loadError ? html`
              <div class="banner banner--error" role="alert">${this.loadError}</div>
              ${this.loadErrorCode === 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID' && this.editable ? html`
                <div class="recovery-box">
                  <p class="recovery-box__title">损坏配置恢复操作</p>
                  <p class="recovery-box__desc">
                    若数据库中的 <code>hertzbeat.alert_rule_bindings</code> 内容已损坏，可选择以空列表覆盖修复，或删除数据库覆盖以恢复环境变量回退。
                  </p>
                  <div class="recovery-box__actions">
                    <button
                      type="button"
                      class="btn-sm danger"
                      data-action="recover-empty"
                      ?disabled=${this.busy}
                      @click=${() => this.openRecoverEmptyDialog()}
                    >重置为空列表覆盖</button>
                    <button
                      type="button"
                      class="btn-sm"
                      data-action="recover-reset"
                      ?disabled=${this.busy}
                      @click=${() => this.openResetDialog()}
                    >恢复环境变量回退</button>
                  </div>
                </div>
              ` : nothing}
              ${this.errorMessage ? html`
                <div class="banner banner--error" role="alert">${this.errorMessage}</div>
              ` : nothing}
              <div class="card-footer-group">
                <button
                  type="button"
                  class="btn"
                  data-action="retry-bindings"
                  ?disabled=${this.busy}
                  @click=${() => void this.load(true)}
                >重试</button>
              </div>
            ` : html`
              ${this.renderSourceBanner()}

              ${this.editable ? html`
                <div class="toolbar">
                  <span class="toolbar__meta">
                    配置 HertzBeat 告警规则（<code>ruleId</code>）与监控任务（<code>monitorId</code>）、指标（<code>metricId</code>）的显式绑定。
                  </span>
                  <div class="toolbar__actions">
                    ${this.draftItems.length > 0 ? html`
                      <button
                        type="button"
                        class="btn"
                        data-action="clear-draft"
                        ?disabled=${this.busy}
                        @click=${() => this.handleClearDraft()}
                      >清空列表</button>
                    ` : nothing}
                    <button
                      type="button"
                      class="btn-primary"
                      data-action="add-binding"
                      ?disabled=${this.busy || this.draftItems.length >= MAX_ALERT_RULE_BINDING_ITEMS}
                      title=${this.draftItems.length >= MAX_ALERT_RULE_BINDING_ITEMS ? `最多支持 ${MAX_ALERT_RULE_BINDING_ITEMS} 条绑定` : ''}
                      @click=${() => this.openAddDialog()}
                    >${icons.plus} 新增绑定</button>
                  </div>
                </div>
              ` : nothing}

              ${this.draftItems.length > 0 ? html`
                <div class="table-scroll">
                  <table class="bindings-table" aria-label="告警规则绑定列表">
                    <thead>
                      <tr>
                        <th scope="col">告警规则 ID</th>
                        <th scope="col">监控任务</th>
                        <th scope="col">告警指标</th>
                        <th scope="col">生效起始时间</th>
                        ${this.editable ? html`<th scope="col">操作</th>` : nothing}
                      </tr>
                    </thead>
                    <tbody>
                      ${this.draftItems.map((item, index) => html`
                        <tr data-binding-key="${item.ruleId}:${item.monitorId}">
                          <td><span class="cell-main mono">${item.ruleId}</span></td>
                          <td>${this.renderMonitorCell(item.monitorId)}</td>
                          <td>${this.renderMetricCell(item.metricId)}</td>
                          <td>
                            <div class="cell-main">${formatMsDisplay(item.verifiedFromMs)}</div>
                            <div class="cell-sub mono">${item.verifiedFromMs}</div>
                          </td>
                          ${this.editable ? html`
                            <td>
                              <div class="row-actions">
                                <button
                                  type="button"
                                  class="btn-sm"
                                  data-action="edit-binding"
                                  ?disabled=${this.busy}
                                  @click=${() => this.openEditDialog(index)}
                                >编辑</button>
                                <button
                                  type="button"
                                  class="btn-sm danger"
                                  data-action="delete-binding"
                                  ?disabled=${this.busy}
                                  @click=${() => this.handleDeleteRow(index)}
                                >删除</button>
                              </div>
                            </td>
                          ` : nothing}
                        </tr>
                      `)}
                    </tbody>
                  </table>
                </div>
              ` : this.renderEmptyState()}

              ${this.errorMessage ? html`
                <div class="banner banner--error" role="alert">${this.errorMessage}</div>
              ` : nothing}
            `}
          </div>

          ${!this.loading && !this.loadError && this.saved && this.editable ? html`
            <div slot="footer" class="card-footer-bar">
              <div class="card-footer-group">
                <button
                  type="button"
                  class="btn-danger-outline"
                  data-action="reset-bindings"
                  ?disabled=${this.busy || !this.saved.hasDbOverride}
                  title=${this.saved.hasDbOverride ? '删除数据库覆盖，恢复环境变量回退' : '当前未启用数据库覆盖'}
                  @click=${() => this.openResetDialog()}
                >恢复环境变量回退</button>
              </div>
              <div class="card-footer-group">
                ${this.dirty ? html`
                  <button
                    type="button"
                    class="btn"
                    data-action="discard-draft"
                    ?disabled=${this.busy}
                    @click=${() => this.handleDiscardDraft()}
                  >放弃修改</button>
                ` : nothing}
                <button
                  type="button"
                  class="btn-primary"
                  data-action="save-bindings"
                  ?disabled=${saveButtonDisabled}
                  @click=${() => void this.handleSave()}
                >${icons.save} ${saveButtonLabel}</button>
              </div>
            </div>
          ` : nothing}
        </app-card>
      </section>

      ${this.editorOpen ? this.renderEditorDialog() : nothing}
      ${this.resetDialogOpen ? this.renderResetDialog() : nothing}
      ${this.recoverEmptyDialogOpen ? this.renderRecoverEmptyDialog() : nothing}
    `;
  }
}
