import { authFetch } from '../../../api/index.js';
import type { TemplateBindingStatus as TemplateBindingStatusWire, TemplateCatalog as TemplateCatalogWire, TemplateTriggerRules, TemplateVersionDetail as TemplateVersionDetailWire } from '../../../api/generated/public-api.js';
import type { Overrides } from './metric-policy-fields.js';

export type Pin = { id: string; version: string; digest: string };
export interface Applicability { attribute: string; value: string | number | boolean | null; supported_values: string[]; status: string }
export interface Resolved {
  applicability?: Applicability[];
  settings: Record<string, number | boolean>;
  sources: Record<string, { layer: string; id: string }>;
  metric_templates: Array<{ metric: { id: string; semantic_version: string }; enabled: boolean; decision: string;
    capability: { status: string; basis: unknown[]; evaluated_at: string; valid_until: string } }>;
  metric_sources: Record<string, { layer: string; id: string }>;
}
export interface Published {
  binding: { package: Pin; revision: number; group_id: string | null; overrides: Overrides };
  resolved: Resolved;
  application: { status: string; applied_revision: number | null };
}
export interface Catalog {
  packages: Array<{ package: Pin & { resource_type: string; applicability: Array<{ attribute: string; values: string[] }>;
    collectors?: Array<{ mappings?: Array<{ metric: { id: string } }> }> };
    derived?: Array<{ output: { id: string } }>; recommendations: Record<string, number | boolean>;
    documentation: Array<{ collector_id?: string; permissions?: string[]; discovery?: string }> }>;
  metrics: Array<{ id: string; category: string; semantic_version: string; unit: string; kind: string; resource_type: string }>;
}
/** Wire contract: MAX-189 configuration-status.ts, contract_version 1.0.0. */
export interface CollectionStatus {
  contract_version: '1.0.0';
  resource: { type: string; id: number };
  evaluated_at: string;
  can_manage: boolean;
  binding: { state: 'bound' | 'unbound'; package: Pin | null; published_revision: number | null; applied_revision: number | null; application: string };
  effective_enabled: { enabled: boolean; global_enabled: boolean; asset_enabled: boolean; policy_enabled: boolean; source: string };
  collection: { state: string; last_attempt_at: string | null; last_success_at: string | null; in_flight: boolean };
  formal_visibility: { state: string; source: string; first_observed_at?: string | null; last_observed_at: string | null; generation: number | null };
  blockers: string[];
  coverage: Array<{ metric: { id: string; semantic_version: string }; state: string; reason: string | null }>;
}
export interface Recommendation { package: Pin; status: string; recommended: boolean; applicability: Applicability[]; metrics: string[]; missing_core_metrics?: string[] }
export interface RecommendationResult {
  resource: { type: string; id: number }; evaluated_at: string;
  packages: Array<{ release: Catalog['packages'][number]; compatibility: 'compatible' | 'incompatible' | 'unknown';
    recommended: boolean; checks: Applicability[]; coverage: Array<{ id: string; semantic_version: string }>; missing_core_metrics: string[] }>;
}
/** Adapt recommendations once; no compatibility is inferred from package ordering. */
export const recommendationOptions = (data: RecommendationResult): Recommendation[] => data.packages.map(p => ({
  package: p.release.package, status: p.compatibility === 'compatible' ? 'supported' : p.compatibility === 'incompatible' ? 'unsupported' : 'unknown',
  recommended: p.recommended, applicability: p.checks, metrics: p.coverage.map(m => m.id), missing_core_metrics: p.missing_core_metrics ?? [],
}));
/** A missing template metric is a version limitation only when every release that
 * provides it is explicitly rejected for this resource version. */
export function coverageAvailability(status: CollectionStatus, data: RecommendationResult): CollectionStatus {
  return { ...status, coverage: status.coverage.map(c => {
    if (c.state !== 'not_covered') return c;
    const providers = data.packages.filter(p => p.coverage.some(m => m.id === c.metric.id));
    return providers.length && providers.every(p => p.compatibility === 'incompatible'
      && p.checks.some(check => check.attribute === 'db.version' && check.status === 'unsupported'))
      ? { ...c, state: 'unsupported', reason: 'VERSION_UNSUPPORTED' } : c;
  }) };
}
/** Status strip only: recommendations are a separate product column and must not gate history. */
export const readCollectionSummary = (type: string, id: number) => metricRequest<CollectionStatus>(`${collectionRoot(type, id)}/status`);
/** Wire contract: MAX-189 CollectionAttemptSchema, newest first (LIMIT 20). */
export interface CollectionAttempt {
  status: 'running' | 'succeeded' | 'partial' | 'failed' | 'cancelled';
  started_at: string; ended_at?: string;
  error: 'timeout' | 'permission_denied' | 'connection_error' | 'parse_error' | 'cancelled' | null;
  evidence_code?: string;
}
export async function readCollectionAttempts(type: string, id: number): Promise<CollectionAttempt[]> {
  const rows = await metricRequest<CollectionAttempt[]>(`${collectionRoot(type, id)}/attempts`);
  if (!Array.isArray(rows)) throw new Error('METRIC_ATTEMPT_CONTRACT');
  return rows;
}
export async function readCollectionStatus(type: string, id: number): Promise<CollectionStatus> {
  const status = await metricRequest<CollectionStatus>(`${collectionRoot(type, id)}/status`);
  // Capacity is a separate product column. Preserve verified binding state when
  // supplementary recommendation metadata cannot be read; do not invent support.
  if (type !== 'instance') return status;
  try { return coverageAvailability(status, await metricRequest<RecommendationResult>(`${collectionRoot(type, id)}/recommendations`)); }
  catch (e) { if (e instanceof MetricRequestError && [401, 403, 404].includes(e.status)) throw e; return status; }
}
export interface PolicyGroup { id: string; label?: string; revision: number; can_manage?: boolean }
export class MetricRequestError extends Error {
  constructor(readonly status: number, readonly code?: string,
    /** Structured rejection fields (conflict item/setting, release, provider), never a driver message. */
    readonly details: Record<string, unknown> = {}) { super(String(status)); }
}
export async function metricRequest<T>(path: string, body?: unknown, signal?: AbortSignal, refreshAccess = true): Promise<T> {
  const response = await authFetch(`/api/metrics/${path}`, {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(35000)]) : AbortSignal.timeout(35000),
    refreshAccess,
    ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const body = await Promise.resolve().then(() => response.json()).catch(() => null);
    const { error, ...details } = body && typeof body === 'object' ? body as Record<string, unknown> : {} as Record<string, unknown>;
    throw new MetricRequestError(response.status, typeof error === 'string' ? error : undefined, details);
  }
  const data = await response.json();
  if (path.endsWith('/status') && (!data || data.contract_version !== '1.0.0' || !data.binding
    || !['bound', 'unbound'].includes(data.binding.state) || !data.effective_enabled || !data.collection
    || !data.formal_visibility || typeof data.can_manage !== 'boolean'
    || !['enabled', 'global_enabled', 'asset_enabled', 'policy_enabled'].every(key => typeof data.effective_enabled[key] === 'boolean')
    || typeof data.effective_enabled.source !== 'string' || typeof data.binding.application !== 'string'
    || typeof data.collection.state !== 'string' || typeof data.formal_visibility.state !== 'string'
    || !Array.isArray(data.blockers) || !data.blockers.every((b: unknown) => typeof b === 'string')
    || !Array.isArray(data.coverage) || !data.coverage.every((c: CollectionStatus['coverage'][number]) =>
      c && typeof c.metric?.id === 'string' && typeof c.state === 'string'))) {
    throw new Error('METRIC_STATUS_CONTRACT');
  }
  return data;
}
export const isMetricAccessError = (error: unknown) =>
  error instanceof MetricRequestError && [401, 403, 404].includes(error.status);

export function metricReadError(error: unknown, subject: string): string {
  if (error instanceof MetricRequestError) {
    if (error.status === 401) return '登录已失效';
    if (error.status === 403) return '没有此资源的查看权限';
    if (error.status === 404) return '资源不存在或已不可读；受保护结果已清除。';
    if (error.status === 503) return `${subject}服务暂不可用（503），请稍后重试。`;
    if (error.status === 504) return `${subject}读取超时，请重试。`;
    if (error.code === 'QUERY_LIMIT_EXCEEDED') return '所选范围内的数据过多，请缩短时间范围。';
    if ([400, 422].includes(error.status)) return `${subject}查询参数未通过校验，请检查时间范围和采样设置。`;
  }
  if (error && typeof error === 'object' && 'name' in error && error.name === 'TimeoutError') {
    return `${subject}读取超时，请重试。`;
  }
  return `${subject}读取失败，请重试。`;
}

export const metricError = (error: unknown) => ({
  '401': '登录已失效，请重新登录', '403': '没有此资源的操作权限', '404': '配置或资源不存在',
  '422': '配置或试采未通过，请检查兼容性和采集证据后重试',
  '409': '配置已变化或试采正在运行，请重新加载并预览、试采', '400': '配置不符合约束，请检查覆盖值和依赖',
}[error instanceof Error ? error.message : ''] ?? '暂时无法完成操作，请稍后重试');
export const collectionStatusLabels: Record<string, string> = {
  GLOBAL_COLLECTION_DISABLED: '全局采集已关闭，请联系运维启用采集服务',
  ASSET_COLLECTION_DISABLED: '资产采集已停用，模板启用不能覆盖资产停用', POLICY_COLLECTION_DISABLED: '策略采集已停用',
  APPLICATION_PENDING: '等待调度应用', APPLICATION_FAILED: '调度应用失败，请检查服务日志并重新检查配置',
  PACKAGE_INCOMPATIBLE: '模板与资源不兼容', CAPABILITY_UNKNOWN: '资源能力待验证', COLLECTION_FAILED: '最近采集失败',
  SOURCE_VALIDATION_PENDING: '正式来源验证中', SOURCE_VALIDATION_FAILED: '正式来源验证失败', AWAITING_SAMPLE: '等待正式样本', UNBOUND: '尚未绑定采集模板',
  global: '全局开关', validating: '来源验证中', running: '采集中', succeeded: '最近采集成功',
  bound: '已绑定', unbound: '未绑定', unknown: '未知', enabled: '启用', disabled: '已停用',
  pending: '等待应用', applied: '已应用', failed: '失败', ready: '正式可用', available: '正式可用',
  waiting: '待样本', waiting_sample: '待样本', verifying: '来源验证中', blocked: '存在阻塞',
  global_disabled: '全局采集已关闭，请联系运维启用采集服务', resource_disabled: '资源已停用',
  source_not_active: '正式来源尚未接管', source_verifying: '正式来源验证中',
  covered: '模板已覆盖', not_covered: '当前模板未覆盖', unsupported: '该版本不支持', stale: '观测已陈旧', partial: '部分覆盖',
  package: '模板推荐', platform: '平台默认', resource: '本资源覆盖', group: '策略组继承', asset: '资产开关',
};
export const statusLabel = (value?: string) => collectionStatusLabels[value ?? 'unknown'] ?? '待确认';
export const collectionRoot = (type: string, id: number) => `config/resources/${type}/${id}`;

/* --- Native fixed-version template bindings (MAX-238) --------------------- */

export interface TemplatePin { template_id: string; version: number; content_hash: string }
export interface TemplateVersionSummary { version: number; content_hash: string; status: 'published' | 'retired' }
export interface TemplateSummary {
  template_id: string; name: string; status: 'draft' | 'active' | 'deprecated' | 'archived';
  current_published_version: number | null; resource_types?: string[]; versions: TemplateVersionSummary[];
  current_version_summary?: TemplateCatalogWire['templates'][number]['current_version_summary'];
}
export interface TemplateCatalogPage { templates: TemplateSummary[]; next_cursor: string | null }
export interface TemplateParameterSpec { type: 'number' | 'integer' | 'boolean' | 'string'; min?: number; max?: number }
export interface TemplateVersionDetail {
  template_id: string; version: number; status: 'published' | 'retired'; content_hash: string;
  template_name?: string;
  items: Array<{ item_id: string; version: number; display_name: string;
    canonical_metric: { id: string; semantic_version: string }; unit: string;
    dimensions: Record<string, string>; collector_ref: { package_release: string; implementation_id: string } }
    & Pick<TemplateVersionDetailWire['items'][number], 'collector_method' | 'interval_ms' | 'interval_source' | 'retention_policy'>>;
  resource_types?: string[];
  default_interval_ms?: number | null;
  trigger_refs?: TemplateVersionDetailWire['trigger_refs'];
  discovery_rules?: TemplateVersionDetailWire['discovery_rules'];
  parameters: { schema: Record<string, TemplateParameterSpec>; defaults: Record<string, number | string | boolean> };
  source_chain: Record<string, unknown>; published_at: string;
}
export type TemplateTriggerRule = NonNullable<TemplateTriggerRules['rules'][number]>;

export function formatTemplateDuration(durationMs: number | null | undefined): string {
  if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 0) return '未知';
  if (durationMs === 0) return '关闭';
  for (const [unit, ms] of [['天', 86400000], ['小时', 3600000], ['分钟', 60000], ['秒', 1000]] as const) {
    if (durationMs % ms === 0) return `${durationMs / ms} ${unit}`;
  }
  return `${durationMs} 毫秒`;
}
export interface ResolvedParameter {
  name: string; type: TemplateParameterSpec['type'];
  default: number | string | boolean | null; override: number | string | boolean | null;
  effective: number | string | boolean; source: 'default' | 'override';
}
export interface TemplatePending {
  base_revision: number; target_revision: number; resolution_identity: string;
  decided_at: string; operation_key: string;
  plan: { settings: Record<string, number | boolean>; parameters: Array<{ pin: TemplatePin; parameters: ResolvedParameter[] }>;
    releases: unknown[]; excluded: unknown[] };
}
export interface TemplateBindingStatus {
  source: 'template' | 'unbound'; revision: number | null;
  application: { status: string; applied_revision: number | null; reported_at: string | null; error_code: string | null } | null;
  template_pins: TemplatePin[]; pending: TemplatePending | null;
  /** The stored per-resource choice; an editor round-trips from this, never from a plan. */
  configuration: { overrides: Record<string, unknown>; group_id: string | null } | null;
  effective: TemplateBindingStatusWire['effective'];
  published_at: string | null;
}
export interface TemplatePreviewItem {
  interval_ms?: number;
  template_id: string; item_id: string; item_version: number;
  canonical_metric: { id: string; semantic_version: string }; unit: string; dimensions: Record<string, string>;
  release: { id: string; version: string; digest: string }; release_ref: string;
  collector_id: string; implementation_id: string; enabled: boolean;
  decision: 'collect' | 'derive' | 'disabled' | 'unsupported' | 'capability_unknown';
  capability: 'supported' | 'unsupported' | 'unknown';
}
export interface TemplateExclusion {
  pin: TemplatePin; template_id: string; item_id: string; item_version: number;
  release: { id: string; version: string; digest: string }; metric: { id: string; semantic_version: string };
  decision: 'disabled' | 'unsupported' | 'capability_unknown';
  reason: 'settings_disabled' | 'metric_disabled' | 'capability_unsupported' | 'capability_unknown';
  blocking: boolean;
}
export interface TemplatePreview {
  template: true; resource: { type: string; id: number }; revision: number; resolution_identity: string;
  executable: boolean; settings: Record<string, number | boolean>;
  parameters: Array<{ pin: TemplatePin; parameters: ResolvedParameter[] }>;
  releases: Array<{ release: { id: string; version: string; digest: string }; release_ref: string;
    interval_ms: number; timeout_ms: number; collector_ids: string[]; metric_keys: string[];
    requests_per_hour_estimate: number;
    applicability: Array<{ attribute: string; value: string | number | boolean | null; supported_values: string[]; status: string }> }>;
  items: TemplatePreviewItem[]; excluded: TemplateExclusion[];
  budget: { estimated_series_upper_bound: number; max_series_per_resource: number; requests_per_hour_estimate: number };
  plan: unknown;
}
export interface TemplateUnbindImpact {
  resource: { type: string; id: number }; revision: number; resolution_identity: string;
  removed_pins: TemplatePin[]; remaining_pins: TemplatePin[];
  removed_items: Array<{ pin: TemplatePin; template_id: string; item_id: string; item_version: number;
    canonical_metric: { id: string; semantic_version: string }; unit: string; dimensions: Record<string, string>;
    snapshot_decision: string; loses_provider: boolean; remaining_providers: Array<{ template_id: string; item_id: string; item_version: number; pin: TemplatePin;
      unit: string; dimensions: Record<string, string>; snapshot_decision: string }> }>;
  triggers: Array<{ template_id: string; rule_id: string; scope: string; version: number; pin: TemplatePin }>;
  configuration: { group_id: string | null; overrides: Record<string, unknown> };
  history: 'retained'; rule_effect: 'references_only_unknown';
}
export interface TemplateProbeCapability {
  resource_id: string; metric: { id: string; semantic_version: string };
  status: 'supported' | 'unsupported' | 'unknown'; method: 'sql' | 'ssh' | 'snmp' | 'derived';
  basis: Array<{ kind: 'resource' | 'version' | 'permission' | 'method'; evidence: string }>;
  evaluated_at: string; valid_until: string;
}
/** Bootstrap capability facts from one real read-only probe; not a trial or a binding. */
export interface TemplateProbe {
  template: true; resource: { type: string; id: number }; revision: number;
  probed_at: string; expires_at: string; capabilities: TemplateProbeCapability[];
}
export interface TemplateTrialSample {
  template_id: string; item_id: string; item_version: number;
  metric: { id: string; semantic_version: string }; value: unknown; unit: string; observed_at: string;
  dimensions?: Record<string, string>;
  quality: { status?: string; reason?: string } | null;
  read: { collector_id: string; attempt_ids: string[]; status: string };
  transform: { version: string }; unit_check: { input_unit: string; output_unit: string };
}
export interface TemplateTrial {
  trial: true; persisted: false; decision: 'attempted' | 'disabled' | 'unsupported' | 'capability_unknown';
  receipt_id: string; expires_at: string; resolution_identity: string;
  items: Array<{ template_id: string; item_id: string; item_version: number;
    phases: { read: boolean; transform: boolean; unit: boolean } }>;
  optional_exclusions: Array<{ template_id: string; item_id: string; item_version: number }>;
  samples: TemplateTrialSample[];
  attempts: Array<{ id?: string; collector_id?: string; status: string; error?: string | null; evidence_code?: string;
    metrics?: Array<{ id: string; semantic_version: string }> }>;
  releases: Array<{ release_ref: string; decision: string }>;
}
export type TemplateApplyResult =
  | { kind: 'legacy_delegate' }
  | { kind: 'replay'; base_revision: number; target_revision: number; candidate_digest: string;
      operation: { key: string; caller_key: string; receipt_id: string; status: 'committed' } }
  | { kind: 'operation_lookup_required'; candidate_digest: string;
      operation: { key: string; caller_key: string; status: 'unknown' } }
  | { kind: 'rejected'; code: string }
  | { kind: 'committed'; revision: number; resolution_identity: string;
      operation: { key: string; caller_key: string; receipt_id: string; status: 'committed' } }
  | { kind: 'rolled_back'; code: string }
  | { kind: 'commit_unknown'; cause: string;
      operation: { key: string; caller_key: string; status: 'unknown' } };
export interface TemplateOperationState {
  state: 'committed' | 'pending' | 'absent';
  operation: { resource: { type: string; id: number }; target_revision: number; candidate_digest: string;
    resolution_identity: string; status: 'committed' | 'unknown' | 'pending' } | null;
}
export interface TemplateBindingRequest {
  expected_revision: number; template_pins: TemplatePin[];
  overrides?: Record<string, unknown>; group_id?: string | null;
}
export type TemplateCollectState = 'accepted' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
/** One sample this exact task committed; never the resource's latest periodic value. */
export interface TemplateCollectSample {
  id: string; metric: { id: string; semantic_version: string }; unit: string; value: unknown;
  observed_at: string; quality: unknown; attempt_ids: string[];
}
export interface TemplateCollectTask {
  id: string; job_id: string; state: TemplateCollectState; revision: number; resolution_identity: string;
  outcome: 'sampled' | 'no_samples' | 'failed' | 'cancelled' | 'unknown' | null;
  error_code: string | null; created_at: string; started_at: string | null; finished_at: string | null;
}
export interface TemplateCollectResult {
  collect: true; resource: { type: string; id: number }; caller_key: string;
  /** `absent` proves no task with that key exists for this principal. */
  state: TemplateCollectState | 'absent';
  task: TemplateCollectTask | null;
  samples: TemplateCollectSample[];
  attempts: Array<{ id: string; collector_id: string | null; status: string }>;
}
const queryString = (params: Record<string, string | number | undefined>) => {
  const query = Object.entries(params).filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`).join('&');
  return query ? `?${query}` : '';
};
export const listMetricTemplates = (params: { query?: string; status?: string; resource_type?: string; cursor?: string; limit?: number } = {}) =>
  metricRequest<TemplateCatalogPage>(`templates${queryString(params)}`);
export const getMetricTemplateVersion = (templateId: string, version: number, signal?: AbortSignal) =>
  metricRequest<TemplateVersionDetail>(`templates/${encodeURIComponent(templateId)}/versions/${version}`, undefined, signal);
export const getMetricTemplateTriggers = (templateId: string, version: number, signal?: AbortSignal) =>
  metricRequest<TemplateTriggerRules>(`templates/${encodeURIComponent(templateId)}/versions/${version}/triggers`, undefined, signal);
export const readTemplateBinding = (type: string, id: number) =>
  metricRequest<TemplateBindingStatus>(`template-bindings/${type}/${id}`);
export const probeTemplateBinding = (type: string, id: number, body: TemplateBindingRequest) =>
  metricRequest<TemplateProbe>(`template-bindings/${type}/${id}/probe`, body);
export const previewTemplateBinding = (type: string, id: number, body: TemplateBindingRequest) =>
  metricRequest<TemplatePreview>(`template-bindings/${type}/${id}/preview`, body);
export const previewTemplateUnbind = (type: string, id: number,
  body: { expected_revision: number; expected_identity: string; remove_pins: TemplatePin[] }) =>
  metricRequest<TemplateUnbindImpact>(`template-bindings/${type}/${id}/unbind-preview`, body);
export const trialTemplateBinding = (type: string, id: number, body: TemplateBindingRequest & { receipt_id: string }) =>
  metricRequest<TemplateTrial>(`template-bindings/${type}/${id}/trial`, body);
export const applyTemplateBinding = (type: string, id: number,
  body: TemplateBindingRequest & { receipt_id: string; caller_key: string }) =>
  metricRequest<TemplateApplyResult>(`template-bindings/${type}/${id}/apply`, body);
export const readTemplateOperation = (type: string, id: number, key: string) =>
  metricRequest<TemplateOperationState>(`template-bindings/${type}/${id}/operations/${encodeURIComponent(key)}`);
export const collectTemplateBindingNow = (type: string, id: number,
  body: { caller_key: string; expected_revision: number }) =>
  metricRequest<TemplateCollectResult>(`template-bindings/${type}/${id}/collect`, body);
export const readTemplateCollectTask = (type: string, id: number, key: string) =>
  metricRequest<TemplateCollectResult>(`template-bindings/${type}/${id}/collect/${encodeURIComponent(key)}`);
export type TemplateRepinResult = { unchanged: true; template_id: string; version: number } | {
  unchanged: false; template_id: string; from_version: number; to_version: number; content_hash: string;
  changes: Array<{ item_id: string;
    from: { version: number; release: string; implementation_id: string };
    to: { version: number; release: string; implementation_id: string };
    reason: 'target_version_incompatible' }>;
  pin: TemplatePin;
};
/** Publishes one new immutable template version for this target; never edits the old version. */
export const repinMetricTemplate = (templateId: string, resource: { type: string; id: number }) =>
  metricRequest<TemplateRepinResult>(`templates/${encodeURIComponent(templateId)}/repin`, { resource });
