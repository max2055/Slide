import { LitElement, html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.js";
import "./app-card.js";
import "./app-empty-state.js";
import "./app-notice.js";
import { eventDetailUrl } from "../controllers/event-investigation-api.js";
import { hertzBeatEventUrl, hertzBeatSyncNotice, initialEventCursor, readEventFeed } from "../controllers/monitoring-events-api.js";
import { resourceDetailUrl } from "./resource-investigation-links.js";
import { readResourceContext } from "./resource-scope-context.js";
const MAX_EVENT_WINDOW_MS = 31 * 86400000;
const pageSize = 50;
type EventContext = NonNullable<ReturnType<typeof readResourceContext>>;
@customElement("resource-event-context")
export class ResourceEventContext extends LitElement {
  @state() private value: (EventContext & { feed: Awaited<ReturnType<typeof readEventFeed>> }) | null = null;
  @state() private error = "";
  @state() private busy = false;
  @state() private cursors = [initialEventCursor];
  @state() private returnTo = "";
  @state() private windowExceeded: { from: string; to: string } | null = null;
  private generation = 0;
  private search = '';
  private pending?: AbortController;
  private routeChanged = () => {
    if (this.search === location.search) return;
    this.cursors = [initialEventCursor];
    void this.load();
  };
  private erase = () => {
    this.generation++;
    this.pending?.abort();
    this.value = null;
    this.cursors = [initialEventCursor];
    this.busy = false;
    this.returnTo = "";
    this.windowExceeded = null;
    this.error = "权限已变更，请返回资源重新打开。";
  };
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener("slide-permissions-loaded", this.erase);
    window.addEventListener("slide-session-expired", this.erase);
    window.addEventListener("popstate", this.routeChanged);
    window.addEventListener("slide-url-sync", this.routeChanged);
    this.cursors = [initialEventCursor];
    void this.load();
  }
  disconnectedCallback() {
    this.erase();
    window.removeEventListener("slide-permissions-loaded", this.erase);
    window.removeEventListener("slide-session-expired", this.erase);
    window.removeEventListener("popstate", this.routeChanged);
    window.removeEventListener("slide-url-sync", this.routeChanged);
    super.disconnectedCallback();
  }
  private shrinkWindowTo31Days() {
    if (!this.windowExceeded) return;
    const toMs = Date.parse(this.windowExceeded.to);
    if (!Number.isFinite(toMs)) return;
    const nextFrom = new Date(toMs - MAX_EVENT_WINDOW_MS).toISOString();
    const url = new URL(location.href);
    url.searchParams.set("from", nextFrom);
    url.searchParams.set("to", new Date(toMs).toISOString());
    history.replaceState(history.state, "", url);
    this.cursors = [initialEventCursor];
    void this.load();
  }
  private async load() {
    this.search = location.search;
    const g = ++this.generation;
    this.pending?.abort();
    const pending = new AbortController();
    this.pending = pending;
    this.value = null;
    this.error = "";
    this.windowExceeded = null;
    this.busy = true;
    try {
      const c = readResourceContext();
      this.returnTo = c ? c.returnTo || resourceDetailUrl(c.resource.type, c.resource.id) : "";
      if (!c) throw Error("资源或观察窗口无效，请返回来源。");
      if (Date.parse(c.to) - Date.parse(c.from) > MAX_EVENT_WINDOW_MS) {
        this.windowExceeded = { from: c.from, to: c.to };
        throw Error("窗口内事件查询上限为 31 天，当前观察窗口已超出限制。");
      }
      const signal = AbortSignal.any([pending.signal, AbortSignal.timeout(15000)]);
      const feed = await readEventFeed({ kind: 'alert', window: c }, pageSize, this.cursors.at(-1)!, signal);
      if (g !== this.generation) return;
      if (feed.accessDenied) throw Error("无权读取此资源事件");
      if (feed.hertzbeat?.enabled === false) throw Error("监控告警暂不可用。");
      this.value = { ...c, feed };
    } catch (e) {
      if (g === this.generation) this.error = e instanceof Error ? e.message : "事件读取失败";
    } finally {
      if (g === this.generation) this.busy = false;
    }
  }
  render() {
    const v = this.value;
    const origin = location.pathname + location.search;
    return html`<style>
        ${sharedBtnStyles}:host {
          display: block;
          min-width: 0;
        }
        p {
          overflow-wrap: anywhere;
        }
        details {
          margin-block: var(--space-md);
        }</style
      ><app-card
        ><h2 slot="header">资源事件</h2>
        ${this.busy ? html`<p role="status">正在读取事件…</p>` : nothing}${
          this.error
            ? html`<p role="alert">${this.error}</p>
                <div style="display:flex;flex-wrap:wrap;gap:var(--space-sm);margin-bottom:var(--space-md);">
                  ${this.windowExceeded
                    ? html`<button class="btn-primary" type="button" @click=${() => this.shrinkWindowTo31Days()}>缩短为窗口末尾 31 天继续</button>`
                    : html`<button class="btn btn-refresh" type="button" @click=${this.load}>重试</button>`}
                  ${this.returnTo ? html`<a class="btn" href=${this.returnTo}>返回资源详情</a>` : nothing}
                </div>`
            : nothing
        }
        ${
          v
            ? html`<p>时间范围 ${new Date(v.from).toLocaleString()} – ${new Date(v.to).toLocaleString()}</p>
                ${v.feed.errors.map(error => html`<app-notice role="alert" severity="warning">${error}</app-notice>`)}
                ${v.feed.errors.length ? html`<button class="btn btn-refresh" @click=${this.load}>重试</button>` : nothing}
                ${hertzBeatSyncNotice(v.feed.hertzbeat)
                  ? html`<app-notice severity="warning">${hertzBeatSyncNotice(v.feed.hertzbeat)}</app-notice>` : nothing}
                ${v.feed.rows.length
                  ? html`${v.feed.total !== undefined ? html`<p>共 ${v.feed.total} 项</p>` : nothing}
                  ${v.feed.rows.map(
                    e =>
                      html`<details>
                        <summary data-event-key=${e.key}>${e.title} · ${e.status}</summary>
                        <p>
                          开始于 ${new Date(e.startedAt).toLocaleString()}${e.endedAt ? ` · 恢复于 ${new Date(e.endedAt).toLocaleString()}` : nothing}
                          ${e.description ? html` · ${e.description}` : nothing}
                        </p>
                        <p>
                          <a class="btn" href=${e.hertzbeat ? hertzBeatEventUrl(e.hertzbeat, undefined, origin) : eventDetailUrl(e.id, origin)}>查看事件详情 ↗</a>
                        </p>
                      </details>`,
                  )}`
              : !v.feed.errors.length && v.feed.hertzbeat?.upstreamStatus === 'fresh' ? html`<app-empty-state
                  title="该时段暂无事件记录"
                ></app-empty-state>` : nothing}
                ${this.cursors.length > 1 || v.feed.more ? html`<p>
                  <button
                    class="btn"
                    ?disabled=${this.busy || this.cursors.length === 1}
                    @click=${() => {
                      this.cursors = this.cursors.slice(0, -1);
                      void this.load();
                    }}
                  >
                    上一页</button
                  ><span>第 ${this.cursors.length} 页</span
                  ><button
                    class="btn"
                    ?disabled=${this.busy || !v.feed.more}
                    @click=${() => {
                      if (!v.feed.more) return;
                      this.cursors = [...this.cursors, v.feed.more];
                      void this.load();
                    }}
                  >
                    下一页
                  </button>
                </p>` : nothing}
                <a class="btn" href=${this.returnTo}>返回资源详情</a>`
            : nothing
        }</app-card
      >`;
  }
}
