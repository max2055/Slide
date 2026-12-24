import { LitElement, html, css, nothing } from "lit";
import { customElement, state, query } from "lit/decorators.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { authFetch } from "../../../api/index.js";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.js";
import "../components/app-dialog.js";
import { toSanitizedDocumentHtml } from "../markdown.ts";

interface DocEntry { file: string; title: string; }

const slugifyHeading = (text: string) =>
  text.trim().replace(/[#？?！!。，,、：:（）()【】\[\]]/g, "").replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");

@customElement("docs-viewer-page")
export class DocsViewerPage extends LitElement {
  static styles = [sharedBtnStyles, css`
    :host { display: block; height: 100%; min-width: 0; overflow: hidden; container-type: inline-size; color: var(--text); }
    *, *::before, *::after { box-sizing: border-box; }
    .docs-layout { display: flex; height: 100%; min-height: 0; }
    .docs-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
    .docs-toolbar { display: flex; align-items: center; gap: var(--space-md); padding: var(--space-md) var(--space-xl); border-bottom: 1px solid var(--border); }
    .docs-current { min-width: 0; overflow-wrap: anywhere; font-size: 12px; color: var(--muted); }
    .docs-open { display: none; flex-shrink: 0; }
    .docs-directory { display: grid; gap: var(--space-xs); }
    .docs-directory__status { padding: var(--space-xs) var(--space-lg); }
    .docs-directory__status p { margin: 0 0 var(--space-sm); }
    button:focus-visible, [tabindex]:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .docs-sidebar { width: 240px; flex-shrink: 0; border-right: 1px solid var(--border); overflow-y: auto; padding: 8px 0; background: var(--bg-accent); }
    .docs-sidebar__title { padding: 12px 16px 8px; font-size: 13px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: 0.5px; }
    .docs-sidebar__item { display: block; width: 100%; padding: 8px 16px; font-size: 13px; border: none; background: none; text-align: left; cursor: pointer; color: var(--text); border-radius: var(--radius-sm); overflow-wrap: anywhere; }
    .docs-sidebar__item:hover { background: var(--bg-hover); }
    .docs-sidebar__item--active { background: var(--accent-subtle); color: var(--accent-text); font-weight: 500; }
    .docs-content { flex: 1; min-height: 0; min-width: 0; overflow-y: auto; padding: var(--space-xl) 32px; overflow-wrap: anywhere; font-size: 14px; line-height: 1.9; }
    .docs-article { max-width: 820px; min-width: 0; }
    .docs-content .docs-table-scroll, .docs-content .docs-image-scroll { max-width: 100%; overflow-x: auto; margin: var(--space-lg) 0; }
    .docs-content .docs-image-scroll img { min-width: 720px; }
    .docs-content .docs-table-scroll table { margin: 0; overflow-wrap: normal; }
    .docs-content pre, .docs-content .doc-diagram { max-width: 100%; overflow-wrap: normal; }
    .docs-content svg { max-width: 100%; height: auto; }
    @media (prefers-reduced-motion: no-preference) { .docs-content { scroll-behavior: smooth; } }
    .docs-content h1 { font-size: 24px; margin-top: 0; border-bottom: 1px solid var(--border); padding-bottom: 12px; }
    .docs-content h2 { font-size: 20px; margin-top: 32px; border-bottom: 1px solid var(--border); padding-bottom: 8px; }
    .docs-content h3 { font-size: 16px; margin-top: 24px; }
    .docs-content table { border-collapse: collapse; width: 100%; margin: 16px 0; }
    .docs-content table th, .docs-content table td { border: 1px solid var(--border); padding: 8px 12px; text-align: left; }
    .docs-content table th { background: var(--bg-accent); }
    .docs-content pre { background: var(--bg-accent); padding: 16px; border-radius: var(--radius-sm); overflow-x: auto; }
    .docs-content code { font-family: var(--font-mono); font-size: 13px; }
    .docs-content p code { background: var(--bg-accent); padding: 2px 6px; border-radius: var(--radius-sm); }
    .docs-content img { max-width: 100%; }
    .docs-content .doc-attachment { margin: 20px 0 28px; padding: 12px; border: 1px solid var(--border); background: var(--bg-accent); border-radius: var(--radius-sm); }
    .docs-content .doc-attachment img { display: block; width: 100%; max-width: 1180px; margin: 0 auto; border: 1px solid var(--border); background: var(--bg); }
    .docs-content .doc-attachment__caption { margin: 10px 4px 0; color: var(--muted); font-size: 13px; }
    .docs-content blockquote { border-left: 3px solid var(--border); margin: 16px 0; padding: 4px 16px; color: var(--muted); }
    .docs-content a { color: var(--accent-text); text-decoration: none; }
    .docs-content a:hover { text-decoration: underline; }
    .docs-content .doc-toc { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(180px, 100%), 1fr)); gap: 10px; margin: 16px 0 24px; padding: 0; list-style: none; }
    .docs-content .doc-toc li { border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-accent); padding: 10px 12px; }
    .docs-content .doc-diagram { border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--bg-accent); padding: 16px; margin: 16px 0 24px; overflow-x: auto; }
    .docs-content .doc-flow { display: flex; align-items: stretch; gap: 10px; min-width: 720px; }
    .docs-content .doc-lane { flex: 1; min-width: 130px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg); padding: 12px; text-align: center; }
    .docs-content .doc-arrow { display: flex; align-items: center; color: var(--muted); font-weight: 700; }
    .docs-content .doc-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(180px, 100%), 1fr)); gap: 10px; margin: 12px 0; }
    .docs-content .doc-node { border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg); padding: 12px; }
    .docs-content .doc-lane strong, .docs-content .doc-node strong { display: block; color: var(--text-strong); margin-bottom: 6px; }
    .docs-content .doc-lane span, .docs-content .doc-node span { display: block; color: var(--muted); font-size: 12px; line-height: 1.5; }
    .docs-loading { display: flex; align-items: center; justify-content: center; height: 200px; color: var(--muted); }
    .docs-empty { display: flex; gap: var(--space-md); flex-wrap: wrap; align-items: center; justify-content: center; height: 100%; color: var(--muted); font-size: 14px; }
    @container (max-width: 850px) { .docs-sidebar { display: none; } .docs-open { display: inline-flex; } .docs-content { padding: var(--space-xl); } }
    @container (max-width: 600px) { .docs-toolbar { padding: var(--space-md) var(--space-lg); } .docs-content { padding: var(--space-lg); } }
  `];

  @state() private docs: DocEntry[] = [];
  @state() private activeDoc: string | null = null;
  @state() private content = "";
  @state() private loading = false;
  @state() private listing = false;
  @state() private directoryOpen = false;
  @state() private directoryError: string | null = null;
  @state() private articleError: string | null = null;
  @query(".docs-content") private contentEl!: HTMLElement;

  private pendingHash: string | null = null;
  private directoryVersion = 0;
  private requestVersion = 0;
  private positions = new Map<string, number>();
  private readonly layoutObserver = new ResizeObserver(entries => {
    if (entries.some(e => e.contentRect.width > 850)) this.directoryOpen = false;
  });
  private readonly onHistory = () => {
    const url = new URL(window.location.href), tab = url.searchParams.get("tab");
    if (tab !== "docs" && (tab || !url.pathname.endsWith("/docs"))) return;
    const file = url.searchParams.get("doc");
    setTimeout(() => {
      if (!this.isConnected) return;
      const selected = this.docs.find(d => d.file === file)?.file ?? this.docs[0]?.file;
      if (selected) void this.selectDoc(selected, null, false);
    });
  };

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener("popstate", this.onHistory, true);
    this.layoutObserver.observe(this);
    void this.loadDocList();
  }

  disconnectedCallback() {
    this.rememberPosition();
    this.layoutObserver.disconnect();
    this.directoryVersion++; this.listing = false;
    this.requestVersion++; this.loading = false;
    window.removeEventListener("popstate", this.onHistory, true);
    super.disconnectedCallback();
  }

  private rememberPosition() {
    if (this.activeDoc && !this.loading && this.content && this.contentEl) this.positions.set(this.activeDoc, this.contentEl.scrollTop);
  }

  private async loadDocList(trigger?: HTMLButtonElement) {
    if (this.listing) return;
    const version = ++this.directoryVersion;
    this.listing = true;
    try {
      const res = await authFetch("/api/docs/list");
      if (!res.ok) throw new Error(res.status === 403 ? "无权读取文档目录" : "无法加载文档列表");
      const data = await res.json();
      if (version !== this.directoryVersion) return;
      if (!Array.isArray(data.docs)) throw new Error("无法加载文档列表");
      const restoreFocus = !!trigger && this.shadowRoot?.activeElement === trigger;
      this.directoryError = null; this.docs = data.docs;
      let selected = new URL(window.location.href).searchParams.get("doc");
      try { selected ??= sessionStorage.getItem("slide.docs.selected.v1"); } catch { /* optional */ }
      const file = this.docs.find(d => d.file === selected)?.file ?? this.docs[0]?.file;
      if (file) void this.selectDoc(file, null, false); else this.directoryOpen = false;
      if (restoreFocus) {
        void this.updateComplete.then(() => {
          if (version !== this.directoryVersion || this.shadowRoot?.activeElement) return;
          this.renderRoot.querySelector<HTMLElement>(file ? ".docs-sidebar [aria-current]" : ".docs-sidebar nav")?.focus();
        });
      }
    } catch (error) {
      if (version === this.directoryVersion) this.directoryError = error instanceof Error && error.message === "无权读取文档目录" ? error.message : "无法加载文档列表";
    } finally { if (version === this.directoryVersion) this.listing = false; }
  }

  private async selectDoc(file: string, hash: string | null = null, navigate = true) {
    this.directoryOpen = false;
    const url = new URL(window.location.href), previous = url.searchParams.get("doc");
    url.searchParams.set("doc", file);
    if (previous !== file) window.history[navigate ? "pushState" : "replaceState"](window.history.state, "", url);
    try { sessionStorage.setItem("slide.docs.selected.v1", file); } catch { /* optional */ }
    if (file === this.activeDoc && !this.loading && !this.articleError && this.content) { if (hash) this.scrollToHash(hash); return; }
    this.rememberPosition();
    this.activeDoc = file; this.content = ""; this.pendingHash = hash;
    const version = ++this.requestVersion;
    this.loading = true; this.articleError = null;
    try {
      const res = await authFetch(`/api/docs/files/${encodeURIComponent(file)}`);
      if (!res.ok) throw new Error(res.status === 403 ? "无权读取文档" : `HTTP ${res.status}`);
      const data = await res.json();
      if (version !== this.requestVersion) return;
      if (typeof data.content !== "string") throw new Error("无法加载文档内容");
      this.content = data.content;
    } catch (error) {
      if (version !== this.requestVersion) return;
      this.articleError = error instanceof Error && error.message === "无权读取文档" ? error.message : "无法加载文档内容";
      this.content = "";
    } finally { if (version === this.requestVersion) this.loading = false; }
  }

  protected updated(changed: Map<PropertyKey, unknown>) {
    if ((changed.has("content") || changed.has("loading")) && this.content && !this.loading && !this.articleError) {
      this.contentEl?.querySelectorAll("h1, h2, h3, h4, h5, h6").forEach(h => { if (!h.id) h.id = slugifyHeading(h.textContent || ""); });
      this.prepareScrollRegions();
      if (this.contentEl) this.contentEl.scrollTop = this.positions.get(this.activeDoc ?? "") ?? 0;
      this.scrollToHash(this.pendingHash);
      this.pendingHash = null;
    }
  }

  private prepareScrollRegions() {
    const wrap = (selector: string, className: string) => {
      this.contentEl?.querySelectorAll(selector).forEach(node => {
        if (node.parentElement?.classList.contains(className)) return;
        const region = document.createElement("div");
        region.className = className;
        node.before(region); region.append(node);
      });
    };
    wrap("table", "docs-table-scroll");
    wrap(".doc-attachment img", "docs-image-scroll");
    this.contentEl?.querySelectorAll<HTMLElement>(".docs-table-scroll, .docs-image-scroll, pre, .doc-diagram").forEach((region, index) => {
      region.tabIndex = 0;
      region.setAttribute("role", "region");
      const kind = region.tagName === "PRE" ? "代码" : region.classList.contains("doc-diagram") || region.classList.contains("docs-image-scroll") ? "图形" : "表格";
      region.setAttribute("aria-label", `${kind} ${index + 1}，可横向滚动`);
    });
  }

  private scrollToHash(hash: string | null = null) {
    const rawHash = hash ?? window.location.hash.slice(1);
    if (!rawHash || !this.contentEl) return;
    try { this.scrollToTarget(decodeURIComponent(rawHash)); } catch { /* ignore malformed hash */ }
  }

  private scrollToTarget(targetId: string) {
    const target = this.contentEl.querySelector(`#${CSS.escape(targetId)}`);
    if (target) requestAnimationFrame(() => target.scrollIntoView({ behavior: "smooth", block: "start" }));
  }

  private handleContentClick(e: MouseEvent) {
    const href = (e.target as HTMLElement).closest("a")?.getAttribute("href");
    if (!href) return;
    if (href.startsWith("#")) { e.preventDefault(); this.scrollToTarget(decodeURIComponent(href.slice(1))); return; }
    let url: URL;
    try { url = new URL(href, window.location.href); } catch { return; }
    const file = decodeURIComponent(url.pathname.split("/").pop() || "");
    if (!file.endsWith(".html") || !this.docs.some(d => d.file === file)) return;
    e.preventDefault();
    void this.selectDoc(file, url.hash ? url.hash.slice(1) : null);
  }

  private renderDirectory() {
    return html`<nav class="docs-directory" aria-label="文档目录" tabindex="-1" aria-busy=${this.listing}>
      ${this.docs.map(doc => html`<button type="button" class="docs-sidebar__item ${this.activeDoc === doc.file ? "docs-sidebar__item--active" : ""}" aria-current=${this.activeDoc === doc.file ? "page" : nothing} @click=${() => this.selectDoc(doc.file)}>${doc.title}</button>`)}
      ${this.directoryError ? html`<div class="docs-directory__status"><p role=${this.listing ? "status" : "alert"}>${this.listing ? "正在重试目录…" : this.directoryError}</p><button type="button" class="btn" aria-disabled=${this.listing} @click=${(e: Event) => this.loadDocList(e.currentTarget as HTMLButtonElement)}>重试</button></div>`
        : this.listing ? html`<p class="docs-directory__status" role="status">加载目录中…</p>`
        : !this.docs.length ? html`<p class="docs-directory__status">暂无可用文档</p>` : nothing}
    </nav>`;
  }

  render() {
    const title = this.docs.find(d => d.file === this.activeDoc)?.title ?? "文档阅读";
    return html`<div class="docs-layout">
      <aside class="docs-sidebar" aria-label="文档浏览"><div class="docs-sidebar__title">文档目录</div>${this.renderDirectory()}</aside>
      <div class="docs-main">
        <div class="docs-toolbar">
          <button type="button" class="btn docs-open" aria-haspopup="dialog" aria-expanded=${this.directoryOpen} @click=${() => { this.directoryOpen = true; }}>打开文档目录</button>
          <span class="docs-current">${title}</span>
        </div>
        <div class="docs-content" aria-label="文档正文" aria-busy=${this.loading} tabindex="-1" @click=${this.handleContentClick}>
          ${this.articleError ? html`<div class="docs-empty"><span role="alert">${this.articleError}</span><button class="btn" type="button" @click=${() => {
            if (!this.activeDoc) return;
            const restoreFocus = this.shadowRoot?.activeElement?.closest(".docs-empty");
            void this.selectDoc(this.activeDoc, this.pendingHash, false);
            if (restoreFocus) this.contentEl.focus({ preventScroll: true });
          }}>重试</button></div>`
            : this.loading ? html`<div class="docs-loading" role="status">正文加载中…</div>`
            : this.content ? html`<article class="docs-article">${unsafeHTML(toSanitizedDocumentHtml(this.content))}</article>`
            : html`<div class="docs-empty">${this.directoryError ? "请在文档目录重试。" : this.listing ? nothing : this.docs.length ? "当前文档暂无内容" : "暂无可用文档"}</div>`}
        </div>
      </div>
    </div>
    <app-dialog .open=${this.directoryOpen} size="sm" title="文档目录" @app-dialog-close=${() => { this.directoryOpen = false; }}>${this.renderDirectory()}</app-dialog>`;
  }
}
