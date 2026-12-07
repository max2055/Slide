import { sharedFieldStyles } from '../../styles/shared-field-styles.ts';
import { LitElement, html, css, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import './app-card.js';
import './app-data-table.js';
import './app-badge.js';
import './app-dialog.js';
import type { AppDialog } from './app-dialog.js';
import './template-binding-detail-dialog.js';
import { nativeTrialPassed, trialResultItemKey as itemKey } from './template-trial-result-dialog.js';
export { nativeTrialPassed } from './template-trial-result-dialog.js';
import { metricName } from './resource-metric-summary.js';
import { metricDisplayName } from './metric-display.js';
import { renderCollectionStatus, collectionFactsStyles } from './metric-collection-status.js';
import { collectionLayoutStyles } from './collection-layout-styles.js';
import { showToast } from './app-toast-container.js';
import {
  applyTemplateBinding, collectTemplateBindingNow, getMetricTemplateVersion, listMetricTemplates, metricError,
  probeTemplateBinding, previewTemplateBinding, previewTemplateUnbind, readCollectionStatus, readTemplateBinding, readTemplateCollectTask,
  readTemplateOperation,
  formatTemplateDuration, statusLabel, trialTemplateBinding, MetricRequestError,
  type CollectionStatus, type TemplateApplyResult, type TemplateBindingStatus,
  type TemplateCatalogPage, type TemplateCollectResult, type TemplatePin, type TemplatePreview,
  type TemplateSummary, type TemplateUnbindImpact,
  type TemplateTrial, type TemplateVersionDetail,
} from './metric-api.js';
import { type Overrides } from './metric-policy-fields.js';

const labels: Record<string, string> = {
  collect: '采集', derive: '派生', disabled: '已停用', unsupported: '不支持', capability_unknown: '能力待验证',
  supported: '支持', unknown: '待验证', published: '已发布', retired: '已退役',
  draft: '草稿', active: '启用', deprecated: '已弃用', archived: '已归档',
  settings_disabled: '采集开关已停用', metric_disabled: '指标已停用',
  capability_unsupported: '当前版本能力不支持',
  default: '模板默认', override: '本资源覆盖', target_version_incompatible: '目标版本不兼容',
};
const label = (value: string | undefined) => value ? labels[value] ?? '待确认' : '未知';
const checkReasons = {
  capability_unknown: '暂未验证',
  capability_unsupported: '当前资源不支持',
  settings_disabled: '采集已停用',
  metric_disabled: '监控项已停用',
} as const;
const settingLabels = {
  enabled: '采集策略开关',
  interval_ms: '默认采集周期',
  timeout_ms: '采集超时',
  stale_after_ms: '样本过期阈值',
  max_counter_gap_ms: '累计计数最大间隔',
  max_rows: '单次读取行数上限',
  max_concurrency: '采集并发上限',
  max_series_per_resource: '每资源序列上限',
} as const;
const settingSourceLabels = {
  resource: '本资源覆盖', group: '策略组', template: '模板默认', package: '采集包默认', platform: '平台默认',
} as const;
const settingKeys = Object.keys(settingLabels) as Array<keyof typeof settingLabels>;
const policyColumns = [{ key: 'name', label: '项目' }, { key: 'value', label: '生效值' }, { key: 'source', label: '来源' }];
const formatValue = (value: unknown): string => {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'object') {
    const record = value as { value?: unknown };
    if ('value' in record) return String(record.value);
    return JSON.stringify(value);
  }
  return String(value);
};
const pinKey = (pin: TemplatePin) => `${pin.template_id}@${pin.version}`;
/** Key order is not part of an intent; two renderings of one configuration must compare equal. */
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .map(key => [key, canonical((value as Record<string, unknown>)[key])]))
    : value;
/** One apply intent per exact configuration; `pending` means its outcome is unconfirmed. */
interface IntentRecord { key: string; intent: string; pending: boolean }

/**
 * Apply intents written during this page load. `sessionStorage` may reject a
 * write (quota, privacy mode); the exact key must still be queryable in this
 * tab, so memory is the fallback. It does not survive a browser restart, which
 * is an explicit recoverable boundary rather than a silent forget.
 */
const intentMemory = new Map<string, IntentRecord[]>();
const intentStorageMessage = '发布意图无法写入会话存储，只能在当前标签页内查询；刷新浏览器页面后无法恢复，请勿重复发布。';
/** Without a durable copy there is no safe recovery, so the write is never sent. */
const intentStorageRefusal = '无法把发布意图写入会话存储，已在发送前拒绝本次发布，未写入任何配置；修改仍保留在页面中。请恢复浏览器存储后重试。';
const intentCorruptMessage = '已存储的发布意图记录损坏，无法安全判断上次发布结果；已停止发送写请求。请清理该资源的本地会话记录或换用新标签页后重试。';
/** Without a signed session there is no stable principal an intent could be recovered for. */
const intentPrincipalMessage = '无法确认当前登录主体，已在发送前拒绝本次发布，未写入任何配置；修改仍保留在页面中。请重新登录后重试。';
/** One browser tab owns this map; a suite that simulates many tabs resets it per case. */
export function resetIntentMemory() { intentMemory.clear(); }

/* --- immediate collection ------------------------------------------------- */

export const collectStateLabels: Record<string, string> = {
  accepted: '已受理，等待执行', running: '执行中', completed: '任务已完成',
  failed: '任务失败', cancelled: '已取消', unknown: '结果未知', absent: '没有该请求的记录',
};
export const collectOutcomeLabels: Record<string, string> = {
  sampled: '已写入本次正式样本', no_samples: '任务完成但本次没有样本',
  failed: '未产生正式样本', cancelled: '已取消', unknown: '结果未知，不能当作成功',
};
const collectTerminal = (state: string) => ['completed', 'failed', 'cancelled'].includes(state);
/** The key is written before the request; without that record an unknown outcome is unrecoverable. */
const collectStorageKey = (principal: string, refKey: string) => `slide.metric-collect.v1:${principal}:${refKey}`;
const collectStorageRefusal = '无法把采集请求写入会话存储，已在发送前拒绝本次采集，未创建任何任务；请恢复浏览器存储或换用新标签页后重试。';
const collectPrincipalMessage = '无法确认当前登录主体，已在发送前拒绝本次采集；请重新登录后重试。';
const collectCorruptMessage = '已存储的采集请求记录损坏，无法安全判断上次请求的结果；已停止发送新的采集请求。请清理该资源的本地会话记录后重试。';

/**
 * The principal of the signed session, from the access token the server issued.
 * The cached `user` profile is not used: it can be missing or corrupt while the
 * session is still valid, and a per-instance random token would silently change
 * the recovery key on every remount. `null` means no reliable identity.
 */
function sessionPrincipal(): string | null {
  let token: string | null;
  try { token = localStorage.getItem('token'); } catch { return null; }
  const part = token?.split('.')[1];
  if (!part) return null;
  try {
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4))) as { userId?: unknown };
    return typeof payload.userId === 'number' && Number.isSafeInteger(payload.userId) && payload.userId > 0
      ? `user-${payload.userId}` : null;
  } catch { return null; }
}

/**
 * Per-rejection messages. The server answers with one stable code and, for a
 * conflict, the exact item/setting; nothing here re-derives a decision the
 * backend did not make.
 */
export function nativeError(error: unknown): string {
  if (error instanceof MetricRequestError) {
    const codes: Record<string, string> = {
      PREFLIGHT_CANONICAL_CONFLICT: '多个模板提供同一指标，不能由后选择的模板覆盖；请取消其中一个模板后再检查。',
      RESOLVE_SETTING_CONFLICT: '所选模板的采集设置不一致。请在模板或采集策略里调整后再检查。',
      PREFLIGHT_VERSION_MISSING: '所选监控模板不存在或已失效，请重新选择。',
      PREFLIGHT_VERSION_RETIRED: '所选监控模板已停用，请重新选择可用模板。',
      PREFLIGHT_CONTENT_HASH_MISMATCH: '监控模板内容已更新，请重新加载并选择模板。',
      CANDIDATE_RELEASE_UNAVAILABLE: '该模板引用的采集实现未安装，不能应用。',
      CANDIDATE_IMPLEMENTATION_UNAVAILABLE: '该模板缺少可用的采集实现，不能应用。',
      CANDIDATE_TEMPLATE_NOT_EXECUTABLE: '该监控模板不适用于当前对象，请选择适配当前对象的模板。',
      CANDIDATE_UNIT_MISMATCH: '模板指标单位与采集实现不一致，不能应用。',
      CANDIDATE_DIMENSION_INVALID: '模板指标维度与采集实现不一致，不能应用。',
      CANDIDATE_METRIC_UNDEFINED: '模板引用了未定义的指标，不能应用。',
      RESOLVE_PARAMETER_TYPE: '参数类型不正确，请检查覆盖值。',
      RESOLVE_PARAMETER_RANGE: '参数超出允许范围，请检查覆盖值。',
      RESOLVE_PARAMETER_UNKNOWN: '参数不属于所选模板，请重新选择模板。',
      TEMPLATE_BINDING_NOT_EXECUTABLE: '当前配置还不能试采，请重新检查后查看原因。',
      TEMPLATE_BINDING_BUSY: '此资源正在试采，请稍后再试。',
      TEMPLATE_BINDING_ALREADY_BOUND: '此对象已建立配置绑定，请重新加载后继续。',
      TEMPLATE_BINDING_PROBE_FAILED: '无法从当前对象取得采集能力证据，未写入任何配置；请检查连接与权限后重试。',
      CAPABILITY_EVIDENCE_EXPIRED: '对象的采集能力证据已过期，请重新检查配置。',
      CAPABILITY_EVIDENCE_INVALID: '已存储的采集能力证据无效，不能用于启用；请重新检查配置。',
      CAPABILITY_EVIDENCE_UNAVAILABLE: '暂时无法读取采集能力证据，请稍后重新检查。',
      TEMPLATE_BINDING_RECEIPT_INVALID: '试采凭证已失效或已被使用，请重新检查并试采。',
      TEMPLATE_BINDING_LEGACY_CANDIDATE: '此资源的监控配置尚未完成转换。',
      TEMPLATE_BINDING_RESOURCE_NOT_FOUND: '资源不存在或已被删除。',
      TRANSACTION_BINDING_MISSING: '此资源尚无已发布的基础配置，应用模板需要先建立资源绑定；未写入任何变更。',
      TRANSACTION_REVISION_CONFLICT: '配置已被他人更新，请重新加载后再次检查。',
      TRANSACTION_OPERATION_CONFLICT: '操作键已被另一个意图使用，请重新检查生成新的操作。',
      TRANSACTION_DEPENDENCY_CHANGED: '资源、权限或配置依赖已变化，请重新加载并检查、试采。',
      TRANSACTION_CANCELLED: '操作已取消，未写入变更。',
      TRANSACTION_RECEIPT_EXPIRED: '试采凭证已过期，请重新检查并试采。',
      TRANSACTION_RECEIPT_NOT_FOUND: '找不到对应的试采凭证，请重新试采。',
      TRANSACTION_RECEIPT_INVALID: '试采凭证无效，请重新试采。',
      TRANSACTION_RECEIPT_MISMATCH: '试采凭证与当前所选模板不一致，请重新试采。',
      TRANSACTION_RECEIPT_ITEMS_INVALID: '试采凭证的必要项与所选模板不一致，请重新试采。',
      TRANSACTION_RECEIPT_TIME_INVALID: '试采时间不合法，请重新试采。',
      TRANSACTION_BINDING_UNAVAILABLE: '资源绑定暂时不可读，请重新加载后重试。',
      TRANSACTION_BINDING_INVALID: '资源绑定数据无效，未写入任何变更。',
      TRANSACTION_BINDING_IDENTITY: '请求的资源与绑定不一致，未写入任何变更。',
      TEMPLATE_OPERATION_FAILED: '无法确认发布结果，请稍后查询发布结果；不要直接重复发布。',
    };
    if (error.code && codes[error.code]) return codes[error.code];
    if (error.code && error.code.startsWith('CANDIDATE_')) return '所选监控模板无法在当前对象执行，请检查模板与采集实现。';
    if (error.code && error.code.startsWith('PREFLIGHT_')) return '所选监控模板校验未通过，请重新选择模板。';
    if (error.code && error.code.startsWith('RESOLVE_')) return '参数或模板设置无法解析，请检查覆盖和冲突项。';
  }
  return metricError(error);
}
@customElement('native-template-configuration')
export class NativeTemplateConfiguration extends LitElement {
  @property() resourceType = 'instance';
  @property({ type: Number }) resourceId = 0;
  @property({ type: Boolean }) connectionPending = false;

  @state() private binding: TemplateBindingStatus | null = null;
  @state() private collection: CollectionStatus | null = null;
  @state() private canManage = false;
  @state() private loaded = false;
  @state() private busy = false;
  @state() private error = '';
  @state() private statusError = '';
  private statusRequest = 0;
  private polling = false;
  @state() private pollLimitReached = false;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private pollCount = 0;
  private generation = 0;
  /**
   * Changes with every edit, discard, repin, resource load and access event. A
   * response is projected only onto the exact draft version that asked for it;
   * an edit during an in-flight preview/trial/apply makes that answer stale,
   * including `previewStale=false` and `trialReady=true` transitions.
   */
  private draftVersion = 0;

  // Catalog: the full authorized catalog is paged, never truncated to one page.
  @state() private templates: TemplateSummary[] = [];
  @state() private nextCursor: string | null = null;
  @state() private catalogQuery = '';
  @state() private showAllResourceTemplates = false;
  @state() private catalogError = '';
  @state() private catalogLoading = false;
  private catalogTimer?: ReturnType<typeof setTimeout>;
  private catalogGeneration = 0;

  // One exact pin per selected template; versions are published/retired only.
  @state() private selected: TemplatePin[] = [];
  @state() private unbindImpact: TemplateUnbindImpact | null = null;
  @state() private unbindError = '';
  @state() private removalOpen = false;
  @state() private runOpen = false;
  @state() private checkOpen = false;
  @state() private trialOpen = false;
  @state() private trialError = '';
  @state() private detailPin: TemplatePin | null = null;
  @state() private detailLoading = false;
  private detailRequest = 0;
  @state() private names: Record<string, string> = {};
  @state() private details: Record<string, TemplateVersionDetail> = {};
  @state() private detailError = '';

  // The resource-level override set sent as `overrides`; parameters are per template.
  @state() private settings: Overrides = {};
  @state() private parameters: Record<string, Record<string, number | string | boolean>> = {};
  @state() private metricToggles: Record<string, 'inherit' | 'enable' | 'disable'> = {};
  @state() private groupId = '';

  @state() private preview: TemplatePreview | null = null;
  @state() private previewStale = false;
  @state() private previewIssue: { code: string; message: string; details: Record<string, unknown> } | null = null;
  @state() private probeError = '';
  @state() private trial: TemplateTrial | null = null;
  @state() private dirty = false;
  private draftBaseRevision: number | null = null;
  @state() private remoteRevisionConflict = false;
  @state() private applyResult: { revision: number; replayed: boolean } | null = null;
  @state() private discardPending = false;
  private afterDiscard: (() => void) | null = null;

  /**
   * Apply intents whose outcome was never confirmed. They are tracked per exact
   * intent (never per button state), survive an edit, a reload or a resource
   * switch, and are only released by a journal answer: committed, or absent
   * (which proves nothing was recorded). A new edit is a new intent and leaves
   * the old one pending under its own key.
   */
  @state() private unresolved: IntentRecord[] = [];
  /** A storage write failed: the key is tracked in this tab only (never silently forgotten). */
  @state() private intentStorageLimited = false;
  /** Stored intent records are unreadable: no write may be sent without safe tracking. */
  @state() private intentStorageError = '';

  /** The last queryable manual-collection task for this resource. */
  @state() private collectResult: TemplateCollectResult | null = null;
  @state() private collectBusy = false;
  @state() private collectError = '';
  /** A request key whose outcome is not terminal yet; every query/retry uses exactly this key. */
  @state() private collectPendingKey: string | null = null;
  @state() private collectStorageError = '';
  private collectTimer?: ReturnType<typeof setTimeout>;
  private collectPolls = 0;
  private collectGeneration = 0;

  private readonly accessChanged = () => {
    clearTimeout(this.catalogTimer);
    this.catalogGeneration++; this.generation++; this.draftVersion++; this.stopPolling();
    this.stopCollectPolling(); this.collectPendingKey = null; this.collectResult = null; this.collectBusy = false;
    this.resetDialogs();
    this.binding = null; this.collection = null; this.canManage = false; this.busy = false;
    this.preview = null; this.trial = null; this.selected = [];
    // Intents are keyed by the current principal + resource: a session switch
    // reads the new principal's records and never projects the old one's.
    this.unresolved = this.storedIntents().filter(entry => entry.pending);
    this.loaded = false; this.dirty = false; this.error = '权限或登录状态已变更，请重新读取采集配置';
  };
  private readonly navigate = (event: Event) => {
    if (!this.dirty) return;
    event.stopImmediatePropagation(); event.preventDefault();
    const detail = (event as CustomEvent).detail;
    this.confirmDiscard(() => window.dispatchEvent(new CustomEvent('slide-navigate', { detail })));
  };
  private readonly beforeUnload = (event: BeforeUnloadEvent) => { if (this.dirty) { event.preventDefault(); event.returnValue = ''; } };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener('beforeunload', this.beforeUnload);
    window.addEventListener('slide-navigate', this.navigate, true);
    window.addEventListener('slide-permissions-loaded', this.accessChanged);
    window.addEventListener('slide-session-expired', this.accessChanged);
  }
  override disconnectedCallback() {
    this.stopPolling(); this.stopCollectPolling(); clearTimeout(this.catalogTimer);
    this.catalogGeneration++; this.generation++;
    window.removeEventListener('beforeunload', this.beforeUnload);
    window.removeEventListener('slide-navigate', this.navigate, true);
    window.removeEventListener('slide-permissions-loaded', this.accessChanged);
    window.removeEventListener('slide-session-expired', this.accessChanged);
    super.disconnectedCallback();
  }
  override willUpdate(changes: Map<string, unknown>) {
    if (changes.has('connectionPending') && this.connectionPending) {
      const dirty = this.dirty; this.invalidate(false); this.dirty = dirty;
    }
    if (changes.has('resourceId') || changes.has('resourceType')) void this.load();
  }

  static componentStyles = [sharedBtnStyles, css`
    :host{display:block;min-width:0;color:var(--text)}
    .actions{display:flex;flex-wrap:wrap;gap:var(--space-sm);margin-block:var(--space-md)}
    .scroll{overflow:auto;max-width:100%} app-data-table{min-width:36rem}
    input{box-sizing:border-box;width:100%;color:var(--text);background:var(--bg);border:1px solid var(--border);border-radius:var(--radius-sm);padding:var(--space-sm)}
    .error{color:var(--danger)} p{overflow-wrap:anywhere} pre{white-space:pre-wrap;overflow-wrap:anywhere}
    .catalog-controls,.catalog-footer,.flow-bar{display:flex;align-items:center;flex-wrap:wrap;justify-content:space-between;gap:var(--space-md)}
    .catalog-controls{justify-content:flex-start;margin-block:var(--space-md)}
    .catalog-controls input[type=search]{width:min(100%,22rem)}
    .catalog-footer{margin-top:var(--space-md)}
    .check{display:inline-flex;align-items:center;gap:var(--space-xs);white-space:nowrap}
    input[type=checkbox]{width:auto;min-width:auto;padding:0;margin:0;accent-color:var(--accent)}
    .table-name{overflow-wrap:anywhere}
    .flow-bar p{margin:0}.flow-bar .actions{margin:0}
    .configuration-stack,.run-details{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--space-md)}
    .state-card .actions{margin:0}
    .run-details app-card{margin:0}
    .policy-caption{margin-bottom:var(--space-sm)}
    .policy-overrides{margin-top:var(--space-md)}
    .check-report{display:grid;gap:var(--space-lg)}
    .check-section{display:grid;gap:var(--space-sm)}
    .check-result{padding:var(--space-md) var(--space-lg);border-left:3px solid var(--accent);background:var(--bg-accent);border-radius:var(--radius-sm)}
    .check-result[data-attention]{border-color:var(--warn);background:var(--warn-subtle)}
    .check-result p{margin-top:var(--space-xs)}
    .check-report .scroll app-data-table{min-width:0}
    .check-report td{overflow-wrap:anywhere}
    .check-technical{border-top:1px solid var(--border);padding-top:var(--space-md)}
    .check-technical summary{color:var(--accent-text);font-weight:600}
    .facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr));gap:var(--space-md)}
    .facts div{min-width:0}.facts dt{color:var(--muted);font-size:var(--text-sm)}.facts dd{margin:0}
  `];

  private refKey() { return `${this.resourceType}:${this.resourceId}`; }
  private baseRevision() { return this.draftBaseRevision ?? this.binding?.revision ?? 0; }
  private canWrite() { return this.canManage && !this.connectionPending; }
  /** The exact intent the current draft would apply; 0 is an unbound resource. */
  private firstBinding() { return this.binding?.source === 'unbound'; }
  private savedWithoutEnabling() {
    const binding = this.binding;
    return binding?.source === 'template' && binding.template_pins.length > 0
      && binding.configuration?.overrides.enabled === 'disable' && binding.pending?.plan.settings.enabled === false;
  }
  private currentPending() { return this.pendingFor(this.intentIdentity()); }

  private async load() {
    this.stopPolling();
    this.clearTimeoutSearch();
    const generation = ++this.generation;
    this.draftVersion++;
    this.binding = null; this.collection = null; this.canManage = false; this.loaded = false;
    this.preview = null; this.previewStale = false; this.previewIssue = null; this.trial = null;
    this.resetDialogs();
    this.selected = []; this.settings = {}; this.parameters = {}; this.metricToggles = {}; this.groupId = '';
    this.detailError = ''; this.error = ''; this.statusError = ''; this.dirty = false;
    this.draftBaseRevision = null; this.remoteRevisionConflict = false;
    this.details = {};
    this.applyResult = null; this.busy = false;
    this.stopCollectPolling();
    this.collectResult = null; this.collectBusy = false; this.collectError = '';
    this.collectStorageError = ''; this.collectPendingKey = null; this.collectPolls = 0;
    this.unresolved = this.storedIntents().filter(entry => entry.pending);
    if (!Number.isSafeInteger(this.resourceId) || this.resourceId <= 0) return;
    this.busy = true;
    try {
      const [binding, status, page] = await Promise.all([
        readTemplateBinding(this.resourceType, this.resourceId),
        readCollectionStatus(this.resourceType, this.resourceId),
        listMetricTemplates({ resource_type: this.showAllResourceTemplates ? undefined : this.resourceType, limit: 20 }),
      ]);
      if (generation !== this.generation) return;
      this.binding = binding; this.collection = status; this.canManage = status.can_manage;
      this.templates = page.templates; this.nextCursor = page.next_cursor;
      this.names = Object.fromEntries(page.templates.map(entry => [entry.template_id, entry.name]));
      this.seedFromBinding(binding);
      for (const pin of this.displayedPins()) void this.ensureDetail(pin);
      this.loaded = true;
      // Background recovery lookups never block the editor: a user edit made
      // while one is in flight must be possible and must survive its answer.
      this.busy = false;
      await this.restorePending(generation);
      if (generation !== this.generation) return;
      // A stored manual-collection key is queried, never re-sent.
      await this.restoreCollect(generation);
      if (generation !== this.generation) return;
      if (binding.source === 'template' && !this.terminal(status)) this.startPolling();
    } catch (error) {
      if (generation === this.generation) this.error = `采集配置读取失败。${nativeError(error)}`;
    } finally { if (generation === this.generation) this.busy = false; }
  }
  /**
   * Seed the editor from the stored per-resource choice. It is the only
   * lossless source: the resolved plan cannot say which value was inherited
   * from a template and which the operator set on this resource, so seeding
   * from it would silently drop explicit values on the next save.
   */
  private seedFromBinding(binding: TemplateBindingStatus) {
    this.draftBaseRevision = binding.revision ?? 0;
    this.remoteRevisionConflict = false;
    this.selected = binding.template_pins.map(pin => ({ ...pin }));
    const overrides = binding.configuration?.overrides ?? {};
    const { metrics, template_parameters: parameters, ...settings } = overrides as {
      metrics?: unknown; template_parameters?: unknown; [key: string]: unknown;
    };
    this.settings = settings as Overrides;
    this.metricToggles = (metrics && typeof metrics === 'object' ? structuredClone(metrics) : {}) as
      Record<string, 'inherit' | 'enable' | 'disable'>;
    this.parameters = (parameters && typeof parameters === 'object' ? structuredClone(parameters) : {}) as
      Record<string, Record<string, number | string | boolean>>;
    this.groupId = binding.configuration?.group_id ?? '';
  }
  private clearTimeoutSearch() {
    clearTimeout(this.catalogTimer);
    this.catalogGeneration++;
  }
  private effectivePins(): TemplatePin[] {
    const binding = this.binding;
    if (!binding) return [];
    return binding.effective?.template_pins
      ?? (binding.application?.status === 'applied' && binding.application.applied_revision === binding.revision
        ? binding.template_pins : []);
  }
  private displayedPins() {
    return [...new Map([...this.effectivePins(), ...(this.binding?.template_pins ?? []), ...this.selected]
      .map(pin => [pinKey(pin), pin])).values()];
  }
  private formalForPublished(status: CollectionStatus | null) {
    const revision = this.binding?.revision;
    return revision != null && status?.binding.state === 'bound' && status.binding.published_revision === revision
      && status.binding.application === 'applied' && status.binding.applied_revision === revision;
  }
  private terminal(status: CollectionStatus) {
    if (status.binding.state !== 'bound' || status.binding.published_revision !== this.binding?.revision) return false;
    return status.binding.application === 'failed' || (this.formalForPublished(status)
      && (status.effective_enabled.enabled === false || ['ready', 'available', 'failed'].includes(status.formal_visibility.state)));
  }
  private stopPolling() { clearTimeout(this.pollTimer); this.pollTimer = undefined; this.polling = false; }
  private startPolling() { this.stopPolling(); this.pollCount = 0; this.pollLimitReached = false; this.polling = true; this.schedulePoll(); }
  private schedulePoll() {
    this.pollTimer = setTimeout(() => void this.refreshStatus(), this.pollCount < 15 ? 2000 : 5000);
  }
  private async refreshStatus() {
    const generation = this.generation, request = ++this.statusRequest;
    this.statusError = '';
    try {
      const [status, latestBinding] = await Promise.all([
        readCollectionStatus(this.resourceType, this.resourceId),
        readTemplateBinding(this.resourceType, this.resourceId).catch(() => null),
      ]);
      if (request !== this.statusRequest || generation !== this.generation || !this.isConnected) return;
      this.collection = status;
      if (latestBinding) {
        if (this.dirty) {
          // Never advance expected_revision under unsaved draft edits; surface conflict instead.
          if ((latestBinding.revision ?? 0) !== this.baseRevision()) {
            this.remoteRevisionConflict = true;
          } else {
            this.binding = latestBinding;
          }
        } else {
          const revChanged = (latestBinding.revision ?? 0) !== this.baseRevision();
          this.binding = latestBinding;
          if (revChanged) {
            this.seedFromBinding(latestBinding);
            for (const pin of this.displayedPins()) void this.ensureDetail(pin);
          }
        }
      }
      if (this.terminal(status)) {
        this.pollLimitReached = false;
        this.stopPolling();
        return;
      }
      if (this.polling && ++this.pollCount >= 45) { this.pollLimitReached = true; this.stopPolling(); return; }
      if (this.polling) this.schedulePoll();
    } catch (error) {
      if (request !== this.statusRequest || generation !== this.generation) return;
      if (error instanceof MetricRequestError && [401, 403, 404].includes(error.status)) { this.accessChanged(); return; }
      this.collection = null;
      this.statusError = '采集状态读取失败';
      this.stopPolling();
    }
  }

  /* --- catalog ------------------------------------------------------------ */

  private searchCatalog(value: string) {
    this.catalogQuery = value; this.catalogError = '';
    clearTimeout(this.catalogTimer);
    this.catalogTimer = setTimeout(() => void this.loadCatalog(true), 300);
  }
  private async loadCatalog(reset: boolean) {
    const generation = ++this.catalogGeneration;
    this.catalogLoading = true; this.catalogError = '';
    try {
      const page: TemplateCatalogPage = await listMetricTemplates({ query: this.catalogQuery.trim() || undefined,
        resource_type: this.showAllResourceTemplates ? undefined : this.resourceType,
        cursor: reset ? undefined : this.nextCursor ?? undefined, limit: 20 });
      if (generation !== this.catalogGeneration) return;
      const merged = reset ? page.templates : [...this.templates,
        ...page.templates.filter(entry => !this.templates.some(existing => existing.template_id === entry.template_id))];
      this.templates = merged; this.nextCursor = page.next_cursor;
      this.names = { ...this.names, ...Object.fromEntries(page.templates.map(entry => [entry.template_id, entry.name])) };
    } catch (error) {
      if (generation === this.catalogGeneration) {
        if (error instanceof MetricRequestError && [401, 403].includes(error.status)) this.accessChanged();
        this.catalogError = nativeError(error);
      }
    } finally { if (generation === this.catalogGeneration) this.catalogLoading = false; }
  }

  private selectedPin(templateId: string) { return this.selected.find(pin => pin.template_id === templateId) ?? null; }
  private publishedVersions(template: TemplateSummary) { return template.versions.filter(version => version.status === 'published'); }
  private toggleTemplate(template: TemplateSummary, checked: boolean) {
    if (!checked) {
      this.selected = this.selected.filter(pin => pin.template_id !== template.template_id);
      this.invalidate(false);
      return;
    }
    const bound = this.binding?.template_pins.find(pin => pin.template_id === template.template_id);
    if (bound) { this.selected = [...this.selected, bound]; this.invalidate(false); return; }
    const versions = this.publishedVersions(template);
    if (!versions.length) { this.error = '该模板尚未配置可用监控项，不能选择。'; return; }
    // The template's own current pointer is the data-driven default, never the
    // first row of the list.
    const current = versions.find(version => version.version === template.current_published_version) ?? versions[versions.length - 1];
    this.changeVersion(template, current.version);
  }
  private changeVersion(template: TemplateSummary, version: number) {
    const chosen = this.publishedVersions(template).find(entry => entry.version === version);
    if (!chosen) return;
    const pin = { template_id: template.template_id, version: chosen.version, content_hash: chosen.content_hash };
    this.selected = [...this.selected.filter(entry => entry.template_id !== template.template_id), pin];
    this.names = { ...this.names, [template.template_id]: template.name };
    this.error = '';
    void this.ensureDetail(pin);
    this.invalidate(false);
  }
  private resetDialogs() {
    this.detailRequest++;
    this.detailPin = null; this.detailLoading = false; this.detailError = '';
    this.checkOpen = false; this.trialOpen = false; this.runOpen = false;
    this.trialError = ''; this.removalOpen = false; this.unbindImpact = null; this.unbindError = '';
  }

  private async ensureDetail(pin: TemplatePin) {
    const key = pinKey(pin);
    if (this.details[key]) return this.details[key];
    const generation = this.generation;
    try {
      const detail = await getMetricTemplateVersion(pin.template_id, pin.version);
      if (generation !== this.generation) return null;
      this.details = { ...this.details, [key]: detail };
      if (detail.template_name) this.names = { ...this.names, [pin.template_id]: detail.template_name };
      return detail;
    } catch { return null; }
  }

  private async openDetail(pin: TemplatePin) {
    const request = ++this.detailRequest;
    this.detailPin = pin; this.detailError = ''; this.detailLoading = !this.details[pinKey(pin)];
    if (!await this.ensureDetail(pin) && request === this.detailRequest) this.detailError = '暂时无法读取模板详情，请重试。';
    if (request === this.detailRequest) this.detailLoading = false;
  }

  private removedPublishedPins() {
    return (this.binding?.template_pins ?? []).filter(pin => !this.selectedPin(pin.template_id));
  }

  private removedEffectivePins() {
    return this.effectivePins().filter(pin => !this.selectedPin(pin.template_id));
  }

  /* --- overrides ---------------------------------------------------------- */

  private overrides(): Record<string, unknown> {
    if (this.removingAll()) return { enabled: 'disable' };
    const overrides: Record<string, unknown> = { ...this.settings };
    const removed = this.removedPublishedPins();
    const selectedDetails = this.selected.map(pin => this.details[pinKey(pin)]);
    const metricKeys = (details: TemplateVersionDetail[]) => new Set(details.flatMap(detail =>
      detail.items.map(({ canonical_metric: metric }) => `${metric.id}@${metric.semantic_version}`)));
    const removedKeys = metricKeys(removed.map(pin => this.details[pinKey(pin)]).filter(Boolean));
    const keptKeys = metricKeys(selectedDetails.filter(Boolean));
    const metrics = Object.fromEntries(Object.entries(this.metricToggles).filter(([key, value]) =>
      value !== 'inherit' && (!removedKeys.has(key) || keptKeys.has(key) || selectedDetails.some(detail => !detail))));
    if (Object.keys(metrics).length) overrides.metrics = metrics;
    const parameters = Object.fromEntries(Object.entries(this.parameters)
      .filter(([templateId]) => this.selectedPin(templateId))
      .map(([templateId, values]) => [templateId, { ...values }])
      .filter(([, values]) => Object.keys(values as Record<string, unknown>).length));
    if (Object.keys(parameters).length) overrides.template_parameters = parameters;
    return overrides;
  }
  private requestBody() {
    return { expected_revision: this.baseRevision(), template_pins: this.selected.map(pin => ({ ...pin }))
      .sort((left, right) => left.template_id < right.template_id ? -1 : left.template_id > right.template_id ? 1 : 0),
      overrides: this.overrides(), group_id: this.removingAll() ? null : this.groupId || null };
  }
  private invalidate(keepPreview: boolean) {
    this.removalOpen = false; this.unbindImpact = null; this.unbindError = ''; this.trialError = '';
    this.probeError = '';
    this.draftVersion++;
    this.trial = null; this.applyResult = null; this.dirty = true; this.error = '';
    if (!keepPreview) { this.preview = null; this.previewStale = false; this.previewIssue = null; }
    else if (this.preview) this.previewStale = true;
    // An unconfirmed application is not a draft: editing, discarding or reloading
    // never clears it. Only a journal answer does (see `lookup`).
  }
  private removingAll() { return this.selected.length === 0 && this.removedPublishedPins().length > 0; }
  private disabledDraft() { return this.settings.enabled === 'disable' || this.removingAll(); }

  private async beginApply() {
    if (this.currentPending()) { await this.applyFlow(); return; }
    if (!this.applyReady() || this.busy || !this.canWrite() || this.remoteRevisionConflict) return;
    const removed = this.removedPublishedPins();
    if (!removed.length && !this.removedEffectivePins().length) { await this.applyFlow(); return; }

    const binding = this.binding;
    const generation = this.generation, draft = this.draftVersion, principal = sessionPrincipal();
    const current = () => this.isConnected && generation === this.generation && draft === this.draftVersion
      && principal === sessionPrincipal() && this.canWrite() && !this.remoteRevisionConflict
      && binding?.revision === this.binding?.revision;
    this.unbindImpact = null; this.unbindError = ''; this.busy = true;
    try {
      if (removed.length && binding?.revision && binding.pending) {
        const impact = await previewTemplateUnbind(this.resourceType, this.resourceId, {
          expected_revision: binding.revision, expected_identity: binding.pending.resolution_identity, remove_pins: removed,
        });
        if (current()) this.unbindImpact = impact;
      }
      if (current()) this.removalOpen = true;
    } catch (error) {
      if (current()) this.unbindError = `无法确认移除模板的影响。${nativeError(error)}`;
    } finally { if (generation === this.generation) this.busy = false; }
  }

  private renderRemovalDialog() {
    const remove = new Set([...this.removedPublishedPins(), ...this.removedEffectivePins()].map(pin => pin.template_id));
    const impact = this.unbindImpact;
    const replaced = this.selected.some(pin => !this.binding?.template_pins.some(old => pinKey(old) === pinKey(pin)));
    return html`<app-dialog class="remove-dialog" .open=${this.removalOpen} title="解除模板关联"
      @app-dialog-close=${(event: Event) => { event.stopPropagation(); void this.cancelRemoval(); }}>
      <dl class="facts">
        <div><dt>本次解除</dt><dd>${[...remove].map(id => this.names[id] ?? id).join('、')}</dd></div>
        <div><dt>应用后的影响</dt><dd>${this.removingAll() ? '停止此资源采集，并清空当前策略组及覆盖设置。'
          : '将停止使用解除关联的模板。'} ${impact && !replaced && !this.removingAll()
          ? `其中 ${impact.removed_items.filter(item => item.loses_provider).length} 个监控项在其余已关联模板中没有来源。` : ''}</dd></div>
        <div><dt>历史样本</dt><dd>按现有留存规则继续保留。</dd></div>
      </dl>
      ${impact?.triggers.length ? html`<p class="muted">涉及 ${impact.triggers.length} 个已知触发器引用。现有事件的变化需以实际状态为准。</p>` : nothing}
      <div slot="footer">
        <button class="btn" @click=${() => void this.cancelRemoval()}>返回编辑</button>
        <button class="btn-primary" ?disabled=${this.busy || !this.canWrite() || this.remoteRevisionConflict || !this.applyReady()}
          @click=${() => { this.removalOpen = false; void this.applyFlow(); }}>确认并应用</button>
      </div>
    </app-dialog>`;
  }

  private async cancelRemoval() {
    this.removalOpen = false;
    await this.updateComplete;
    await this.renderRoot.querySelector<AppDialog>('.remove-dialog')?.updateComplete;
    this.renderRoot.querySelector<HTMLButtonElement>('.flow-next')?.focus();
  }
  private changeSettings(overrides: Overrides) {
    this.settings = overrides;
    this.invalidate(true);
  }
  /* --- flow --------------------------------------------------------------- */

  private flowError(error: unknown) {
    const details = error instanceof MetricRequestError ? error.details : {};
    this.previewIssue = { code: error instanceof MetricRequestError ? error.code ?? '' : '', message: nativeError(error), details };
    this.preview = null; this.previewStale = false; this.trial = null;
    this.error = nativeError(error);
  }
  private async previewFlow() {
    if (this.busy || !this.canWrite() || (!this.selected.length && !this.disabledDraft())) return;
    const generation = this.generation;
    const draft = this.draftVersion;
    const revision = this.baseRevision();
    // Every answer belongs to the exact draft that asked for it. A late response
    // for an older edit must not clear the stale marker or re-enable the trial.
    const current = () => generation === this.generation && draft === this.draftVersion && revision === this.baseRevision();
    this.busy = true; this.error = ''; this.previewIssue = null; this.trialError = ''; this.probeError = '';
    this.trial = null; this.previewStale = this.preview !== null;
    let probeFailure: unknown = null;
    try {
      const removed = this.removedPublishedPins();
      if (!this.removingAll() && removed.length && Object.keys(this.metricToggles).length) {
        const details = await Promise.all([...removed, ...this.selected].map(pin => this.ensureDetail(pin)));
        if (!current()) return;
        if (details.some(detail => !detail)) { this.error = '无法核对移除模板涉及的监控项，请重新检查。'; return; }
      }
      const candidate = this.requestBody();
      // An unbound or explicitly stopped resource needs fresh capability facts through a
      // real bounded read-only probe before asking for the preview. Save-only
      // (explicitly disabled) needs no capability evidence.
      const stopped = this.binding?.source === 'template' && this.binding.template_pins.length === 0
        && this.binding.application?.status === 'applied'
        && this.binding.application.applied_revision === this.binding.revision
        && this.binding.pending?.plan.settings.enabled === false;
      const canProbe = !this.disabledDraft();
      let probeAttempted = canProbe && (this.firstBinding() || stopped || this.savedWithoutEnabling());
      if (probeAttempted) {
        try {
          await probeTemplateBinding(this.resourceType, this.resourceId, candidate);
        } catch (error) {
          // Losing the bootstrap race is not a failure: the preview reads the
          // now-published binding capabilities instead. Any other probe failure
          // is reported when the preview itself cannot become executable.
          if (!(error instanceof MetricRequestError && error.code === 'TEMPLATE_BINDING_ALREADY_BOUND')) probeFailure = error;
        }
        if (!current()) return;
      }
      let preview: TemplatePreview;
      try {
        preview = await previewTemplateBinding(this.resourceType, this.resourceId, candidate);
      } catch (error) {
        if (!current()) return;
        if (!canProbe || probeAttempted || !(error instanceof MetricRequestError)
          || !['CAPABILITY_EVIDENCE_EXPIRED', 'CAPABILITY_EVIDENCE_INVALID'].includes(error.code ?? '')) throw error;
        probeAttempted = true;
        await probeTemplateBinding(this.resourceType, this.resourceId, candidate);
        if (!current()) return;
        preview = await previewTemplateBinding(this.resourceType, this.resourceId, candidate);
      }
      if (!current()) return;
      const blockers = preview.excluded.filter(item => item.blocking);
      if (canProbe && !probeAttempted && !preview.executable && blockers.length
        && blockers.every(item => item.reason === 'capability_unknown')) {
        try {
          await probeTemplateBinding(this.resourceType, this.resourceId, candidate);
          if (!current()) return;
          preview = await previewTemplateBinding(this.resourceType, this.resourceId, candidate);
        } catch (error) { probeFailure = error; }
      }
      if (!current()) return;
      this.preview = preview; this.previewStale = false; this.trial = null;
      this.dirty = true;
      if (!preview.executable && probeFailure) this.probeError = nativeError(probeFailure);
    } catch (error) {
      if (current()) this.flowError(error);
    } finally { if (generation === this.generation) this.busy = false; }
  }
  private trialReady() { return !!this.preview && (this.preview.executable || this.saveOnly()) && !this.previewStale && !this.busy; }
  private trialPassed() { return nativeTrialPassed(this.trial); }
  private saveOnly() {
    return this.disabledDraft() && this.preview?.settings.enabled === false;
  }
  private applyReady() {
    return !!this.trial?.receipt_id && !this.previewStale
      && (this.saveOnly() ? !this.selected.length || this.trial.decision === 'disabled' : this.trialPassed());
  }
  private async runTrial() {
    if (!this.trialReady()) return;
    const generation = this.generation;
    const draft = this.draftVersion;
    this.busy = true; this.error = ''; this.trialError = '';
    try {
      // The trial is read-only; a lost response never changed the configuration,
      // so a new attempt reads fresh evidence rather than resuming an old one.
      const receiptId = `trial-${this.resourceType}-${this.resourceId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const trial = await trialTemplateBinding(this.resourceType, this.resourceId, { ...this.requestBody(), receipt_id: receiptId });
      if (generation !== this.generation || draft !== this.draftVersion) return;
      this.trial = trial;
      this.dirty = true;
    } catch (error) {
      if (generation === this.generation && draft === this.draftVersion) { this.trialError = nativeError(error); this.trial = null; }
    } finally { if (generation === this.generation) this.busy = false; }
  }

  /* --- unresolved apply intents ------------------------------------------- */

  private intentStorageKey(resource = this.refKey()): string | null {
    const principal = sessionPrincipal();
    // No signed session means no stable recovery identity: a per-instance key
    // would look like recovery while losing the record on the next remount.
    return principal ? `slide.metric.native.apply.${principal}.${resource}` : null;
  }
  private validIntents(value: unknown): IntentRecord[] | null {
    if (!Array.isArray(value)) return null;
    // One bad entry makes the whole record unreadable. Silently filtering it out
    // would turn a corrupt record into "nothing was pending" and could release a
    // key whose write is still unconfirmed.
    const valid = value.every((entry): entry is IntentRecord => !!entry
      && typeof (entry as { key?: unknown }).key === 'string'
      && typeof (entry as { intent?: unknown }).intent === 'string'
      && typeof (entry as { pending?: unknown }).pending === 'boolean');
    return valid ? value as IntentRecord[] : null;
  }
  /**
   * The exact intents known for this principal + resource. Session storage is the
   * durable copy; the in-memory map is the same-tab copy and wins for an entry it
   * already holds (including a `pending` flag a failed write could not persist).
   * An unreadable record is an explicit error, never "absent".
   */
  private storedIntents(resource = this.refKey()): IntentRecord[] {
    const storageKey = this.intentStorageKey(resource);
    if (!storageKey) {
      this.intentStorageError = intentPrincipalMessage;
      return [];
    }
    const memory = intentMemory.get(storageKey);
    let stored: IntentRecord[] | null;
    let unreadable = false;
    try {
      const raw = sessionStorage.getItem(storageKey);
      stored = raw === null ? [] : this.validIntents(JSON.parse(raw) as unknown);
    } catch {
      stored = null; unreadable = true;
    }
    if (stored === null) {
      this.intentStorageError = unreadable
        ? '无法读取此前的发布意图记录；为避免重复发布，本次未发送任何写请求。请刷新页面后重试。'
        : intentCorruptMessage;
      return memory ? memory.map(entry => ({ ...entry })) : [];
    }
    this.intentStorageError = '';
    const merged = new Map<string, IntentRecord>();
    for (const entry of stored) merged.set(entry.key, entry);
    for (const entry of memory ?? []) merged.set(entry.key, entry);
    const result = [...merged.values()];
    intentMemory.set(storageKey, result.map(entry => ({ ...entry })));
    return result.map(entry => ({ ...entry }));
  }
  /**
   * Persist the intent set. Returns whether the durable copy was written; a
   * new write intent is only allowed to be sent on `true`. Memory is updated
   * either way so a same-tab reload can still query what it does hold, but it
   * is never presented as surviving a page refresh.
   */
  private persistIntents(next: IntentRecord[], resource = this.refKey()): boolean {
    const storageKey = this.intentStorageKey(resource);
    if (!storageKey) { this.intentStorageError = intentPrincipalMessage; return false; }
    let durable = true;
    try {
      if (next.length) sessionStorage.setItem(storageKey, JSON.stringify(next));
      else sessionStorage.removeItem(storageKey);
      this.intentStorageLimited = false;
    } catch {
      // The exact key stays in memory and is still queryable in this tab; a
      // browser restart cannot recover it, so say so instead of pretending.
      durable = false;
      if (next.length) this.intentStorageLimited = true;
    }
    this.unresolved = next.filter(entry => entry.pending);
    intentMemory.set(storageKey, next.map(entry => ({ ...entry })));
    return durable;
  }
  private allIntents(resource = this.refKey()) { return this.storedIntents(resource); }
  /**
   * The identity of one user intent: the resource and the exact configuration
   * to apply. The trial receipt is deliberately excluded — re-trialling for the
   * same configuration is the same intent, so it keeps the same operation key
   * instead of becoming a second write under a different key.
   */
  private intentIdentity() { return JSON.stringify(canonical({ resource: this.refKey(), body: this.requestBody() })); }
  private pendingFor(intent: string) { return this.unresolved.find(entry => entry.intent === intent) ?? null; }
  /** One key per intent for the whole session, whether or not it is still open. */
  private intentKey(intent: string) {
    const known = this.allIntents().find(entry => entry.intent === intent);
    if (known) return known.key;
    return `apply-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
  /**
   * Record the exact intent and key *before* the write it authorizes. The write
   * is not sent unless this returns true: without a durable record there is no
   * recovery after a lost response or a page refresh, so the request is refused
   * and the draft is preserved.
   */
  private rememberIntent(key: string, intent: string): boolean {
    const rest = this.allIntents().filter(entry => entry.intent !== intent);
    // A corrupt/unreadable store was already reported; do not overwrite it with a
    // record that would hide a still-unconfirmed write.
    if (this.intentStorageError) return false;
    const next: IntentRecord[] = [...rest, { key, intent, pending: true }];
    // Keep the key map bounded; settled intents are the only ones ever dropped.
    const settled = next.filter(entry => !entry.pending);
    const bounded = next.length > 20
      ? [...next.filter(entry => entry.pending), ...settled.slice(-Math.max(0, 20 - next.filter(entry => entry.pending).length))]
      : next;
    // The durable write must succeed before the in-memory/UI copy exists: a
    // record here would advertise a recovery for a request that was never sent.
    const storageKey = this.intentStorageKey();
    if (!storageKey) { this.intentStorageError = intentPrincipalMessage; return false; }
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(bounded));
      this.intentStorageLimited = false;
    } catch {
      this.intentStorageLimited = true;
      return false;
    }
    intentMemory.set(storageKey, bounded.map(entry => ({ ...entry })));
    this.unresolved = bounded.filter(entry => entry.pending);
    return true;
  }
  /** A journal answer settles the intent; its key is kept so the same intent can never wander. */
  private settleIntent(key: string) {
    const entries = this.allIntents();
    if (!entries.some(entry => entry.key === key && entry.pending)) return;
    this.persistIntents(entries.map(entry => entry.key === key ? { ...entry, pending: false } : entry));
  }
  /**
   * Whether the current draft is still exactly the recorded intent. The intent
   * string carries the resource and the whole request body (pins, settings,
   * metric decisions, parameters, group, base revision), so it stays comparable
   * across a component remount. A per-instance edit counter can reset and
   * collide, which would let an old answer settle a newer draft.
   */
  private intentStillCurrent(key: string): boolean {
    const entry = this.allIntents().find(candidate => candidate.key === key);
    return !!entry && entry.intent === this.intentIdentity();
  }
  /**
   * Query the journal for one exact intent. The association is the original
   * principal + resource (the storage key) + key + intent, and a committed
   * answer only settles *that* intent: it never clears a draft, settings, dirty
   * state or preview that belongs to a newer edit — whether the edit happened
   * before this query started or while it was in flight.
   */
  private async lookup(key: string, generation: number, failure: unknown | null,
    reload = true): Promise<void> {
    let state;
    try { state = await readTemplateOperation(this.resourceType, this.resourceId, key); }
    catch {
      if (generation !== this.generation) return;
      if (this.intentStillCurrent(key)) this.error = '无法确认上次发布结果，请稍后查询发布结果；不要直接重复发布。';
      return;
    }
    if (generation !== this.generation) return;
    if (!state || !['committed', 'pending', 'absent'].includes(state.state)) {
      if (this.intentStillCurrent(key)) this.error = '无法确认上次发布结果，请稍后查询发布结果；不要直接重复发布。';
      return;
    }
    if (state.state === 'committed') {
      this.settleIntent(key);
      this.error = '';
      showToast('已确认上次发布已提交', 'success');
      if (!this.intentStillCurrent(key)) {
        // Recovery stays separate from the current edit: only the old intent is
        // settled. The newer draft, its settings and its preview are untouched;
        // the old revision is not projected onto the new intent.
        return;
      }
      this.dirty = false;
      this.trial = null; this.preview = null; this.previewStale = false;
      if (reload) {
        const revision = state.operation?.target_revision ?? 0;
        const resource = this.refKey();
        await this.load();
        // Keep the projection only for the same resource: a switch during the
        // reload owns its own state and must not receive this result.
        if (this.refKey() !== resource || !this.loaded) return;
        this.applyResult = { revision, replayed: true };
      }
      return;
    }
    if (state.state === 'pending') { this.error = ''; return; }
    // Absent proves the intent was never recorded: it is settled, and a retry of
    // the same configuration still keeps this key.
    this.settleIntent(key);
    this.error = failure ? nativeError(failure) : '未发现此前的发布记录，可以重新应用。';
  }
  private async applyFlow() {
    if (this.busy || !this.canWrite()) return;
    // Without readable intent tracking a mutation could become untrackable:
    // refuse instead of sending a write whose key cannot be recovered.
    if (this.intentStorageError) { this.error = this.intentStorageError; return; }
    const generation = this.generation;
    const draft = this.draftVersion;
    const intent = this.intentIdentity();
    const pending = this.pendingFor(intent);
    // The same intent is never resent: an unconfirmed outcome is looked up.
    if (pending) { await this.lookup(pending.key, generation, null, true); return; }
    if (!this.applyReady() || !this.trial) return;
    const body = this.requestBody();
    const payload = { ...body, receipt_id: this.trial.receipt_id };
    const key = this.intentKey(intent);
    // A write request may only leave the page once this principal + resource +
    // exact intent + key has a durable record. Without it a lost response cannot
    // be recovered and a refresh would forget the request entirely.
    if (!this.rememberIntent(key, intent)) {
      this.error = this.intentStorageError || intentStorageRefusal;
      return;
    }
    this.busy = true; this.error = '';
    try {
      const result = await applyTemplateBinding(this.resourceType, this.resourceId, { ...payload, caller_key: key });
      if (generation !== this.generation || draft !== this.draftVersion) { this.restorePendingLater(); return; }
      await this.handleApplyResult(result, key, generation);
    } catch (error) {
      // Never resend a mutation whose outcome is unknown: query the same key first.
      if (generation === this.generation) await this.lookup(key, generation, error, true);
    } finally { if (generation === this.generation) this.busy = false; }
  }
  private async handleApplyResult(result: TemplateApplyResult, key: string, generation: number) {
    if (result.kind === 'committed' || result.kind === 'replay') {
      const revision = result.kind === 'committed' ? result.revision : result.target_revision;
      const savedDisabled = this.saveOnly() && this.selected.length > 0;
      this.settleIntent(key);
      this.dirty = false;
      this.trial = null; this.preview = null; this.previewStale = false;
      showToast(result.kind === 'replay' ? '上次发布已提交，未重复执行'
        : savedDisabled ? '配置已保存，采集保持停用' : '配置已发布，正在确认应用与正式数据状态', 'success');
      const resource = this.refKey();
      await this.load();
      if (this.refKey() !== resource || !this.loaded) return;
      this.applyResult = { revision, replayed: result.kind === 'replay' };
      return;
    }
    if (result.kind === 'operation_lookup_required' || result.kind === 'commit_unknown') {
      await this.lookup(key, generation, null, true); return;
    }
    if (result.kind === 'rejected' || result.kind === 'rolled_back') {
      // A rejection is a terminal answer: nothing was written under this key.
      this.settleIntent(key);
      this.error = nativeError(new MetricRequestError(409, result.code));
      this.trial = null;
      return;
    }
    this.settleIntent(key);
    this.error = '此资源的监控配置尚未完成转换。';
  }
  /** A response for a resource the user has already left is only restored by the next load. */
  private restorePendingLater() { this.unresolved = this.storedIntents().filter(entry => entry.pending); }
  private async restorePending(generation: number) {
    const stored = this.storedIntents().filter(entry => entry.pending);
    this.unresolved = stored;
    if (!stored.length) return;
    for (const entry of stored) {
      if (generation !== this.generation) return;
      await this.lookup(entry.key, generation, null, false);
    }
  }

  /* --- immediate collection --------------------------------------------- */

  private storedCollect(principal: string): { key: string; revision: number } | null | 'corrupt' {
    try {
      const raw = sessionStorage.getItem(collectStorageKey(principal, this.refKey()));
      if (raw === null) return null;
      const parsed = JSON.parse(raw) as { key?: unknown; revision?: unknown };
      if (typeof parsed?.key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(parsed.key)
        || typeof parsed.revision !== 'number' || !Number.isSafeInteger(parsed.revision)) return 'corrupt';
      return { key: parsed.key, revision: parsed.revision };
    } catch { return 'corrupt'; }
  }
  /** Written before the request: an unconfirmed outcome is only recoverable through this key. */
  private persistCollect(principal: string, key: string, revision: number): boolean {
    try {
      sessionStorage.setItem(collectStorageKey(principal, this.refKey()), JSON.stringify({ key, revision }));
      return true;
    } catch { return false; }
  }
  private clearStoredCollect(principal: string, key: string) {
    try {
      const stored = this.storedCollect(principal);
      if (stored && stored !== 'corrupt' && stored.key === key) sessionStorage.removeItem(collectStorageKey(principal, this.refKey()));
    } catch { /* leave the durable record for recovery */ }
  }
  private stopCollectPolling() { clearTimeout(this.collectTimer); this.collectTimer = undefined; }
  private collectTerminal(state?: string): boolean { return !!state && collectTerminal(state); }
  private collectContext(generation: number, principal: string, resource: string, key: string): boolean {
    return generation === this.generation && sessionPrincipal() === principal
      && this.refKey() === resource && this.collectPendingKey === key;
  }
  private scheduleCollectPoll(generation: number, key: string, principal: string) {
    this.stopCollectPolling();
    if (this.collectPolls >= 20) return;
    this.collectTimer = setTimeout(() => {
      this.collectPolls++;
      void this.queryCollect(generation, key, principal);
    }, 1500);
  }
  /** Query the exact key; a refresh, remount or resource return uses this path, never a new request. */
  private async queryCollect(generation: number, key: string, principal: string, schedule = true) {
    const resource = this.refKey();
    if (!this.collectContext(generation, principal, resource, key)) return;
    this.collectResult = null;
    try {
      const result = await readTemplateCollectTask(this.resourceType, this.resourceId, key);
      if (!this.collectContext(generation, principal, resource, key)) return;
      this.collectResult = result;
      this.collectPendingKey = this.collectTerminal(result.state) ? null : key;
      if (this.collectTerminal(result.state)) { this.clearStoredCollect(principal, key); this.stopCollectPolling(); }
      else if (schedule && result.state !== 'absent' && result.state !== 'unknown') this.scheduleCollectPoll(generation, key, principal);
    } catch (error) {
      if (!this.collectContext(generation, principal, resource, key)) return;
      if (error instanceof MetricRequestError && [401, 403, 404].includes(error.status)) { this.accessChanged(); return; }
      this.collectError = nativeError(error);
    }
  }
  private async restoreCollect(generation: number) {
    this.stopCollectPolling();
    this.collectStorageError = '';
    this.collectPendingKey = null;
    const principal = sessionPrincipal();
    if (!principal) return;
    const stored = this.storedCollect(principal);
    if (stored === 'corrupt') { this.collectStorageError = collectCorruptMessage; return; }
    if (!stored) return;
    this.collectPendingKey = stored.key;
    await this.queryCollect(generation, stored.key, principal);
  }
  /**
   * Start one collection from the published plan. A stored key is reused verbatim
   * (a retry of the same request), and a fresh action persists its key before the
   * request is sent; without that record no request is sent.
   */
  private async collectNow() {
    if (!this.canWrite() || this.dirty || this.binding?.source !== 'template' || this.collectBusy) return;
    const revision = this.binding?.revision;
    if (!revision) return;
    const principal = sessionPrincipal();
    if (!principal) { this.collectError = collectPrincipalMessage; return; }
    const stored = this.storedCollect(principal);
    if (stored === 'corrupt') { this.collectStorageError = collectCorruptMessage; return; }
    if (!stored && this.collectPendingKey) { this.collectStorageError = collectCorruptMessage; return; }
    if (stored && (this.collectPendingKey !== stored.key || this.collectResult?.caller_key !== stored.key
      || this.collectResult.state !== 'absent')) {
      this.collectPendingKey = stored.key;
      await this.queryCollect(this.generation, stored.key, principal, false);
      return;
    }
    if (this.savedWithoutEnabling()) return;
    const key = this.collectPendingKey ?? stored?.key
      ?? `collect-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    if (!stored && !this.collectPendingKey && !this.persistCollect(principal, key, revision)) {
      this.collectError = collectStorageRefusal;
      return;
    }
    const generation = this.generation;
    const resource = this.refKey();
    this.collectPendingKey = key; this.collectBusy = true; this.collectError = ''; this.collectPolls = 0;
    try {
      const result = await collectTemplateBindingNow(this.resourceType, this.resourceId,
        { caller_key: key, expected_revision: stored?.revision ?? revision });
      if (!this.collectContext(generation, principal, resource, key)) return;
      this.collectResult = result;
      if (this.collectTerminal(result.state)) { this.collectPendingKey = null; this.clearStoredCollect(principal, key); }
      else this.scheduleCollectPoll(generation, key, principal);
    } catch (error) {
      if (!this.collectContext(generation, principal, resource, key)) return;
      this.collectError = nativeError(error);
      // Never treat an API failure as "absent": query the original key first.
      await this.queryCollect(generation, key, principal, false);
      if (!this.collectContext(generation, principal, resource, key)) return;
      if (!this.collectResult || this.collectResult.state === 'absent') this.collectPendingKey = key;
    } finally {
      if (generation === this.generation && sessionPrincipal() === principal && this.refKey() === resource
        && (this.collectPendingKey === key || this.collectPendingKey === null)) this.collectBusy = false;
    }
  }
  private queryPendingCollect() {
    const key = this.collectPendingKey;
    const principal = sessionPrincipal();
    if (!key || !principal) return;
    this.collectBusy = true;
    const generation = this.generation;
    const resource = this.refKey();
    void this.queryCollect(generation, key, principal).finally(() => {
      if (generation === this.generation && sessionPrincipal() === principal && this.refKey() === resource
        && (this.collectPendingKey === key || this.collectPendingKey === null)) this.collectBusy = false;
    });
  }

  get hasUnsavedChanges(): boolean {
    return this.dirty;
  }

  confirmDiscard(action: () => void) {
    if (!this.dirty) { action(); return; }
    this.afterDiscard = action; this.discardPending = true;
  }
  /**
   * Return to the published configuration. The editor is re-seeded from the
   * stored binding (pins, overrides, group, parameters), never blanked — a
   * discard must not turn an explicit setting into an empty override. An
   * unconfirmed application is deliberately untouched: it is not a draft.
   */
  private discardChanges() {
    this.draftVersion++;
    if (this.binding) this.seedFromBinding(this.binding);
    else { this.selected = []; this.settings = {}; this.parameters = {}; this.metricToggles = {}; this.groupId = ''; }
    this.preview = null; this.previewStale = false; this.previewIssue = null; this.trial = null;
    this.dirty = false; this.error = ''; this.applyResult = null; this.resetDialogs();
  }
  private async reloadAll() { this.discardChanges(); await this.load(); }

  private conflictRows() {
    const values = this.previewIssue?.details.conflicts;
    return Array.isArray(values) ? values as Array<Record<string, unknown>> : [];
  }

  private templateTypeRank(template: TemplateSummary): number {
    const types = template.resource_types ?? [];
    if (types.includes(this.resourceType)) return 0;
    if (types.length === 0) return 1;
    return 2;
  }
  private templateTypeBadge(template: TemplateSummary): { label: string; variant: 'ok' | 'muted' | 'warn' } {
    const types = template.resource_types ?? [];
    if (types.includes(this.resourceType)) return { label: '适配当前类型', variant: 'ok' };
    if (types.length === 0) return { label: '类型未识别', variant: 'muted' };
    const names = types.map(type => type === 'instance' ? '数据库' : type === 'server' ? '服务器' : type === 'network_device' ? '网络设备' : type);
    return { label: `其他资源：${names.join(' / ')}`, variant: 'warn' };
  }

  private catalogPin(template: TemplateSummary) {
    return this.selectedPin(template.template_id)
      ?? this.binding?.template_pins.find(pin => pin.template_id === template.template_id)
      ?? this.effectivePins().find(pin => pin.template_id === template.template_id)
      ?? this.publishedVersions(template).find(entry => entry.version === template.current_published_version)
      ?? this.publishedVersions(template).at(-1);
  }

  private collectionChecked() {
    if (this.disabledDraft()) return false;
    return this.settings.enabled === 'enable'
      || (this.preview?.settings.enabled ?? this.binding?.pending?.plan.settings.enabled ?? true) === true;
  }

  private renderCatalog() {
    const retained = new Map(this.displayedPins().map(pin => [pin.template_id, pin]));
    const extra: TemplateSummary[] = [...retained].filter(([id]) => !this.templates.some(row => row.template_id === id))
      .map(([id]) => ({ template_id: id, name: this.names[id] ?? id, status: 'active',
        current_published_version: null, versions: [] }));
    const templates = [...extra, ...this.templates].sort((a, b) => this.templateTypeRank(a) - this.templateTypeRank(b));
    const columns = [
      { key: 'selection', label: '关联', width: '68px' },
      { key: 'name', label: '模板' },
      { key: 'items', label: '监控项', textAlign: 'right' },
      { key: 'triggers', label: '触发器', textAlign: 'right' },
      { key: 'discovery', label: '自动发现', textAlign: 'right' },
      { key: 'action', label: '操作', textAlign: 'right' },
    ];
    const rows = templates.map(template => {
      const id = template.template_id, version = this.catalogPin(template);
      const pin = version ? { template_id: id, version: version.version, content_hash: version.content_hash } : null;
      const detail = pin ? this.details[pinKey(pin)] : null;
      const summary = template.current_version_summary?.version === pin?.version ? template.current_version_summary : null;
      const type = this.templateTypeBadge({ ...template, resource_types: template.resource_types ?? detail?.resource_types });
      const applicable = this.templateTypeRank({ ...template, resource_types: template.resource_types ?? detail?.resource_types }) !== 2;
      const checked = !!this.selectedPin(id);
      const permitted = checked || (!!pin && (applicable || !!retained.get(id)));
      return {
        selection: html`<label class="check"><input type="checkbox" aria-label=${`选择模板 ${template.name}`}
          .checked=${checked} .disabled=${!permitted || !this.canWrite() || this.busy}
          @change=${(event: Event) => this.toggleTemplate(template, (event.target as HTMLInputElement).checked)}></label>`,
        name: html`<strong class="table-name">${template.name}</strong>
          <small>${!applicable ? type.label
            : pin ? html`默认周期 ${formatTemplateDuration(summary?.default_interval_ms ?? detail?.default_interval_ms)}
              ${!template.resource_types?.length && !detail?.resource_types?.length && !retained.has(id) ? ' · 类型未识别' : ''}`
              : '尚无可用监控项'}</small>`,
        items: detail?.items.length ?? summary?.item_count ?? '—',
        triggers: detail?.trigger_refs?.length ?? summary?.trigger_count ?? '—',
        discovery: detail?.discovery_rules?.length ?? summary?.discovery_count ?? '—',
        action: html`<button type="button" class="btn btn-ghost btn-sm" .disabled=${!pin}
          @click=${() => { if (pin) void this.openDetail(pin); }}>查看详情</button>`,
      };
    });
    return html`<app-card><div class="section-title"><div><h2>关联模板</h2>
      <p class="muted">采集周期、触发器和发现规则随模板应用。</p></div></div>
      ${this.remoteRevisionConflict ? html`<div class="notice error" role="alert">
        服务端配置已更新，请重新加载最新配置后再编辑。
        <button class="btn btn-sm" type="button" @click=${() => this.confirmDiscard(() => void this.reloadAll())}>重新加载最新配置</button>
      </div>` : nothing}
      <div class="catalog-controls">
        <input type="search" aria-label="搜索模板名称" placeholder="搜索模板名称" .value=${this.catalogQuery} .disabled=${this.busy}
          @input=${(event: Event) => this.searchCatalog((event.target as HTMLInputElement).value)}>
        <label class="check"><input type="checkbox" aria-label="显示全部授权模板" .checked=${this.showAllResourceTemplates} .disabled=${this.busy}
          @change=${(event: Event) => { this.showAllResourceTemplates = (event.target as HTMLInputElement).checked; void this.loadCatalog(true); }}>
          显示全部授权模板</label>
      </div>
      ${this.catalogError ? html`<p class="error" role="alert">${this.catalogError}</p>` : nothing}
      <div class="scroll" aria-label="模板列表"><app-data-table .columns=${columns} .rows=${rows} .dense=${true}
        .loading=${this.catalogLoading && !rows.length} emptyMessage="没有匹配的模板"></app-data-table></div>
      <div class="catalog-footer">
        <span class="muted" role="status">已选 ${this.selected.length} 个模板</span>
        ${this.nextCursor ? html`<button class="btn btn-sm" .disabled=${this.catalogLoading} @click=${() => void this.loadCatalog(false)}>加载更多模板</button>` : nothing}
        <label class="check"><input type="checkbox" .checked=${this.collectionChecked()}
          .disabled=${!this.canWrite() || this.busy || !this.selected.length}
          @change=${(event: Event) => this.changeSettings({ ...this.settings,
            enabled: (event.target as HTMLInputElement).checked ? 'enable' : 'disable' })}>启用此资源采集</label>
      </div>
    </app-card>`;
  }

  private checkItemName(item: TemplatePreview['excluded'][number]) {
    const defined = this.details[pinKey(item.pin)]?.items.find(entry =>
      entry.item_id === item.item_id && entry.version === item.item_version)?.display_name;
    const name = defined && defined !== item.metric.id ? defined : metricDisplayName(item.metric.id);
    return name === item.metric.id ? '自定义监控项' : name;
  }

  private renderCheckItems(items: TemplatePreview['excluded']) {
    return html`<div class="scroll"><app-data-table .dense=${true}
      .columns=${[{ key: 'item', label: '监控项' }, { key: 'status', label: '结果' }]}
      .rows=${items.map(item => ({
        item: html`<strong>${this.checkItemName(item)}</strong><small>${this.names[item.template_id] ?? '所选模板'}</small>`,
        status: checkReasons[item.reason],
      }))}></app-data-table></div>`;
  }

  private renderCheckTechnical() {
    const preview = this.preview, issue = this.previewIssue;
    return html`<details class="check-technical"><summary>技术详情</summary>
      ${issue?.code ? html`<p>错误码 ${issue.code}</p>` : nothing}
      ${this.probeError ? html`<p>${this.probeError}</p>` : nothing}
      ${issue?.code === 'PREFLIGHT_CANONICAL_CONFLICT' ? html`<ul>${this.conflictRows().map(conflict => html`<li>
        ${String((conflict.canonical_metric as { id?: string } | undefined)?.id ?? '')} · ${(Array.isArray(conflict.providers)
          ? conflict.providers as Array<{ template_id: string; item_id: string }> : [])
          .map(provider => `${provider.template_id}/${provider.item_id}`).join('、')}</li>`)}</ul>` : nothing}
      ${issue?.code === 'RESOLVE_SETTING_CONFLICT' ? html`<ul>${this.conflictRows().map(conflict => html`<li>
        ${String(conflict.field)} · ${(Array.isArray(conflict.values)
          ? conflict.values as Array<{ release: { id: string; version: string }; value: number | boolean }> : [])
          .map(value => `${value.release.id}@${value.release.version} = ${value.value}`).join('、')}</li>`)}</ul>` : nothing}
      ${preview ? html`
        <p class="muted">预计每小时读取 ${preview.budget.requests_per_hour_estimate} 次 · 预计序列数上限 ${preview.budget.estimated_series_upper_bound}</p>
        ${preview.items.length ? html`<div class="scroll"><app-data-table .dense=${true} .columns=${[
          { key: 'metric', label: '指标标识' }, { key: 'interval', label: '采集周期' }, { key: 'release', label: '采集实现' }]}
          .rows=${preview.items.map(item => ({
            metric: `${item.canonical_metric.id} · ${item.unit}`,
            interval: formatTemplateDuration(typeof item.interval_ms === 'number' ? item.interval_ms : Number(preview.settings.interval_ms)),
            release: `${item.release_ref} · ${item.collector_id}`,
          }))}></app-data-table></div>` : nothing}
        <ul>${preview.releases.flatMap(release => release.applicability.filter(check => check.status !== 'supported').map(check =>
          html`<li>${check.attribute} · 当前 ${String(check.value ?? '未知')} · 支持 ${check.supported_values.join(' / ')} · ${label(check.status)}</li>`))}</ul>
      ` : nothing}
    </details>`;
  }

  private renderPreview() {
    const preview = this.preview, issue = this.previewIssue;
    if (this.busy) return html`<p role="status">正在检查配置，请稍候…</p>`;
    if (this.previewStale) return html`<div class="check-report"><div class="check-result" data-attention>
      <h2>配置已变更</h2><p>重新检查后才能试采。</p></div></div>`;

    if (!preview) {
      const conflicts = issue?.code === 'PREFLIGHT_CANONICAL_CONFLICT' ? this.conflictRows().map(conflict => {
        const id = (conflict.canonical_metric as { id?: string } | undefined)?.id;
        const name = id ? metricDisplayName(id) : '';
        const providers = Array.isArray(conflict.providers) ? conflict.providers as Array<{ template_id: string }> : [];
        return { name: name && name !== id ? name : '相同的监控项',
          templates: [...new Set(providers.map(provider => this.names[provider.template_id] ?? '所选模板'))].join('、') };
      }) : [];
      return html`<div class="check-report"><div class="check-result" data-attention>
        <h2>${conflicts.length ? '所选模板有重复监控项' : '暂时无法完成检查'}</h2>
        <p>${conflicts.length ? '请返回修改，每个重复的监控项保留一个模板。' : issue?.message ?? '请重新检查配置。'}</p>
        ${conflicts.length ? html`<ul>${conflicts.map(conflict => html`<li>${conflict.name} · ${conflict.templates}</li>`)}</ul>` : nothing}
      </div>${issue?.code ? this.renderCheckTechnical() : nothing}</div>`;
    }

    const blockers = preview.excluded.filter(item => item.blocking);
    const skipped = preview.excluded.filter(item => !item.blocking);
    const hasUnknown = blockers.some(item => item.reason === 'capability_unknown');
    const hasUnsupported = blockers.some(item => item.reason === 'capability_unsupported');
    const stopping = this.saveOnly();
    const savingDisabledTemplates = stopping && this.selected.length > 0;
    const ready = preview.executable || stopping;
    const checkedCount = preview.items.filter(item => item.decision === 'collect' || item.decision === 'derive').length;
    const result = stopping ? '可以核对停用配置' : ready ? '检查通过，可以试采'
      : hasUnknown && hasUnsupported ? '有监控项需要处理'
        : hasUnknown ? '暂时无法验证监控项'
          : hasUnsupported ? '所选模板包含不支持的监控项' : '当前配置无法试采';
    const connection = this.resourceType === 'server' ? '主机的 SSH 连接及账号读取权限'
      : this.resourceType === 'instance' ? '数据库连接及账号读取权限' : '设备连接及采集账号权限';
    return html`<div class="check-report">
      <div class="check-result" ?data-attention=${!ready}><h2>${result}</h2>
        <p>${savingDisabledTemplates ? '核对时不会读取目标。保存后保留所选模板，采集保持停用。'
          : stopping ? '核对后可以应用，应用后停止此资源的采集。' : ready
          ? `${checkedCount} 个监控项可以试采。试采会读取实际数据。`
          : blockers.length ? `${blockers.length} 个必需监控项需要处理，暂时无法试采。`
            : '请返回核对模板选择和采集开关，然后重新检查。'}</p>
      </div>
      ${blockers.length ? html`<section class="check-section">
        <h3>需要处理的监控项</h3>
        ${this.renderCheckItems(blockers)}
        ${hasUnknown ? html`<p>Slide 尚未确认标为「暂未验证」的监控项能否读取。请检查${connection}，然后重新检查。</p>` : nothing}
        ${hasUnsupported ? html`<p>请返回取消包含不支持监控项的模板，或改选适用的模板。</p>` : nothing}
      </section>` : nothing}
      ${skipped.length && !stopping ? html`<section class="check-section">
        <h3>本次会跳过的监控项</h3>
        ${this.renderCheckItems(skipped)}
      </section>` : nothing}
      ${this.renderCheckTechnical()}
    </div>`;
  }
  private trialItemNames() {
    const names: Record<string, string> = {};
    for (const pin of this.selected) for (const item of this.details[pinKey(pin)]?.items ?? []) {
      names[itemKey({ template_id: pin.template_id, item_id: item.item_id, item_version: item.version })] = item.display_name;
    }
    return names;
  }

  private renderFlow() {
    const pending = this.currentPending();
    const canApply = this.applyReady();
    const canTrial = this.trialReady();
    const confirmed = !!this.applyResult && this.applyResult.revision === this.binding?.revision
      && this.formalForPublished(this.collection);
    const saveOnly = this.saveOnly();
    const savingDisabledTemplates = saveOnly && this.selected.length > 0;
    const savedDisabled = this.savedWithoutEnabling();
    const failedTrial = !!this.trialError || !!this.trial && !canApply;
    const checked = !!this.preview && !this.previewStale && (this.preview.executable || saveOnly);
    const next = pending ? '查询发布结果' : confirmed ? savedDisabled ? '已保存' : '已应用'
      : canApply ? savingDisabledTemplates ? '保存但不启用' : saveOnly ? '应用配置' : '应用并启用'
        : checked ? saveOnly ? '核对停用配置' : failedTrial ? '重新试采' : '试采'
          : '检查配置';
    const exclusions = new Set(this.trial?.optional_exclusions.map(itemKey));
    const count = this.trial?.items.filter(item => !exclusions.has(itemKey(item))).length ?? 0;
    const excluded = exclusions.size;
    const status = this.busy ? '正在处理采集配置…'
      : this.applyResult && savedDisabled ? '配置已保存，采集保持停用'
        : confirmed ? '配置已应用' : this.applyResult ? '配置已提交'
        : canApply ? saveOnly ? '已核对停用配置' : `试采通过 · ${count} 个监控项${excluded ? `，另有 ${excluded} 项排除` : ''}`
          : failedTrial ? saveOnly ? '停用配置核对未通过，请重新核对' : '试采未通过，请查看原因后重试'
            : checked ? saveOnly ? '检查通过，可核对停用配置' : '检查通过，可以试采'
              : this.previewIssue || this.preview && !this.previewStale ? '检查未通过' : '配置尚未检查';
    return html`<app-card><div class="flow-bar">
      <div class="actions"><p role="status">${status}</p>
        ${this.preview || this.previewIssue ? html`<button class="btn btn-ghost btn-sm" @click=${() => { this.checkOpen = true; }}>查看检查结果</button>` : nothing}
        ${(this.trial && !saveOnly) || this.trialError ? html`<button class="btn btn-ghost btn-sm"
          @click=${() => { this.trialOpen = true; }}>查看试采结果</button>` : nothing}
      </div>
      <div class="actions">
        ${this.dirty ? html`<button class="btn btn-ghost" .disabled=${this.busy}
          @click=${() => this.confirmDiscard(() => void this.reloadAll())}>放弃修改</button>` : nothing}
        <button class="btn-primary flow-next" .disabled=${confirmed || this.busy || !this.canWrite() || this.remoteRevisionConflict
          || (!pending && !canApply && !canTrial && !this.selected.length && !this.disabledDraft())}
          @click=${() => pending || canApply ? void this.beginApply() : canTrial ? void this.runTrial() : void this.previewFlow()}>${next}</button>
      </div>
    </div>
    ${this.unbindError ? html`<p class="error" role="alert">${this.unbindError}</p>` : nothing}
    </app-card>`;
  }

  private renderCollect() {
    const isTemplate = this.binding?.source === 'template';
    const savedDisabled = this.savedWithoutEnabling();
    const state = this.collectResult?.state;
    const task = this.collectResult?.task;
    const samples = this.collectResult?.samples ?? [];
    const pending = this.collectPendingKey;
    const sampled = state === 'completed' && task?.outcome === 'sampled';
    return html`<app-card><div class="section-title"><h2>立即采集（本次任务与样本）</h2>
      ${state ? html`<app-badge variant=${sampled ? 'ok' : state === 'failed' || state === 'unknown' ? 'warn' : 'muted'}>
        ${collectStateLabels[state] ?? state}</app-badge>` : nothing}</div>
      <p class="muted">立即采集只执行当前已发布的监控模板配置；任务受理、任务完成与样本成功分别显示。结果里的样本只属于这一次任务，不会用其他采集的最新值代替。</p>
      ${!isTemplate ? html`<p class="muted">尚未绑定监控模板，不能立即采集。</p>` : nothing}
      ${savedDisabled ? html`<p class="muted">采集已停用，启用后可立即采集。</p>` : nothing}
      ${isTemplate && this.dirty ? html`<p class="notice" role="status">有未发布的修改：立即采集不会执行这些草稿，只采集当前已发布配置。请先放弃或应用修改。</p>` : nothing}
      ${this.collectStorageError ? html`<p class="notice error" role="alert">${this.collectStorageError}</p>` : nothing}
      ${this.collectError ? html`<p class="notice error" role="alert">${this.collectError}</p>` : nothing}
      <div class="actions">
        <button class="btn-primary" .disabled=${this.busy || this.collectBusy || !this.canWrite() || this.dirty || !isTemplate || savedDisabled || !!pending}
          @click=${() => void this.collectNow()}>${this.collectBusy ? '采集中…' : '立即采集'}</button>
        ${pending ? html`<button class="btn" .disabled=${this.collectBusy}
          @click=${() => this.queryPendingCollect()}>查询本次任务</button>` : nothing}
        ${pending ? html`<button class="btn" .disabled=${this.collectBusy || savedDisabled}
          @click=${() => void this.collectNow()}>重试同一请求</button>` : nothing}
      </div>
      ${task ? html`<dl class="facts">
        <div><dt>任务</dt><dd>${task.id.slice(0, 8)} · ${collectStateLabels[task.state] ?? task.state}</dd></div>
        <div><dt>目标版本</dt><dd>${task.revision}</dd></div>
        <div><dt>受理时间</dt><dd>${new Date(task.created_at).toLocaleString('zh-CN')}</dd></div>
        <div><dt>开始执行</dt><dd>${task.started_at ? new Date(task.started_at).toLocaleString('zh-CN') : '尚未开始'}</dd></div>
        <div><dt>结束</dt><dd>${task.finished_at ? new Date(task.finished_at).toLocaleString('zh-CN') : '未结束'}</dd></div>
        <div><dt>采集结果</dt><dd>${task.outcome ? collectOutcomeLabels[task.outcome] : '未产生结果'}${task.error_code ? ` · ${task.error_code}` : ''}</dd></div>
      </dl>` : (state === 'absent' ? html`<p role="status">没有找到该采集请求的记录；可以用同一请求重试，服务端不会重复执行。</p>` : nothing)}
      ${samples.length ? html`<h3>本次样本</h3><div class="scroll"><app-data-table .columns=${[
        { key: 'metric', label: '指标' }, { key: 'value', label: '值' }, { key: 'observed_at', label: '观测时间' },
        { key: 'quality', label: '质量' }]}
        .rows=${samples.map(sample => ({ metric: metricName(sample.metric.id),
          value: `${formatValue(sample.value)} ${sample.unit}`, observed_at: sample.observed_at,
          quality: String((sample.quality as { status?: string } | null)?.status ?? '—') }))}></app-data-table></div>
        <details><summary>样本身份（不可变 ID）</summary><pre>${JSON.stringify(samples, null, 2)}</pre></details>`
        : (task ? html`<p role="status">本次任务没有写入任何正式样本，不能视为采集成功。</p>` : nothing)}
      ${this.collectResult?.attempts.length ? html`<h3>尝试</h3><ul aria-label="采集尝试">${this.collectResult.attempts.map(attempt => html`<li>
        ${attempt.collector_id ?? '采集器'} · ${attempt.status} · ${attempt.id}</li>`)}</ul>` : nothing}
    </app-card>`;
  }

  private renderStatus() {
    const status = this.collection, binding = this.binding;
    const effective = this.effectivePins();
    const applied = this.formalForPublished(status);
    const savedDisabled = this.savedWithoutEnabling();
    const stopped = savedDisabled || (applied && status?.effective_enabled.enabled === false)
      || (binding?.application?.status === 'applied' && binding.application.applied_revision === binding.revision
        && binding.pending?.plan.settings.enabled === false);
    const first = applied && !stopped ? status?.formal_visibility.first_observed_at ?? null : null;
    const last = applied && !stopped ? status?.formal_visibility.last_observed_at ?? null : null;
    const statusMatches = status?.binding.published_revision === binding?.revision;
    const application = statusMatches ? status?.binding.application : binding?.application?.status;
    const validationFailed = applied && !stopped && status?.formal_visibility.state === 'failed';
    const recentFailure = applied && !stopped && status?.collection.state === 'failed';
    const stale = applied && !stopped && status?.blockers.includes('STALE_SAMPLE');
    const text = binding?.source !== 'template' ? '未关联模板' : this.statusError ? '采集状态未知'
      : savedDisabled ? '采集已停用' : application === 'failed' ? '配置应用失败' : application === 'pending' ? '配置已发布，等待应用'
        : stopped ? '采集已停用' : validationFailed ? '正式数据验证失败'
          : recentFailure ? '最近采集失败' : last ? stale ? '正式样本已过期' : '已收到正式样本'
            : applied ? '等待第一批正式数据' : '待确认配置状态';
    const variant = recentFailure || stale || validationFailed || application === 'failed' ? 'warn'
      : applied && !stopped && !!last ? 'ok' : 'muted';
    const interval = binding?.effective?.interval_ms
      ?? (applied ? binding?.pending?.plan.settings.interval_ms : undefined);
    const counts = effective.map(pin => this.details[pinKey(pin)]?.items.length);
    const count = counts.every(entry => entry !== undefined) ? counts.reduce((total, entry) => total + entry, 0) : null;
    return html`<app-card class="state-card"><div class="section-title">
      <div><h2>当前生效</h2>
        ${effective.length ? html`<p>${effective.map(pin => this.names[pin.template_id] ?? pin.template_id).join('、')}${count !== null ? ` · ${count} 个监控项` : ''}</p>`
          : html`<p class="muted">暂无生效模板</p>`}</div>
      <div class="actions">
        <app-badge variant=${variant} role="status">${text}</app-badge>
        <button type="button" class="btn btn-ghost" @click=${() => { this.runOpen = true; }}>查看采集运行</button>
      </div>
    </div>
    ${effective.length || first || last ? html`<dl class="facts">
      ${typeof interval === 'number' ? html`<div><dt>默认周期</dt><dd>${formatTemplateDuration(interval)}</dd></div>` : nothing}
      ${first ? html`<div><dt>首次正式样本</dt><dd><time datetime=${first}>${new Date(first).toLocaleString('zh-CN')}</time></dd></div>` : nothing}
      ${last ? html`<div><dt>最近正式样本</dt><dd><time datetime=${last}>${new Date(last).toLocaleString('zh-CN')}</time></dd></div>` : nothing}
    </dl>` : nothing}
    ${savedDisabled ? html`<p class="muted">所选模板已保存。启用采集前需重新检查配置和试采。</p>` : nothing}
    ${this.unresolved.length ? html`<div class="catalog-footer"><p role="status">上次发布结果尚未确认，请先查询结果。</p>
      ${this.unresolved.filter(entry => entry.key !== this.currentPending()?.key).map(entry => html`<button class="btn btn-sm"
        @click=${() => void this.lookup(entry.key, this.generation, null, true)}>查询发布结果</button>`)}</div>` : nothing}
    ${this.intentStorageError ? html`<p class="notice error" role="alert">${this.intentStorageError}</p>` : nothing}
    ${this.intentStorageLimited ? html`<p class="notice" role="status">${intentStorageMessage}</p>` : nothing}
    ${this.statusError || this.pollLimitReached ? html`<div class="catalog-footer">
      <p class="muted" role="status">${this.statusError || '自动刷新已结束，尚未确认正式样本。'}</p>
      <button class="btn btn-refresh" .disabled=${this.busy} @click=${() => void this.refreshStatus()}>刷新状态</button>
    </div>` : nothing}
    </app-card>`;
  }

  private renderEffectivePolicy() {
    const effective = this.binding?.effective;
    const configuration = effective?.configuration;
    if (!configuration) {
      const message = effective ? '当前生效版本的采集设置暂不可读。' : '采集设置将在配置生效后显示。';
      return html`<app-card><h2>生效采集设置</h2><p class="muted">${message}</p></app-card>`;
    }

    const group = configuration.group_id;
    const groupLabel = group ?? (group === null ? '未关联' : '来源待确认');
    const settings = settingKeys.map(key => {
      const value = configuration.settings[key];
      const source = configuration.setting_sources[key];
      return {
        name: settingLabels[key],
        value: typeof value === 'boolean' ? value ? '已启用' : '已停用'
          : key.endsWith('_ms') ? formatTemplateDuration(value) : String(value),
        source: source === 'group' && group ? `策略组 · ${group}` : source ? settingSourceLabels[source] : '来源待确认',
      };
    });
    const overrides = configuration.metrics.filter(entry => entry.override || entry.source === 'group').map(entry => ({
      name: metricName(entry.metric.id),
      value: label(entry.decision ?? undefined),
      source: entry.override ? `本资源覆盖 · 配置为${entry.override === 'enable' ? '启用' : '停用'}`
        : group ? `策略组 · ${group}` : '策略组',
    }));
    for (const entry of configuration.parameters) {
      for (const parameter of entry.parameters.filter(item => item.source === 'override')) {
        overrides.push({
          name: `${this.names[entry.pin.template_id] ?? entry.pin.template_id} · ${parameter.name}`,
          value: typeof parameter.effective === 'boolean' ? parameter.effective ? '是' : '否'
            : parameter.name === 'interval_ms' && typeof parameter.effective === 'number'
              ? formatTemplateDuration(parameter.effective) : formatValue(parameter.effective),
          source: '本资源覆盖',
        });
      }
    }
    return html`<app-card class="policy-summary"><h2>生效采集设置</h2>
      <p class="muted policy-caption">策略组 ${groupLabel} · 生效配置 ${effective.revision}</p>
      <div class="scroll"><app-data-table aria-label="生效采集设置" .columns=${policyColumns} .rows=${settings}
        .dense=${true}></app-data-table></div>
      ${overrides.length ? html`<section class="policy-overrides" aria-labelledby="active-policy-overrides">
        <h3 class="policy-caption" id="active-policy-overrides">监控项与模板参数覆盖</h3>
        <div class="scroll"><app-data-table .columns=${policyColumns} .rows=${overrides} .dense=${true}></app-data-table></div>
      </section>` : nothing}
    </app-card>`;
  }

  private renderSupportingDialogs() {
    const pin = this.detailPin;
    const proceedFromCheck = this.trialReady() && !this.trial;
    const close = (event: Event, action: () => void) => { event.stopPropagation(); action(); };
    return html`
      <template-binding-detail-dialog .open=${!!pin} .templateName=${pin ? this.names[pin.template_id] ?? pin.template_id : ''}
        .resourceTypes=${this.templates.find(template => template.template_id === pin?.template_id)?.resource_types ?? []}
        .detail=${pin ? this.details[pinKey(pin)] ?? null : null} .loading=${this.detailLoading} .error=${this.detailError}
        @template-detail-close=${() => { this.detailPin = null; this.detailRequest++; }}
        @template-detail-retry=${() => { if (pin) void this.openDetail(pin); }}></template-binding-detail-dialog>
      <template-trial-result-dialog .open=${this.trialOpen} .trial=${this.trial} .preview=${this.preview}
        .templateNames=${this.names} .itemNames=${this.trialOpen ? this.trialItemNames() : {}} .error=${this.trialError}
        @trial-result-close=${() => { this.trialOpen = false; }}></template-trial-result-dialog>
      <app-dialog .open=${this.checkOpen} size="lg" title="配置检查结果"
        @app-dialog-close=${(event: Event) => close(event, () => { this.checkOpen = false; })}>
        ${this.checkOpen ? this.renderPreview() : nothing}
        <div slot="footer">
          <button class="btn" @click=${() => { this.checkOpen = false; }}>${proceedFromCheck ? '关闭' : '返回配置'}</button>
          ${proceedFromCheck ? html`<button class="btn-primary" .disabled=${!this.canWrite() || this.remoteRevisionConflict}
            @click=${() => { this.checkOpen = false; void this.runTrial(); }}>${this.saveOnly() ? '核对停用配置' : '开始试采'}</button>`
            : html`<button class="btn" .disabled=${this.busy || !this.canWrite() || this.remoteRevisionConflict}
              @click=${() => void this.previewFlow()}>重新检查配置</button>`}
        </div>
      </app-dialog>
      <app-dialog .open=${this.runOpen} size="wide" title="采集运行"
        @app-dialog-close=${(event: Event) => close(event, () => { this.runOpen = false; })}>
        ${this.runOpen ? html`<div class="run-details">
          <div class="section-title"><h2>采集状态</h2>
            <button class="btn btn-refresh" .disabled=${this.busy} @click=${() => void this.refreshStatus()}>刷新状态</button></div>
          ${this.statusError ? html`<p role="alert">${this.statusError}</p>`
            : this.collection ? renderCollectionStatus(this.collection) : html`<p>采集状态未知</p>`}
          ${this.renderEffectivePolicy()}
          ${this.renderCollect()}
        </div>` : nothing}
        <div slot="footer">
          <button class="btn" @click=${() => { this.runOpen = false; }}>关闭</button>
          <button class="btn" .disabled=${this.busy}
            @click=${() => { this.runOpen = false; this.confirmDiscard(() => void this.reloadAll()); }}>重新加载配置</button>
        </div>
      </app-dialog>
      ${this.renderRemovalDialog()}`;
  }

  render() {
    return html`<style>${sharedFieldStyles}${collectionFactsStyles}${collectionLayoutStyles}${NativeTemplateConfiguration.componentStyles.map(style => style.cssText).join('')}</style>
      ${!this.loaded && !this.error ? html`<div class="notice" role="status">正在读取采集配置…</div>` : nothing}
      ${this.loaded && !this.canManage ? html`<p class="notice">只读：未获得此资源的管理权限。</p>` : nothing}
      ${this.connectionPending ? html`<p class="notice" role="status">连接信息尚未保存，请先保存连接后再检查或应用采集配置。</p>` : nothing}
      ${this.error && !this.previewIssue ? html`<p class="notice error" role="alert">${this.error}</p>
        ${!this.loaded && this.resourceId > 0 ? html`<button class="btn btn-refresh" ?disabled=${this.busy} @click=${this.load}>重试读取采集配置</button>` : nothing}` : nothing}
      ${this.loaded ? html`<div class="configuration-stack">
        ${this.renderStatus()}${this.renderCatalog()}${this.renderFlow()}
      </div>${this.renderSupportingDialogs()}` : nothing}
      <app-dialog .open=${this.discardPending} title="放弃未发布的修改？" @app-dialog-close=${(event: Event) => { event.stopPropagation(); this.discardPending = false; this.afterDiscard = null; }}>
        <p>放弃后回到当前已发布的配置。</p>
        <div slot="footer"><button class="btn" @click=${() => { this.discardPending = false; this.afterDiscard = null; }}>继续编辑</button>
          <button class="btn-primary" @click=${() => { this.discardPending = false; const action = this.afterDiscard; this.afterDiscard = null; action?.(); }}>放弃修改并继续</button></div>
      </app-dialog>`;
  }
}
