import { LitElement, html, css } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import type { MonitoringMode } from '../controllers/monitoring-mode.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import '../components/app-empty-state.js';
import '../components/template-library.js';

@customElement('metric-settings')
export class MetricSettings extends LitElement {
  @property({ attribute: false }) monitoringMode: MonitoringMode = 'slide';
  @property({ attribute: false }) loadMonitoringMode?: () => Promise<void>;
  static styles = [sharedBtnStyles, css`:host { display: block; min-width: 0; }`];

  override render() {
    if (this.monitoringMode === 'hertzbeat') {
      return html`<app-empty-state title="监控配置由监控系统管理" description="请在监控系统管理采集任务、模板和阈值规则。"></app-empty-state>`;
    }
    if (this.monitoringMode === 'checking') return html`<p role="status">正在确认监控配置来源…</p>`;
    if (this.monitoringMode === 'unavailable') {
      return html`<p role="alert">监控配置来源暂不可读。</p>
        <button class="btn btn-refresh" @click=${this.loadMonitoringMode}>重试</button>`;
    }
    return html`<template-library></template-library>`;
  }
}
