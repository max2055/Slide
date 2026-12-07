import { css, html, LitElement, nothing } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import './app-badge.js';
import './app-data-table.js';
import './app-dialog.js';
import './app-empty-state.js';
import type { Column } from './app-data-table.js';
import type { TemplatePreview, TemplatePreviewItem, TemplateTrial, TemplateTrialSample } from './metric-api.js';
import { metricDisplayName } from './metric-display.js';
import { isMetricTimestamp } from './metric-time.js';
import { metricDimensionText } from './metric-value-display.js';

type TrialItem = TemplateTrial['items'][number];
type TrialItemRef = TemplateTrial['optional_exclusions'][number];
type TrialAttempt = TemplateTrial['attempts'][number];
type TrialRow = {
  ref: TrialItemRef;
  item?: TrialItem;
  samples: TemplateTrialSample[];
  status: 'passed' | 'failed' | 'excluded';
};

export const trialResultItemKey = (item: TrialItemRef) => `${item.template_id}/${item.item_id}@${item.item_version}`;
const goodSample = (sample: TemplateTrialSample) => sample.value != null
  && (!sample.quality || sample.quality.status === undefined || sample.quality.status === 'good');
const phasesPassed = (item: TrialItem) => item.phases.read && item.phases.transform && item.phases.unit;

function trialRows(trial: TemplateTrial): TrialRow[] {
  const samplesByItem = new Map<string, TemplateTrialSample[]>();
  for (const sample of trial.samples) {
    const key = trialResultItemKey(sample);
    const samples = samplesByItem.get(key) ?? [];
    samples.push(sample);
    samplesByItem.set(key, samples);
  }
  const itemKeys = new Set(trial.items.map(trialResultItemKey));
  const optional = new Set(trial.optional_exclusions.map(trialResultItemKey));
  const rows = trial.items.map<TrialRow>(item => {
    const key = trialResultItemKey(item);
    const samples = samplesByItem.get(key) ?? [];
    const status = optional.has(key) ? 'excluded'
      : phasesPassed(item) && samples.some(goodSample) ? 'passed' : 'failed';
    return { ref: item, item, samples, status };
  });
  for (const ref of trial.optional_exclusions) {
    const key = trialResultItemKey(ref);
    if (!itemKeys.has(key)) rows.push({ ref, samples: samplesByItem.get(key) ?? [], status: 'excluded' });
  }
  return rows;
}

export function nativeTrialPassed(trial: TemplateTrial | null): boolean {
  if (trial?.decision !== 'attempted') return false;
  const required = trialRows(trial).filter(row => row.status !== 'excluded');
  return required.length > 0 && required.every(row => row.status === 'passed');
}

const columns: Column[] = [
  { key: 'item', label: '监控项', width: '23%' },
  { key: 'status', label: '结果', width: '9%' },
  { key: 'value', label: '采集值', width: '13%', textAlign: 'right' },
  { key: 'unit', label: '单位', width: '9%' },
  { key: 'observedAt', label: '样本采集时间', width: '21%' },
  { key: 'reason', label: '失败原因' },
];
const statuses = {
  passed: { label: '通过', variant: 'ok' },
  failed: { label: '失败', variant: 'warn' },
  excluded: { label: '可选项排除', variant: 'muted' },
  invalidSample: { label: '样本无效', variant: 'warn' },
};
const unitNames: Readonly<Record<string, string>> = { '1': '无单位', By: '字节', s: '秒', ms: '毫秒', count: '计数' };
const attemptErrors: Readonly<Record<string, string>> = {
  timeout: '采集器读取超时', permission_denied: '采集器权限不足', connection_error: '采集器连接失败',
  parse_error: '采集器解析失败', cancelled: '采集器读取已取消',
};
const qualityReasons: Readonly<Record<string, string>> = {
  partial_input: '输入不完整', legacy_unknown: '历史数据质量未知', counter_baseline: '缺少计数器基线',
  counter_reset: '计数器已重置', counter_wrap: '计数器回绕', gap: '样本存在时间缺口', missing_input: '缺少输入',
  invalid_denominator: '分母无效', precision_loss: '精度损失', source_error: '数据源错误',
  clock_skew: '时钟偏差', cardinality_exceeded: '超出序列限制', not_applicable: '不适用',
};
const qualityStatuses: Readonly<Record<string, string>> = { partial: '样本质量不完整', unknown: '样本质量未知', invalid: '样本质量无效' };
const decisionMessages: Readonly<Record<string, string>> = {
  disabled: '已停用采集', unsupported: '当前对象不支持此采集实现', capability_unknown: '采集能力待确认',
};
const exclusionReasons: Readonly<Record<string, string>> = {
  settings_disabled: '采集设置已停用', metric_disabled: '监控项已停用',
  capability_unsupported: '采集能力不支持', capability_unknown: '采集能力待确认',
};
const localDateTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function sampleTime(sample: TemplateTrialSample | undefined) {
  if (!sample) return '—';
  if (!isMetricTimestamp(sample.observed_at)) return '时间未知';
  const parts = Object.fromEntries(localDateTime.formatToParts(new Date(sample.observed_at)).map(({ type, value }) => [type, value]));
  return html`<time datetime=${sample.observed_at} title=${sample.observed_at}>${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}</time>`;
}

function sampleValue(value: unknown): string {
  if (value == null) return '—';
  if (typeof value === 'object') return 'value' in value ? sampleValue(value.value) : JSON.stringify(value);
  // Preserve the exact decimal representation, including int64 strings and tiny floats.
  return String(value).replace(/^-?\d+(?=\.|$)/, integer => integer.replace(/\B(?=(\d{3})+(?!\d))/g, ','));
}

function attemptMessage(attempt: TrialAttempt): string {
  const error = attempt.error ? attemptErrors[attempt.error] ?? attempt.error : '';
  return [error, attempt.evidence_code].filter(Boolean).join(' · ');
}

function failedSampleReason(item: TrialItem | undefined, sample: TemplateTrialSample | undefined): string {
  if (!sample) return '未返回样本';
  const phases = item?.phases;
  const status = sample.quality?.status;
  const reason = sample.quality?.reason;
  return [
    !phases?.read && '读取未通过',
    phases?.read && !phases.transform && '转换未通过',
    phases?.read && phases.transform && !phases.unit && '单位校验未通过',
    sample.value == null && '未返回有效值',
    status && status !== 'good' && (qualityStatuses[status] ?? `样本质量 ${status}`),
    reason && reason !== 'none' && (qualityReasons[reason] ?? reason),
  ].filter(Boolean).join(' · ');
}

/** Runner IDs include resource, revision, exact release and collector. */
function expectedAttemptId(preview: TemplatePreview, item: TemplatePreviewItem): string {
  return `template-trial:${preview.resource.type}:${preview.resource.id}:${preview.revision}:${item.release_ref}:${item.collector_id}`;
}

function matchedFailure(attempt: TrialAttempt, preview: TemplatePreview | null, item: TemplatePreviewItem | undefined, samples: TemplateTrialSample[]) {
  // A partial collector attempt may contain an error from a different output.
  const { id, collector_id } = attempt;
  if (!id || !['failed', 'cancelled'].includes(attempt.status)) return false;
  const metric = item?.canonical_metric ?? samples[0]?.metric;
  if (attempt.metrics && metric && !attempt.metrics.some(ref => ref.id === metric.id && ref.semantic_version === metric.semantic_version)) return false;
  if (preview && item && collector_id === item.collector_id && id === expectedAttemptId(preview, item)) return true;
  return samples.some(sample => sample.read.collector_id === collector_id && sample.read.attempt_ids.includes(id));
}

@customElement('template-trial-result-dialog')
export class TemplateTrialResultDialog extends LitElement {
  @property({ type: Boolean }) open = false;
  @property({ attribute: false }) trial: TemplateTrial | null = null;
  @property({ attribute: false }) preview: TemplatePreview | null = null;
  @property({ attribute: false }) templateNames: Readonly<Record<string, string>> = {};
  @property({ attribute: false }) itemNames: Readonly<Record<string, string>> = {};
  @property() resourceName = '';
  @property() error = '';

  static styles = [sharedBtnStyles, css`
    .subtitle {
      margin: 0 0 var(--space-lg);
      color: var(--muted);
      font-size: var(--text-sm);
      overflow-wrap: anywhere;
    }
    .trial-summary {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-md);
      margin-bottom: var(--space-md);
    }
    .trial-counts { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-sm); }
    .trial-timezone { color: var(--muted); font-size: var(--text-sm); white-space: nowrap; }
    .trial-table { overflow-x: auto; }
    .trial-table .data-table { min-width: 47rem; }
    .trial-table .data-table tbody tr:last-child td { border-bottom: 0; }
    .trial-table .data-table tbody tr:has(.trial-row-failed) { background: var(--danger-subtle); }
    .trial-table .data-table td { overflow-wrap: anywhere; vertical-align: top; }
    .trial-table time { white-space: nowrap; }
    .trial-table strong { color: var(--text-strong); }
    .trial-dimensions { display: block; margin-top: var(--space-xs); color: var(--muted); }
    .trial-value, .trial-table time { font-variant-numeric: tabular-nums; }
    .trial-failure { color: var(--danger); }
    .notice {
      margin: var(--space-md) 0 0;
      padding: var(--space-sm) var(--space-md);
      border: 1px solid color-mix(in srgb, var(--danger) 20%, var(--border));
      border-radius: var(--radius-sm);
      background: var(--danger-subtle);
      overflow-wrap: anywhere;
    }
    .attempts { margin-top: var(--space-md); overflow-wrap: anywhere; }
    .attempts ul { margin: var(--space-xs) 0 0; padding-inline-start: var(--space-xl); }
  `];

  private close(event?: Event) {
    event?.stopPropagation();
    this.dispatchEvent(new CustomEvent('trial-result-close', { bubbles: true, composed: true }));
  }

  private renderTrial(trial: TemplateTrial) {
    const preview = this.preview?.resolution_identity === trial.resolution_identity ? this.preview : null;
    const rows = trialRows(trial);
    const passed = rows.filter(row => row.status === 'passed').length;
    const failed = rows.filter(row => row.status === 'failed').length;
    const excluded = rows.length - passed - failed;
    const disabled = !passed && !failed && !trial.attempts.length && (trial.decision === 'disabled' || preview?.settings.enabled === false);
    const success = trial.decision === 'attempted' && passed > 0 && failed === 0;
    const templateIds = new Set(rows.map(row => row.ref.template_id));
    const subtitle = [...templateIds].map(id => this.templateNames[id] ?? id).join('、');
    const subtitleText = [subtitle, this.resourceName].filter(Boolean).join(' · ');
    const previewItems = new Map(preview?.items.map(item => [trialResultItemKey(item), item]));
    const previewExclusions = new Map(preview?.excluded.map(item => [trialResultItemKey(item), item]));
    const attempts = trial.attempts.filter(attempt => attemptMessage(attempt));
    const matched = new Set<TrialAttempt>();
    const tableRows = rows.flatMap(row => {
      const key = trialResultItemKey(row.ref);
      const item = previewItems.get(key);
      const exclusion = previewExclusions.get(key);
      const metricId = row.samples[0]?.metric.id ?? item?.canonical_metric.id ?? exclusion?.metric.id;
      const itemName = this.itemNames[key];
      const label = itemName && itemName !== metricId ? itemName
        : metricId ? metricDisplayName(metricId) : row.ref.item_id;
      const templateName = templateIds.size > 1 ? this.templateNames[row.ref.template_id] ?? row.ref.template_id : '';
      const release = item && trial.releases.find(release => release.release_ref === item.release_ref);
      const releaseReason = release ? decisionMessages[release.decision] : '';
      const failures = row.status === 'failed' ? attempts.filter(attempt => matchedFailure(attempt, preview, item, row.samples)) : [];
      failures.forEach(attempt => matched.add(attempt));
      const collectionReasons = [...failures.map(attemptMessage), releaseReason].filter(Boolean);
      const samples = row.samples.length ? row.samples : [undefined];
      return samples.map(sample => {
        const status = row.status === 'passed' && sample && !goodSample(sample) ? 'invalidSample' : row.status;
        const sampleFailed = status === 'failed' || status === 'invalidSample';
        const reasons = status === 'excluded'
          ? [exclusion && exclusionReasons[exclusion.reason]]
          : sampleFailed ? [
            ...collectionReasons,
            sample || !collectionReasons.length ? failedSampleReason(row.item, sample) : '',
          ] : [];
        const dimensions = sample ? metricDimensionText(sample.dimensions ?? {}) : '';
        const variant = statuses[status];
        return {
          item: html`<strong class=${sampleFailed ? 'trial-row-failed' : ''}>${label}</strong>
            ${templateName || dimensions ? html`<span class="trial-dimensions">${[templateName, dimensions].filter(Boolean).join(' · ')}</span>` : nothing}`,
          status: html`<app-badge variant=${variant.variant}>${variant.label}</app-badge>`,
          value: html`<span class="trial-value">${sampleValue(sample?.value)}</span>`,
          unit: sample ? unitNames[sample.unit] ?? sample.unit : '—',
          observedAt: sampleTime(sample),
          reason: html`<span class=${sampleFailed ? 'trial-failure' : ''}>${[...new Set(reasons.filter(Boolean))].join(' · ') || '—'}</span>`,
        };
      });
    });
    const unassigned = attempts.filter(attempt => !matched.has(attempt));
    return html`
      ${subtitleText ? html`<p class="subtitle">${subtitleText}</p>` : nothing}
      <div class="trial-summary">
        <div class="trial-counts">
          <app-badge variant=${success ? 'ok' : disabled ? 'muted' : 'warn'}>${success ? '试采通过' : disabled ? '已停用采集' : '试采未通过'}</app-badge>
          ${disabled ? nothing : html`<strong>${passed} 项通过 · ${failed} 项失败${excluded ? ` · ${excluded} 项排除` : ''}</strong>`}
        </div>
        ${trial.samples.length ? html`<span class="trial-timezone">本地时间 · ${localDateTime.resolvedOptions().timeZone}</span>` : nothing}
      </div>
      ${tableRows.length ? html`<div class="trial-table"><app-data-table .columns=${columns} .rows=${tableRows} .striped=${false}></app-data-table></div>`
        : html`<app-empty-state title=${disabled ? '当前配置已停用，未执行采集' : '没有返回监控项试采明细'}></app-empty-state>`}
      ${unassigned.length ? html`<section class="attempts" aria-label="本次试采的采集器错误">
        <strong>本次试采的采集器错误</strong>
        <ul>${unassigned.map(attempt => {
          const item = preview?.items.find(item => attempt.collector_id === item.collector_id && attempt.id === expectedAttemptId(preview, item));
          const scope = [item && `${item.release.id}@${item.release.version}`, attempt.collector_id].filter(Boolean).join(' · ');
          return html`<li>${scope ? `${scope} · ` : ''}${attemptMessage(attempt)}</li>`;
        })}</ul>
      </section>` : nothing}
      ${!success && !disabled ? html`<p class="notice" role="status">
        ${failed ? '必要监控项试采失败。处理原因并重新试采，通过后可应用配置。'
          : decisionMessages[trial.decision] ?? '本次试采没有可用于应用配置的结果，请重新检查后试采。'}
      </p>` : nothing}
    `;
  }

  render() {
    if (!this.open) return nothing;
    return html`<app-dialog .open=${this.open} size="wide" title="试采结果" @app-dialog-close=${this.close}>
      ${this.error ? html`<p class="notice" role="alert">${this.error}</p>`
        : this.trial ? this.renderTrial(this.trial) : html`<app-empty-state title="没有可查看的试采结果"></app-empty-state>`}
      <button slot="footer" type="button" class="btn" @click=${this.close}>关闭</button>
    </app-dialog>`;
  }
}
