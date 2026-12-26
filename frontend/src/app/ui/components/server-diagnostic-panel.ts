import { LitElement, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import "./app-badge.js";
import "./app-card.js";
import "./app-empty-state.js";
import "./app-data-table.js";
import { diagnosisLabels, gapExplanation, displayTime } from "../views/diagnosis-presentation.ts";

export type DiagnosticQuality = "good" | "partial" | "unknown" | "unsupported" | string;
export interface ServerDiagnosticSection { source?: string[] | string; collectedAt?: string | null; quality?: DiagnosticQuality; reason?: string | null; truncated?: boolean; items?: Array<Record<string, unknown>>; values?: Record<string, unknown>; }
export interface ServerDiagnosticGap { section?: string; code?: string; reason?: string | null; }
export interface ServerDiagnosticEvidence {
  serverId?: number; collectedAt?: string | null; expiresAt?: string | null; quality?: DiagnosticQuality; truncated?: boolean;
  sections?: Record<string, ServerDiagnosticSection>; gaps?: ServerDiagnosticGap[];
  network?: ServerDiagnosticSection; processes?: ServerDiagnosticSection; services?: ServerDiagnosticSection; logs?: ServerDiagnosticSection;
  [key: string]: unknown;
}

const SECTION_ORDER = ["network", "processes", "services", "logs"];
const SECTION_ALIASES: Record<string, string[]> = {
  network: ["network", "interfaceErrors", "listeningPorts"], processes: ["processes", "topProcesses"],
  services: ["services", "serviceStatus"], logs: ["logs", "systemLogs", "recentSystemLogs"],
};
const SECTION_LABELS: Record<string, string> = {
  network: '网络概况', interfaceErrors: '网卡流量与丢包', listeningPorts: '监听端口', processes: '进程样本',
  topProcesses: 'CPU 占用前 20 个进程', services: '运行中的服务', serviceStatus: '运行中的服务',
  logs: '系统日志', systemLogs: '系统日志', recentSystemLogs: '系统日志',
};
const SNAPSHOT_GROUPS = {
  network: { label: '网卡流量、错误与丢包和监听端口', sections: ['interfaceErrors', 'listeningPorts'] },
  processes: { label: 'CPU 占用较高的进程样本', sections: ['topProcesses'] },
  services: { label: '运行中的服务状态', sections: ['services'] },
  logs: { label: '近期系统日志', sections: ['systemLogs'] },
};
export type ServerDiagnosticGroup = keyof typeof SNAPSHOT_GROUPS;
const FIELDS: Record<string, string> = {
  interface: '网卡', rxBytes: '接收字节', txBytes: '发送字节', rxErrors: '接收错误数', txErrors: '发送错误数', rxDrops: '接收丢包数', txDrops: '发送丢包数',
  protocol: '协议', address: '监听地址', port: '端口', process: '进程', pid: '进程号', command: '命令', cpuPercent: 'CPU (%)', memoryPercent: '内存 (%)',
  name: '服务名', activeState: '运行状态', subState: '子状态', description: '说明', timestamp: '日志时间', severity: '级别', unit: '服务单元', identifier: '来源标识', message: '日志内容',
};
const VALUE_LABELS: Record<string, string> = {
  active: '运行中', inactive: '未运行', failed: '失败', running: '运行中', exited: '已退出', dead: '已停止',
  warning: '警告', error: '错误', critical: '严重', info: '信息', debug: '调试', notice: '通知', alert: '告警', emergency: '紧急',
  unavailable: '暂不可用', not_covered: '尚未覆盖', unknown: '未知', loaded: '已加载',
};
const qualityLabel = (q?: string) => diagnosisLabels[q ?? 'unknown'] ?? '质量待确认';
const qualityVariant = (q?: DiagnosticQuality): "ok" | "warn" | "danger" | "muted" =>
  q === "good" ? "ok" : q === "partial" ? "warn" : q === "unsupported" ? "danger" : "muted";
const asSection = (v: unknown): ServerDiagnosticSection | null => (v && typeof v === "object" ? v as ServerDiagnosticSection : null);
const sourceList = (s: ServerDiagnosticSection["source"]): string[] => (Array.isArray(s) ? s.filter((i): i is string => typeof i === "string") : typeof s === "string" ? [s] : []);
const displayValue = (v: unknown): string => {
  if (v === null || v === undefined || v === "") return "--";
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return String(v);
  try { return JSON.stringify(v); } catch { return "内容暂不可用"; }
};
const fieldValue = (key: string, value: unknown) =>
  key === 'timestamp' ? displayTime(typeof value === 'string' ? value : null)
    : ['activeState', 'subState', 'severity'].includes(key) ? (VALUE_LABELS[String(value)] ?? '状态待确认（见技术详情）') : displayValue(value);

@customElement("server-diagnostic-panel")
export class ServerDiagnosticPanel extends LitElement {
  @property({ attribute: false }) evidence: ServerDiagnosticEvidence | null = null;
  @property({ type: Boolean }) loading = false;
  @property() error: string | null = null;
  @property({ attribute: false }) sectionFilter: ServerDiagnosticGroup | null = null;
  @property({ type: Boolean }) canCollect = false;

  private sections(): Array<[string, ServerDiagnosticSection]> {
    if (!this.evidence) return [];
    const supplied = this.evidence.sections ?? {}, result: Array<[string, ServerDiagnosticSection]> = [], seen = new Set<unknown>();
    for (const key of this.sectionFilter ? [this.sectionFilter] : SECTION_ORDER) {
      for (const alias of SECTION_ALIASES[key] ?? [key]) {
        const canonical = alias === 'serviceStatus' ? 'services' : alias === 'recentSystemLogs' ? 'systemLogs' : alias;
        const section = asSection(supplied[canonical] ?? supplied[alias] ?? this.evidence?.[alias]);
        if (section && !seen.has(section)) { result.push([canonical, section]); seen.add(section); }
      }
    }
    if (!this.sectionFilter) {
      const aliases = new Set(Object.values(SECTION_ALIASES).flat());
      for (const [k, v] of Object.entries(supplied)) if (!aliases.has(k) && asSection(v)) result.push([k, v]);
    }
    return result;
  }

  private renderSection(key: string, section: ServerDiagnosticSection) {
    const items = Array.isArray(section.items) ? section.items.filter((i) => i && typeof i === 'object') : [];
    const sources = sourceList(section.source), fieldKeys = Object.keys(FIELDS).filter((f) => items.some((i) => f in i));
    const reason = section.reason ? gapExplanation(section.reason) : ['本次没有可展示的观测', '核对采集来源、时间与权限后重新采集'];
    const count = items.length && fieldKeys.length ? `已显示 ${Math.min(items.length, 100)} 条样本`
      : Array.isArray(section.items) && section.items.length === 0 && section.quality === 'good' && !section.reason && !section.truncated ? '本次采集 0 条样本' : '样本数量未知';
    return html`<app-card class="evidence-section">
      <span slot="header" class="section-header"><span>${SECTION_LABELS[key] ?? '其他诊断证据'}</span><app-badge variant=${qualityVariant(section.quality)}>${qualityLabel(section.quality)}</app-badge></span>
      <div class="section-meta"><span>来源：${sources.length ? sources.join('、') : '来源未知'}</span><span>采集于：${displayTime(section.collectedAt)}</span><span>${count}</span>
        ${section.truncated || items.length > 100 ? html`<app-badge variant="warn">仅展示部分结果</app-badge>` : nothing}</div>
      ${section.reason && items.length && fieldKeys.length ? html`<p class="reason">${reason[0]}。下一步：${reason[1]}。</p>` : nothing}
      ${items.length && fieldKeys.length ? html`<div class="table-scroll" tabindex="0" role="region" aria-label=${`${SECTION_LABELS[key] ?? '诊断'}数据，可横向滚动`}>
        <app-data-table .dense=${true} .columns=${fieldKeys.map((f) => ({ key: f, label: FIELDS[f] }))}
          .rows=${items.slice(0, 100).map((i) => Object.fromEntries(fieldKeys.map((f) => [f, fieldValue(f, i[f])])))}></app-data-table></div>`
        : html`<app-empty-state title="暂无可展示的观测" description=${`${reason[0]}。下一步：${reason[1]}。`} icon="search"></app-empty-state>`}
      <details><summary>技术详情（原始字段与标识）</summary><pre>${JSON.stringify({ section: key, ...section }, null, 2)}</pre></details>
    </app-card>`;
  }

  private missingEvidence(sections: Array<[string, ServerDiagnosticSection]>): string | null {
    const group = this.sectionFilter;
    if (!group) return this.evidence ? null : '服务器诊断证据';
    if (!sections.length) return SNAPSHOT_GROUPS[group].label;
    if (sections.some(([k]) => k === group)) return null;
    const missing = SNAPSHOT_GROUPS[group].sections.filter((k) => !sections.some(([p]) => p === k));
    return missing.length ? missing.map((k) => SECTION_LABELS[k]).join('、') : null;
  }

  render() {
    const sections = this.sections(), missing = this.missingEvidence(sections);
    const missingHelp = `未取得${missing}，样本数量未知。${this.canCollect ? '在「诊断」页签点击「采集诊断证据」，通过 SSH 获取。' : '请联系有服务器管理权限的人员，通过「诊断」页签采集。'}`;
    return html`
      <style>
        :host { display: block; min-width: 0; } .table-scroll { max-width: 100%; overflow: auto; } app-data-table { min-width: 520px; }
        pre { white-space: pre-wrap; overflow-wrap: anywhere; font-size: var(--text-sm); } details { margin-top: var(--space-sm); } summary { cursor: pointer; color: var(--accent-text); }
        .loading, .error { color: var(--muted); padding: var(--space-lg); } .error { color: var(--danger); }
        .summary { display: flex; flex-wrap: wrap; gap: var(--space-sm); align-items: center; margin-bottom: var(--space-md); }
        .freshness { color: var(--muted); font-size: var(--text-sm); } .sections { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-md); }
        .evidence-section { min-width: 0; } .section-header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-sm); width: 100%; }
        .section-meta { display: flex; flex-wrap: wrap; gap: var(--space-md); color: var(--muted); font-size: var(--text-sm); margin-bottom: var(--space-sm); }
        .reason { color: var(--warn); font-size: var(--text-sm); margin: 0 0 var(--space-sm); overflow-wrap: anywhere; }
        .gaps { margin-top: var(--space-md); display: grid; gap: var(--space-xs); } .gap { color: var(--warn); font-size: var(--text-sm); overflow-wrap: anywhere; }
      </style>
      ${this.loading ? html`<div class="loading" role="status">正在采集诊断证据…</div>` : nothing}
      ${this.error ? html`<div class="error" role="alert">${this.error}${this.evidence ? '。仍显示上次采集的快照。' : ''}</div>` : nothing}
      ${missing ? this.evidence ? html`<p class="reason" role="status">${missingHelp}</p>` : !this.loading ? html`<app-empty-state title="尚无诊断证据" description=${missingHelp} icon="activity"></app-empty-state>` : nothing : nothing}
      ${this.evidence ? html`
        <div class="summary">
          <app-badge variant=${qualityVariant(this.evidence.quality)}>${qualityLabel(this.evidence.quality)}</app-badge>
          ${this.evidence.truncated ? html`<app-badge variant="warn">仅展示部分结果</app-badge>` : nothing}
          <span class="freshness">采集于：${displayTime(this.evidence.collectedAt)} · 有效期截止：${displayTime(this.evidence.expiresAt)}</span>
        </div>
        <div class="sections">${sections.map(([k, s]) => this.renderSection(k, s))}</div>
        ${this.evidence.gaps?.length ? html`<div class="gaps" role="list" aria-label="证据缺口">
          ${this.evidence.gaps.filter((g) => !this.sectionFilter || (SECTION_ALIASES[this.sectionFilter] ?? [this.sectionFilter]).includes(g.section ?? '')).map((g) => {
            const exp = gapExplanation(g.code ?? g.reason ?? 'unknown');
            return html`<div class="gap" role="listitem"><strong>${SECTION_LABELS[g.section ?? ''] ?? '诊断证据'}：${exp[0]}</strong><p>下一步：${exp[1]}</p><details><summary>缺口技术详情</summary><pre>${JSON.stringify(g, null, 2)}</pre></details></div>`;
          })}
        </div>` : nothing}
      ` : nothing}
    `;
  }
}
