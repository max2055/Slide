import { navigateWorkbenchLink, rememberWorkbenchPosition, restoreWorkbenchPosition } from '../workbench-position.ts';
import '../components/investigation-entry.ts';
import { readInvestigationEntry } from '../controllers/investigation-entry.ts';
import { LitElement, html, nothing } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import { customElement, property, state } from 'lit/decorators.js';
import type { DirectGatewayClient } from '../direct-gateway.ts';
import { friendlyResourceName, investigationMessages, InvestigationsController, loadWorkspaceResources, workspaceResourceKey } from '../controllers/investigations.ts';
import { investigationApi, InvestigationApiError, investigationErrorText, type InvestigationRecord } from '../controllers/investigation-api.ts';
import { renderInvestigationDetail, executionLabels, lifecycleLabels, type InvestigationContinueMode, type InvestigationDetailTab } from './investigation-detail.ts';
import { extractInvestigationSourceEvents } from '../components/investigation-source-events.ts';
import type { RetestRecoveryPrefill } from '../components/investigation-workflow.ts';
import type { InvestigationFeedbackPrefill } from '../components/investigation-feedback.ts';
import { showToast } from '../components/app-toast-container.ts';
import { recordExcerpt } from './record-summary.ts';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { cleanListSummary, deriveClosureStage, filterRealGaps, formatCompactDateTime, formatRelativeTime } from './workbench-telemetry.ts';
import { displayTime } from './diagnosis-presentation.ts';
import { icons } from '../../../icons.ts';
import { hasSlidePermission } from '../app-settings.ts';
import '../components/app-card.ts';
import '../components/app-badge.ts';
import '../components/app-form-field.ts';
import '../components/app-dialog.ts';
import '../components/app-data-table.ts';
import '../components/app-empty-state.ts';
import '../components/investigation-create.ts';

const WORKSPACE_CSS = `@media(max-width:1100px) {
  .shell--workspace.shell--nav-collapsed:not(.shell--nav-drawer-open) { grid-template-columns:var(--shell-nav-rail-width) minmax(0,1fr); grid-template-areas:"nav topbar" "nav content"; }
  :root[data-sidebar-position="right"] .shell--workspace.shell--nav-collapsed:not(.shell--nav-drawer-open) { grid-template-columns:minmax(0,1fr) var(--shell-nav-rail-width); grid-template-areas:"topbar nav" "content nav"; }
}
investigations-page { display:block; min-width:0; }
investigations-page [hidden] { display:none !important; }
investigations-page .investigation-decision { --border:color-mix(in srgb,var(--accent) 20%,var(--border)); }
investigations-page .investigation-decision .investigation-detail-title { margin:0; font-size:18px; font-weight:700; line-height:1.35; letter-spacing:-0.015em; color:var(--text-strong); overflow-wrap:anywhere; }
investigations-page .inv-hero-top { padding:16px 20px; display:flex; align-items:flex-start; justify-content:space-between; gap:var(--space-md); flex-wrap:wrap; border-bottom:1px solid var(--border); }
investigations-page .inv-hero-identity { display:flex; align-items:flex-start; gap:12px; min-width:0; flex:1 1 auto; }
investigations-page .inv-back-btn { width:32px; height:32px; border-radius:8px; border:1px solid var(--border); background:var(--bg); color:var(--muted-strong); display:inline-flex; align-items:center; justify-content:center; text-decoration:none; flex-shrink:0; margin-top:2px; }
investigations-page .inv-back-btn:hover { background:var(--bg-hover); color:var(--text-strong); }
investigations-page .inv-title-row, investigations-page .inv-hero-actions, investigations-page .inv-conclusion-head, investigations-page .inv-conclusion-title-group, investigations-page .inv-continue-actions, investigations-page .inv-tabs-right, investigations-page .inv-finding-top { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
investigations-page .inv-meta { margin-top:5px; display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:var(--text-sm); color:var(--muted); }
investigations-page .inv-meta a { color:var(--accent-text); text-decoration:none; font-weight:500; }
investigations-page .inv-meta a:hover, investigations-page .inv-banner-link:hover, investigations-page .inv-gap-action:hover { text-decoration:underline; }
investigations-page .inv-version-picker { display:inline-flex; align-items:center; gap:6px; font-size:12px; color:var(--muted); background:#f8fafc; border:1px solid var(--border); border-radius:var(--radius-sm); padding:3px 4px 3px 10px; }
investigations-page .inv-version-picker select { width:auto; max-width:220px; background:var(--input-bg); color:var(--text-strong); font-size:12px; font-weight:500; padding:3px 8px; border:1px solid var(--border-strong); border-radius:4px; }
investigations-page .inv-more-menu { position:relative; display:inline-block; }
investigations-page .inv-more-trigger { list-style:none; cursor:pointer; user-select:none; border:1px solid var(--border); }
investigations-page .inv-more-trigger::-webkit-details-marker { display:none; }
investigations-page .inv-more-popover { position:absolute; right:0; top:calc(100% + 6px); min-width:176px; background:var(--card); border:1px solid var(--border-strong); border-radius:8px; box-shadow:0 12px 28px rgba(15,23,42,0.12); padding:4px; z-index:30; display:grid; gap:2px; }
investigations-page .inv-more-item { width:100%; border:0; background:transparent; text-align:left; padding:7px 10px; border-radius:6px; font-size:12.5px; color:var(--text); cursor:pointer; font-family:inherit; }
investigations-page .inv-more-item:hover { background:var(--bg-hover); color:var(--text-strong); }
investigations-page .inv-banner { padding:8px 20px; display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; font-size:12.5px; border-bottom:1px solid var(--border); }
investigations-page .inv-banner--warn { background:var(--warn-subtle); color:#92400e; border-bottom-color:#fde68a; }
investigations-page .inv-banner--info { background:var(--info-subtle); color:#1e40af; border-bottom-color:#bfdbfe; justify-content:flex-start; }
investigations-page .inv-banner-link { border:0; background:transparent; padding:0; color:var(--accent-text); font-size:12.5px; font-weight:600; cursor:pointer; text-decoration:none; white-space:nowrap; }
investigations-page .inv-pulse-dot { width:8px; height:8px; border-radius:50%; background:var(--info); flex-shrink:0; }
investigations-page .inv-progress { padding:9px 20px; border-bottom:1px solid var(--border); background:#fafbfd; display:flex; align-items:center; gap:10px; font-size:12.5px; overflow-x:auto; }
investigations-page .inv-step { display:inline-flex; align-items:center; gap:6px; white-space:nowrap; border:0; background:transparent; padding:2px 6px 2px 2px; border-radius:6px; font:inherit; font-size:12.5px; color:var(--muted); cursor:pointer; transition:background 120ms ease; flex-shrink:0; }
investigations-page .inv-step:hover { background:var(--bg-hover); }
investigations-page .inv-step-icon { width:18px; height:18px; border-radius:999px; display:inline-flex; align-items:center; justify-content:center; font-size:11px; font-weight:700; background:var(--bg-muted); color:var(--muted); border:1px solid var(--border-strong); flex-shrink:0; }
investigations-page .inv-step--done { color:var(--ok); font-weight:500; }
investigations-page .inv-step--done .inv-step-icon { background:var(--ok-subtle); color:var(--ok); border-color:#86efac; }
investigations-page .inv-step--current { color:var(--accent-text); font-weight:600; }
investigations-page .inv-step--current .inv-step-icon { background:var(--accent); color:#fff; border-color:var(--accent); }
investigations-page .inv-step--warn { color:var(--warn); font-weight:600; }
investigations-page .inv-step--warn .inv-step-icon { background:var(--warn-subtle); color:var(--warn); border-color:#fcd34d; }
investigations-page .inv-step-line { flex:1 1 20px; min-width:14px; height:1px; background:var(--border); }
investigations-page .inv-step-line.done { background:#86efac; }
investigations-page .inv-source-fold { padding:0 20px; border-bottom:1px solid var(--border); font-size:12.5px; }
investigations-page .inv-conclusion { padding:18px 20px; display:grid; grid-template-columns:minmax(0,1.8fr) minmax(260px,1fr); gap:20px; align-items:stretch; }
investigations-page .inv-conclusion-main, investigations-page .investigation-list-panel, investigations-page .workspace > *, investigations-page .investigation-messages { min-width:0; }
investigations-page .inv-conclusion-main { display:flex; flex-direction:column; gap:10px; }
investigations-page .inv-inline-alert { border-radius:8px; padding:8px 12px; font-size:12.5px; display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
investigations-page .inv-inline-alert--warn { background:var(--warn-subtle); border:1px solid #fde68a; color:#92400e; }
investigations-page .inv-inline-alert--muted { background:var(--bg-muted); border:1px solid var(--border-strong); color:var(--text); }
investigations-page .inv-conclusion-head { justify-content:space-between; }
investigations-page .inv-conclusion-meta { font-size:12px; color:var(--muted); }
investigations-page .inv-section-label { font-size:12px; font-weight:600; color:var(--muted); letter-spacing:0.02em; }
investigations-page .investigation-result-summary { margin:0; font-size:13.5px; line-height:1.65; color:var(--text-strong); overflow-wrap:anywhere; }
investigations-page .inv-summary-list { margin:0; padding:0; list-style:none; display:grid; gap:7px; }
investigations-page .inv-summary-item { display:flex; align-items:baseline; gap:8px; }
investigations-page .inv-summary-num { width:19px; height:19px; border-radius:5px; background:var(--info-subtle); color:var(--accent-text); border:1px solid #bfdbfe; font-size:11px; font-weight:700; display:inline-flex; align-items:center; justify-content:center; flex-shrink:0; }
investigations-page .inv-summary-text { min-width:0; flex:1 1 auto; }
investigations-page .inv-kpi-strip { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:8px; padding-top:4px; }
investigations-page .inv-kpi-tile { border-radius:8px; background:#f8fafc; border:1px solid var(--border); padding:8px 11px; min-width:0; }
investigations-page .inv-kpi-label { font-size:11.5px; color:var(--muted); }
investigations-page .inv-kpi-val-row { margin-top:2px; display:flex; align-items:baseline; gap:6px; flex-wrap:wrap; }
investigations-page .inv-kpi-value { font-size:15px; font-weight:700; color:var(--text-strong); font-variant-numeric:tabular-nums; }
investigations-page .inv-kpi-value--warn { color:var(--warn); }
investigations-page .inv-kpi-value--ok { color:var(--ok); }
investigations-page .inv-kpi-sub { font-size:11.5px; color:var(--muted); }
investigations-page .inv-alert-text { margin:4px 0 8px; color:var(--danger); font-size:13.5px; }
investigations-page .inv-next-box { padding:14px 16px; border-radius:8px; background:#f3f7fc; border:1px solid #d4e3f3; display:flex; flex-direction:column; justify-content:space-between; gap:12px; }
investigations-page .inv-next-body { display:grid; gap:8px; }
investigations-page .inv-next-head, investigations-page .inv-gaps-head, investigations-page .inv-block-head, investigations-page .inv-quick-head { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
investigations-page .inv-gaps-head, investigations-page .inv-block-head { margin-bottom:10px; }
investigations-page .inv-next-label { font-size:11.5px; font-weight:600; color:var(--accent-text); }
investigations-page .inv-next-tag { font-size:11px; font-weight:500; padding:1px 7px; border-radius:4px; background:var(--card); color:var(--muted-strong); border:1px solid var(--border); }
investigations-page .inv-next-tag.warn { color:var(--warn); border-color:#fde68a; background:var(--warn-subtle); }
investigations-page .inv-next-text { font-size:13.5px; font-weight:600; color:var(--text-strong); line-height:1.5; }
investigations-page .inv-tabs-bar { display:flex; align-items:center; justify-content:space-between; gap:12px; border-bottom:1px solid var(--border); padding:0 16px; background:#fafbfd; flex-wrap:wrap; }
investigations-page .inv-tabs { display:flex; align-items:center; gap:2px; overflow-x:auto; }
investigations-page .inv-tabs-hint { font-size:12px; color:var(--muted); }
investigations-page .inv-tabs-right { padding:6px 0; }
investigations-page .inv-tab { position:relative; border:0; background:transparent; color:var(--muted); font-size:13.5px; font-weight:500; padding:12px 15px; cursor:pointer; white-space:nowrap; display:inline-flex; align-items:center; gap:6px; }
investigations-page .inv-tab:hover { color:var(--text-strong); }
investigations-page .inv-tab.active { color:var(--accent-text); font-weight:600; }
investigations-page .inv-tab.active::after { content:""; position:absolute; left:10px; right:10px; bottom:0; height:2px; background:var(--accent); border-radius:2px 2px 0 0; }
investigations-page .inv-tab-count { font-size:11px; padding:1px 6px; border-radius:999px; background:var(--bg-muted); color:var(--muted-strong); font-weight:600; }
investigations-page .inv-tab.active .inv-tab-count { background:var(--accent-subtle); color:var(--accent-text); }
investigations-page .inv-tab-count.warn { background:var(--warn-subtle); color:var(--warn); }
investigations-page .inv-tab-panel { padding:18px 20px; }
investigations-page .inv-analysis-col { display:grid; gap:18px; min-width:0; }
investigations-page .inv-two-col { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:18px; align-items:start; }
investigations-page .inv-tab-stack, investigations-page .workspace-main { display:grid; gap:var(--space-md); min-width:0; }
investigations-page .inv-gaps-box { border:1px solid #fde68a; border-radius:8px; background:var(--warn-subtle); padding:14px 16px; }
investigations-page .inv-gaps-head h3 { margin:0; font-size:13.5px; font-weight:600; color:#92400e; }
investigations-page .inv-gaps-head span { font-size:11.5px; color:var(--warn); }
investigations-page .inv-gaps-list, investigations-page .inv-facts-cards, investigations-page .inv-rec-cards { margin:0; padding:0; list-style:none; display:grid; gap:8px; }
investigations-page .inv-gaps-list li { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; padding:8px 12px; border-radius:6px; background:rgba(255,255,255,0.85); border:1px solid rgba(253,230,138,0.85); font-size:13px; color:#78350f; line-height:1.5; }
investigations-page .inv-gap-action { flex-shrink:0; border:0; background:transparent; padding:0; color:var(--accent-text); font-size:12px; font-weight:600; cursor:pointer; white-space:nowrap; }
investigations-page .inv-block-head h3 { margin:0; font-size:14px; font-weight:600; color:var(--text-strong); }
investigations-page .inv-rec-card { padding:11px 14px; border:1px solid var(--border); border-radius:8px; background:var(--card); display:grid; gap:8px; }
investigations-page .inv-rec-top { display:flex; align-items:flex-start; gap:8px; font-size:13.5px; color:var(--text-strong); line-height:1.55; }
investigations-page .inv-rec-action { min-width:0; flex:1 1 auto; }
investigations-page .inv-cmd-bar { display:flex; align-items:center; justify-content:space-between; gap:10px; background:#0f172a; color:#f1f5f9; border-radius:6px; padding:7px 10px; }
investigations-page .inv-cmd-code { font-family:var(--font-mono,monospace); font-size:12px; overflow-x:auto; white-space:nowrap; color:#e2e8f0; min-width:0; flex:1 1 auto; }
investigations-page .inv-cmd-copy { flex-shrink:0; border:1px solid rgba(148,163,184,0.35); background:rgba(255,255,255,0.1); color:#f8fafc; border-radius:5px; padding:3px 9px; font-size:11.5px; font-weight:500; cursor:pointer; }
investigations-page .inv-cmd-copy:hover { background:rgba(255,255,255,0.2); }
investigations-page .inv-facts-cards li { display:flex; align-items:flex-start; gap:10px; padding:10px 14px; border:1px solid var(--border); border-radius:8px; background:var(--card); }
investigations-page .inv-fact-idx { width:20px; height:20px; border-radius:50%; background:var(--info-subtle); color:var(--accent-text); font-size:11px; font-weight:700; display:inline-flex; align-items:center; justify-content:center; flex-shrink:0; margin-top:2px; }
investigations-page .inv-fact-body { min-width:0; flex:1 1 auto; display:grid; gap:5px; }
investigations-page .inv-fact-body p { margin:0; font-size:13.5px; color:var(--text-strong); line-height:1.6; }
investigations-page .inv-repeat-badge { display:inline-block; margin-left:6px; padding:1px 6px; border-radius:4px; background:var(--bg-muted); color:var(--muted); font-size:11px; font-weight:500; }
investigations-page .inv-cite-row { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
investigations-page .inv-cite-pill { display:inline-flex; align-items:center; padding:1px 8px; border-radius:5px; font-size:11.5px; font-weight:600; color:var(--accent-text); background:var(--accent-subtle); border:1px solid color-mix(in srgb,var(--accent) 22%,transparent); cursor:pointer; transition:all 120ms ease; }
investigations-page .inv-cite-pill:hover, investigations-page .inv-cite-pill.active { background:var(--accent); color:#fff; border-color:var(--accent); }
investigations-page .inv-cite-pill--support { color:var(--ok-text, var(--ok)); background:var(--ok-subtle); border-color:color-mix(in srgb,var(--ok) 28%,transparent); }
investigations-page .inv-cite-pill--support:hover, investigations-page .inv-cite-pill--support.active { background:var(--ok); color:#fff; border-color:var(--ok); }
investigations-page .inv-cite-pill--refute { color:var(--danger); background:var(--danger-subtle); border-color:color-mix(in srgb,var(--danger) 30%,transparent); }
investigations-page .inv-cite-pill--refute:hover, investigations-page .inv-cite-pill--refute.active { background:var(--danger); color:#fff; border-color:var(--danger); }
investigations-page .inv-cite-missing { font-size:11.5px; color:var(--muted); }
investigations-page .inv-prio { flex-shrink:0; font-size:11px; font-weight:600; padding:2px 7px; border-radius:4px; }
investigations-page .inv-prio.prio-high { background:var(--danger-subtle); color:var(--danger); }
investigations-page .inv-prio.prio-mid { background:var(--warn-subtle); color:var(--warn); }
investigations-page .inv-prio.prio-low { background:var(--bg-muted); color:var(--muted-strong); }
investigations-page .inv-quick-followup { border:1px solid var(--border); border-radius:8px; background:#f8fafc; padding:12px 14px; display:grid; gap:8px; }
investigations-page .inv-quick-title { font-size:13px; font-weight:600; color:var(--text-strong); }
investigations-page .inv-quick-banner { border-radius:6px; border:1px solid #fde68a; padding:7px 12px; }
investigations-page .inv-quick-row { display:flex; align-items:center; gap:8px; }
investigations-page .inv-quick-row input { flex:1 1 auto; min-width:0; min-height:36px; font-size:13px; }
investigations-page .inv-quick-row button { flex-shrink:0; min-height:36px; }
investigations-page .inv-context-fold { border:1px solid var(--border); border-radius:8px; background:#fafbfd; padding:0 14px; }
investigations-page .inv-context-fold > summary { padding:10px 0; font-size:13px; font-weight:500; color:var(--muted-strong); }
investigations-page .inv-fold-body { padding:10px 0 12px; border-top:1px solid var(--border); font-size:12.5px; color:var(--text); }
investigations-page .inv-drawer-backdrop { position:fixed; inset:0; background:rgba(15,23,42,0.22); z-index:90; }
investigations-page .inv-drawer-panel { position:fixed; top:0; right:0; bottom:0; width:min(520px,92vw); background:#f8fafc; border-left:1px solid var(--border-strong); box-shadow:-8px 0 28px rgba(15,23,42,0.14); z-index:100; display:flex; flex-direction:column; outline:none; }
investigations-page .inv-drawer-head { padding:14px 16px; background:var(--card); border-bottom:1px solid var(--border); display:flex; align-items:flex-start; justify-content:space-between; gap:12px; flex-shrink:0; }
investigations-page .inv-drawer-head h3 { margin:0; font-size:14.5px; font-weight:600; color:var(--text-strong); }
investigations-page .inv-drawer-head p { margin:3px 0 0; font-size:12px; }
investigations-page .inv-drawer-body { flex:1 1 auto; min-height:0; display:flex; flex-direction:column; overflow:hidden; }
investigations-page .inv-drawer-body > investigation-context { flex:1 1 auto; min-height:0; height:100%; }
investigations-page .inv-continue-box { display:grid; gap:12px; justify-items:stretch; }
investigations-page .inv-continue-box app-form-field { width:100%; }
investigations-page .inv-mode-switch { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:12px; padding-bottom:10px; border-bottom:1px solid var(--border); }
investigations-page .inv-mode-switch button.active { background:var(--accent-subtle); color:var(--accent-text); border-color:color-mix(in srgb,var(--accent) 30%,var(--border)); font-weight:600; }
investigations-page .workspace-entry-header { display:flex; align-items:center; justify-content:space-between; gap:var(--space-md); flex-wrap:wrap; margin-bottom:var(--space-md); }
investigations-page .workspace-entry-header h2 { margin:0; font-size:var(--text-xl); }
investigations-page .inv-tech-dl { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:10px 14px; margin:0; padding:12px 14px; border-radius:8px; background:#f8fafc; border:1px solid var(--border); }
investigations-page .inv-tech-dl > div { min-width:0; }
investigations-page .inv-tech-dl dd { font-family:var(--font-mono,monospace); font-size:12px; color:var(--text-strong); margin:2px 0 0; overflow-wrap:anywhere; word-break:break-word; }
investigations-page .sr-only { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; }
investigations-page .workspace { display:grid; grid-template-columns:minmax(180px,240px) minmax(0,1fr) minmax(240px,320px); gap:var(--space-md); align-items:start; }
investigations-page .workspace.workspace-detail { grid-template-columns:minmax(0,1fr); }
investigations-page .workspace.workspace-list { display:block; }
investigations-page .workspace-list .workspace-main, investigations-page .workspace-detail > aside[aria-label="调查导航"], investigations-page .investigation-list-panel::part(footer), investigations-page .workspace-start app-card::part(footer), investigations-page .start-intro::part(header) { display:none; }
investigations-page .investigation-next-actions { display:flex; align-items:center; flex-wrap:wrap; gap:var(--space-sm); }
investigations-page .investigation-source > summary { padding:var(--space-sm) 0; }
investigations-page .workspace-header, investigations-page .workspace-actions { display:flex; align-items:center; justify-content:space-between; gap:var(--space-sm); flex-wrap:wrap; margin-bottom:var(--space-md); }
investigations-page .workspace-header { margin-bottom:var(--space-lg); }
investigations-page .workspace-header p { color:var(--muted); font-size:14px; margin:var(--space-xs) 0 0; }
investigations-page h1 { margin:0; font-size:calc(var(--text-lg) * 1.5); font-weight:600; line-height:1.35; color:var(--text-strong); }
investigations-page h2 { font-size:calc(var(--text-lg) * 1.5); font-weight:600; line-height:1.4; margin:var(--space-sm) 0 var(--space-md); color:var(--text-strong); }
investigations-page h3 { font-size:var(--text-md); font-weight:600; color:var(--text-strong); margin:0 0 var(--space-sm); }
investigations-page .workspace-filters { padding:12px var(--space-lg); border-bottom:1px solid var(--border); background:var(--card); }
investigations-page .inv-telemetry-strip {
  position:relative; overflow:hidden; margin-bottom:var(--space-md); padding:12px var(--space-lg);
  border-radius:var(--radius-md);
  border:1px solid color-mix(in srgb, var(--accent) 18%, var(--border));
  background:
    linear-gradient(to right, rgba(38,95,153,0.03) 1px, transparent 1px) 0 0 / 24px 24px,
    linear-gradient(to bottom, rgba(38,95,153,0.03) 1px, transparent 1px) 0 0 / 24px 24px,
    linear-gradient(135deg, #ffffff 0%, #f6faff 62%, #f3faf9 100%);
  box-shadow:var(--shadow-sm);
}
investigations-page .inv-telemetry-strip::before {
  content:""; position:absolute; inset:0 0 auto 0; height:2px;
  background:linear-gradient(90deg, var(--accent) 0%, #3b82f6 52%, var(--accent-2) 100%);
}
investigations-page .inv-telemetry-inner { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; }
@media(min-width:1280px) {
  investigations-page .inv-telemetry-inner { display:grid; grid-template-columns:1fr auto 1fr; align-items:center; }
}
investigations-page .inv-telemetry-brand { display:flex; align-items:center; gap:10px; min-width:0; justify-self:start; }
investigations-page .inv-telemetry-icon {
  width:32px; height:32px; border-radius:8px; flex-shrink:0;
  display:inline-flex; align-items:center; justify-content:center;
  background:color-mix(in srgb, var(--accent) 10%, transparent);
  color:var(--accent-text); border:1px solid color-mix(in srgb, var(--accent) 18%, transparent);
}
investigations-page .inv-telemetry-brand h1 { margin:0; font-size:15px; font-weight:700; line-height:1.3; color:var(--text-strong); letter-spacing:-0.01em; }
investigations-page .inv-telemetry-brand p { margin:2px 0 0; font-size:11.5px; color:var(--muted); }
investigations-page .inv-telemetry-chips { display:flex; flex-wrap:wrap; align-items:center; justify-content:center; gap:8px; flex:1 1 auto; justify-self:center; }
investigations-page .inv-kpi-chip {
  display:inline-flex; align-items:center; gap:6px; padding:6px 10px; border-radius:8px;
  border:1px solid var(--border); background:rgba(255,255,255,0.95); color:var(--text);
  font:inherit; font-size:12px; cursor:pointer; transition:all 130ms ease; white-space:nowrap;
}
investigations-page .inv-kpi-chip:hover { border-color:color-mix(in srgb, var(--accent) 45%, var(--border)); box-shadow:0 2px 6px rgba(38,95,153,0.08); }
investigations-page .inv-kpi-chip[aria-pressed="true"] {
  border-color:var(--accent); box-shadow:0 0 0 2px color-mix(in srgb, var(--accent) 16%, transparent); font-weight:600;
}
investigations-page .inv-kpi-chip--teal { border-color:color-mix(in srgb, var(--accent-2) 30%, var(--border)); background:#f3fbfa; }
investigations-page .inv-kpi-chip--info { border-color:#bfdbfe; background:#f8fbff; }
investigations-page .inv-kpi-chip--warn { border-color:#fde68a; background:#fffdf5; }
investigations-page .inv-kpi-chip--muted { border-color:var(--border); background:#f8fafc; }
investigations-page .inv-kpi-dot { width:7px; height:7px; border-radius:50%; flex-shrink:0; }
investigations-page .inv-kpi-dot--teal { background:var(--accent-2); }
investigations-page .inv-kpi-dot--info { background:var(--info); }
investigations-page .inv-kpi-dot--warn { background:var(--warn); }
investigations-page .inv-kpi-dot--muted { background:#94a3b8; }
investigations-page .inv-kpi-val { font-family:var(--mono); font-variant-numeric:tabular-nums; font-size:13.5px; font-weight:700; color:var(--text-strong); }
investigations-page .inv-kpi-val--teal { color:var(--accent-2); }
investigations-page .inv-kpi-val--info { color:var(--accent-text); }
investigations-page .inv-kpi-val--warn { color:var(--warn); }
investigations-page .inv-kpi-val--muted { color:var(--muted-strong); }
investigations-page .inv-telemetry-actions { display:flex; align-items:center; gap:var(--space-sm); flex-shrink:0; justify-self:end; }
investigations-page .inv-create-btn { display:inline-flex; align-items:center; gap:6px; }
investigations-page .workspace-toolbar { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
investigations-page .workspace-toolbar-left { display:flex; align-items:center; gap:10px; flex-wrap:wrap; flex:1 1 360px; min-width:0; }
investigations-page .workspace-toolbar-right { display:flex; align-items:center; gap:8px; flex-wrap:wrap; flex-shrink:0; }
investigations-page .workspace-search-group { display:flex; align-items:center; gap:6px; flex:1 1 240px; max-width:380px; min-width:0; }
investigations-page .workspace-search-input { position:relative; flex:1 1 auto; min-width:0; }
investigations-page .workspace-search-input svg { position:absolute; left:10px; top:50%; transform:translateY(-50%); color:var(--muted); pointer-events:none; }
investigations-page .workspace-search-input input { padding:6px 10px 6px 32px; min-height:34px; font-size:13px; border-radius:8px; }
investigations-page .workspace-asset-pills {
  display:inline-flex; align-items:center; gap:2px; padding:2px; border-radius:8px;
  border:1px solid var(--border); background:var(--panel-strong); flex-wrap:wrap;
}
investigations-page .workspace-asset-pill {
  border:1px solid transparent; background:transparent; color:var(--muted); font:inherit; font-size:12px; font-weight:500;
  padding:4px 9px; border-radius:6px; cursor:pointer; white-space:nowrap; transition:all 120ms ease;
}
investigations-page .workspace-asset-pill:hover { color:var(--text-strong); background:rgba(255,255,255,0.75); }
investigations-page .workspace-asset-pill[aria-pressed="true"] {
  color:var(--accent-text); background:#e9f2fc; border-color:color-mix(in srgb, var(--accent) 26%, transparent); font-weight:600;
}
investigations-page .workspace-asset-count { font-family:var(--mono); font-variant-numeric:tabular-nums; font-size:11px; margin-left:3px; opacity:0.85; }
investigations-page .workspace-filters .btn, investigations-page .workspace-filters .btn-ghost { min-height:34px; font-size:12.5px; }
investigations-page .workspace-advanced-toggle { display:inline-flex; align-items:center; gap:6px; }
investigations-page .workspace-advanced-toggle svg { width:14px; height:14px; transition:transform .15s; }
investigations-page .workspace-advanced-toggle[aria-expanded=true] svg { transform:rotate(90deg); }
investigations-page .workspace-adv-badge {
  display:inline-flex; align-items:center; justify-content:center; min-width:18px; height:18px; padding:0 5px; border-radius:999px;
  background:var(--accent-subtle); color:var(--accent-text); font-family:var(--mono); font-size:11px; font-weight:700;
}
investigations-page .workspace-filter-advanced { padding:var(--space-md) var(--space-lg); margin-top:12px; border:1px solid var(--border); border-radius:var(--radius-md); background:var(--panel-strong); }
investigations-page .workspace-adv-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(175px,1fr)); gap:12px; margin-bottom:var(--space-md); }
investigations-page .workspace-adv-grid label { display:grid; gap:4px; color:var(--muted-strong); font-size:12px; font-weight:500; }
investigations-page .workspace-adv-grid select { min-height:34px; font-size:12.5px; padding:5px 8px; border-radius:6px; }
investigations-page .workspace-filter-advanced app-form-field { max-width:720px; margin-bottom:0; }
investigations-page .workspace-filter-advanced investigation-resource-picker { max-width:720px; margin:var(--space-sm) 0 var(--space-md); }
investigations-page .workspace-filter-advanced h3 { font-size:var(--text-sm); margin-bottom:6px; }
investigations-page .investigation-list-panel.is-first-use { margin-bottom:var(--space-md); }
investigations-page .investigation-list-panel.is-first-use .workspace-filters { border-bottom:0; }
investigations-page .investigation-list-table { overflow:auto; }
investigations-page .investigation-list-table table { min-width:860px; table-layout:fixed; }
investigations-page .investigation-list-table th { background:var(--panel-strong); border-bottom-width:1px; font-size:11.5px; font-weight:600; color:var(--muted); padding:9px 12px; }
investigations-page .investigation-list-table th:first-child { padding-left:20px; }
investigations-page .investigation-list-table th:last-child, investigations-page .investigation-list-table td:last-child { padding-right:16px; }
investigations-page .investigation-list-table td { vertical-align:top; overflow-wrap:anywhere; padding:13px 12px; }
investigations-page .investigation-list-table td:first-child { position:relative; padding-left:20px; }
investigations-page .investigation-list-table tr:last-child td { border-bottom:0; }
investigations-page .investigation-list-table tbody tr { transition:background-color 140ms ease; }
investigations-page .investigation-list-table tbody tr:hover { background:#f5f9ff; }
investigations-page .inv-row-edge {
  position:absolute; left:0; top:10px; bottom:10px; width:2px; border-radius:0 2px 2px 0;
  opacity:0.34; transition:opacity 140ms ease;
}
investigations-page .investigation-list-table tbody tr:hover .inv-row-edge { opacity:0.75; }
investigations-page .inv-row-edge--teal { background:var(--accent-2); }
investigations-page .inv-row-edge--ok { background:var(--accent); }
investigations-page .inv-row-edge--warn { background:var(--warn); }
investigations-page .inv-row-edge--danger { background:var(--danger); }
investigations-page .inv-row-edge--muted { background:var(--border-strong); }
investigations-page .investigation-list-cell { display:grid; justify-items:start; gap:5px; min-width:0; }
investigations-page .investigation-list-cell small { color:var(--muted); font-size:11.5px; }
investigations-page .inv-list-title-btn {
  border:0; background:transparent; padding:0; margin:0; text-align:left; font:inherit; font-size:13.5px; font-weight:700;
  color:var(--text-strong); cursor:pointer; line-height:1.4; overflow-wrap:anywhere;
}
investigations-page .inv-list-title-btn:hover { color:var(--accent-text); text-decoration:underline; }
investigations-page .inv-list-chips { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
investigations-page .inv-list-chip {
  font-family:var(--mono); font-variant-numeric:tabular-nums; font-size:11px; font-weight:500;
  padding:1px 6px; border-radius:4px; background:var(--bg-muted); color:var(--text); border:1px solid var(--border);
}
investigations-page .inv-list-chip--event { background:var(--info-subtle); color:var(--accent-text); border-color:#bfdbfe; }
investigations-page .inv-list-chip--ver { background:var(--card); color:var(--muted); }
investigations-page .inv-list-state-top { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
investigations-page .inv-list-lifecycle-pill { font-size:11px; font-weight:500; padding:1px 6px; border-radius:4px; background:var(--bg-muted); color:var(--muted-strong); }
investigations-page .inv-list-stage { display:inline-flex; align-items:center; gap:6px; font-size:11.5px; color:var(--muted-strong); font-weight:500; }
investigations-page .inv-mini-steps { display:inline-flex; align-items:center; gap:3px; }
investigations-page .inv-mini-step { width:12px; height:5px; border-radius:999px; background:var(--border); }
investigations-page .inv-mini-step.done { background:var(--accent-2); }
investigations-page .inv-mini-step.current { background:var(--accent); }
investigations-page .inv-mini-step.warn { background:var(--warn); }
investigations-page .inv-mini-step.danger { background:var(--danger); }
investigations-page .inv-mini-step.muted { background:#94a3b8; }
investigations-page .inv-list-summary {
  margin:0; font-size:12.5px; line-height:1.55; color:var(--text);
  display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden;
}
investigations-page .inv-list-meta-line { display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-family:var(--mono); font-variant-numeric:tabular-nums; font-size:11px; color:var(--muted); }
investigations-page .inv-list-meta-gap { color:var(--warn); font-weight:600; }
investigations-page .inv-time-pill {
  display:inline-block; font-family:var(--mono); font-variant-numeric:tabular-nums; font-size:11px; font-weight:500;
  padding:2px 6px; border-radius:4px; background:var(--panel-strong); color:var(--muted-strong); border:1px solid var(--border); white-space:nowrap;
}
investigations-page .inv-time-sub { font-family:var(--mono); font-variant-numeric:tabular-nums; font-size:11px; color:var(--muted); white-space:nowrap; }
investigations-page .inv-list-cta--tech {
  background:color-mix(in srgb, var(--accent) 5%, transparent); color:var(--accent-text);
  border-color:color-mix(in srgb, var(--accent) 30%, var(--border)); font-weight:600;
}
investigations-page .inv-list-cta--tech:hover { background:var(--accent); color:#fff; border-color:var(--accent); }
investigations-page .investigation-record-id, investigations-page p, investigations-page .investigation-messages, investigations-page details dd { overflow-wrap:anywhere; }
investigations-page .investigation-list-cell strong { color:var(--text-strong); }
investigations-page .investigation-list-footer {
  display:flex; align-items:center; justify-content:space-between; gap:var(--space-sm); flex-wrap:wrap;
  padding:10px var(--space-lg); border-top:1px solid var(--border); background:var(--panel-strong);
}
investigations-page app-card::part(header) { font-size:var(--text-lg); font-weight:600; }
investigations-page .workspace-start { display:grid; grid-template-columns:minmax(0,1fr) 276px; gap:var(--space-lg); align-items:start; }
investigations-page .start-panel { padding:calc(var(--space-xl) + var(--space-md)) calc(var(--space-xl) + var(--space-sm)); max-width:720px; }
investigations-page .start-signature { display:flex; gap:var(--space-sm); align-items:center; color:var(--muted); font-size:12px; }
investigations-page .start-signature svg { width:18px; height:18px; color:var(--accent); }
investigations-page .start-panel > p { max-width:510px; font-size:14px; line-height:1.7; color:var(--muted); margin-bottom:var(--space-lg); }
investigations-page .start-steps { display:grid; gap:var(--space-xl); list-style:none; padding:0; margin:var(--space-lg) 0; }
investigations-page .start-steps li { display:flex; gap:var(--space-md); align-items:start; }
investigations-page .step-number { display:grid; place-items:center; width:26px; height:26px; flex-shrink:0; color:var(--accent-text); background:var(--accent-subtle); border-radius:var(--radius-sm); font-size:12px; }
investigations-page .start-steps p, investigations-page .start-note p { color:var(--muted); font-size:12px; line-height:1.7; margin:0; }
investigations-page .start-steps p { margin:var(--space-md) 0 var(--space-lg); }
investigations-page .start-note + .start-note { border-top:1px solid var(--border); margin-top:var(--space-md); padding-top:var(--space-md); }
investigations-page .workspace-list-count { font-size:12px; color:var(--muted); margin:0; }
investigations-page input, investigations-page select, investigations-page textarea { box-sizing:border-box; width:100%; min-width:0; background:var(--input-bg); color:var(--text); font:inherit; font-size:var(--text-md); padding:var(--space-sm); border:1px solid var(--border-strong); border-radius:var(--radius-sm); }
investigations-page input:focus-visible, investigations-page select:focus-visible, investigations-page textarea:focus-visible { outline:2px solid var(--ring); outline-offset:2px; }
investigations-page dt, investigations-page .muted { color:var(--muted); font-size:var(--text-sm); }
investigations-page dd { margin:var(--space-xs) 0; }
investigations-page details summary { cursor:pointer; color:var(--accent); padding:var(--space-sm) 0; }
investigations-page .investigation-messages .chat-group { max-width:100%; }
investigations-page .investigation-messages pre { max-width:100%; overflow:auto; }
investigations-page .workspace-error { margin:var(--space-md) 0; color:var(--danger); }
@media(max-width:1439px) { investigations-page .workspace { grid-template-columns:minmax(160px,220px) minmax(0,1fr); } }
@media(max-width:1100px) { investigations-page .inv-two-col { grid-template-columns:minmax(0,1fr); } investigations-page .inv-tabs-hint { display:none; } }
@media(max-width:960px) { investigations-page .inv-conclusion { grid-template-columns:minmax(0,1fr); } }
@media(max-width:850px) { investigations-page .workspace-start { grid-template-columns:minmax(0,1fr); } }
@media(max-width:767px) { investigations-page .workspace { grid-template-columns:minmax(0,1fr); } }
@media(max-width:600px) { investigations-page .start-panel { padding:var(--space-xl) 0; } investigations-page .workspace-search-group { flex-basis:100%; max-width:none; } }`;

function investigationListState(row: InvestigationRecord, hasGap: boolean) {
  const execution = row.derivedRunState;
  if (execution) {
    const variant = execution === 'failed' || execution === 'timed_out' ? 'danger'
      : execution === 'unknown' || execution === 'partial' ? 'warn'
      : execution === 'completed' ? 'ok' : execution === 'cancelled' ? 'muted' : 'info';
    return { label: executionLabels[execution] ?? '执行状态未知', variant };
  }
  if (row.activeRequestId) return { label: '调查中', variant: 'info' };
  if (hasGap) return { label: '有证据缺口', variant: 'warn' };
  if (row.latestOutcome) return { label: '已有结果', variant: 'info' };
  return { label: '执行状态未提供', variant: 'muted' };
}

const investigationTimeKey = (row: InvestigationRecord) => JSON.stringify([row.title, displayTime(row.createdAt)]);

@customElement('investigations-page')
export class InvestigationsPage extends LitElement {
  @property({ attribute: false }) client: DirectGatewayClient | null = null;
  @property({ attribute: false }) permissions: Set<string> | null = null;
  @state() private createOpen = false;
  @state() private evidenceOpen = false;
  @state() private handoffOpen = false;
  @state() private caseToolsOpen = false;
  @state() private closeDialogOpen = false;
  @state() private closeBusy = false;
  @state() private closeError = '';
  @state() private feedbackPrefill: InvestigationFeedbackPrefill | null = null;
  @state() private detailTab: InvestigationDetailTab = 'evidence';
  @state() private continueMode: InvestigationContinueMode = 'freeform';
  @state() private selectedResultVersion: number | null = null;
  @state() private selectedEvidenceId = '';
  @state() private selectedGapIndex: number | undefined = undefined;
  @state() private query = new URL(location.href).searchParams.get('query') ?? '';
  @state() private stageFilter: 'all' | 'running' | 'verify' | 'partial' | 'closed' = (() => {
    const v = new URL(location.href).searchParams.get('stage');
    return v === 'running' || v === 'verify' || v === 'partial' || v === 'closed' ? v : 'all';
  })();
  @state() private assetFilter: 'all' | 'instance' | 'server' | 'network_device' = (() => {
    const v = new URL(location.href).searchParams.get('asset');
    return v === 'instance' || v === 'server' || v === 'network_device' ? v : 'all';
  })();
  @state() private lifecycle = new URL(location.href).searchParams.get('state') ?? '';
  @state() private execFilter = new URL(location.href).searchParams.get('exec') ?? '';
  @state() private recoveryFilter = new URL(location.href).searchParams.get('recovery') ?? '';
  @state() private profile = new URL(location.href).searchParams.get('profile') ?? '';
  @state() private resource = '';
  @state() private draft = '';
  @state() private resources: string[] = new URL(location.href).searchParams.getAll('resource');
  @state() private resourceNames: Record<string, string> = {};
  @state() private resourceFilterOpen = !!(this.lifecycle || this.execFilter || this.recoveryFilter || this.profile || this.resources.length);
  @state() private pendingSavedDraft: { id: string; startAnalysis: boolean } | null = null;
  @state() private entryStartBlockedNotice = '';
  private prefillSeq = 0;
  private resourceNamesGeneration = 0;
  private scrollRestoreGeneration = 0;
  private scrollRestoreCleanup: (() => void) | null = null;
  private reconnectBookmark: { investigationId: string; tab: InvestigationDetailTab; scrollY: number; mainScrollTop: number } | null = null;
  private restoringList = false;
  private listRestoreGeneration = 0;
  private loadedPages = 1;
  private restoreListFocus = true;
  private activeInvestigationId = '';
  private evidenceOpener: HTMLElement | null = null;
  controller = this.createController(null);

  createRenderRoot() { return this; }
  get canView() { return hasSlidePermission(this.permissions, 'chat:view'); }

  private get canReadResourceInventory(): boolean {
    return ['resources:view', 'instance:view', 'servers:view', 'network_devices:view'].some(p => hasSlidePermission(this.permissions, p));
  }

  private cancelScrollRestore() {
    this.scrollRestoreGeneration++;
    this.scrollRestoreCleanup?.();
    this.scrollRestoreCleanup = null;
  }

  private resetTransientUi(opts: { includeCreate?: boolean; clearPendingDraft?: boolean; clearResources?: boolean } = {}) {
    this.cancelScrollRestore();
    this.reconnectBookmark = null;
    this.entryStartBlockedNotice = '';
    this.draft = '';
    this.evidenceOpen = false;
    this.handoffOpen = false;
    this.caseToolsOpen = false;
    this.closeDialogOpen = false;
    this.closeError = '';
    this.feedbackPrefill = null;
    if (opts.includeCreate) this.createOpen = false;
    if (opts.clearPendingDraft) this.pendingSavedDraft = null;
    if (opts.clearResources) { this.resources = []; this.resource = ''; }
  }

  private scheduleReconnectScrollRestore(investigationId: string, bookmark: { tab: InvestigationDetailTab; scrollY: number; mainScrollTop: number }) {
    this.cancelScrollRestore();
    const token = this.scrollRestoreGeneration;
    this.detailTab = bookmark.tab;
    const applyScroll = (): 'done' | 'retry' | 'abort' => {
      if (!this.isConnected || token !== this.scrollRestoreGeneration || this.controller.forbidden || !this.controller.online || this.controller.detail?.id !== investigationId) return 'abort';
      const main = document.querySelector<HTMLElement>('main.content');
      window.scrollTo(0, bookmark.scrollY);
      if (main) main.scrollTop = bookmark.mainScrollTop;
      const mainReady = !main || bookmark.mainScrollTop <= 0 || Math.abs(main.scrollTop - bookmark.mainScrollTop) <= 2;
      const winReady = bookmark.scrollY <= 0 || Math.abs(window.scrollY - bookmark.scrollY) <= 2;
      return mainReady && winReady ? 'done' : 'retry';
    };
    void (async () => {
      await this.updateComplete;
      const children = [...this.querySelectorAll('.workspace-main *')]
        .filter((el): el is HTMLElement & { updateComplete: Promise<unknown> } => 'updateComplete' in el && typeof (el as { updateComplete?: unknown }).updateComplete === 'object');
      if (children.length) await Promise.allSettled(children.map(el => el.updateComplete));
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      if (applyScroll() !== 'retry') return;
      const target = this.querySelector<HTMLElement>('.workspace-main');
      const main = document.querySelector<HTMLElement>('main.content');
      const events = ['wheel', 'pointerdown', 'keydown'] as const;
      const onUserInteract = () => { this.scrollRestoreGeneration++; stop(); };
      const stop = () => {
        observer?.disconnect(); clearTimeout(timer);
        events.forEach(ev => window.removeEventListener(ev, onUserInteract));
        if (this.scrollRestoreCleanup === stop) this.scrollRestoreCleanup = null;
      };
      events.forEach(ev => window.addEventListener(ev, onUserInteract, { passive: true }));
      const observer = typeof ResizeObserver !== 'undefined' && target ? new ResizeObserver(() => { if (applyScroll() !== 'retry') stop(); }) : null;
      if (observer && target) { observer.observe(target); if (main) observer.observe(main); }
      const timer = setTimeout(() => { applyScroll(); stop(); }, 1500);
      this.scrollRestoreCleanup = stop;
    })();
  }

  private createController(client: DirectGatewayClient | null) {
    return new InvestigationsController(() => this.refreshControllerView(), client, {
      onDisconnected: ({ investigationId, revoked }) => {
        this.cancelScrollRestore();
        if (revoked || !investigationId) { this.reconnectBookmark = null; return; }
        if (this.reconnectBookmark?.investigationId === investigationId || this.controller.detail?.id !== investigationId) return;
        this.reconnectBookmark = {
          investigationId,
          tab: this.detailTab,
          scrollY: window.scrollY,
          mainScrollTop: document.querySelector<HTMLElement>('main.content')?.scrollTop ?? 0,
        };
      },
      onFactsRestored: (investigationId) => {
        const bookmark = this.reconnectBookmark;
        if (!bookmark || bookmark.investigationId !== investigationId || this.controller.forbidden || !this.controller.online || this.controller.detail?.id !== investigationId) return;
        this.reconnectBookmark = null;
        this.scheduleReconnectScrollRestore(investigationId, bookmark);
      },
    });
  }

  private refreshControllerView() {
    if (this.controller.forbidden) this.resetTransientUi({ includeCreate: true, clearPendingDraft: true });
    this.requestUpdate();
  }

  private async loadResourceNames() {
    if (!this.canReadResourceInventory) return;
    const generation = ++this.resourceNamesGeneration;
    try {
      const inventory = await loadWorkspaceResources();
      if (generation !== this.resourceNamesGeneration || !this.isConnected) return;
      this.resourceNames = Object.fromEntries(inventory.items.map(item => [workspaceResourceKey(item.resource), item.label]));
    } catch { /* Best-effort friendly naming only. */ }
  }

  private clearAccessState() {
    this.resourceNamesGeneration++;
    this.resourceNames = {};
    this.controller.clearSensitive();
    this.resetTransientUi({ includeCreate: true, clearPendingDraft: true, clearResources: true });
  }

  private popState = () => {
    const url = new URL(location.href);
    const tab = url.searchParams.get('workspaceTab');
    if (!/\/workbench\/?$/.test(url.pathname) || !url.search || tab === 'home' || tab === 'actions') {
      this.activeInvestigationId = '';
      this.controller.deselect();
      this.resetTransientUi({ clearPendingDraft: true });
      return;
    }
    this.query = url.searchParams.get('query') ?? '';
    const st = url.searchParams.get('stage');
    this.stageFilter = st === 'running' || st === 'verify' || st === 'partial' || st === 'closed' ? st : 'all';
    const as = url.searchParams.get('asset');
    this.assetFilter = as === 'instance' || as === 'server' || as === 'network_device' ? as : 'all';
    this.lifecycle = url.searchParams.get('state') ?? '';
    this.execFilter = url.searchParams.get('exec') ?? '';
    this.recoveryFilter = url.searchParams.get('recovery') ?? '';
    this.profile = url.searchParams.get('profile') ?? '';
    this.resources = url.searchParams.getAll('resource');
    this.resource = '';
    if (this.lifecycle || this.execFilter || this.recoveryFilter || this.profile || this.resources.length) this.resourceFilterOpen = true;
    const id = url.searchParams.get('investigation');
    this.restoreListFocus = !id;
    if (!url.searchParams.has('entry')) void this.filter(false);
    if (id) void this.openInvestigation(id, false);
    else {
      this.activeInvestigationId = '';
      this.controller.deselect();
      this.resetTransientUi({ clearPendingDraft: true });
    }
  };

  private permissionsChanged = (e: Event) => {
    this.permissions = new Set((e as CustomEvent<{ permissions: string[] }>).detail.permissions);
    this.clearAccessState();
    if (this.canView) this.reload();
    this.requestUpdate();
  };

  private sessionExpired = () => {
    this.clearAccessState();
    this.requestUpdate();
  };

  private openEvidenceDrawer(evidenceId?: string) {
    if (document.activeElement instanceof HTMLElement && !this.querySelector('.inv-drawer-panel')?.contains(document.activeElement)) {
      this.evidenceOpener = document.activeElement;
    }
    if (evidenceId) this.selectedEvidenceId = evidenceId;
    this.evidenceOpen = true;
    void this.updateComplete.then(() => {
      if (evidenceId) {
        this.querySelector<import('../components/investigation-context.ts').InvestigationContext>('.inv-drawer-panel investigation-context')?.showEvidence(evidenceId);
      } else {
        this.querySelector<HTMLElement>('.inv-drawer-panel')?.focus();
      }
    });
  }

  private closeEvidenceDrawer() {
    if (!this.evidenceOpen) return;
    this.evidenceOpen = false;
    const opener = this.evidenceOpener;
    this.evidenceOpener = null;
    if (opener?.isConnected) void this.updateComplete.then(() => opener.focus());
  }

  private onDocumentKeydown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    if (this.evidenceOpen) {
      e.preventDefault();
      this.closeEvidenceDrawer();
      return;
    }
    this.querySelectorAll<HTMLDetailsElement>('details.inv-more-menu[open]').forEach(el => el.removeAttribute('open'));
  };

  private onDocumentClick = (e: MouseEvent) => {
    const target = e.target as Node | null;
    this.querySelectorAll<HTMLDetailsElement>('details.inv-more-menu[open]').forEach(el => {
      if (!target || !el.contains(target)) el.removeAttribute('open');
    });
  };

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('popstate', this.popState);
    window.addEventListener('slide-permissions-loaded', this.permissionsChanged);
    window.addEventListener('slide-session-expired', this.sessionExpired);
    document.addEventListener('keydown', this.onDocumentKeydown);
    document.addEventListener('click', this.onDocumentClick);
  }

  disconnectedCallback() {
    this.listRestoreGeneration++;
    this.resourceNamesGeneration++;
    this.cancelScrollRestore();
    this.reconnectBookmark = null;
    this.evidenceOpener = null;
    this.controller.dispose();
    window.removeEventListener('popstate', this.popState);
    window.removeEventListener('slide-permissions-loaded', this.permissionsChanged);
    window.removeEventListener('slide-session-expired', this.sessionExpired);
    document.removeEventListener('keydown', this.onDocumentKeydown);
    document.removeEventListener('click', this.onDocumentClick);
    super.disconnectedCallback();
  }

  protected updated(changed: Map<string, unknown>) {
    if (this.restoreListFocus && !this.restoringList && this.controller.listLoaded && !this.controller.loading && !this.controller.detail && !this.controller.detailLoading) {
      this.restoreListFocus = false;
      void restoreWorkbenchPosition(this, undefined, { preserveHistory: true });
    }
    if (changed.has('client')) {
      this.controller.dispose();
      this.controller = this.createController(this.client);
      if (this.canView) this.reload();
    } else if (changed.has('permissions')) {
      if (!this.canView) this.sessionExpired();
      else if (!this.controller.detail && !this.controller.loading) this.reload();
    }
  }

  private reload() {
    this.controller.forbidden = false;
    void this.loadResourceNames();
    const params = new URL(location.href).searchParams;
    if (!params.has('entry')) void this.filter(false);
    const id = params.get('investigation');
    if (id) void this.openInvestigation(id, false);
  }

  private async filter(push = true) {
    const query = new URLSearchParams();
    if (this.query.trim()) query.set('query', this.query.trim());
    if (this.lifecycle) query.set('state', this.lifecycle);
    if (this.profile) query.set('profile', this.profile);
    const resources = [...new Set([...this.resources, ...this.resource.split(',').map(v => v.trim()).filter(Boolean)])];
    if (resources.some(ref => !/^(instance|server|network_device):[1-9]\d*$/.test(ref) || !Number.isSafeInteger(Number(ref.split(':')[1])))) {
      this.controller.error = '请填写有效资源标识，例如 instance:1, server:3。';
      this.requestUpdate();
      return;
    }
    if (push) {
      const url = new URL(location.href);
      for (const key of ['query', 'state', 'profile', 'resource', 'exec', 'recovery', 'stage', 'asset']) url.searchParams.delete(key);
      query.forEach((value, key) => url.searchParams.set(key, value));
      resources.forEach(ref => url.searchParams.append('resource', ref));
      if (this.execFilter) url.searchParams.set('exec', this.execFilter);
      if (this.recoveryFilter) url.searchParams.set('recovery', this.recoveryFilter);
      if (this.stageFilter !== 'all') url.searchParams.set('stage', this.stageFilter);
      if (this.assetFilter !== 'all') url.searchParams.set('asset', this.assetFilter);
      if (url.href !== location.href) history.pushState({}, '', url);
    }
    const generation = ++this.listRestoreGeneration;
    const pages = push ? 1 : history.state?.investigationPages;
    const targetPages = Number.isSafeInteger(pages) && pages > 0 ? Math.min(pages, 100) : 1;
    this.restoringList = true;
    this.loadedPages = 1;
    await this.controller.loadList(query.toString(), false, resources);
    while (generation === this.listRestoreGeneration && this.loadedPages < targetPages && this.controller.list.nextCursor && !this.controller.listError && !this.controller.forbidden) {
      await this.controller.loadList(undefined, true);
      this.loadedPages++;
    }
    if (generation !== this.listRestoreGeneration || !this.isConnected) return;
    this.restoringList = false;
    history.replaceState({ ...history.state, investigationPages: this.loadedPages }, '', location.href);
    this.requestUpdate();
  }

  private async loadMore() {
    const generation = this.listRestoreGeneration;
    await this.controller.loadList(undefined, true);
    if (generation !== this.listRestoreGeneration || !this.isConnected || this.controller.listError || this.controller.forbidden) return;
    this.loadedPages++;
    history.replaceState({ ...history.state, investigationPages: this.loadedPages }, '', location.href);
  }

  private async openInvestigation(id: string, push = true) {
    const rawVersion = !push ? new URL(location.href).searchParams.get('resultVersion') : null;
    const initialVersion = rawVersion && /^[1-9]\d*$/.test(rawVersion) ? Number(rawVersion) : null;
    const sameInvestigation = !push && this.activeInvestigationId === id;
    this.activeInvestigationId = id;
    if (!sameInvestigation) {
      this.resetTransientUi();
      this.detailTab = 'evidence';
      this.continueMode = 'freeform';
      this.selectedResultVersion = initialVersion;
      this.selectedEvidenceId = '';
      this.selectedGapIndex = undefined;
    }
    if (push) {
      this.dispatchEvent(new CustomEvent('workbench-remember-list-search', { bubbles: true, composed: true, detail: { search: location.search } }));
      history.replaceState({ ...history.state, investigationPages: this.loadedPages }, '', location.href);
      const origin = rememberWorkbenchPosition(id);
      const url = new URL(location.href);
      url.searchParams.set('returnTo', origin);
      url.searchParams.set('investigation', id);
      url.searchParams.delete('resultVersion');
      history.pushState({ workbenchOrigin: origin }, '', url);
    }
    await this.controller.select(id, initialVersion);
    await this.updateComplete;
    if (this.isConnected && this.controller.detail?.id === id) {
      const previousFocus = history.state?.workbenchPosition?.key;
      if (typeof previousFocus === 'string' && previousFocus.startsWith('source-event-')) await restoreWorkbenchPosition(this);
      else this.querySelector<HTMLElement>('.investigation-detail-title')?.focus();
    }
    const url = new URL(location.href), d = this.controller.detail, r = this.controller.results.items[0];
    if (d && url.searchParams.has('attentionVersion') && url.searchParams.get('attentionVersion') === String(d.version)
      && (!url.searchParams.has('attentionResult') || url.searchParams.get('attentionResult') === r?.id)
      && (!url.searchParams.has('attentionResultVersion') || url.searchParams.get('attentionResultVersion') === String(r?.version))) {
      for (const name of ['attentionVersion', 'attentionResult', 'attentionResultVersion']) url.searchParams.delete(name);
      history.replaceState(history.state, '', url);
    }
  }

  private selectedResult() {
    const items = this.controller.results.items;
    if (this.selectedResultVersion !== null) return items.find(r => r.version === this.selectedResultVersion);
    return [...items].sort((a, b) => b.version - a.version)[0];
  }

  private listRows(records: InvestigationRecord[]) {
    const counts = new Map<string, number>();
    const keys = records.map(investigationTimeKey);
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    return records.map((row, index) => this.listRow(row, (counts.get(keys[index]) ?? 0) > 1));
  }

  private classifyRow(row: InvestigationRecord) {
    return deriveClosureStage({
      lifecycle: row.lifecycle,
      activeRequestId: row.activeRequestId,
      derivedRunState: row.derivedRunState,
      problemStatus: row.problemStatus,
      hasResult: Boolean(row.latestOutcome),
    });
  }

  private matchesLocalFilters(row: InvestigationRecord): boolean {
    if (this.stageFilter !== 'all') {
      if (this.classifyRow(row).bucket !== this.stageFilter) return false;
    }
    if (this.assetFilter !== 'all') {
      if (!(row.resources ?? []).some(r => r.type === this.assetFilter)) return false;
    }
    if (this.execFilter) {
      const hasGap = Boolean(row.latestOutcome?.gaps?.some(q => q.trim()));
      const state = row.derivedRunState;
      if (this.execFilter === 'running' && !(row.activeRequestId || state === 'running' || state === 'queued')) return false;
      if (this.execFilter === 'needs_input' && !(hasGap || state === 'partial' || state === 'unknown')) return false;
      if (this.execFilter === 'completed' && state !== 'completed') return false;
      if (this.execFilter === 'failed' && !['failed', 'timed_out', 'cancelled'].includes(state ?? '')) return false;
      if (this.execFilter === 'unknown' && !(state === 'unknown' || (!state && !row.activeRequestId))) return false;
    }
    return !this.recoveryFilter || row.problemStatus === this.recoveryFilter;
  }

  private resourcesMatchConfirmed(
    actual: readonly { type: string; id: number; role: string }[],
    confirmed: readonly { type: string; id: number; role: string }[],
  ): boolean {
    if (actual.length !== confirmed.length) return false;
    const key = (r: { type: string; id: number; role: string }) => `${r.type}:${r.id}:${r.role}`;
    const expected = new Set(confirmed.map(key));
    return expected.size === actual.length && actual.every(ref => expected.has(key(ref)));
  }

  private syncLocalFilterUrl() {
    const url = new URL(location.href);
    if (this.execFilter) url.searchParams.set('exec', this.execFilter); else url.searchParams.delete('exec');
    if (this.recoveryFilter) url.searchParams.set('recovery', this.recoveryFilter); else url.searchParams.delete('recovery');
    if (this.stageFilter !== 'all') url.searchParams.set('stage', this.stageFilter); else url.searchParams.delete('stage');
    if (this.assetFilter !== 'all') url.searchParams.set('asset', this.assetFilter); else url.searchParams.delete('asset');
    if (url.href !== location.href) history.replaceState(history.state, '', url);
  }

  private renderMiniSteps(step: 1 | 2 | 3 | 4, tone: string) {
    return html`<span class="inv-mini-steps" aria-hidden="true">${([1, 2, 3, 4] as const).map(idx => {
      const cls = tone === 'muted'
        ? (idx <= step ? 'muted' : '')
        : idx < step ? 'done' : idx === step ? (tone === 'warn' ? 'warn' : tone === 'danger' ? 'danger' : tone === 'teal' ? 'done' : 'current') : '';
      return html`<span class="inv-mini-step ${cls}"></span>`;
    })}</span>`;
  }

  private listRow(row: InvestigationRecord, timeClash: boolean) {
    const events = extractInvestigationSourceEvents(row, { permissions: this.permissions });
    const resources = row.resources ?? [];
    const primary = resources.find(ref => ref.role === 'primary') ?? resources[0];
    const primaryName = primary ? friendlyResourceName(primary, this.resourceNames) : '';
    const rawGaps = (row.latestOutcome?.gaps ?? []).map(q => q.trim()).filter(Boolean);
    const realGaps = filterRealGaps(rawGaps);
    const firstGap = realGaps[0] ?? rawGaps[0] ?? '';
    const outcomeSummary = row.latestOutcome?.summary?.trim() || '';
    const state = investigationListState(row, Boolean(firstGap));
    const stage = this.classifyRow(row);
    const precision = timeClash ? 'milliseconds' : undefined;
    const eventBadge = events.length ? (() => {
      const prefix = events.every(ev => ev.source === 'legacy') ? '事件 ' : events.every(ev => ev.source === 'hertzbeat') ? '告警 ' : '';
      return `${prefix}${events.slice(0, 2).map(ev => (prefix ? `#${ev.id}` : ev.label)).join('、')}${events.length > 2 ? ` 等 ${events.length} 项` : ''}`;
    })() : '';
    const resultVer = row.latestOutcome?.resultVersion;
    const isClosed = row.lifecycle === 'closed' || row.lifecycle === 'archived';
    const isTechCta = stage.bucket === 'partial' || stage.bucket === 'running';
    return {
      subject: html`<span class="inv-row-edge inv-row-edge--${stage.tone}" aria-hidden="true"></span>
      <div class="investigation-list-cell">
        <button type="button" class="inv-list-title-btn" @click=${() => void this.openInvestigation(row.id)}>${row.title}</button>
        <div class="inv-list-chips">
          ${primary ? html`<span class="inv-list-chip" title=${`${primary.type}:${primary.id}`}>${primaryName}${resources.length > 1 ? ` 等 ${resources.length} 项` : ''}</span>` : nothing}
          ${eventBadge ? html`<span class="inv-list-chip inv-list-chip--event">${eventBadge}</span>` : nothing}
          ${resultVer ? html`<span class="inv-list-chip inv-list-chip--ver">V${resultVer}</span>` : nothing}
        </div>
      </div>`,
      state: html`<div class="investigation-list-cell">
        <div class="inv-list-state-top">
          <app-badge variant=${state.variant}>${state.label}</app-badge>
          ${isClosed ? html`<span class="inv-list-lifecycle-pill">${lifecycleLabels[row.lifecycle] ?? '已关闭'}</span>` : nothing}
        </div>
        <span class="inv-list-stage">${this.renderMiniSteps(stage.step, stage.tone)}<span>${stage.stageText}</span></span>
      </div>`,
      gap: html`<div class="investigation-list-cell">
        ${row.activeRequestId
          ? html`<p class="inv-list-summary">${firstGap ? recordExcerpt(firstGap, 100) : '本次待保存结果'}</p>${firstGap ? html`<small>来自上次已保存结果</small>` : nothing}`
          : outcomeSummary
            ? html`<p class="inv-list-summary">${cleanListSummary(outcomeSummary, 115) || recordExcerpt(outcomeSummary, 100)}</p>`
            : html`<p class="inv-list-summary">${firstGap ? recordExcerpt(firstGap, 100) : row.latestOutcome ? '未记录具体缺口' : '暂无已保存结果'}</p>`}
        <div class="inv-list-meta-line">
          ${typeof row.evidenceCount === 'number' ? html`<span>${row.evidenceCount} 项证据</span>` : nothing}
          ${typeof row.evidenceCount === 'number' && !row.activeRequestId && (realGaps.length > 0 || outcomeSummary) ? html`<span aria-hidden="true">·</span>` : nothing}
          ${!row.activeRequestId
            ? realGaps.length > 0 ? html`<span class="inv-list-meta-gap">${realGaps.length} 项待核实</span>`
            : outcomeSummary ? html`<span>无未决缺口</span>` : nothing
            : nothing}
        </div>
      </div>`,
      time: html`<div class="investigation-list-cell">
        ${timeClash ? html`
          <span class="inv-time-sub">创建 ${displayTime(row.createdAt, precision)}</span>
          <small class="inv-time-sub">更新 ${displayTime(row.updatedAt, precision)}</small>
          <small class="investigation-record-id" title=${row.id}>记录 #${row.id.slice(0, 8)}</small>
        ` : html`
          <time class="inv-time-pill" datetime=${row.updatedAt} title=${`创建 ${displayTime(row.createdAt)} · 更新 ${displayTime(row.updatedAt)}`}>${formatRelativeTime(row.updatedAt)}</time>
          <span class="inv-time-sub">创建 ${formatCompactDateTime(row.createdAt)}</span>
        `}
      </div>`,
      open: html`<button class="btn btn-sm ${isTechCta ? 'inv-list-cta--tech' : ''}" data-investigation=${row.id} data-workbench-key=${row.id}
        aria-label=${timeClash ? `查看调查 ${row.id}` : nothing}
        @click=${() => void this.openInvestigation(row.id)}>${stage.ctaLabel}</button>`,
    };
  }

  private async closeInvestigationDirect() {
    const detail = this.controller.detail;
    if (!detail || detail.activeRequestId || ['closed', 'archived'].includes(detail.lifecycle) || this.closeBusy) return;
    this.closeBusy = true;
    this.closeError = '';
    try {
      await investigationApi(`/${encodeURIComponent(detail.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ expectedVersion: detail.version, lifecycle: 'closed' }),
      });
      this.closeDialogOpen = false;
      showToast('调查已关闭。', 'success');
      await Promise.all([this.controller.refreshFacts(), this.controller.loadList()]);
    } catch (error) {
      if (error instanceof InvestigationApiError && error.code === 'INVESTIGATION_OPERATION_FORBIDDEN') this.controller.operationForbidden = true;
      this.closeError = investigationErrorText(error);
    } finally {
      this.closeBusy = false;
    }
  }

  private openGuidedRecoveryClose(prefill?: RetestRecoveryPrefill) {
    this.closeDialogOpen = false;
    this.closeError = '';
    this.feedbackPrefill = {
      token: ++this.prefillSeq,
      kind: 'close',
      problemStatus: 'resolved',
      ...(prefill ? { evidenceId: prefill.evidenceId, from: prefill.from, to: prefill.to, disposalOperationId: prefill.disposalOperationId ?? null } : {}),
    };
    this.detailTab = 'notes';
    if (prefill?.evidenceId && !this.controller.evidence.some(ev => ev.id === prefill.evidenceId)) {
      void this.controller.refreshFacts();
    }
  }

  private renderDialogs(evidenceState: 'ready' | 'pending' | 'unavailable') {
    const c = this.controller;
    const selectedRes = this.selectedResult();
    const caseToolsBody = () => {
      const clarificationOnly = selectedRes?.result.execution?.reasonCode === 'INVESTIGATION_CLARIFICATION_ONLY';
      const resultVersion = clarificationOnly ? 0 : selectedRes?.version ?? 0;
      const knowledgeQuery = new URLSearchParams({ sourceInvestigation: c.detail!.id });
      if (resultVersion > 0) knowledgeQuery.set('resultVersion', String(resultVersion));
      return html`<div style="display:grid;gap:12px;">
        <p class="muted" style="margin:0;">将本次调查结果整理为可信运维知识案例，或在知识库中关联已有历史案例。</p>
        ${hasSlidePermission(this.permissions, 'operations:cases:view') ? html`<div style="display:flex;gap:8px;flex-wrap:wrap;">
          <a class="btn-primary btn-sm" href=${`/operations-knowledge?${knowledgeQuery}`}>前往知识库整理案例</a>
          <a class="btn btn-sm" href="/operations-knowledge">浏览可信运维知识库</a>
        </div>` : html`<p class="muted" style="margin:0;">当前账号无运维知识库查看权限（需要 operations:cases:view）。</p>`}
      </div>`;
    };
    const closeBody = () => {
      const hasResult = c.results.items.length > 0;
      const alreadyResolved = c.detail!.problemStatus === 'resolved';
      return html`<p style="margin:0 0 8px;">${alreadyResolved
          ? '该调查已取得恢复验证回执。确认关闭后将保留所有证据与验证记录，后续仍可随时重新打开。'
          : hasResult
            ? '尚未记录恢复验证。你可以前往「补充与协作」提交恢复证据并关单，或在不验证恢复的情况下直接关闭调查。'
            : '当前调查尚未生成分析结果。直接关闭后将标记为“已关闭（未验证恢复）”，后续仍可随时重新打开。'}</p>
        ${this.closeError ? html`<p role="alert" style="color:var(--danger);margin:8px 0 0;">${this.closeError}</p>` : nothing}
        <div slot="footer" style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;">
          <button class="btn" type="button" ?disabled=${this.closeBusy} @click=${() => { this.closeDialogOpen = false; this.closeError = ''; }}>取消</button>
          ${hasResult && !alreadyResolved ? html`<button class="btn" type="button" ?disabled=${this.closeBusy} @click=${() => this.openGuidedRecoveryClose()}>前往恢复验证并关单</button>` : nothing}
          <button class="btn-primary" type="button" ?disabled=${this.closeBusy || Boolean(c.detail!.activeRequestId)}
            @click=${() => void this.closeInvestigationDirect()}>${this.closeBusy ? '正在关闭…' : hasResult && !alreadyResolved ? '不验证恢复，直接关闭' : '确认关闭调查'}</button>
        </div>`;
    };
    return html`
      ${this.evidenceOpen && !c.forbidden && c.detail ? html`
        <div class="inv-drawer-backdrop" @click=${() => this.closeEvidenceDrawer()}></div>
        <aside class="inv-drawer-panel" role="dialog" aria-modal="true" aria-label="查看证据" tabindex="-1">
          <div class="inv-drawer-head">
            <div>
              <h3>原始只读证据${c.evidence.length ? `（共 ${c.evidence.length} 条）` : ''}</h3>
              <p class="muted">按高水位数值摘要展示，按需展开 JSON 原文与哈希</p>
            </div>
            <button type="button" class="btn btn-sm" @click=${() => this.closeEvidenceDrawer()}>关闭</button>
          </div>
          <div class="inv-drawer-body">
            ${keyed(c.detail.id, html`<investigation-context
              .embedded=${true} .drawer=${true} .selectedEvidenceId=${this.selectedEvidenceId}
              .results=${c.results} .evidence=${c.evidence} .evidenceState=${evidenceState}
              @evidence-select=${(e: CustomEvent<{ id: string }>) => { this.selectedEvidenceId = e.detail.id; }}
              .onMore=${() => void c.loadResults()}></investigation-context>`)}
          </div>
        </aside>
      ` : nothing}
      <app-dialog .open=${this.handoffOpen && !c.forbidden && Boolean(c.detail)} title="交接草案" size="lg" @app-dialog-close=${() => { this.handoffOpen = false; }}>
        ${this.handoffOpen && c.detail ? html`<investigation-handoff .embedded=${true} .autoLoad=${true} .detail=${c.detail} .result=${selectedRes} .results=${c.results.items} .historyMessages=${investigationMessages(c.snapshot, c.history)}></investigation-handoff>` : nothing}
      </app-dialog>
      <app-dialog .open=${this.caseToolsOpen && !c.forbidden && Boolean(c.detail)} title="案例整理与知识库关联" size="lg" @app-dialog-close=${() => { this.caseToolsOpen = false; }}>
        ${this.caseToolsOpen && c.detail ? caseToolsBody() : nothing}
      </app-dialog>
      <app-dialog .open=${this.closeDialogOpen && !c.forbidden && Boolean(c.detail)} .closable=${!this.closeBusy} title="关闭调查" size="sm"
        @app-dialog-close=${() => { if (!this.closeBusy) { this.closeDialogOpen = false; this.closeError = ''; } }}>
        ${c.detail ? closeBody() : nothing}
      </app-dialog>
      ${c.forbidden ? nothing : html`<investigation-create .open=${this.createOpen} .client=${this.client} @investigation-create-close=${() => { this.createOpen = false; }}
        @investigation-created=${(e: CustomEvent<{ id: string }>) => { void this.openInvestigation(e.detail.id); void c.loadList(); }}></investigation-create>`}`;
  }

  render() {
    const c = this.controller;
    const evidencePending = !c.snapshot || c.snapshot.evidenceIds.some(id => !c.evidence.some(ev => ev.id === id));
    const evidenceState: 'ready' | 'pending' | 'unavailable' = evidencePending ? c.error ? 'unavailable' : 'pending' : 'ready';
    const reminder = new URL(location.href).searchParams;
    const reminderStale = !!c.detail && (reminder.has('attentionVersion') && reminder.get('attentionVersion') !== String(c.detail.version)
      || reminder.has('attentionResult') && reminder.get('attentionResult') !== c.results.items[0]?.id
      || reminder.has('attentionResultVersion') && reminder.get('attentionResultVersion') !== String(c.results.items[0]?.version));
    if (reminderStale) c.operationForbidden = true;
    let entry; let entryError = '';
    try { entry = readInvestigationEntry(location.search); } catch (e) { entryError = (e as Error).message; }
    const entryOnlyMode = Boolean((entry || entryError) && !c.detail && !c.detailLoading);
    const localFiltered = Boolean(this.stageFilter !== 'all' || this.assetFilter !== 'all' || this.execFilter || this.recoveryFilter);
    const filtered = !!(this.query.trim() || this.lifecycle || this.profile || this.resources.length || this.resource.trim() || localFiltered);
    const advancedCount = Number(!!this.lifecycle) + Number(!!this.execFilter) + Number(!!this.recoveryFilter) + Number(!!this.profile) + this.resources.length + Number(!!this.resource.trim());
    const bucketCounts = { running: 0, verify: 0, partial: 0, closed: 0 };
    const assetCounts = { instance: 0, server: 0, network_device: 0 };
    for (const item of c.list.items) {
      bucketCounts[this.classifyRow(item).bucket]++;
      const seenTypes = new Set((item.resources ?? []).map(r => r.type));
      if (seenTypes.has('instance')) assetCounts.instance++;
      if (seenTypes.has('server')) assetCounts.server++;
      if (seenTypes.has('network_device')) assetCounts.network_device++;
    }
    const allCountDisplay = !c.listLoaded ? '—' : c.multiResourceFilter ? c.list.items.length : c.list.authorizedCounts.total;
    const toggleStage = (next: 'all' | 'running' | 'verify' | 'partial' | 'closed') => {
      this.stageFilter = next === 'all' ? 'all' : (this.stageFilter === next ? 'all' : next);
      this.syncLocalFilterUrl();
    };
    const setAsset = (next: 'all' | 'instance' | 'server' | 'network_device') => {
      this.assetFilter = next;
      this.syncLocalFilterUrl();
    };
    const clearAllFilters = () => {
      this.query = ''; this.stageFilter = 'all'; this.assetFilter = 'all';
      this.lifecycle = ''; this.execFilter = ''; this.recoveryFilter = '';
      this.profile = ''; this.resources = []; this.resource = '';
      void this.filter();
    };
    const visibleListItems = localFiltered ? c.list.items.filter(item => this.matchesLocalFilters(item)) : c.list.items;
    const firstUse = !entryOnlyMode && c.listLoaded && !c.loading && !c.listError && !c.error && !c.list.items.length && !filtered && !c.detail && !c.detailLoading;
    const listFilters = html`<form class="workspace-filters" aria-label="调查筛选" @submit=${(e: Event) => { e.preventDefault(); void this.filter(); }}>
      <div class="workspace-toolbar">
        <div class="workspace-toolbar-left">
          <div class="workspace-search-group">
            <div class="workspace-search-input">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              <input aria-label="搜索调查" placeholder="搜索标题、资源名或问题…" .value=${this.query} @input=${(e: Event) => { this.query = (e.target as HTMLInputElement).value; }}>
            </div>
            <button class="btn btn-sm" type="submit" ?disabled=${c.loading}>筛选</button>
          </div>
          <div class="workspace-asset-pills" role="group" aria-label="按资产类型快筛">
            <button type="button" class="workspace-asset-pill" aria-pressed=${String(this.assetFilter === 'all')} @click=${() => setAsset('all')}>全部资产</button>
            <button type="button" class="workspace-asset-pill" aria-pressed=${String(this.assetFilter === 'instance')} @click=${() => setAsset('instance')}>数据库${c.listLoaded ? html`<span class="workspace-asset-count">${assetCounts.instance}</span>` : nothing}</button>
            <button type="button" class="workspace-asset-pill" aria-pressed=${String(this.assetFilter === 'server')} @click=${() => setAsset('server')}>服务器${c.listLoaded ? html`<span class="workspace-asset-count">${assetCounts.server}</span>` : nothing}</button>
            <button type="button" class="workspace-asset-pill" aria-pressed=${String(this.assetFilter === 'network_device')} @click=${() => setAsset('network_device')}>网络设备${c.listLoaded ? html`<span class="workspace-asset-count">${assetCounts.network_device}</span>` : nothing}</button>
          </div>
        </div>
        <div class="workspace-toolbar-right">
          <button class="btn-ghost workspace-advanced-toggle" type="button" aria-expanded=${this.resourceFilterOpen} aria-controls="workspace-advanced-filters" @click=${() => { this.resourceFilterOpen = !this.resourceFilterOpen; }}>
            ${icons['chevron-right']}<span>高级筛选</span>${advancedCount ? html`<span class="workspace-adv-badge">${advancedCount}</span>` : nothing}
          </button>
          ${filtered ? html`<button class="btn-ghost" type="button" @click=${clearAllFilters}>清除筛选</button>` : nothing}
          <button class="btn btn-refresh" type="button" ?disabled=${c.loading} @click=${() => void this.filter(false)}>刷新</button>
        </div>
      </div>
      <div id="workspace-advanced-filters" class="workspace-filter-advanced" ?hidden=${!this.resourceFilterOpen}>
        <div class="workspace-adv-grid">
          <label><span>记录状态</span><select aria-label="调查状态" .value=${this.lifecycle} @change=${(e: Event) => { this.lifecycle = (e.target as HTMLSelectElement).value; void this.filter(); }}><option value="">不限</option><option value="open">开放</option><option value="waiting">等待处理</option><option value="closed">已关闭</option><option value="archived">归档</option></select></label>
          <label><span>执行态</span><select aria-label="执行态筛选" .value=${this.execFilter} @change=${(e: Event) => { this.execFilter = (e.target as HTMLSelectElement).value; this.syncLocalFilterUrl(); }}><option value="">不限</option><option value="running">调查中</option><option value="needs_input">待补证 / 异常</option><option value="completed">已完成</option><option value="failed">失败 / 已取消</option><option value="unknown">未知 / 未执行</option></select></label>
          <label><span>恢复态</span><select aria-label="恢复态筛选" .value=${this.recoveryFilter} @change=${(e: Event) => { this.recoveryFilter = (e.target as HTMLSelectElement).value; this.syncLocalFilterUrl(); }}><option value="">不限</option><option value="unconfirmed">未确认</option><option value="in_progress">处理中</option><option value="resolved">已恢复</option></select></label>
          <label><span>调查对象</span><select aria-label="调查类型" .value=${this.profile} @change=${(e: Event) => { this.profile = (e.target as HTMLSelectElement).value; void this.filter(); }}><option value="">不限</option><option value="ops">纳管资源</option><option value="system">Slide 平台</option></select></label>
        </div>
        <h3>按资源名称 / 类型筛选${this.resources.length ? ` · 已选 ${this.resources.length} 项（匹配任一）` : ''}</h3>
        ${this.resourceFilterOpen ? html`<investigation-resource-picker .value=${this.resources} @resource-selection-change=${(e: CustomEvent<{ value: string[] }>) => { this.resources = e.detail.value; void this.filter(); }}></investigation-resource-picker>` : nothing}
        <app-form-field label="高级资源筛选" hint="instance:ID / server:ID / network_device:ID，逗号分隔；与所选资源合并。"><input aria-label="资源筛选" .value=${this.resource} @input=${(e: Event) => { this.resource = (e.target as HTMLInputElement).value; }}></app-form-field>
      </div>
    </form>`;
    const countSummaryText = c.loading ? '正在加载调查…'
      : c.listError ? '调查列表读取失败'
      : !c.listLoaded ? '等待读取调查'
      : localFiltered ? `当前页筛选出 ${visibleListItems.length} / ${c.list.items.length} 项${c.list.nextCursor ? '（可加载更多继续筛选）' : ''}`
      : c.multiResourceFilter ? `已加载 ${c.list.items.length} 项匹配调查${c.list.nextCursor ? '，可继续加载' : ''}（多资源去重）`
      : `显示 ${visibleListItems.length} / ${c.list.authorizedCounts.total} 项可访问调查 · 按最近更新倒序`;
    return html`<style>${sharedBtnStyles.cssText}${WORKSPACE_CSS}</style>
    ${!this.canView ? html`<app-empty-state title="无访问权限" description="需要对话读取权限。"></app-empty-state>` : entryOnlyMode ? html`
      <div class="workspace-entry-only">
        <div class="workspace-entry-header">
          <div>
            <h2>确认调查范围与授权事实</h2>
            <p class="muted" style="margin:4px 0 0;">核对来源窗口的只读事实后，可直接保存并开始分析，或仅保存为调查草案。</p>
          </div>
          <a class="btn-ghost btn-sm" href="/workbench?workspaceTab=investigations" @click=${(e: MouseEvent) => navigateWorkbenchLink(e, '/workbench?workspaceTab=investigations')}>查看历史调查列表</a>
        </div>
        ${entryError ? html`<p role="alert">${entryError}</p>` : entry ? html`<investigation-entry
          .context=${entry} .resourceNames=${this.resourceNames}
          @investigation-entry-denied=${() => { this.controller.clearSensitive(); this.refreshControllerView(); }}
          @investigation-draft-created=${async (e: CustomEvent<{ id: string; startAnalysis?: boolean; context?: import('../controllers/investigation-entry.ts').InvestigationEntryContext }>) => {
            const { id, startAnalysis, context: confirmedContext } = e.detail;
            this.pendingSavedDraft = null;
            this.entryStartBlockedNotice = '';
            await this.openInvestigation(id, false);
            const loaded = this.controller.detail;
            if (!loaded || loaded.id !== id) { this.pendingSavedDraft = { id, startAnalysis: Boolean(startAnalysis) }; return; }
            void this.filter(false);
            if (!startAnalysis) return;
            const exactFreshDraft = loaded.version === 1 && loaded.lifecycle === 'open' && !loaded.activeRequestId
              && !loaded.derivedRunState && this.controller.results.items.length === 0 && !this.controller.operationForbidden
              && (!confirmedContext || (this.resourcesMatchConfirmed(loaded.resources ?? [], confirmedContext.resourceRefs)
                && (!loaded.context?.from || loaded.context.from === confirmedContext.from)
                && (!loaded.context?.to || loaded.context.to === confirmedContext.to)));
            if (exactFreshDraft) void this.controller.continue(loaded.goal);
            else if (!loaded.activeRequestId && !this.controller.operationForbidden) {
              this.entryStartBlockedNotice = '该来源已关联已有调查且资源范围或状态已发生变化，已为你打开原调查（本次未自动调用模型），请核对后再手动决定是否开始分析。';
            }
          }}></investigation-entry>` : nothing}
      </div>
    ` : this.pendingSavedDraft && !c.detail && !c.detailLoading ? html`
      <div class="workspace-entry-only">
        <div class="workspace-entry-bar">
          <div>
            <h2 style="margin:0;font-size:var(--text-xl);color:var(--text-strong);">调查草案已保存，等待读取详情</h2>
            <p class="muted" style="margin:4px 0 0;">草案编号：<code>${this.pendingSavedDraft.id}</code></p>
          </div>
          <a class="btn-ghost btn-sm" href="/workbench?workspaceTab=investigations" @click=${(e: MouseEvent) => {
            this.pendingSavedDraft = null;
            navigateWorkbenchLink(e, '/workbench?workspaceTab=investigations');
          }}>返回调查列表</a>
        </div>
        <app-card>
          <span slot="header">详情读取暂不可用</span>
          <p role="alert" style="margin:0 0 12px;color:var(--danger);">
            调查草案已保存成功，但读取调查详情失败（${c.error || '服务暂不可用'}），<strong>尚未启动模型分析</strong>。请重试只读读取，核对范围后再手动开始分析。
          </p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn-primary btn-sm" ?disabled=${c.detailLoading} @click=${async () => {
              const savedId = this.pendingSavedDraft?.id;
              if (!savedId) return;
              await this.openInvestigation(savedId, false);
              if (this.controller.detail?.id === savedId) { this.pendingSavedDraft = null; void this.filter(false); }
            }}>重试读取该调查</button>
            <button type="button" class="btn btn-sm" @click=${() => {
              this.pendingSavedDraft = null;
              history.pushState({}, '', '/workbench?workspaceTab=investigations');
              window.dispatchEvent(new PopStateEvent('popstate'));
            }}>查看历史调查列表</button>
          </div>
        </app-card>
      </div>
    ` : html`
      ${!c.detail && !c.detailLoading ? html`<section class="inv-telemetry-strip" aria-label="调查总览态势">
        <div class="inv-telemetry-inner">
          <div class="inv-telemetry-brand">
            <span class="inv-telemetry-icon" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            </span>
            <div>
              <h1>调查档案与闭环总览</h1>
              <p>点击状态芯片快筛列表</p>
            </div>
          </div>
          <div class="inv-telemetry-chips" role="group" aria-label="按阶段快捷统计">
            <button type="button" class="inv-kpi-chip" aria-pressed=${String(this.stageFilter === 'all')} @click=${() => toggleStage('all')}>
              <span>全部</span>
              <span class="inv-kpi-val">${allCountDisplay}</span>
            </button>
            <button type="button" class="inv-kpi-chip inv-kpi-chip--teal" aria-pressed=${String(this.stageFilter === 'running')} @click=${() => toggleStage('running')}>
              <span class="inv-kpi-dot inv-kpi-dot--teal" aria-hidden="true"></span>
              <span>调查中</span>
              <span class="inv-kpi-val inv-kpi-val--teal">${c.listLoaded ? bucketCounts.running : '—'}</span>
            </button>
            <button type="button" class="inv-kpi-chip inv-kpi-chip--info" aria-pressed=${String(this.stageFilter === 'verify')} @click=${() => toggleStage('verify')}>
              <span class="inv-kpi-dot inv-kpi-dot--info" aria-hidden="true"></span>
              <span>待核实</span>
              <span class="inv-kpi-val inv-kpi-val--info">${c.listLoaded ? bucketCounts.verify : '—'}</span>
            </button>
            <button type="button" class="inv-kpi-chip inv-kpi-chip--warn" aria-pressed=${String(this.stageFilter === 'partial')} @click=${() => toggleStage('partial')}>
              <span class="inv-kpi-dot inv-kpi-dot--warn" aria-hidden="true"></span>
              <span>部分完成</span>
              <span class="inv-kpi-val inv-kpi-val--warn">${c.listLoaded ? bucketCounts.partial : '—'}</span>
            </button>
            <button type="button" class="inv-kpi-chip inv-kpi-chip--muted" aria-pressed=${String(this.stageFilter === 'closed')} @click=${() => toggleStage('closed')}>
              <span class="inv-kpi-dot inv-kpi-dot--muted" aria-hidden="true"></span>
              <span>已关闭</span>
              <span class="inv-kpi-val inv-kpi-val--muted">${c.listLoaded ? bucketCounts.closed : '—'}</span>
            </button>
          </div>
          <div class="inv-telemetry-actions">
            <button type="button" class="btn-primary inv-create-btn" @click=${() => { this.createOpen = true; }}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
              新建调查
            </button>
          </div>
        </div>
      </section>` : nothing}
      ${c.error || c.acceptanceUnknown ? html`<div class="workspace-error" role="alert">${c.error || '提交结果尚未确认，请核对原请求。'}${c.acceptanceUnknown ? html`<button class="btn" ?disabled=${c.busy} @click=${() => void c.retryPending()}>核对原请求</button>` : nothing}<button class="btn" @click=${this.reload}>重试读取</button></div>` : nothing}
      ${reminderStale ? (() => { const href = `/workbench?investigation=${encodeURIComponent(c.detail!.id)}`; return html`<p role="alert">提醒引用的原版本已变化。请先核对当前记录，再继续处理。<a href=${href} @click=${(e: MouseEvent) => navigateWorkbenchLink(e, href)}>打开当前原调查并重新确认</a></p>`; })() : nothing}
      <div class="workspace ${c.detail || c.detailLoading ? 'workspace-detail' : 'workspace-list'}">
        <aside aria-label="调查导航"><app-card class="investigation-list-panel ${firstUse ? 'is-first-use' : ''}" .compact=${true}>
          ${listFilters}
          ${firstUse ? nothing : html`<app-data-table class="investigation-list-table" tabindex="0" role="region" aria-label="调查记录表"
            .striped=${false} .loading=${c.loading} .emptyMessage=${c.listError ? '调查列表暂不可用' : c.listLoaded ? '暂无匹配调查' : '等待读取调查'} .columns=${[
              { key: 'subject', label: '调查主题与关联对象', width: '27%' }, { key: 'state', label: '闭环阶段与状态', width: '17%' },
              { key: 'gap', label: '结论与缺口摘要', width: '32%' }, { key: 'time', label: '时间线', width: '13%' }, { key: 'open', label: '操作', width: '11%', textAlign: 'right' },
            ]} .rows=${c.listError ? [] : this.listRows(visibleListItems)}></app-data-table>`}
          ${firstUse ? nothing : html`<div class="investigation-list-footer">
            <p class="workspace-list-count" aria-live="polite">${countSummaryText}</p>
            ${c.list.nextCursor && !c.listError ? html`<button class="btn btn-sm" ?disabled=${c.loading} @click=${() => void this.loadMore()}>加载更多调查</button>` : nothing}
          </div>`}
        </app-card></aside>
        <section class="workspace-main" aria-label="执行协作">${renderInvestigationDetail(c, {
          permissions: this.permissions, resourceNames: this.resourceNames, draft: this.draft, onDraft: v => { this.draft = v; },
          detailTab: this.detailTab, onDetailTab: tab => { this.detailTab = tab; },
          continueMode: this.continueMode, onContinueMode: mode => { this.continueMode = mode; },
          onOpenHandoff: () => { this.handoffOpen = true; },
          onOpenCaseTools: () => { this.caseToolsOpen = true; },
          selectedResultVersion: this.selectedResultVersion,
          onSelectResultVersion: v => {
            this.selectedResultVersion = v;
            const url = new URL(location.href);
            if (v && Number.isSafeInteger(v) && v > 0) url.searchParams.set('resultVersion', String(v));
            else url.searchParams.delete('resultVersion');
            if (url.href !== location.href) history.replaceState(history.state, '', url);
            if (v && !c.results.items.some(item => item.version === v) && c.results.nextBefore) void c.ensureResultVersion(v);
          },
          selectedEvidenceId: this.selectedEvidenceId,
          onSelectEvidence: id => this.openEvidenceDrawer(id),
          selectedGapIndex: this.selectedGapIndex,
          onJumpToGap: index => {
            this.selectedGapIndex = index;
            this.continueMode = 'gap';
            this.detailTab = 'notes';
            void this.updateComplete.then(() => { this.querySelector<HTMLElement>('.inv-continue-card')?.scrollIntoView({ behavior: 'auto', block: 'nearest' }); });
          },
          entryStartBlockedNotice: this.entryStartBlockedNotice,
          onDismissEntryStartBlockedNotice: () => { this.entryStartBlockedNotice = ''; },
          onRequestClose: () => { this.closeError = ''; this.closeDialogOpen = true; },
          feedbackPrefill: this.feedbackPrefill,
          onPrefillRecoveryClose: prefill => this.openGuidedRecoveryClose(prefill),
          sourceEvidence: c.detail?.context?.entry && !entryError ? html`<investigation-entry .investigationId=${c.detail.id} .resourceNames=${this.resourceNames}
            @investigation-entry-denied=${() => { this.controller.clearSensitive(); this.refreshControllerView(); }}></investigation-entry>` : undefined,
          onContinue: () => void c.continue(this.draft).then(result => { if (result) this.draft = ''; }),
          onQuickContinue: prompt => void c.continue(prompt),
          onEvidence: () => this.openEvidenceDrawer(),
        })}</section>
      </div>
      ${firstUse ? html`<div class="workspace-start"><app-card class="start-intro"><div class="start-panel">
        <div class="start-signature">${icons.activity}<span>从一个具体问题开始</span></div>
        <h2>让资源证据，汇成可追溯的调查。</h2><p>选择需要关注的资源，描述你观察到的现象。调查将保留执行过程、证据与结论，便于后续核对。</p>
        <button class="btn-primary" @click=${() => { this.createOpen = true; }}>创建第一项调查</button>
        <ol class="start-steps">${[['选择范围', '按名称选择一个或多个有权限的资源。'], ['说明问题', '补充现象与时间窗口，避免泛泛地分析一切。'], ['核对证据', '区分事实、推断与缺口，再决定下一步。']].map(([title, text], index) => html`<li><span class="step-number">${index + 1}</span><div><h3>${title}</h3><p>${text}</p></div></li>`)}</ol>
      </div></app-card><aside><app-card><span slot="header">创建前，先明确范围</span>
        ${[['调查与对话', '临时交流可进入对话；需要保留过程与证据时，创建调查。'], ['不会扩大资源权限', '仅显示当前可读取的资源，提交时仍需核验当前授权与操作权限。'], ['没有证据，不代表正常', '缺失、失效和未知结果会单独提示。']].map(([title, text]) => html`<div class="start-note"><h3>${title}</h3><p>${text}</p></div>`)}
      </app-card></aside></div>` : nothing}
      ${this.renderDialogs(evidenceState)}
    `}`;
  }
}
