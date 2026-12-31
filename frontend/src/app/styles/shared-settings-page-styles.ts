import { css } from "lit";
import { sharedPageHeaderStyles } from "./shared-view-styles.ts";

/** Shared base layout and header styles for all Settings views. */
export const sharedSettingsPageStyles = css`
  :host { display: block; min-width: 0; color: var(--text); }
  *, *::before, *::after { box-sizing: border-box; }
  ${sharedPageHeaderStyles}
`;

/** Standard width tier for single/two-column settings form pages (896px). */
export const settingsFormPageStyles = css`
  :host { max-width: var(--settings-page-max-width, 56rem); }
`;

/** Wide width tier for settings pages with data tables, metric strips, or multi-panel layouts (1216px). */
export const settingsWidePageStyles = css`
  :host { max-width: var(--settings-page-max-width, 76rem); }
`;

/** Unified form controls (white card surface, standard height, consistent focus ring) for Settings pages. */
export const settingsControlStyles = css`
  .settings-input,
  .settings-select,
  .settings-textarea {
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    padding: var(--space-sm) var(--space-md);
    border: 1px solid var(--input, var(--border));
    border-radius: var(--radius-sm);
    background: var(--card);
    color: var(--text-strong);
    font: inherit;
    font-size: var(--text-base);
    line-height: 1.4;
    transition: border-color var(--duration-fast) ease, box-shadow var(--duration-fast) ease;
  }
  .settings-input,
  .settings-select { min-height: var(--control-height, 40px); }
  .settings-textarea { min-height: 5.5rem; resize: vertical; }
  .settings-input:hover:not(:disabled),
  .settings-select:hover:not(:disabled),
  .settings-textarea:hover:not(:disabled) { border-color: var(--border-hover, var(--border-strong)); }
  .settings-input:focus-visible,
  .settings-select:focus-visible,
  .settings-textarea:focus-visible { outline: none; border-color: var(--ring, var(--accent)); box-shadow: var(--focus-ring); }
  .settings-input[aria-invalid="true"],
  .settings-select[aria-invalid="true"],
  .settings-textarea[aria-invalid="true"] { border-color: var(--danger); }
  .settings-input:disabled,
  .settings-select:disabled,
  .settings-textarea:disabled { background: var(--bg-muted); color: var(--muted); opacity: 0.72; cursor: not-allowed; }
`;

export const settingsEditorActionsStyles = css`
  .settings-editor-actions {
    position: sticky;
    inset-block-start: var(--settings-editor-sticky-top, 0);
    z-index: 2;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: var(--space-sm);
    padding: var(--space-sm) var(--space-lg);
    margin-block-end: var(--space-md);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--card);
    box-shadow: var(--shadow-sm);
  }
  .settings-editor-status { flex: 1 1 auto; min-width: 0; color: var(--muted); font-size: var(--text-sm); }
  .settings-editor-status [role="alert"] { color: var(--danger); margin-top: 2px; }
  .settings-editor :is(input, textarea, summary, button):focus-visible { scroll-margin-block-start: calc(var(--control-height) + var(--space-xl) + var(--space-md)); }
`;

export const settingsSkeletonStyles = css`
  .settings-skeleton { display: grid; gap: var(--space-md); padding: var(--space-lg); border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--card); }
  .settings-skeleton__title { width: 32%; height: 18px; }
  .settings-skeleton__block { width: 100%; height: 88px; }
`;
