import { LitElement, html, css } from 'lit';
import { customElement } from 'lit/decorators.js';
import '../components/app-empty-state.js';

@customElement('metric-settings')
export class MetricSettings extends LitElement {
  static styles = [css`:host { display: block; min-width: 0; }`];

  override render() {
    return html`<app-empty-state title="监控配置由监控系统管理" description="请在监控系统管理采集任务、模板和阈值规则。"></app-empty-state>`;
  }
}
