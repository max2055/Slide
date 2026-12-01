import { css } from 'lit';
import type { OverviewItem, RunState } from '../views/dashboard-model.js';
import type { BadgeVariant } from './app-badge.js';

export function detailStatusBadge(state: RunState, item?: OverviewItem | null): { label: string; variant: BadgeVariant } {
  const count = item && !item.gaps.includes('ALERTS_UNAVAILABLE') && item.unresolvedAlerts > 0
    ? `${item.alertsTruncated ? '≥' : ''}${item.unresolvedAlerts}`
    : '';
  switch (state) {
    case 'normal': return { label: '正常', variant: 'ok' };
    case 'warning': return { label: count ? `警告 (${count})` : '警告', variant: 'warn' };
    case 'critical': return { label: count ? `严重告警 (${count})` : '严重告警', variant: 'danger' };
    default: return { label: '待确认', variant: 'muted' };
  }
}

export function formatObservedAt(iso?: string | null): string {
  if (!iso || !Number.isFinite(Date.parse(iso))) return '';
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}

export const resourceDetailHeaderStyles = css`
  .rd-header {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-sm);
    padding: 16px 20px 0;
    margin-bottom: var(--space-lg);
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .rd-header__top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
  }
  .rd-header__identity {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    min-width: 0;
    flex: 1 1 auto;
  }
  .rd-back-btn {
    width: 32px;
    height: 32px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--muted-strong);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex-shrink: 0;
    margin-top: 2px;
    padding: 0;
    transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
  }
  .rd-back-btn:hover {
    background: var(--bg-hover);
    color: var(--text-strong);
    border-color: var(--border-strong);
  }
  .rd-back-btn svg {
    width: 16px;
    height: 16px;
  }
  .rd-title-block {
    min-width: 0;
  }
  .rd-title-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .rd-title {
    margin: 0;
    font-size: 20px;
    font-weight: 700;
    color: var(--text-strong);
    letter-spacing: -0.02em;
    line-height: 1.25;
    overflow-wrap: anywhere;
  }
  .rd-status-note {
    font-size: var(--text-sm);
    color: var(--danger);
    font-weight: 500;
  }
  .rd-meta {
    margin-top: 5px;
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    font-size: var(--text-sm);
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }
  .rd-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .rd-actions svg {
    width: 15px;
    height: 15px;
    flex-shrink: 0;
  }
  .rd-tabs-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    border-top: 1px solid var(--border);
    margin: 0 -20px;
    padding: 0 20px;
    flex-wrap: wrap;
  }
  .rd-tabs {
    display: flex;
    align-items: center;
    gap: 2px;
    overflow-x: auto;
  }
  .rd-tab {
    position: relative;
    border: 0;
    background: transparent;
    color: var(--muted);
    font-size: var(--text-md);
    font-weight: 500;
    padding: 11px 14px;
    cursor: pointer;
    white-space: nowrap;
    transition: color 120ms ease;
  }
  .rd-tab:hover {
    color: var(--text-strong);
  }
  .rd-tab.active {
    color: var(--accent-text);
    font-weight: 600;
  }
  .rd-tab.active::after {
    content: "";
    position: absolute;
    left: 10px;
    right: 10px;
    bottom: 0;
    height: 2px;
    border-radius: 2px 2px 0 0;
    background: var(--accent);
  }
`;
