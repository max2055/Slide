import { css } from "lit";

/** Shared page host animation, loading/empty placeholders, and status messages for Shadow DOM views. */
export const sharedPageHostStyles = css`
  :host {
    display: block;
    animation: fade-in 0.25s var(--ease-out);
  }
  @keyframes fade-in {
    from { opacity: 0; transform: translateY(8px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
  .page { padding: 0; }
  .loading, .empty {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 200px;
    color: var(--muted);
  }
  .empty__content { text-align: center; }
  .empty__icon { font-size: 48px; margin-bottom: var(--space-md); opacity: 0.6; }
  .empty__title { font-size: var(--text-lg); color: var(--text-strong); margin-bottom: var(--space-sm); }
  .empty__desc { font-size: var(--text-base); color: var(--muted); }
  .error-msg {
    color: var(--danger);
    font-size: var(--text-base);
    padding: var(--space-md) var(--space-lg);
    background: var(--danger-subtle);
    border-radius: var(--radius-sm);
    margin: 12px 16px;
  }
  .save-error {
    color: var(--danger);
    font-size: var(--text-base);
    padding: var(--space-sm) var(--space-md);
    background: var(--danger-subtle);
    border-radius: var(--radius-sm);
  }
  .instance-badge {
    display: inline-flex;
    align-items: center;
    padding: var(--space-xs) var(--space-md);
    background: var(--secondary);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: var(--text-xs);
    color: var(--text);
  }
`;

/** Shared Shadow DOM data-table surface, sticky header, hover row, and row actions. */
export const sharedTableStyles = css`
  .table-container { overflow-x: auto; }
  .table {
    width: 100%;
    border-collapse: separate;
    border-spacing: 0;
    font-size: var(--text-base);
  }
  .table th {
    position: sticky;
    top: 0;
    z-index: 3;
    padding: var(--space-md);
    text-align: left;
    font-weight: 600;
    font-size: var(--text-xs);
    color: var(--muted);
    background: var(--bg-elevated);
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .table td {
    padding: var(--space-md);
    border-bottom: 1px solid var(--border);
    color: var(--text);
    vertical-align: middle;
  }
  .table tbody tr { transition: background var(--duration-fast) ease; }
  .table tbody tr:hover { background: var(--bg-hover); }
  .table tbody tr:last-child td { border-bottom: none; }
  .actions {
    display: flex;
    gap: var(--space-sm);
    flex-wrap: wrap;
    align-items: center;
  }
`;

/** Shared form inputs, dialog footers, connection test results, and HertzBeat monitor override controls. */
export const sharedResourceFormStyles = css`
  .form-row { display: contents; }
  .form-label {
    display: block;
    font-size: var(--text-base);
    font-weight: 500;
    color: var(--text);
    margin-bottom: var(--space-sm);
  }
  .form-input, .form-select, .form-textarea {
    width: 100%;
    box-sizing: border-box;
    padding: var(--space-md);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: var(--text-base);
    color: var(--text);
    background: var(--card);
    transition: all 0.15s ease;
  }
  .form-value {
    padding: var(--space-md);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: var(--text-base);
    color: var(--muted);
    background: var(--bg-app);
  }
  .form-input:focus, .form-select:focus, .form-textarea:focus {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-subtle);
  }
  .form-input:-webkit-autofill,
  .form-input:-webkit-autofill:hover,
  .form-input:-webkit-autofill:focus {
    -webkit-box-shadow: 0 0 0 30px var(--card, #fff) inset !important;
    -webkit-text-fill-color: var(--text, #1a1a1e) !important;
    caret-color: var(--text, #1a1a1e);
    transition: background-color 5000s ease-in-out 0s;
  }
  .form-textarea { resize: none; min-height: 80px; }
  .form-hint { font-size: var(--text-sm); color: var(--muted); margin-top: var(--space-xs); }
  .form-group { display: grid; gap: var(--space-xs); }
  .form-group label {
    font-size: var(--text-sm);
    font-weight: 600;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .form-group input, .form-group select, .form-group textarea {
    padding: var(--space-sm) var(--space-md);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: var(--text-base);
    color: var(--text);
    background: var(--card);
    transition: all var(--duration-normal) var(--ease-out);
  }
  .form-group input[type="checkbox"] { width: auto; }
  .form-group input:focus, .form-group select:focus, .form-group textarea:focus {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-subtle);
  }
  .form-group input:disabled { background: var(--bg-muted); color: var(--muted); cursor: not-allowed; }
  .form-group textarea { min-height: 80px; resize: vertical; }
  .form-error { font-size: var(--text-sm); color: var(--danger); margin-top: var(--space-xs); }
  .dialog-footer {
    display: flex;
    justify-content: flex-end;
    align-items: center;
    gap: var(--space-md);
    padding: var(--space-lg) var(--space-xl);
    border-top: 1px solid var(--border);
  }
  .dialog-footer-right { display: flex; gap: var(--space-md); align-items: center; }
  .test-result {
    margin-top: var(--space-sm);
    padding: var(--space-md);
    border-radius: var(--radius-sm);
    font-size: var(--text-base);
    display: flex;
    align-items: center;
    gap: var(--space-sm);
  }
  .test-result svg { width: 14px; height: 14px; }
  .test-result.success { background: var(--ok-subtle); color: var(--ok); }
  .test-result.error { background: var(--danger-subtle); color: var(--danger); }
  details.advanced-monitor { border-top: 1px solid var(--border); padding-top: var(--space-md); margin-top: var(--space-sm); }
  details.advanced-monitor summary { cursor: pointer; font-size: var(--text-sm); font-weight: 600; color: var(--text-strong); }
  details.advanced-monitor[open] summary { margin-bottom: var(--space-md); }
  .monitor-note { margin: var(--space-xs) 0 0; font-size: var(--text-xs); color: var(--muted); line-height: 1.5; }
  .monitor-note--warn { color: var(--warn); }
  .delete-option {
    display: flex;
    align-items: flex-start;
    gap: var(--space-sm);
    margin-top: var(--space-md);
    padding: var(--space-sm) var(--space-md);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-elevated);
    text-align: left;
    font-size: var(--text-sm);
    color: var(--text);
    cursor: pointer;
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
  .banner {
    padding: var(--space-sm) var(--space-md);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--card);
    color: var(--muted);
    font-size: var(--text-sm);
    line-height: 1.6;
  }
  .banner--info { border-color: color-mix(in srgb, var(--info) 30%, var(--border)); background: var(--info-subtle); color: var(--text-strong); }
  .banner--warn { border-color: color-mix(in srgb, var(--warn) 35%, var(--border)); background: var(--warn-subtle); color: var(--text-strong); }
  .banner--ok { border-color: var(--accent); color: var(--text-strong); }
  .banner--error { border-color: var(--danger); background: var(--danger-subtle); color: var(--danger); }
  .field-grid { display: grid; gap: var(--space-md); }
  .field-grid app-form-field { margin-bottom: 0; }
  .toggle-row {
    display: flex;
    align-items: center;
    gap: var(--space-sm);
    min-height: 2.25rem;
    cursor: pointer;
    color: var(--text-strong);
  }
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

/** Shared top-level page tab strip used by audit-center, event-center, and platform-status. */
export const sharedPageTabStyles = css`
  :host { display: block; min-width: 0; }
  .tabs { display: flex; gap: var(--space-xs); margin-bottom: var(--space-xl); overflow-x: auto; border-bottom: 1px solid var(--border); }
  .tab { flex: 0 0 auto; padding: var(--space-sm) var(--space-lg); border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--muted); font: inherit; cursor: pointer; }
  .tab:hover { color: var(--text); }
  .tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .tab.active { border-bottom-color: var(--accent); color: var(--accent-text); font-weight: 600; }
`;
