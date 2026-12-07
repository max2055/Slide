import { css, html, LitElement, nothing, type PropertyValues, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import { sharedFieldStyles } from '../../styles/shared-field-styles.js';
import { sharedSkeletonStyles } from '../../styles/shared-skeleton-styles.js';
import { formatTemplateDuration, getMetricTemplateTriggers, metricReadError,
  type TemplateTriggerRule, type TemplateVersionDetail } from './metric-api.js';
import { metricDisplayName, triggerRecoveryModes } from './metric-display.js';
import { resourceLabels } from './resource-metric-summary.js';
import './app-badge.js';
import './app-dialog.js';
import './app-empty-state.js';

type Item = TemplateVersionDetail['items'][number];
type Expression = TemplateTriggerRule['problem'];
type TriggerRef = NonNullable<TemplateVersionDetail['trigger_refs']>[number];
type DiscoveryRule = NonNullable<TemplateVersionDetail['discovery_rules']>[number];
type Tab = 'items' | 'triggers' | 'discovery';
type Criteria = { query: string; filter: string };
type Cell = string | TemplateResult;
type Row = { key: string; name: string; search: string; filter?: string; cells: Cell[]; facts: Array<[string, Cell]> };

const tabs = {
  items: { label: '监控项', search: '搜索名称或指标标识', columns: ['监控项名称', '单位', '采集周期', '历史保留', '趋势保留'] },
  triggers: { label: '触发器', search: '搜索触发器或监控项', columns: ['触发器名称', '级别', '关联监控项', '触发条件', '恢复条件'] },
  discovery: { label: '自动发现', search: '搜索发现规则或对象', columns: ['发现规则', '发现对象', '生成的监控项', '生成的触发器'] },
} as const;
const tabOrder = Object.keys(tabs) as Tab[];
const emptyMessages: Record<Tab, string> = { items: '此模板没有监控项。', triggers: '此模板未配置触发器。', discovery: '此模板未设置自动发现。' };
const intervals = { item: '单独设置', template: '模板默认', package: '采集包默认', unknown: '来源未知' };
const unitLabels: Record<string, string> = { '1': '无单位', By: '字节', s: '秒', ms: '毫秒', count: '个', 'By/s': '字节/秒', 'count/s': '个/秒' };
const dimensionLabels: Record<string, string> = {
  mount: '挂载点', mount_point: '挂载点', mountpoint: '挂载点', device: '设备', fs_type: '文件系统类型',
  interface: '网络接口', if_index: '接口索引', if_name: '接口名称', database: '数据库',
};
const itemName = (item: Item) => item.display_name === item.canonical_metric.id ? metricDisplayName(item.canonical_metric.id) : item.display_name;
const severityName = (severity?: TemplateTriggerRule['severity']) => severity === 'critical' ? '严重' : '预警';
const dimensionName = (value: string) => dimensionLabels[value] ?? value;
const triggerKey = (ref: TriggerRef) => `${ref.rule_id}:${ref.version}:${ref.scope}`;
const scopeItemId = (scope: string) => scope.startsWith('item:') ? scope.slice(5) : scope;
const cadence = (ms?: number | null) => ms != null && Number.isFinite(ms) && ms > 0 ? `${ms / 1000} 秒` : '未知';
const operators = { '>': '>', '>=': '≥', '<': '<', '<=': '≤', '=': '=', '!=': '≠' };
const aggregation = { avg: '平均值', min: '最小值', max: '最大值' };

function inputItems(expression: Expression | undefined, fallback: string): string[] {
  if (!expression) return [];
  return expression.node === 'compare' ? [expression.select.item_id ?? fallback]
    : expression.children.flatMap(child => inputItems(child, fallback));
}

@customElement('template-binding-detail-dialog')
export class TemplateBindingDetailDialog extends LitElement {
  @property({ type: Boolean }) open = false;
  @property({ type: String }) templateName = '';
  @property({ attribute: false }) resourceTypes: string[] = [];
  @property({ attribute: false }) detail: TemplateVersionDetail | null = null;
  @property({ type: Boolean }) loading = false;
  @property({ type: String }) error = '';

  @state() private tab: Tab = 'items';
  @state() private criteria: Partial<Record<Tab, Criteria>> = {};
  @state() private expanded: Partial<Record<Tab, string>> = {};
  @state() private triggerRules: Array<TemplateTriggerRule | null> | null = null;
  @state() private triggerError = '';
  private triggerRequest: AbortController | null = null;

  static styles = [sharedBtnStyles, sharedFieldStyles, sharedSkeletonStyles, css`
    :host { color: var(--text); }
    dl, dd { margin: 0; }
    .metadata, .metadata div { display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--space-sm); }
    .metadata { gap: var(--space-lg); margin-bottom: var(--space-md); font-size: var(--text-sm); }
    .metadata dt, .count, .cell-note, .facts dt { color: var(--muted-strong); }
    .metadata dd { color: var(--text-strong); font-weight: 600; }
    .tabs { display: flex; gap: var(--space-md); border-bottom: 1px solid var(--border); }
    .tab {
      display: inline-flex; align-items: center; gap: var(--space-xs);
      min-height: var(--control-height); padding: var(--space-xs) var(--space-sm);
      border: 0; border-bottom: 2px solid transparent; border-radius: 0;
    }
    .tab[aria-selected='true'] { border-bottom-color: var(--accent); color: var(--accent-text); font-weight: 600; }
    .tab-count { padding: 1px var(--space-xs); border-radius: var(--radius-full); background: var(--panel-strong); font-size: var(--text-xs); }
    .tab[aria-selected='true'] .tab-count { background: var(--bg-hover); }
    .filters { display: flex; align-items: center; gap: var(--space-sm); margin: var(--space-sm) 0 var(--space-md); }
    .filters input, .filters select {
      box-sizing: border-box; min-height: var(--control-height-sm); padding: var(--space-sm);
      border: 1px solid var(--border); border-radius: var(--radius-sm);
      background-color: var(--card); color: var(--text-strong); font: inherit;
    }
    .filters input { width: min(280px, 40%); }
    .filters select { padding-inline-end: 36px; }
    .count { margin-inline-start: auto; font-size: var(--text-sm); white-space: nowrap; }
    :is(.filters input, .filters select, .table-action):focus-visible {
      outline: 2px solid var(--accent); outline-offset: 2px;
    }
    .table-scroll { overflow: auto; max-height: min(46vh, 460px); }
    table { border-collapse: separate; border-spacing: 0; width: 100%; min-width: 690px; table-layout: fixed; font-size: var(--text-md); }
    th, td { border-bottom: 1px solid var(--border); padding: var(--space-sm) var(--space-md); text-align: left; overflow-wrap: anywhere; }
    th { position: sticky; top: 0; background: var(--panel-strong); z-index: 1; white-space: nowrap; font-size: var(--text-sm); color: var(--text-strong); }
    .items th:first-child, .discovery th:first-child { width: 25%; }
    .items th:nth-child(2), .triggers th:nth-child(2) { width: 10%; }
    .discovery th:nth-child(3) { width: 34%; }
    .triggers th:first-child, .triggers th:nth-child(3) { width: 21%; }
    .table-action {
      min-height: 24px; border: 0; padding: 0; background: transparent; color: var(--accent-text);
      font: inherit; font-weight: 600; text-align: start; white-space: normal; overflow-wrap: anywhere;
    }
    .table-action:hover:not(:disabled) { background: transparent; text-decoration: underline; }
    .row-name { align-items: baseline; justify-content: flex-start; gap: var(--space-sm); }
    .chevron { width: 6px; height: 6px; flex: 0 0 6px; border: solid var(--muted-strong); border-width: 0 1px 1px 0; transform: rotate(-45deg); }
    [aria-expanded='true'] .chevron { transform: rotate(45deg); }
    .row-open td { background: var(--bg-hover); }
    .row-facts td { background: var(--panel-strong); border-inline-start: 2px solid var(--accent); padding-inline-start: var(--space-lg); }
    .facts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-sm) var(--space-lg); }
    .items .facts { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    .facts dt, .cell-note { display: block; margin-bottom: var(--space-xs); font-size: var(--text-sm); }
    .cell-note { margin: 0; }
    .cell-label { white-space: nowrap; }
    .cell-label .cell-note { display: inline; margin-inline-start: var(--space-xs); }
    .linked-items { display: flex; flex-wrap: wrap; gap: var(--space-xs) var(--space-sm); }
    .failure { color: var(--danger); }
    .status { margin: var(--space-md) 0; }
    .skeleton { margin-block: var(--space-md); height: var(--control-height-sm); }
  `];

  protected willUpdate(changed: PropertyValues<this>) {
    const previous = changed.get('detail');
    const switchedVersion = changed.has('detail') && (previous?.template_id !== this.detail?.template_id
      || previous?.version !== this.detail?.version);
    if (changed.has('open') || switchedVersion) {
      this.triggerRequest?.abort();
      this.triggerRequest = null;
      this.triggerRules = null;
      this.triggerError = '';
      this.tab = 'items';
      this.criteria = {};
      this.expanded = {};
    }
  }

  protected updated() {
    if (this.open && this.detail && this.detail.trigger_refs?.length !== 0
      && !this.triggerRequest && !this.triggerRules && !this.triggerError) void this.readTriggers();
  }

  disconnectedCallback() {
    this.triggerRequest?.abort();
    this.triggerRequest = null;
    super.disconnectedCallback();
  }

  private async readTriggers() {
    if (!this.detail || this.triggerRequest) return;
    const { template_id, version } = this.detail;
    const request = new AbortController();
    this.triggerRequest = request;
    this.triggerError = '';
    this.requestUpdate();
    try {
      const { rules } = await getMetricTemplateTriggers(template_id, version, request.signal);
      if (!Array.isArray(rules)) throw new Error('TEMPLATE_TRIGGER_CONTRACT');
      if (this.triggerRequest === request) this.triggerRules = rules;
    } catch (error) {
      if (this.triggerRequest === request) this.triggerError = metricReadError(error, '触发器');
    } finally {
      if (this.triggerRequest === request) {
        this.triggerRequest = null;
        this.requestUpdate();
      }
    }
  }

  private emit(name: 'template-detail-close' | 'template-detail-retry') {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true }));
  }

  private selectTab(tab: Tab) {
    this.tab = tab;
    this.scrollTableToTop();
  }

  private onTabKeydown(event: KeyboardEvent) {
    const index = tabOrder.indexOf(this.tab);
    const next = {
      ArrowLeft: tabOrder[(index + tabOrder.length - 1) % tabOrder.length],
      ArrowRight: tabOrder[(index + 1) % tabOrder.length], Home: tabOrder[0], End: tabOrder.at(-1),
    }[event.key];
    if (!next) return;
    event.preventDefault();
    this.selectTab(next);
    this.renderRoot.querySelector<HTMLElement>(`#tab-${next}`)?.focus();
  }

  private scrollTableToTop() { this.renderRoot.querySelector('.table-scroll')?.scrollTo(0, 0); }

  private updateCriteria(patch: Partial<Criteria>) {
    const criteria = this.criteria[this.tab] ?? { query: '', filter: '' };
    this.criteria = { ...this.criteria, [this.tab]: { ...criteria, ...patch } };
    this.expanded = { ...this.expanded, [this.tab]: undefined };
    this.scrollTableToTop();
  }

  private async openItem(itemId: string) {
    this.criteria = { ...this.criteria, items: { query: '', filter: '' } };
    this.tab = 'items';
    this.expanded = { ...this.expanded, items: itemId };
    await this.updateComplete;
    const target = this.renderRoot.querySelector<HTMLElement>(`#row-items-${CSS.escape(itemId)}`);
    target?.scrollIntoView({ block: 'nearest' });
    target?.focus({ preventScroll: true });
  }

  private itemLink(id: string, items: ReadonlyMap<string, Item>): Cell {
    const item = items.get(id);
    return item ? html`<button class="btn-ghost table-action" type="button" @click=${() => void this.openItem(id)}>${itemName(item)}</button>` : id;
  }

  private tier(tier?: NonNullable<Item['retention_policy']>['history']): Cell {
    const duration = formatTemplateDuration(tier?.duration_ms);
    return tier?.source === 'item' ? html`<span class="cell-label">${duration}<small class="cell-note">单独设置</small></span>` : duration;
  }

  private itemRow(item: Item): Row {
    const source = item.interval_source ?? 'unknown';
    const defaultInterval = this.detail?.default_interval_ms ?? this.detail?.parameters.defaults.interval_ms;
    const duration = item.interval_ms === undefined && typeof defaultInterval === 'number' ? defaultInterval : item.interval_ms;
    const history = item.retention_policy?.history.source;
    const trends = item.retention_policy?.trends.source;
    const policy = { item: '单独设置', platform: '沿用平台默认', unknown: '未知' };
    const dimensions = Object.entries(item.dimensions).map(([name, value]) => `${dimensionName(name)} ${value}`);
    const metric = item.canonical_metric.id;
    const name = itemName(item);
    return {
      key: item.item_id, name, search: `${name} ${metric}`,
      filter: source === 'item' ? 'override' : source === 'unknown' ? 'unknown' : 'default',
      cells: [unitLabels[item.unit] ?? item.unit,
        html`<span class="cell-label">${cadence(duration)}<small class="cell-note">${intervals[source]}</small></span>`,
        this.tier(item.retention_policy?.history), this.tier(item.retention_policy?.trends)],
      facts: [
        ['采集方式', item.collector_method?.toUpperCase() ?? '未知'], ['指标标识', metric],
        ['维度', dimensions.join('、') || '无'],
        ['保留方式', history === 'platform' && trends === 'platform' ? '历史与趋势均沿用平台默认'
          : `历史${policy[history ?? 'unknown']}，趋势${policy[trends ?? 'unknown']}`],
      ],
    };
  }

  private triggerName(ref: TriggerRef, rule: TemplateTriggerRule | null | undefined, items: ReadonlyMap<string, Item>) {
    if (!rule) return ref.rule_id;
    const item = items.get(scopeItemId(ref.scope));
    return `${item ? itemName(item) : metricDisplayName(rule.metric.id)} · ${severityName(rule.severity)}`;
  }

  private expression(node: Expression, rule: TemplateTriggerRule, items: ReadonlyMap<string, Item>, qualify: boolean): TemplateResult {
    if (node.node !== 'compare') {
      const operator = node.node === 'all' ? ' 且 ' : ' 或 ';
      return html`（${node.children.map((child, index) => html`${index ? operator : nothing}${this.expression(child, rule, items, true)}`)}）`;
    }
    const item = items.get(node.select.item_id ?? scopeItemId(rule.scope));
    const threshold = node.threshold.kind === 'constant' ? node.threshold.value
      : rule.parameters.defaults[node.threshold.name] ?? node.threshold.name;
    const unit = item?.unit ?? rule.unit;
    const suffix = typeof threshold === 'number' && !['1', 'count'].includes(unit)
      ? unit === '%' ? '%' : ` ${unitLabels[unit] ?? unit}` : '';
    const window = node.select.aggregation === 'last' ? '最新值'
      : `最近 ${formatTemplateDuration(node.select.window_ms)}${aggregation[node.select.aggregation]}`;
    return qualify || node.select.item_id
      ? html`${item ? itemName(item) : node.select.item_id ?? metricDisplayName(rule.metric.id)}的${window} ${operators[node.operator]} ${threshold}${suffix}`
      : html`${operators[node.operator]} ${threshold}${suffix}<small class="cell-note">${window}</small>`;
  }

  private triggerRows(refs: TriggerRef[], items: ReadonlyMap<string, Item>, rules: ReadonlyMap<string, TemplateTriggerRule>): Row[] {
    return refs.map(ref => {
      const key = triggerKey(ref);
      const rule = rules.get(key);
      const name = this.triggerName(ref, rule, items);
      const scopedId = scopeItemId(ref.scope);
      const associated = [...new Set([scopedId, ...inputItems(rule?.problem, scopedId), ...inputItems(rule?.recovery, scopedId)])];
      const links = html`<div class="linked-items">${associated.map(id => this.itemLink(id, items))}</div>`;
      const search = `${name} ${ref.rule_id} ${associated.map(id => {
        const item = items.get(id);
        return item ? `${itemName(item)} ${item.canonical_metric.id}` : id;
      }).join(' ')}`;
      if (!rule) return { key, name, search, filter: 'unknown', cells: ['未知', links, '未知', '未知'],
        facts: [['触发器标识', ref.rule_id], ['规则详情', '固定版本的规则详情不可用']] };

      const recoveryMode = rule.recovery_mode ?? 'recovery_expression';
      const dependencies = rule.dependencies?.map(dep => {
        const dependency = refs.find(candidate => candidate.rule_id === dep);
        return dependency ? this.triggerName(dependency, rules.get(triggerKey(dependency)), items) : dep;
      });
      return {
        key, name, search, filter: rule.severity ?? 'warning',
        cells: [html`<app-badge variant=${rule.severity === 'critical' ? 'danger' : 'warn'}>${severityName(rule.severity)}</app-badge>`, links,
          this.expression(rule.problem, rule, items, false),
          rule.recovery ? this.expression(rule.recovery, rule, items, false) : triggerRecoveryModes[recoveryMode]],
        facts: [['恢复方式', triggerRecoveryModes[recoveryMode]], ['依赖规则', dependencies?.join('、') || '无'],
          ['缺测触发', rule.clock.nodata.enabled ? `${formatTemplateDuration(rule.clock.nodata.after_ms)}无数据` : '未配置']],
      };
    });
  }

  private discoveryRow(rule: DiscoveryRule, items: ReadonlyMap<string, Item>, refs: TriggerRef[] | undefined,
    rules: ReadonlyMap<string, TemplateTriggerRule>): Row {
    const dimensions = rule.identity_dimensions.map(dimensionName).join('、');
    const prototypes = refs?.filter(ref => rule.item_ids.includes(scopeItemId(ref.scope)));
    return {
      key: rule.rule_id, name: rule.name, search: `${rule.name} ${rule.rule_id} ${dimensions} ${rule.identity_dimensions.join(' ')}`,
      cells: [dimensions, html`<div class="linked-items">${rule.item_ids.map(id => this.itemLink(id, items))}</div>`,
        prototypes?.length ? prototypes.map(ref => this.triggerName(ref, rules.get(triggerKey(ref)), items)).join('、')
          : prototypes ? '无' : '未知'],
      facts: [['发现对象上限', `${rule.max_instances} 个`], ['失联后禁用', formatTemplateDuration(rule.lost_after_ms)],
        ['失联后退役', formatTemplateDuration(rule.retire_after_ms)]],
    };
  }

  private renderRows(rows: Row[]) {
    const info = tabs[this.tab];
    const criteria = this.criteria[this.tab] ?? { query: '', filter: '' };
    const phrase = criteria.query.trim().toLocaleLowerCase();
    const visible = rows.filter(row => (!criteria.filter || row.filter === criteria.filter) && row.search.toLocaleLowerCase().includes(phrase));
    const options = this.tab === 'items' ? [['', '所有采集周期'], ['default', '沿用默认周期'], ['override', '单独设置']]
      : [['', '所有告警级别'], ['warning', '预警'], ['critical', '严重']];
    const active = this.tab;
    return html`
      <div class="filters">
        <input type="search" aria-label=${info.search} placeholder=${info.search} .value=${criteria.query}
          @input=${(event: InputEvent) => this.updateCriteria({ query: (event.target as HTMLInputElement).value })}>
        ${active === 'discovery' ? nothing : html`<select aria-label=${active === 'items' ? '筛选采集周期' : '筛选告警级别'}
          @change=${(event: Event) => this.updateCriteria({ filter: (event.target as HTMLSelectElement).value })}>
          ${options.map(([value, label]) => html`<option .value=${value} .selected=${criteria.filter === value}>${label}</option>`)}
        </select>`}
        <output class="count">${visible.length === rows.length ? `共 ${rows.length} 项` : `显示 ${visible.length} / ${rows.length} 项`}</output>
      </div>
      ${visible.length ? html`<div class="table-scroll" tabindex="0" role="region" aria-label=${`模板${info.label}列表`}>
        <table class=${active} aria-label=${`模板${info.label}`}>
          <thead><tr>${info.columns.map(column => html`<th scope="col">${column}</th>`)}</tr></thead>
          <tbody>${repeat(visible, row => row.key, row => {
            const open = this.expanded[active] === row.key;
            const factsId = `facts-${active}-${row.key}`;
            return html`<tr class=${open ? 'row-open' : ''}>
              <td><button class="btn-ghost table-action row-name" type="button" id=${`row-${active}-${row.key}`}
                aria-expanded=${String(open)} aria-controls=${factsId}
                @click=${() => { this.expanded = { ...this.expanded, [active]: open ? undefined : row.key }; }}>
                <span class="chevron" aria-hidden="true"></span><span>${row.name}</span>
              </button></td>
              ${row.cells.map(cell => html`<td>${cell}</td>`)}
            </tr>
            <tr id=${factsId} class="row-facts" ?hidden=${!open}>
              <td colspan=${info.columns.length}><dl class="facts">
                ${row.facts.map(([label, value]) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`)}
              </dl></td>
            </tr>`;
          })}</tbody>
        </table>
      </div>` : html`<app-empty-state .title=${rows.length ? '没有符合筛选条件的记录。' : emptyMessages[active]}></app-empty-state>`}
    `;
  }

  private renderDetail(detail: TemplateVersionDetail) {
    const rules = this.triggerRules?.filter((rule): rule is TemplateTriggerRule => rule !== null) ?? [];
    const refs = detail.trigger_refs ?? (this.triggerRules ? rules : undefined);
    const counts: Record<Tab, number | undefined> = { items: detail.items.length,
      triggers: detail.trigger_refs?.length ?? this.triggerRules?.length, discovery: detail.discovery_rules?.length };
    const items = new Map(detail.items.map(item => [item.item_id, item]));
    const rulesByKey = new Map(rules.map(rule => [triggerKey(rule), rule]));
    const tab = this.tab;
    let content: TemplateResult;
    if (tab === 'items') content = this.renderRows(detail.items.map(item => this.itemRow(item)));
    else if (tab === 'discovery') {
      content = detail.discovery_rules ? this.renderRows(detail.discovery_rules.map(rule => this.discoveryRow(rule, items, refs, rulesByKey)))
        : html`<p class="status" role="status">自动发现规则详情未知。</p>`;
    } else if (this.triggerError) {
      content = html`<p class="status failure" role="alert">${this.triggerError}</p>
        <button class="btn btn-refresh" type="button" @click=${() => void this.readTriggers()}>重新读取触发器</button>`;
    } else if (detail.trigger_refs?.length !== 0 && !this.triggerRules) {
      content = html`<p class="status" role="status">正在读取触发器…</p><div class="skeleton"></div>`;
    } else content = this.renderRows(this.triggerRows(refs ?? [], items, rulesByKey));

    return html`
      <div class="tabs" role="tablist" aria-label="模板详情" @keydown=${this.onTabKeydown}>
        ${tabOrder.map(key => html`<button id=${`tab-${key}`} class="btn-ghost tab" type="button" role="tab"
          aria-selected=${String(tab === key)} aria-controls=${`pane-${key}`} tabindex=${tab === key ? 0 : -1}
          @click=${() => this.selectTab(key)}>
          ${tabs[key].label} <span class="tab-count">${counts[key] ?? '—'}</span>
        </button>`)}
      </div>
      ${tabOrder.map(key => html`<section id=${`pane-${key}`} role="tabpanel" aria-labelledby=${`tab-${key}`} ?hidden=${tab !== key}>
        ${tab === key ? content : nothing}
      </section>`)}
    `;
  }

  render() {
    if (!this.open) return html`<app-dialog .open=${false}></app-dialog>`;
    const types = this.detail?.resource_types ?? this.resourceTypes;
    const configuredInterval = this.detail?.parameters.defaults.interval_ms;
    const defaultInterval = this.detail?.default_interval_ms ?? (typeof configuredInterval === 'number' ? configuredInterval : undefined);
    return html`<app-dialog .open=${this.open} size="wide" .title=${this.detail?.template_name || this.templateName || '模板详情'}
      @app-dialog-close=${(event: Event) => { event.stopPropagation(); this.emit('template-detail-close'); }}>
      <dl class="metadata">
        <div><dt>适用资源</dt><dd>${types.length ? types.map(type => resourceLabels[type] ?? type).join('、') : '未知'}</dd></div>
        <div><dt>默认采集周期</dt><dd>${this.loading ? '读取中…' : cadence(defaultInterval)}</dd></div>
      </dl>
      ${this.loading ? html`<p class="status" role="status">正在读取模板详情…</p><div class="skeleton"></div>`
        : this.error ? html`<p class="status failure" role="alert">${this.error}</p>
          <button class="btn btn-refresh" type="button" @click=${() => this.emit('template-detail-retry')}>重新读取</button>`
          : this.detail ? this.renderDetail(this.detail) : html`<p class="status" role="status">暂无可查看的模板版本。</p>`}
      <button slot="footer" class="btn btn-sm" type="button" @click=${() => this.emit('template-detail-close')}>关闭</button>
    </app-dialog>`;
  }
}
