import { css } from "lit";

/** Shared page-header layout (title, subtitle, embedded sub-page mode, and action buttons). */
export const sharedPageHeaderStyles = css`
  .page-header { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-md); flex-wrap: wrap; margin-bottom: var(--space-lg); }
  .page-header--embedded { align-items: center; margin-bottom: var(--space-md); }
  .page-header__copy { min-width: 0; flex: 1 1 16rem; }
  .page-header h1 { margin: 0 0 var(--space-xs); color: var(--text-strong); font-size: var(--text-2xl); font-weight: 700; line-height: 1.35; letter-spacing: -0.02em; }
  .page-header h2 { margin: 0 0 var(--space-xs); color: var(--text-strong); font-size: var(--text-lg); font-weight: 600; line-height: 1.4; }
  .page-header p { margin: 0; color: var(--muted); font-size: var(--text-base); line-height: 1.55; }
  .page-header__actions { display: flex; align-items: center; gap: var(--space-sm); flex-wrap: wrap; flex-shrink: 0; }
`;

/** Shared page host animation, loading/empty placeholders, and status messages for Shadow DOM views. */
export const sharedPageHostStyles = css`
  :host { display: block; animation: fade-in 0.25s var(--ease-out); }
  @keyframes fade-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
  @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
  .page { padding: 0; }
  .loading, .empty { display: flex; align-items: center; justify-content: center; min-height: 200px; color: var(--muted); }
  .empty__content { text-align: center; }
  .empty__icon { font-size: 48px; margin-bottom: var(--space-md); opacity: 0.6; }
  .empty__title { font-size: var(--text-lg); color: var(--text-strong); margin-bottom: var(--space-sm); }
  .empty__desc { font-size: var(--text-base); color: var(--muted); }
  .error-msg { color: var(--danger); font-size: var(--text-base); padding: var(--space-md) var(--space-lg); background: var(--danger-subtle); border-radius: var(--radius-sm); margin: 12px 16px; }
  .save-error { color: var(--danger); font-size: var(--text-base); padding: var(--space-sm) var(--space-md); background: var(--danger-subtle); border-radius: var(--radius-sm); }
  .instance-badge { display: inline-flex; align-items: center; padding: var(--space-xs) var(--space-md); background: var(--secondary); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--text-xs); color: var(--text); }
`;

/** Shared Shadow DOM data-table surface, sticky header, hover row, and row actions. */
export const sharedTableStyles = css`
  .table-container { overflow-x: auto; }
  .table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: var(--text-base); }
  .table th {
    position: sticky; top: 0; z-index: 3; padding: var(--space-md); text-align: left; font-weight: 600; font-size: var(--text-xs);
    color: var(--muted-strong); background: var(--panel-strong); border-bottom: 1px solid var(--border); white-space: nowrap; text-transform: uppercase; letter-spacing: 0.04em;
  }
  .table td { padding: var(--space-md); border-bottom: 1px solid var(--border); color: var(--text); vertical-align: middle; }
  .table tbody tr { transition: background var(--duration-fast) ease; }
  .table tbody tr:hover { background: var(--bg-hover); }
  .table tbody tr:last-child td { border-bottom: none; }
  .actions { display: flex; gap: var(--space-sm); flex-wrap: wrap; align-items: center; }
  @media (min-width: 769px) {
    .table td .actions { flex-wrap: nowrap; white-space: nowrap; }
    .table td .actions > button, .table td .actions > a { white-space: nowrap; flex-shrink: 0; }
  }
`;

/** Shared form inputs, dialog footers, connection test results, and HertzBeat monitor override controls. */
export const sharedResourceFormStyles = css`
  .form-row { display: contents; }
  .form-label { display: block; font-size: var(--text-base); font-weight: 500; color: var(--text); margin-bottom: var(--space-sm); }
  .form-input, .form-select, .form-textarea {
    width: 100%; box-sizing: border-box; padding: var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm);
    font-size: var(--text-base); color: var(--text); background: var(--card); transition: all 0.15s ease;
  }
  .form-value { padding: var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--text-base); color: var(--muted); background: var(--bg-app); }
  .form-input:focus, .form-select:focus, .form-textarea:focus,
  .form-group input:focus, .form-group select:focus, .form-group textarea:focus {
    outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-subtle);
  }
  .form-input:-webkit-autofill, .form-input:-webkit-autofill:hover, .form-input:-webkit-autofill:focus {
    -webkit-box-shadow: 0 0 0 30px var(--card, #fff) inset !important; -webkit-text-fill-color: var(--text, #1a1a1e) !important;
    caret-color: var(--text, #1a1a1e); transition: background-color 5000s ease-in-out 0s;
  }
  .form-textarea { resize: none; min-height: 80px; }
  .form-hint { font-size: var(--text-sm); color: var(--muted); margin-top: var(--space-xs); }
  .form-group { display: grid; gap: var(--space-xs); }
  .form-group label { font-size: var(--text-sm); font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .form-group input, .form-group select, .form-group textarea {
    padding: var(--space-sm) var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm);
    font-size: var(--text-base); color: var(--text); background: var(--card); transition: all var(--duration-normal) var(--ease-out);
  }
  .form-group input[type="checkbox"] { width: auto; }
  .form-group input:disabled { background: var(--bg-muted); color: var(--muted); cursor: not-allowed; }
  .form-group textarea { min-height: 80px; resize: vertical; }
  .form-error { font-size: var(--text-sm); color: var(--danger); margin-top: var(--space-xs); }
  .dialog-footer { display: flex; justify-content: flex-end; align-items: center; gap: var(--space-md); padding: var(--space-lg) var(--space-xl); border-top: 1px solid var(--border); }
  .dialog-footer-right { display: flex; gap: var(--space-md); align-items: center; }
  .test-result { margin-top: var(--space-sm); padding: var(--space-md); border-radius: var(--radius-sm); font-size: var(--text-base); display: flex; align-items: center; gap: var(--space-sm); }
  .test-result svg { width: 14px; height: 14px; }
  .test-result.success { background: var(--ok-subtle); color: var(--ok); }
  .test-result.error { background: var(--danger-subtle); color: var(--danger); }
  details.advanced-monitor { border-top: 1px solid var(--border); padding-top: var(--space-md); margin-top: var(--space-sm); }
  details.advanced-monitor summary { cursor: pointer; font-size: var(--text-sm); font-weight: 600; color: var(--text-strong); }
  details.advanced-monitor[open] summary { margin-bottom: var(--space-md); }
  .monitor-note { margin: var(--space-xs) 0 0; font-size: var(--text-xs); color: var(--muted); line-height: 1.5; }
  .monitor-note--warn { color: var(--warn); }
  .delete-option {
    display: flex; align-items: flex-start; gap: var(--space-sm); margin-top: var(--space-md); padding: var(--space-sm) var(--space-md);
    border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-elevated); text-align: left; font-size: var(--text-sm); color: var(--text); cursor: pointer;
  }
  .delete-option input { margin-top: 3px; flex-shrink: 0; }
  .delete-option small { display: block; color: var(--muted); font-size: var(--text-xs); margin-top: 2px; }
`;

/** Shared settings panel primitives: stack, banners, field-grid, toggle rows, inline notes, card-head, table-scroll. */
export const sharedSettingsPanelStyles = css`
  .stack { display: grid; gap: var(--space-lg); }
  .header-meta { display: flex; align-items: center; gap: var(--space-sm); flex-wrap: wrap; }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-sm); flex-wrap: wrap; width: 100%; }
  .card-head__left { display: flex; align-items: center; gap: var(--space-sm); flex-wrap: wrap; min-width: 0; }
  .banner { padding: var(--space-sm) var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--card); color: var(--muted); font-size: var(--text-sm); line-height: 1.6; }
  .banner--info { border-color: color-mix(in srgb, var(--info) 30%, var(--border)); background: var(--info-subtle); color: var(--text-strong); }
  .banner--warn { border-color: color-mix(in srgb, var(--warn) 35%, var(--border)); background: var(--warn-subtle); color: var(--text-strong); }
  .banner--ok { border-color: var(--accent); color: var(--text-strong); }
  .banner--error { border-color: var(--danger); background: var(--danger-subtle); color: var(--danger); }
  .field-grid { display: grid; gap: var(--space-md); }
  .field-grid app-form-field { margin-bottom: 0; }
  .toggle-row { display: flex; align-items: center; gap: var(--space-sm); min-height: 2.25rem; cursor: pointer; color: var(--text-strong); }
  .toggle-row input { width: 1rem; height: 1rem; flex: 0 0 auto; }
  .toggle-row .inline-note { margin-top: 0; }
  .inline-note { margin: var(--space-xs) 0 0; color: var(--muted); font-size: var(--text-xs); line-height: 1.5; }
  .inline-note--warn { color: var(--warn); }
  .table-scroll { overflow-x: auto; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--card); }
  .row-actions { display: flex; align-items: center; gap: var(--space-xs); white-space: nowrap; }
  .mono { font-family: var(--mono); font-size: var(--text-xs); }
`;

/** Shared Shadow DOM resource detail layout: header, tabs, spinner, pulse, overview-grid. */
export const sharedDetailViewStyles = css`
  :host { display: block; animation: fade-in 0.3s ease-out; }
  @keyframes fade-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
  @keyframes spin { to { transform: rotate(360deg); } }
  .page { padding: 0; min-width: 0; max-width: 100%; overflow-x: hidden; }
  .loading, .empty { display: flex; align-items: center; justify-content: center; min-height: 300px; color: var(--muted); }
  .loading-pulse { animation: pulse 1.5s ease-in-out infinite; }
  .spinner { width: 18px; height: 18px; border: 2px solid var(--border); border-top-color: var(--accent); border-radius: 50%; animation: spin 0.8s linear infinite; display: inline-block; }
  .header { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: var(--space-md); min-width: 0; margin-bottom: var(--space-xl); padding-bottom: 16px; border-bottom: 1px solid var(--border); }
  .header-left { display: flex; align-items: center; gap: var(--space-lg); min-width: 0; flex-wrap: wrap; }
  .header-right { display: flex; align-items: center; gap: var(--space-md); min-width: 0; flex-wrap: wrap; }
  .last-updated { font-size: var(--text-sm); color: var(--muted); }
  .tabs { display: flex; gap: var(--space-xs); margin-bottom: var(--space-xl); border-bottom: 1px solid var(--border); overflow-x: auto; }
  .tab { position: relative; padding: var(--space-md) var(--space-xl); font-size: var(--text-md); font-weight: 500; color: var(--muted); background: transparent; border: none; border-bottom: 2px solid transparent; cursor: pointer; white-space: nowrap; }
  .tab:hover { color: var(--text); }
  .tab.active { color: var(--accent-text); border-bottom-color: var(--accent); }
`;

/** Shared top-level page tab strip used by settings, RBAC, approval, audit, event, and platform status views. */
export const sharedPageTabStyles = css`
  :host { display: block; min-width: 0; }
  .tabs { display: flex; gap: var(--space-xs); margin-bottom: var(--space-xl); overflow-x: auto; border-bottom: 1px solid var(--border); }
  .tabs--compact { margin-bottom: var(--space-lg); }
  .tab {
    flex: 0 0 auto; padding: var(--space-sm) var(--space-lg); border: 0; border-bottom: 2px solid transparent;
    background: transparent; color: var(--muted); font: inherit; font-size: var(--text-base); font-weight: 500;
    cursor: pointer; white-space: nowrap;
    transition: color var(--duration-fast, 100ms) ease, border-color var(--duration-fast, 100ms) ease;
  }
  .tab:hover:not(:disabled) { color: var(--text-strong, var(--text)); }
  .tab:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; border-radius: var(--radius-sm) var(--radius-sm) 0 0; }
  .tab.active { border-bottom-color: var(--accent); color: var(--accent-text); font-weight: 600; }
  .tab:disabled { opacity: var(--disabled-opacity, 0.45); cursor: not-allowed; }
  .tab-badge {
    display: inline-flex; align-items: center; justify-content: center; margin-left: 6px; padding: 1px 6px;
    border-radius: var(--radius-full, 9999px); background: var(--bg-muted, #f1f5f9);
    color: var(--muted-strong, #475569); font-size: 11px; font-weight: 500; line-height: 1.4;
  }
  .tab.active .tab-badge { background: var(--accent-subtle); color: var(--accent-text); }
`;

/** Shared 3-section center list layout (tab header + compact caption + filters/table/pagination card) for approval and audit centers. */
export const sharedCenterListStyles = css`
  :host { display: block; min-width: 0; color: var(--text); }
  .center-tabs-row {
    display: flex; align-items: center; justify-content: space-between; gap: var(--space-md);
    border-bottom: 1px solid var(--border); margin-bottom: var(--space-md);
  }
  .center-tabs-row .tabs { margin-bottom: -1px; border-bottom: 0; min-width: 0; }
  .center-tabs-row .btn-refresh {
    min-height: 34px; padding: 4px var(--space-md); font-size: var(--text-base); margin-bottom: 6px;
  }
  .center-caption-bar {
    display: flex; align-items: center; justify-content: space-between; gap: var(--space-md);
    flex-wrap: wrap; margin-bottom: var(--space-md);
  }
  .center-caption { margin: 0; font-size: var(--text-sm); color: var(--muted); line-height: 1.5; }
  .center-scope-bar {
    display: flex; align-items: center; justify-content: space-between; gap: var(--space-md); flex-wrap: wrap;
    padding: var(--space-sm) var(--space-lg); margin-bottom: var(--space-md);
    background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-md);
    font-size: var(--text-sm); color: var(--text);
  }
  .center-scope-bar p { margin: 0; }
  .center-card::part(header), .center-card::part(footer) { display: none; }
  .center-filters {
    padding: var(--space-lg); border-bottom: 1px solid var(--border); background: var(--card);
  }
  .center-filter-grid { display: flex; flex-wrap: wrap; align-items: flex-end; gap: var(--space-md); }
  .center-filter-grid app-form-field { margin-bottom: 0; min-width: 0; }
  .center-filter-grid .filter-field--search { flex: 1 1 240px; max-width: 360px; }
  .center-filter-grid .filter-field--select { flex: 1 1 136px; min-width: 128px; max-width: 200px; }
  .center-filter-grid .filter-date-pair { display: flex; gap: var(--space-md); flex: 0 1 auto; min-width: 0; }
  .center-filter-grid .filter-field--date { flex: 0 1 196px; min-width: 184px; }
  .center-filter-actions { display: flex; align-items: center; gap: var(--space-sm); margin-left: auto; flex-shrink: 0; }
  .center-filters input, .center-filters select {
    box-sizing: border-box; width: 100%; min-height: var(--control-height, 40px); height: var(--control-height, 40px);
    padding: var(--space-sm) var(--space-md); border: 1px solid var(--input, var(--border)); border-radius: var(--radius-sm);
    background-color: var(--input-bg, var(--card)); color: var(--text-strong, var(--text));
    font: inherit; font-size: var(--text-base); line-height: 1.4;
  }
  .center-filters select { padding-inline-end: 34px; }
  .center-filters input:focus, .center-filters select:focus {
    outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-subtle);
  }
  .center-notice-strip {
    margin: 0; padding: 10px var(--space-lg); border-bottom: 1px solid var(--border);
    background: color-mix(in srgb, var(--accent) 5%, var(--card));
    color: var(--muted-strong); font-size: var(--text-sm); line-height: 1.5;
  }
  .center-error-wrap { padding: var(--space-md) var(--space-lg); }
  .center-error-wrap app-notice { margin-block: 0; }
  .center-error-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-md); flex-wrap: wrap; }
  .center-table-scroll { overflow-x: auto; width: 100%; }
  .center-table-scroll .data-table th, .center-table-scroll .data-table td { padding: 10px var(--space-lg); }
  .center-table-scroll .data-table tbody tr:last-child td { border-bottom: 0; }
  .center-time { white-space: nowrap; font-variant-numeric: tabular-nums; font-size: var(--text-sm); color: var(--text); }
  .center-detail-btn { color: var(--accent-text); }
  .center-pagination {
    display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--space-md);
    padding: var(--space-md) var(--space-lg); border-top: 1px solid var(--border);
    background: var(--card); font-size: var(--text-sm); color: var(--muted);
  }
  .center-pagination-info { font-variant-numeric: tabular-nums; color: var(--muted); font-size: var(--text-sm); }
  .center-pagination-controls { display: flex; align-items: center; gap: var(--space-sm); }
  .center-pagination-page { font-variant-numeric: tabular-nums; color: var(--muted-strong); }
  @media (max-width: 760px) {
    .center-filter-grid { align-items: stretch; }
    .center-filter-grid .filter-field--search,
    .center-filter-grid .filter-field--select,
    .center-filter-grid .filter-date-pair,
    .center-filter-grid .filter-field--date { flex: 1 1 100%; max-width: none; }
    .center-filter-grid .filter-date-pair { flex-wrap: wrap; }
    .center-filter-actions { width: 100%; justify-content: flex-end; margin-left: 0; }
  }
`;
