import { alertLevelLabel, alertLevelVariant } from '../alert-levels.js';
/**
 * Alert detail modal showing alert info, timeline, AI analysis section, and analysis history.
 * Wraps content in <app-dialog size="lg">.
 *
 * Properties:
 *   .alert=${Alert|null} .open=${boolean} .activeRCAAnalysis=${object|null}
 *   .diagnosisStatus=${string} .diagnosisResult=${any} .diagnosisError=${string|null}
 *   .analysisHistory=${any[]} .analysisHistoryLoading=${boolean}
 *
 * Events: close, alert-rca, alert-navigate-chat
 */
import { LitElement, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { icons } from "../../../icons.js";
import "./app-dialog.js";
import "./app-badge.js";
import "./template-event-evidence.js";

interface Alert {
  id: number;
  template_event_id?: number | null;
  related_event_id?: number | null;
  instance_id: number | null;
  instance_name?: string;
  server_id?: number | null;
  server_name?: string;
  target_type?: string;
  target_anomaly?: 'TARGET_CONFLICT' | 'TARGET_MISSING' | null;
  network_device_id?: number | null;
  network_device_name?: string;
  alert_type: string;
  severity: string;
  title: string;
  message: string;
  metric_name?: string | null;
  metric_value?: string | null;
  threshold_value?: string | null;
  status: 'unread' | 'read' | 'acknowledged' | 'resolved' | 'closed';
  acknowledged: boolean;
  acknowledged_by?: string;
  acknowledged_at?: string;
  resolved_at?: string;
  resolved_by?: string;
  created_at: string;
}

@customElement("alert-detail-modal")
export class AlertDetailModal extends LitElement {
  @property({ type: Object }) alert: Alert | null = null;
  @property({ type: Boolean }) open = false;
  @property({ type: Object }) activeRCAAnalysis: Record<string, any> | null = null;
  @property() diagnosisStatus = 'idle';
  @property({ type: Object }) diagnosisResult: any = null;
  @property() diagnosisError: string | null = null;
  @property({ type: Array }) analysisHistory: any[] = [];
  @property({ type: Boolean }) analysisHistoryLoading = false;
  @property({ type: Boolean }) archived = false;

  private _emit(name: string, detail?: any) {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }

  private targetLink(alert: Alert): string | undefined {
    if (alert.target_anomaly) return undefined;
    if (alert.target_type === 'network_device') return alert.network_device_id && alert.network_device_id > 0 ? `/network-device-detail?networkDeviceId=${alert.network_device_id}` : undefined;
    if (alert.target_type === 'server') return alert.server_id && alert.server_id > 0 ? `/server-detail?id=${alert.server_id}` : undefined;
    if (alert.target_type === 'instance' || !alert.target_type) return alert.instance_id && alert.instance_id > 0 ? `/instance-detail?id=${alert.instance_id}` : undefined;
    return undefined;
  }

  override render() {
    if (!this.alert || !this.open) return nothing;
    const a = this.alert;
    const target = a.target_anomaly === 'TARGET_CONFLICT'
      ? '目标冲突（历史异常）'
      : a.target_anomaly === 'TARGET_MISSING'
        ? '目标缺失（历史异常）'
        : a.target_type === 'network_device'
          ? (a.network_device_id ? (a.network_device_name || `网络设备 #${a.network_device_id}`) : '目标缺失（历史异常）')
          : a.target_type === 'server'
            ? (a.server_id ? (a.server_name || `服务器 #${a.server_id}`) : '目标缺失（历史异常）')
            : (a.instance_id ? (a.instance_name || `实例 #${a.instance_id}`) : '目标缺失（历史异常）');
    const targetLink = this.targetLink(a);
    const eventId = a.template_event_id ?? a.related_event_id;
    const isAnalyzing = this.activeRCAAnalysis?.alertId === a.id;
    const analysisRunning = isAnalyzing && this.diagnosisStatus === 'running';
    const analysisComplete = isAnalyzing && this.diagnosisStatus === 'completed';
    const analysisFailed = isAnalyzing && this.diagnosisStatus === 'failed';
    const canAnalyze = !this.archived && a.severity !== 'info' && !analysisRunning;

    return html`
      <app-dialog size="lg" .open=${this.open} title="告警详情" @app-dialog-close=${() => this._emit('close')}>
        ${this.archived ? html`<p role="status" style="margin:0 0 var(--space-md);padding:var(--space-sm) var(--space-md);background:var(--bg-elevated);border:1px solid var(--border);border-radius:var(--radius-sm);color:var(--muted);font-size:var(--text-sm);">迁移前的 Slide 历史归档记录（只读），不可确认、修改、删除或发起新的旧版分析。</p>` : nothing}
        <!-- Header -->
        <div style="margin-bottom:var(--space-lg);">
          <div style="display:flex;align-items:center;gap:var(--space-sm);flex-wrap:wrap;">
            <span style="font-size:var(--text-xs);color:var(--muted);">#${a.id}</span>
            <app-badge variant=${alertLevelVariant(a.severity)}>${alertLevelLabel(a.severity)}</app-badge>
            <span class="type-badge" style="display:inline-flex;align-items:center;padding:var(--space-xs) var(--space-sm);background:rgba(59,130,246,0.12);color:var(--info);border-radius:var(--radius-sm);font-size:var(--text-xs);font-weight:600;text-transform:uppercase;letter-spacing:0.05em;">${this._typeLabel(a.alert_type)}</span>
          </div>
          <div style="font-size:var(--text-lg);font-weight:600;margin-top:var(--space-xs);overflow-wrap:anywhere;">${this._cleanTitle(a.title)}</div>
        </div>

        <!-- Metadata grid -->
        <div style="display:grid;grid-template-columns:80px 1fr;gap:var(--space-sm) var(--space-md);font-size:var(--text-base);margin-bottom:var(--space-lg);padding:var(--space-md);background:var(--bg-elevated);border-radius:var(--radius-sm);">
          <span style="color:var(--muted);">目标</span><span>${targetLink ? html`<a href=${targetLink}>${target}</a>` : target}</span>
          <span style="color:var(--muted);">时间</span><span>${new Date(a.created_at).toLocaleString('zh-CN')}</span>
          <span style="color:var(--muted);">状态</span><span><app-badge variant="${this._statusVariant(a.status)}">${this._statusLabel(a)}</app-badge></span>
          ${a.metric_value != null ? html`<span style="color:var(--muted);">触发值</span><span>${a.metric_name ? `${a.metric_name} · ` : ''}${a.metric_value}</span>` : nothing}
          ${a.threshold_value != null ? html`<span style="color:var(--muted);">阈值</span><span>${a.threshold_value}</span>` : nothing}
          ${eventId ? html`<span style="color:var(--muted);">关联事件</span><a href=${`/events?view=aggregate&eventId=${eventId}`}>事件 #${eventId}</a>` : nothing}
          ${a.template_event_id ? html`<span style="color:var(--muted);">规则来源</span>
            <template-event-evidence .eventId=${a.template_event_id} .alertId=${a.id} .archived=${this.archived}></template-event-evidence>` : nothing}
          <span style="color:var(--muted);">描述</span><span style="line-height:1.5;">${a.message || '—'}</span>
        </div>

        <!-- Status timeline -->
        <div style="display:flex;align-items:center;gap:var(--space-md);margin-bottom:var(--space-lg);padding:var(--space-md);background:var(--bg-elevated);border-radius:var(--radius-sm);font-size:var(--text-sm);overflow-x:auto;">
          <div style="display:flex;align-items:center;gap:var(--space-xs);flex-shrink:0;"><span style="color:var(--ok);">●</span><span style="color:var(--muted);">触发</span><span>${new Date(a.created_at).toLocaleString('zh-CN')}</span></div>
          <span style="color:var(--border);">→</span>
          ${a.acknowledged_at ? html`
            <div style="display:flex;align-items:center;gap:var(--space-xs);flex-shrink:0;"><span style="color:var(--accent-text);">●</span><span style="color:var(--muted);">确认</span><span>${new Date(a.acknowledged_at).toLocaleString('zh-CN')}</span></div>
            <span style="color:var(--border);">→</span>
          ` : ''}
          ${a.resolved_at ? html`
            <div style="display:flex;align-items:center;gap:var(--space-xs);flex-shrink:0;"><span style="color:var(--ok);">●</span><span style="color:var(--muted);">${a.resolved_by === 'auto' ? '自动恢复' : '已解决'}</span><span>${new Date(a.resolved_at).toLocaleString('zh-CN')}</span></div>
          ` : html`<span style="color:var(--muted);">—</span>`}
        </div>

        <!-- AI Analysis Section -->
        ${this.archived ? nothing : html`
        <div style="margin-bottom:var(--space-lg);padding:var(--space-md);border:1px solid var(--border);border-radius:var(--radius-md);">
          <div style="font-weight:600;font-size:var(--text-md);margin-bottom:var(--space-md);">AI 根因分析</div>
          ${analysisRunning ? html`
            <div style="display:flex;align-items:center;gap:var(--space-sm);padding:var(--space-md);background:var(--bg-elevated);border-radius:var(--radius-sm);">
              <span style="color:var(--accent-text);">⟳</span> AI 分析运行中...
              ${this.activeRCAAnalysis?.sessionKey ? html`<a href="#" @click=${(e: Event) => { e.preventDefault(); this._emit('alert-navigate-chat', { sessionKey: this.activeRCAAnalysis!.sessionKey }); }} style="margin-left:auto;font-size:var(--text-sm);color:var(--accent-text);">查看过程 →</a>` : ''}
            </div>
          ` : analysisComplete ? html`
            <div style="padding:var(--space-md);background:var(--bg-elevated);border-radius:var(--radius-sm);">
              <div style="display:flex;align-items:center;gap:var(--space-sm);margin-bottom:var(--space-sm);">
                <span style="color:var(--ok);font-weight:600;">✅ 分析完成</span>
                ${this.activeRCAAnalysis?.sessionKey ? html`<button class="btn-primary" @click=${() => this._emit('alert-navigate-chat', { sessionKey: this.activeRCAAnalysis!.sessionKey })} style="display:inline-flex;align-items:center;padding:var(--space-sm) var(--space-md);border:none;border-radius:var(--radius-sm);font-size:var(--text-sm);font-weight:500;cursor:pointer;background:var(--accent-solid);color:var(--accent-solid-foreground);">查看详情</button>` : ''}
              </div>
              ${this._renderAnalysisSummary()}
            </div>
          ` : isAnalyzing && this.diagnosisStatus === 'unknown' ? html`
            <p role="status">${this.diagnosisError}</p>
            <button class="btn" @click=${() => this._emit('alert-rca', { id: a.id })}>继续观察</button>
          ` : analysisFailed ? html`
            <div style="padding:var(--space-md);background:var(--danger-subtle);border-radius:var(--radius-sm);color:var(--danger);">❌ ${this.diagnosisError || 'AI 分析失败'}</div>
          ` : html`
            <div style="color:var(--muted);font-size:var(--text-base);margin-bottom:var(--space-md);">点击「开始分析」让 AI 自动采集指标、诊断根因。</div>
          `}
          ${canAnalyze ? html`<button class="btn-primary" @click=${() => this._emit('alert-rca', { id: a.id })} style="margin-top:var(--space-sm);width:100%;justify-content:center;display:flex;align-items:center;gap:var(--space-sm);padding:var(--space-sm) var(--space-md);border:none;border-radius:var(--radius-sm);font-size:var(--text-sm);font-weight:500;cursor:pointer;background:var(--accent-solid);color:var(--accent-solid-foreground);">开始 AI 分析</button>` : ''}
        </div>
        `}

        <!-- Analysis History -->
        <div style="border-top:1px solid var(--border);padding-top:12px;">
          <div style="font-weight:600;font-size:var(--text-base);margin-bottom:var(--space-sm);color:var(--muted);">分析历史</div>
          ${this.analysisHistoryLoading ? html`<div style="color:var(--muted);font-size:var(--text-sm);">加载中...</div>`
            : this.analysisHistory.length > 0 ? html`
              <div style="display:flex;flex-direction:column;gap:var(--space-sm);">
                ${this.analysisHistory.map((r: any) => html`
                  <div style="display:flex;align-items:center;justify-content:space-between;padding:var(--space-sm) var(--space-md);background:var(--bg-elevated);border-radius:var(--radius-sm);font-size:var(--text-sm);">
                    <span><span style="color:var(--muted);">${new Date(r.created_at).toLocaleString('zh-CN')}</span>
                      ${r.status === 'completed' ? html`<span style="color:var(--ok);margin-left:var(--space-sm);">已完成</span>`
                        : r.status === 'failed' ? html`<span style="color:var(--danger);margin-left:var(--space-sm);">失败</span>`
                        : html`<span style="color:var(--muted);margin-left:var(--space-sm);">${this._analysisStatusLabel(r.status)}</span>`}
                    </span>
                    ${r.session_key ? html`<a href="#" @click=${(e: Event) => { e.preventDefault(); this._emit('alert-navigate-chat', { sessionKey: r.session_key }); }} style="color:var(--accent-text);font-size:var(--text-xs);">查看 →</a>` : ''}
                  </div>
                `)}
              </div>
            ` : html`<div style="color:var(--muted);font-size:var(--text-sm);">暂无分析记录</div>`
          }
        </div>
      </app-dialog>
    `;
  }

  private _analysisStatusLabel(status: string): string {
    switch (status) {
      case 'pending': return '等待中';
      case 'running': return '进行中';
      default: return '状态未知';
    }
  }

  private _renderAnalysisSummary() {
    const result = this.diagnosisResult;
    if (!result) return html`<span style="color:var(--muted);font-size:var(--text-base);">无分析结果</span>`;
    const rootCauses: any[] = result.root_causes || [];
    const recommendations: string[] = result.recommendations || [];
    const summary: string = result.summary || '';
    return html`
      <div style="display:flex;flex-direction:column;gap:var(--space-md);font-size:var(--text-base);margin-top:var(--space-sm);">
        ${summary ? html`<div style="color:var(--text);line-height:1.5;">${summary}</div>` : ''}
        ${rootCauses.length > 0 ? html`
          <div><span style="font-weight:600;font-size:var(--text-sm);color:var(--muted);">根因分析</span>
          ${rootCauses.slice(0, 3).map((rc: any) => html`
            <div style="margin-top:var(--space-xs);padding:var(--space-sm) var(--space-md);background:var(--bg-elevated);border-radius:var(--radius-sm);font-size:var(--text-sm);">
              <span style="font-weight:500;">${rc.cause || rc.title || ''}</span>
              ${rc.confidence ? html`<span style="color:var(--muted);margin-left:var(--space-xs);">(${Math.round(rc.confidence * 100)}%)</span>` : ''}
              ${rc.explanation ? html`<div style="color:var(--muted);margin-top:var(--space-xs);">${rc.explanation}</div>` : ''}
            </div>
          `)}</div>
        ` : ''}
        ${recommendations.length > 0 ? html`
          <div><span style="font-weight:600;font-size:var(--text-sm);color:var(--muted);">建议操作</span>
          ${recommendations.slice(0, 5).map((rec: string) => html`
            <div style="margin-top:var(--space-xs);padding:var(--space-sm) var(--space-md);background:var(--bg-elevated);border-radius:var(--radius-sm);font-size:var(--text-sm);color:var(--text);">${rec}</div>
          `)}</div>
        ` : ''}
      </div>
    `;
  }

  private _cleanTitle(t: string): string { return t.replace(/^\[(CRITICAL|WARNING|INFO|ERROR)\]\s*/i, ''); }
  private _typeLabel(t: string): string {
    const key = String(t ?? '').trim().toLowerCase();
    return ({
      availability: '可用性',
      capacity: '容量',
      performance: '性能',
      security: '安全',
      replication: '复制',
      backup: '备份',
      connection: '连接',
      custom: '自定义',
      template_trigger: '模板触发',
      health_check_failed: '健康检查',
      slow_query: '慢查询',
      connection_pool_exhausted: '连接池',
      replication_lag: '复制延迟',
      disk_space_low: '磁盘空间',
      cpu_high: 'CPU',
      memory_high: '内存',
    } as Record<string, string>)[key] || t;
  }
  private _statusLabel(a: Alert): string {
    return ({ unread: '未读', read: '已读', acknowledged: '已确认', resolved: a.resolved_by === 'auto' ? '自动恢复' : '已恢复', closed: '已关闭' } as Record<string, string>)[a.status] || a.status;
  }
  private _statusVariant(s: string): string {
    return ({ unread: 'danger', read: 'muted', acknowledged: 'info', resolved: 'ok', closed: 'muted' } as Record<string, string>)[s] || 'muted';
  }
}
