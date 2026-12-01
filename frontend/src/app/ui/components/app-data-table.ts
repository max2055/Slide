/**
 * Shared data table component with sortable columns, skeleton loading, and empty state.
 * Usage: <app-data-table
 *          .columns=${[{key:'name',label:'Name',sortable:true}]}
 *          .rows=${data}
 *          ?loading=${loading}
 *        ></app-data-table>
 *
 * Emits 'app-table-sort' CustomEvent when sortable column header is clicked.
 */
import { LitElement, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";

export interface Column {
  key: string;
  label: string;
  sortable?: boolean;
  help?: string;
  width?: string;
  textAlign?: string;
}

@customElement("app-data-table")
export class AppDataTable extends LitElement {
  @property({ type: Array }) columns: Column[] = [];
  @property({ type: Array }) rows: Record<string, unknown>[] = [];
  @property({ type: Boolean }) loading = false;
  @property({ type: String }) emptyMessage = "暂无数据";
  @property({ type: Boolean }) striped = true;
  @property({ type: Boolean }) dense = false;

  private _sortKey = "";
  private _sortDir: "asc" | "desc" = "asc";

  createRenderRoot() { return this; }

  private _handleSort(key: string) {
    if (this._sortKey === key) {
      this._sortDir = this._sortDir === "asc" ? "desc" : "asc";
    } else {
      this._sortKey = key;
      this._sortDir = "asc";
    }
    this.dispatchEvent(
      new CustomEvent("app-table-sort", {
        detail: { key, direction: this._sortDir },
        bubbles: true,
        composed: true,
      }),
    );
    this.requestUpdate();
  }

  private _renderSkeletonRows() {
    const rows = [];
    const widths = ["40%", "65%", "85%", "50%", "75%"];
    for (let i = 0; i < 5; i++) {
      rows.push(html`
        <tr>
          ${this.columns.map(
            (col, ci) => html`
              <td>
                <div
                  class="skeleton skeleton-line"
                  style="width: ${col.width ?? widths[ci % widths.length]}"
                ></div>
              </td>
            `,
          )}
        </tr>
      `);
    }
    return rows;
  }

  render() {
    return html`
      <style>
        app-data-table { display: block; }
        .data-table {
          width: 100%;
          border-collapse: collapse;
        }
        .data-table th {
          font-size: var(--text-sm);
          font-weight: 600;
          text-align: left;
          padding: 10px var(--space-md);
          background: var(--panel-strong);
          border-bottom: 1px solid var(--border);
          color: var(--muted-strong);
          user-select: none;
        }
        app-data-table .column-help { background:none; border:0; color:var(--accent-text); cursor:pointer; font:inherit; }
        app-data-table .column-help:focus-visible { outline:2px solid var(--accent); }
        .data-table th.sortable {
          cursor: pointer;
        }
        .data-table th.sortable:hover {
          color: var(--accent-text);
        }
        app-data-table .table-sort {
          background: none;
          border: 0;
          padding: 0;
          color: inherit;
          font: inherit;
          text-align: inherit;
          cursor: pointer;
        }
        app-data-table .table-sort:focus-visible {
          outline: 2px solid var(--accent);
          outline-offset: 3px;
          border-radius: var(--radius-sm);
        }
        .data-table th .sort-indicator {
          display: inline-block;
          margin-left: 4px;
          font-size: 10px;
        }
        .data-table td {
          font-size: var(--text-sm);
          padding: var(--space-md);
          border-bottom: 1px solid var(--border);
        }
        .data-table.striped tbody tr:nth-child(even) {
          background: var(--card-highlight);
        }
        .data-table tbody tr:hover {
          background: rgba(38, 95, 153, 0.045);
        }
        .data-table.dense th,
        .data-table.dense td {
          padding: var(--space-sm);
        }
        .data-table .skeleton {
          margin: 3px 0;
        }
        .data-table-empty {
          text-align: center;
          padding: var(--space-xl);
        }
      </style>
      <table
        class="data-table${this.striped ? " striped" : ""}${this.dense ? " dense" : ""}"
      >
        <thead>
          <tr>
            ${this.columns.map(
              (col) => html`
                <th
                  class=${col.sortable ? "sortable" : ""}
                  style=${(col.width || col.textAlign) ? `${col.width ? `width: ${col.width};` : ""}${col.textAlign ? `text-align: ${col.textAlign};` : ""}` : ""}
                  @click=${col.sortable ? () => this._handleSort(col.key) : undefined}
                  scope="col"
                  aria-sort=${col.sortable && this._sortKey === col.key
                    ? this._sortDir === "asc"
                      ? "ascending"
                      : "descending"
                    : nothing}
                >
                  ${col.sortable ? html`<button type="button" class="table-sort">
                    ${col.label}
                    ${this._sortKey === col.key
                    ? html`<span class="sort-indicator" aria-hidden="true"
                        >${this._sortDir === "asc" ? "▲" : "▼"}</span
                      >`
                    : ""}
                  </button>` : col.label}
                  ${col.help ? html`<button type="button" class="column-help" title=${col.help} aria-label=${`${col.label}说明`} @click=${(event: Event) => { event.stopPropagation(); this.dispatchEvent(new CustomEvent("app-table-column-help", { detail: { key: col.key }, bubbles: true, composed: true })); }}>ⓘ</button>` : ""}
                </th>
              `,
            )}
          </tr>
        </thead>
        <tbody>
          ${this.loading
            ? this._renderSkeletonRows()
            : this.rows.length === 0
              ? html`
                  <tr>
                    <td colspan="${this.columns.length}" class="data-table-empty">
                      <app-empty-state title="${this.emptyMessage}"></app-empty-state>
                    </td>
                  </tr>
                `
              : this.rows.map(
                  (row) => html`
                    <tr>
                      ${this.columns.map(
                        (col) => html`<td style=${col.textAlign ? `text-align: ${col.textAlign};` : ""}>${(row as Record<string, unknown>)[col.key] ?? ""}</td>`,
                      )}
                    </tr>
                  `,
                )}
        </tbody>
      </table>
    `;
  }
}
