import { css } from 'lit';
export const dashboardStyles = css`
  :host {
    display: block;
    min-width: 0;
    color: var(--text);
    font-size: var(--text-md);
    line-height: 1.5;
    container-type: inline-size;
    --overview-action: var(--accent-text, var(--accent));
    --overview-series-0: var(--accent);
    --overview-series-1: color-mix(in srgb, var(--accent) 75%, var(--text-strong));
    --overview-series-2: color-mix(in srgb, var(--accent) 45%, var(--card));
    --overview-series-3: var(--muted-strong);
    --overview-series-4: color-mix(in srgb, var(--accent) 25%, var(--card));
    --overview-series-5: var(--text-strong);
  }
  * { box-sizing: border-box; }
  .dashboard-grid { display: grid; gap: 18px; padding-bottom: var(--space-xl); min-width: 0; }
  h1 { font-size: 21px; font-weight: 700; letter-spacing: -0.02em; line-height: 1.25; margin: 0; color: var(--text-strong); }
  h2 { font-size: 14.5px; font-weight: 600; line-height: 1.35; margin: 0; color: var(--text-strong); }
  .card-subtitle { font-size: 12px; font-weight: 400; color: var(--muted); margin-top: 2px; }
  p { margin: var(--space-sm) 0; }
  svg { width: 18px; height: 18px; flex: none; }
  .toolbar, .actions, .filters, .metadata { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); min-width: 0; }
  .toolbar { justify-content: space-between; }
  .metadata, small { color: var(--muted); font-size: 12.5px; font-variant-numeric: tabular-nums; }
  a { color: var(--overview-action); text-decoration: none; overflow-wrap: anywhere; }
  a:hover { text-decoration: underline; }
  button:focus-visible, a:focus-visible, select:focus-visible, input:focus-visible, summary:focus-visible, stat-card:focus-visible { outline: 2px solid var(--overview-action); outline-offset: 2px; }
  button, a, stat-card { -webkit-tap-highlight-color: transparent; }

  /* Scope Tabs */
  .scope-toolbar {
    display: flex; flex-wrap: wrap; gap: var(--space-md);
    align-items: center; justify-content: space-between;
    border-bottom: 1px solid var(--border);
  }
  .scope-switch { display: flex; gap: 2px; flex-wrap: wrap; }
  .scope-switch .btn {
    position: relative;
    border: 0; border-radius: 6px 6px 0 0; background: transparent;
    color: var(--muted); min-height: 38px; padding: 8px 14px;
    font-weight: 500; box-shadow: none;
  }
  .scope-switch .btn:hover { color: var(--text-strong); background: var(--bg-muted); }
  .scope-switch button[aria-selected='true'] {
    color: var(--overview-action); background: transparent; font-weight: 600;
  }
  .scope-switch button[aria-selected='true']::after {
    content: ''; position: absolute; left: 10px; right: 10px; bottom: -1px;
    height: 2px; border-radius: 2px 2px 0 0; background: var(--accent);
  }
  .scope-filters {
    display: flex; align-items: center; gap: var(--space-sm);
    flex: 0 1 460px; max-width: 460px; padding-bottom: 6px;
  }
  .filters app-form-field { margin-bottom: 0; flex: 1 1 180px; max-width: 360px; min-width: 0; }
  .scope-filters app-form-field::part(field), .capacity-controls app-form-field::part(field) {
    display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: var(--space-sm);
  }
  .scope-filters app-form-field::part(label), .capacity-controls app-form-field::part(label) { margin: 0; white-space: nowrap; }

  /* KPI Stat Cards */
  .dashboard__stat-cards { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; }
  stat-card { min-width: 0; cursor: pointer; font-variant-numeric: tabular-nums; }
  stat-card::part(root) { height: 100%; padding-block: 11px; gap: 6px; }
  stat-card[aria-pressed='true']::part(root) {
    border-color: var(--accent);
    background: linear-gradient(180deg, rgba(38, 95, 153, 0.04) 0%, #ffffff 100%);
    box-shadow: 0 0 0 1px rgba(38, 95, 153, 0.14), var(--shadow-sm);
  }

  /* Primary 2-Column Layout */
  .dashboard__primary { display: grid; grid-template-columns: minmax(0, 1.75fr) minmax(0, 1fr); align-items: start; gap: 16px; }
  app-card { min-width: 0; }
  app-card > [slot='header'] { width: 100%; }
  app-card.risk-panel::part(body) { padding: 0; }

  /* Risk Queue Rows — Matching Refined Enterprise Prototype */
  .queue-hint { padding: 8px 18px 0; margin: 0; font-size: 12px; color: var(--muted); }
  .risk-row {
    display: grid; grid-template-columns: minmax(0, 1fr) auto;
    gap: 12px; padding: 13px 18px;
    border-bottom: 1px solid var(--border);
    align-items: center;
    transition: background 120ms ease;
    min-width: 0;
  }
  .risk-row:last-child { border-bottom: 0; }
  .risk-row:hover { background: rgba(38, 95, 153, 0.04); }
  .risk-row.selected { background: var(--accent-subtle); box-shadow: inset 3px 0 var(--accent); }
  .risk-content { min-width: 0; }
  .risk-identity { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
  .resource-name {
    font-weight: 600; font-size: 14px; color: var(--text-strong);
    min-width: 0; max-width: 100%; overflow-wrap: anywhere;
  }
  .resource-name:hover { color: var(--accent); text-decoration: underline; }
  .risk-identity app-badge { flex: none; }
  .risk-reasons {
    margin-top: 4px;
    display: flex; align-items: center; gap: 12px; flex-wrap: wrap;
    font-size: 12.5px; color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .risk-meta-btn {
    border: 0; background: transparent; padding: 0;
    color: var(--muted-strong); font: inherit; font-size: 12.5px; cursor: pointer;
  }
  .risk-meta-btn:hover { color: var(--accent); text-decoration: underline; }
  .risk-next {
    white-space: nowrap; text-decoration: none;
    min-height: 30px; padding: 4px 12px; font-size: 12.5px;
    border: 1px solid var(--border); border-radius: var(--radius-sm);
    background: var(--card); color: var(--text); font-weight: 500;
    display: inline-flex; align-items: center; justify-content: center;
    transition: background 100ms ease, border-color 100ms ease, color 100ms ease;
  }
  .risk-next:hover { background: var(--bg-muted); border-color: var(--border-strong); color: var(--text-strong); text-decoration: none; }

  /* Health Distribution Card — 7px Rounded Segmented Bars */
  .health-row {
    display: flex; flex-direction: column; gap: 7px;
    padding: 11px 0; border-bottom: 1px solid var(--border);
  }
  .health-row:first-child { padding-top: 0; }
  .health-row:last-of-type { border-bottom: 0; padding-bottom: 0; }
  .health-row__top {
    display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  }
  .health-row__name { font-size: 13.5px; font-weight: 600; color: var(--text-strong); }
  .health-counts {
    display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap;
    font-size: 12.5px; color: var(--muted); font-variant-numeric: tabular-nums;
  }
  .health-count-btn {
    border: 0; background: transparent; padding: 1px 4px; border-radius: 4px;
    color: var(--muted); font: inherit; font-size: 12.5px; cursor: pointer;
    transition: background 100ms ease, color 100ms ease;
  }
  .health-count-btn:hover { background: var(--bg-muted); color: var(--text-strong); }
  .health-count-btn[aria-pressed='true'] { background: var(--accent-subtle); color: var(--accent); font-weight: 600; }
  .health-sep { color: var(--border-strong); user-select: none; }
  .health-bar {
    display: flex; gap: 2px; height: 7px;
    background: var(--bg-muted); border-radius: 999px; overflow: hidden;
  }
  .health-bar span { border-radius: 999px; min-width: 4px; transition: width 220ms ease; }
  .health-bar .normal { background: #16a34a; }
  .health-bar .warning { background: #d97706; }
  .health-bar .critical { background: #dc2626; }
  .health-bar .unknown { background: #94a3b8; }
  .health-bar .unbound { background: var(--border-strong); }
  .sample-age { display: block; color: var(--warn); }

  .health-footer {
    width: 100%; display: flex; align-items: center; justify-content: space-between;
    gap: 12px; font-size: 12.5px; color: var(--muted); font-variant-numeric: tabular-nums;
  }
  .health-footer strong { color: var(--text-strong); }

  .relation-summary {
    border-top: 1px solid var(--border); padding-top: var(--space-sm); margin-top: var(--space-md);
  }
  .relation-source { overflow-wrap: anywhere; }

  /* Resource Details Table */
  .table-scroll { overflow: auto; max-width: 100%; }
  .table-scroll app-data-table { min-width: 760px; }
  .table-scroll td:first-child { max-width: 240px; overflow-wrap: anywhere; }
  .table-scroll td:first-child a { font-weight: 600; color: var(--accent); }
  .resource-actions { align-items: center; flex-wrap: nowrap; }
  .resource-actions > a, .action-trigger { white-space: nowrap; }
  .action-trigger svg { width: 0.875rem; height: 0.875rem; }
  .resource-action-popover {
    position: fixed; inset: auto; margin: var(--space-xs) 0;
    position-area: block-end span-inline-start; justify-self: end;
    position-try-fallbacks: flip-block; position-visibility: anchors-visible;
    padding: var(--space-xs); min-width: 8rem;
    background: var(--popover); color: var(--popover-foreground);
    border: 1px solid var(--border); border-radius: var(--radius-md); box-shadow: var(--shadow-md);
  }
  .resource-action-popover:popover-open { display: grid; }
  .resource-action-popover > .btn-ghost { justify-content: flex-start; }
  .table-scroll:focus-visible, .rank-scroll:focus-visible { outline: 2px solid var(--overview-action); outline-offset: 2px; }
  .table-scroll .data-table { table-layout: fixed; }
  .table-scroll .data-table th:first-child { width: 26%; }
  .table-scroll .data-table th:last-child { width: 19%; }
  .table-scroll .data-table td { font-size: var(--text-sm); vertical-align: middle; overflow-wrap: anywhere; }
  .table-scroll small { font-size: 11.5px; color: var(--muted); }
  .table-scroll time { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }

  /* Inputs & Misc */
  input, select {
    width: 100%; min-height: 32px; padding: 4px 10px;
    font: inherit; font-size: 13px; color: var(--text-strong);
    background: var(--card); border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
    max-width: 100%; min-width: 0;
  }
  input:hover, select:hover { border-color: var(--border-hover); }
  .notice { border-left: 3px solid var(--warn); padding: var(--space-sm) var(--space-md); border-radius: var(--radius-sm); color: var(--text); background: var(--warn-subtle); overflow-wrap: anywhere; }
  .engine-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(80px, 2fr) auto; gap: var(--space-sm); align-items: center; margin: var(--space-sm) 0; }
  .engine-row button { justify-content: start; min-width: 0; overflow-wrap: anywhere; }
  meter { width: 100%; accent-color: var(--accent); }
  .metric-ranking { min-width: 0; }
  .rank-header { width: 100%; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: var(--space-md); }
  .rank-header p { margin: var(--space-xs) 0 0; font-weight: 400; }
  .rank-header .filters app-form-field { flex: 0 1 auto; }
  .rank-scroll { overflow-x: auto; }
  .rank-scroll app-data-table { min-width: 31rem; }
  .rank-scroll td { overflow-wrap: anywhere; }
  .rank-value { display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: center; gap: var(--space-sm); }
  .rank-value strong, .rank-scroll time { font-variant-numeric: tabular-nums; }
  .rank-scroll time { color: var(--muted); white-space: nowrap; }
  .rank-empty { margin: 0; }
  .trend-chart-container svg { width: 100%; height: 100%; }
  .trend-chart-container { height: 240px; width: 100%; }
  .skeleton { min-height: 100px; border-radius: var(--radius-md); background: linear-gradient(90deg, #e9eff5 25%, #f7fafd 50%, #e9eff5 75%); background-size: 200% 100%; }
  .skeleton.large { min-height: 240px; }
  details > summary { cursor: pointer; padding: var(--space-xs) 0; }
  button[aria-pressed='true'] { background: var(--accent-subtle); color: var(--overview-action); }
  .main-panels { display: grid; gap: 16px; min-width: 0; }
  .main-panels:empty { display: none; }
  .engine-distribution { display: flex; gap: var(--space-lg); align-items: center; min-height: 210px; }
  .engine-pie { width: 160px; height: 160px; border-radius: 50%; flex: none; }
  .engine-legend { min-width: 0; flex: 1; }
  .engine-key { width: 100%; display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; text-align: left; }
  .engine-key > span { overflow-wrap: anywhere; }
  .series-dot { width: 8px; height: 8px; border-radius: var(--radius-sm); }
  .capacity-controls { gap: var(--space-sm); }
  .capacity-controls app-form-field { max-width: 280px; }
  .capacity-panel .trend-chart-container { height: 190px; }
  .chart-notes { color: var(--muted); font-size: var(--text-sm); }
  .database-panels { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.6fr); align-items: start; gap: 16px; }
  .inventory-empty::part(header), .inventory-empty::part(footer) { display: none; }
  .empty-content { display: flex; flex-direction: column; align-items: center; padding: var(--space-xl) var(--space-md); }
  .empty-content .btn-primary { width: auto; }
  .empty-state-description { color: var(--muted); }
  @container (max-width: 1000px) { .engine-distribution { flex-wrap: wrap; justify-content: center; } .engine-pie { width: 120px; height: 120px; } .scope-filters { max-width: none; } }
  @container (max-width: 760px) { .dashboard__stat-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); } .dashboard__primary, .database-panels { grid-template-columns: minmax(0, 1fr); } .scope-toolbar { align-items: stretch; } .scope-filters { flex-basis: 100%; } }
  @container (max-width: 420px) { h1 { font-size: 18px; } .engine-row { grid-template-columns: minmax(0, 1fr) auto; } .engine-row meter { display: none; } .scope-filters { flex-wrap: wrap; } .risk-identity { flex-wrap: wrap; } }
`;
