import { css } from "lit";

/** Shared layout contract for resource list search, filters, actions, and result feedback. */
export const sharedResourceToolbarStyles = css`
  .resource-page-header { margin-bottom:var(--space-sm); }
  .resource-page-header h1 { margin:0; color:var(--text-strong); font-size:var(--text-xl); line-height:1.3; }

  .resource-toolbar {
    display: flex;
    align-items: center;
    gap: var(--space-sm);
    padding: var(--space-md) var(--space-lg);
    border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
  }

  .resource-toolbar .search-box,
  .resource-toolbar .resource-search {
    position: relative;
    flex: 1 1 300px;
    min-width: 240px;
    max-width: 400px;
  }

  .resource-toolbar .search-input,
  .resource-toolbar .resource-search-input {
    box-sizing: border-box;
    width: 100%;
    height: var(--control-height, 40px);
    padding: var(--space-sm) var(--space-md) var(--space-sm) 34px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: var(--text-base);
    color: var(--text);
    background: var(--card);
    transition: all var(--duration-normal) var(--ease-out);
  }

  .resource-toolbar .search-input:focus,
  .resource-toolbar .resource-search-input:focus {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-subtle);
  }

  .resource-toolbar .search-icon {
    pointer-events: none;
    position: absolute;
    left: 10px;
    top: 50%;
    transform: translateY(-50%);
    color: var(--muted);
    display: flex;
    opacity: 1;
  }

  .resource-toolbar .filter-select,
  .resource-toolbar .resource-filter {
    flex: 0 1 auto;
    width: auto;
    min-width: 128px;
    max-width: 248px;
    height: var(--control-height, 40px);
    box-sizing: border-box;
    padding: var(--space-sm) 34px var(--space-sm) var(--space-md);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: var(--text-sm);
    color: var(--text);
    background-color: var(--input-bg, var(--card));
    box-shadow: var(--shadow-sm);
    white-space: nowrap;
  }

  .resource-toolbar .filter-select:focus,
  .resource-toolbar .resource-filter:focus {
    outline: none;
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-subtle);
  }

  .resource-toolbar .filter-group {
    display: flex;
    align-items: center;
    gap: var(--space-xs);
    flex-wrap: wrap;
  }

  .resource-toolbar .filter-btn {
    display: inline-flex;
    align-items: center;
    gap: var(--space-xs);
    height: var(--control-height, 40px);
    padding: var(--space-sm) var(--space-md);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: var(--text-sm);
    font-weight: 500;
    color: var(--text);
    background: var(--secondary);
    cursor: pointer;
    transition: all var(--duration-normal) var(--ease-out);
  }

  .resource-toolbar .filter-btn:hover {
    border-color: var(--border-strong);
    background: var(--bg-hover);
  }

  .resource-toolbar .filter-btn.active {
    background: var(--accent-solid);
    color: var(--accent-solid-foreground);
    border-color: var(--accent);
  }

  .resource-toolbar .toolbar-actions {
    display: flex;
    align-items: center;
    gap: var(--space-sm);
    margin-left: auto;
  }

  .resource-toolbar .resource-action {
    min-height: var(--control-height, 40px);
    box-sizing: border-box;
    justify-content: center;
  }

  .resource-toolbar .resource-action--refresh {
    min-width: 88px;
  }

  .resource-toolbar .resource-action--add {
    min-width: 128px;
  }

  .resource-toolbar .resource-action-badge {
    padding: 2px 7px;
    font-variant-numeric: tabular-nums;
  }

  .resource-toolbar .resource-action-badge::before {
    display: none;
  }

  .resource-toolbar-meta {
    display: flex;
    align-items: center;
    gap: var(--space-md);
    min-height: var(--control-height, 40px);
    padding: 0 var(--space-lg);
    border-bottom: 1px solid var(--border);
    color: var(--muted);
    font-size: var(--text-sm);
  }

  .resource-result-count {
    color: var(--text-strong);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }

  .resource-filter-state {
    display: inline-flex;
    align-items: center;
    gap: var(--space-xs);
  }

  .resource-filter-state::before {
    content: "";
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--accent);
  }

  .resource-filter-reset {
    margin-left: auto;
  }

  @media (pointer: coarse), (max-width: 768px) {
    .resource-toolbar .resource-action,
    .resource-toolbar .search-input,
    .resource-toolbar .resource-search-input,
    .resource-toolbar .filter-select,
    .resource-toolbar .resource-filter,
    .resource-toolbar .filter-btn {
      min-height: max(44px, var(--control-height, 40px));
    }
  }

  @media (max-width: 900px) {
    .resource-toolbar .search-box,
    .resource-toolbar .resource-search {
      flex-basis: calc(100% - 160px);
      max-width: none;
    }

    .resource-toolbar .toolbar-actions {
      margin-left: 0;
    }
  }

  @media (max-width: 640px) {
    .resource-toolbar {
      padding: var(--space-sm) var(--space-md);
      gap:var(--space-xs);
    }
    .resource-toolbar .filter-group { flex-wrap:nowrap; overflow-x:auto; width:100%; padding-bottom:var(--space-xs); }
    .resource-toolbar .filter-btn { flex:0 0 auto; }
    .resource-toolbar .toolbar-actions { gap:var(--space-xs); flex-wrap:wrap; }
    .resource-toolbar .resource-action--add { min-width:0; }

    .resource-toolbar .search-box,
    .resource-toolbar .resource-search,
    .resource-toolbar .filter-select,
    .resource-toolbar .resource-filter {
      flex: 1 1 100%;
      width: 100%;
      max-width: none;
    }

    .resource-toolbar .filter-select,
    .resource-toolbar .resource-filter { flex:1 1 calc(50% - var(--space-xs)); width:calc(50% - var(--space-xs)); min-width:0; }

    .resource-toolbar .toolbar-actions {
      width: 100%;
      justify-content: flex-end;
    }

    .resource-toolbar-meta {
      padding: 0 var(--space-md);
    }
  }
`;

export const sharedResourceToolbarCssText = sharedResourceToolbarStyles.cssText;
