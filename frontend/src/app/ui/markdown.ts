import DOMPurify from "dompurify";
import { createChatMarkdownParser } from "../src/markdown/parser.js";
import markdownItTaskLists from "markdown-it-task-lists";
import { truncateText } from "./format.ts";
import { normalizeLowercaseStringOrEmpty } from "./string-coerce.ts";

const sanitizeOptions = {
  ALLOWED_TAGS: [
    "a", "b", "blockquote", "br", "button", "code", "del", "details", "div", "em",
    "h1", "h2", "h3", "h4", "hr", "i", "img", "input", "li", "ol", "p", "pre",
    "s", "span", "strong", "summary", "table", "tbody", "td", "th", "thead", "tr", "ul",
  ],
  ALLOWED_ATTR: ["checked", "class", "disabled", "href", "src", "rel", "target", "title", "start", "alt", "data-code", "type", "aria-label"],
};

let hooksInstalled = false;
const MARKDOWN_CHAR_LIMIT = 140_000;
const MARKDOWN_PARSE_LIMIT = 40_000;
const MARKDOWN_CACHE_LIMIT = 200;
const MARKDOWN_CACHE_MAX_CHARS = 50_000;
const INLINE_DATA_IMAGE_RE = /^data:image\/[a-z0-9.+-]+;base64,/i;
const markdownCache = new Map<string, string>();
const TAIL_LINK_BLUR_CLASS = "chat-link-tail-blur";
const CJK_RE = /[\u2E80-\u2FFF\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF01-\uFF60]/;

function getCachedMarkdown(key: string): string | null {
  const cached = markdownCache.get(key);
  if (cached === undefined) return null;
  markdownCache.delete(key);
  markdownCache.set(key, cached);
  return cached;
}

function setCachedMarkdown(key: string, value: string) {
  markdownCache.set(key, value);
  if (markdownCache.size <= MARKDOWN_CACHE_LIMIT) return;
  const oldest = markdownCache.keys().next().value;
  if (oldest) markdownCache.delete(oldest);
}

function installHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  DOMPurify.addHook("afterSanitizeAttributes", node => {
    if (!(node instanceof HTMLAnchorElement)) return;
    const href = node.getAttribute("href");
    if (!href) return;
    try {
      const url = new URL(href, window.location.href);
      if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "mailto:") {
        node.removeAttribute("href");
        return;
      }
    } catch { /* relative or malformed URLs handled by DOMPurify */ }
    node.setAttribute("rel", "noreferrer noopener");
    node.setAttribute("target", "_blank");
    if (normalizeLowercaseStringOrEmpty(href).includes("tail")) node.classList.add(TAIL_LINK_BLUR_CLASS);
  });
}

export function sanitizeMarkdownHtml(rendered: string): string {
  installHooks();
  return DOMPurify.sanitize(rendered, sanitizeOptions);
}

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export const md = createChatMarkdownParser();
md.linkify.set({ fuzzyLink: false });

md.linkify.add("www", {
  validate(text, pos) {
    const tail = text.slice(pos);
    const match = tail.match(/^\.(?:[a-zA-Z0-9-]+\.?)+[^\s<\u2E80-\u2FFF\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF01-\uFF60]*/);
    if (!match) return 0;
    let len = match[0].length;
    const balancePairs: Record<string, string> = { ")": "(", "]": "[", "}": "{", '"': '"', "'": "'" };
    const balance: Record<string, number> = {};
    for (const [close, open] of Object.entries(balancePairs)) {
      balance[close] = 0;
      for (let i = 0; i < len; i++) {
        if (open === close) { if (tail[i] === open) balance[close] = balance[close] === 0 ? 1 : 0; }
        else if (tail[i] === open) balance[close]++;
        else if (tail[i] === close) balance[close]--;
      }
    }
    while (len > 0) {
      const ch = tail[len - 1];
      if (/[?!.,:*_~]/.test(ch)) { len--; continue; }
      if (ch === ";") {
        let j = len - 2;
        while (j >= 0 && /[a-zA-Z0-9]/.test(tail[j])) j--;
        if (j >= 0 && tail[j] === "&" && j < len - 2) { len = j; continue; }
        break;
      }
      const open = balancePairs[ch];
      if (open !== undefined) {
        if (open === ch && balance[ch] !== 0) { balance[ch] = 0; len--; continue; }
        if (open !== ch && balance[ch] < 0) { balance[ch]++; len--; continue; }
      }
      break;
    }
    return len;
  },
  normalize(match) { match.url = "http://" + match.url; },
});

md.validateLink = () => true;

md.core.ruler.after("linkify", "linkify-cjk-trim", state => {
  for (const blockToken of state.tokens) {
    if (blockToken.type !== "inline" || !blockToken.children) continue;
    const children = blockToken.children;
    for (let i = children.length - 1; i >= 0; i--) {
      const token = children[i], textToken = children[i + 1];
      if (token.type !== "link_open" || token.markup !== "linkify" || !textToken || textToken.type !== "text") continue;
      const displayText = textToken.content;
      let cjkIdx = displayText.length;
      while (cjkIdx > 0 && CJK_RE.test(displayText[cjkIdx - 1])) cjkIdx--;
      if (cjkIdx <= 0 || cjkIdx === displayText.length) continue;
      const trimmedDisplay = displayText.slice(0, cjkIdx), cjkTail = displayText.slice(cjkIdx);
      const href = token.attrGet("href") ?? "", prefixLen = href.indexOf(displayText);
      token.attrSet("href", (prefixLen > 0 ? href.slice(0, prefixLen) : "") + trimmedDisplay);
      textToken.content = trimmedDisplay;
      for (let j = i + 1; j < children.length; j++) {
        if (children[j].type === "link_close") {
          const tailToken = new state.Token("text", "", 0);
          tailToken.content = cjkTail;
          children.splice(j + 1, 0, tailToken);
          break;
        }
      }
    }
  }
});

md.use(markdownItTaskLists, { enabled: false, label: false });

md.core.ruler.after("github-task-lists", "task-list-allowlist", state => {
  const tokens = state.tokens;
  for (let i = 2; i < tokens.length; i++) {
    if (tokens[i].type !== "inline" || !tokens[i].children || tokens[i - 1].type !== "paragraph_open" || tokens[i - 2].type !== "list_item_open") continue;
    if (!(tokens[i - 2].attrGet("class") ?? "").includes("task-list-item")) continue;
    for (const child of tokens[i].children!) {
      if (child.type === "html_inline" && /^<input\s/i.test(child.content)) { child.meta = { taskListPlugin: true }; break; }
    }
  }
});

md.renderer.rules.html_block = (tokens, idx) => escapeHtml(tokens[idx].content) + "\n";
md.renderer.rules.html_inline = (tokens, idx) => tokens[idx].meta?.taskListPlugin === true ? tokens[idx].content : escapeHtml(tokens[idx].content);
md.renderer.rules.image = (tokens, idx) => {
  const token = tokens[idx], src = token.attrGet("src")?.trim() ?? "", alt = token.content?.trim() || "image";
  return INLINE_DATA_IMAGE_RE.test(src)
    ? `<img class="markdown-inline-image" src="${escapeHtml(src)}" alt="${escapeHtml(alt)}">`
    : escapeHtml(alt);
};

function renderCodeBlock(text: string, lang: string): string {
  const safeText = escapeHtml(text);
  const langClass = lang ? ` class="language-${escapeHtml(lang)}"` : "";
  const langLabel = lang ? `<span class="code-block-lang">${escapeHtml(lang)}</span>` : "";
  const copyBtn = `<button type="button" class="code-block-copy" data-code="${safeText}" aria-label="Copy code"><span class="code-block-copy__idle">Copy</span><span class="code-block-copy__done">Copied!</span></button>`;
  const wrapper = `<div class="code-block-wrapper"><div class="code-block-header">${langLabel}${copyBtn}</div><pre><code${langClass}>${safeText}</code></pre></div>`;
  const trimmed = text.trim();
  const isJson = lang === "json" || (!lang && ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))));
  if (!isJson) return wrapper;
  const lineCount = text.split("\n").length;
  return `<details class="json-collapse"><summary>${lineCount > 1 ? `JSON &middot; ${lineCount} lines` : "JSON"}</summary>${wrapper}</details>`;
}

md.renderer.rules.fence = (tokens, idx) => renderCodeBlock(tokens[idx].content, tokens[idx].info.trim().split(/\s+/)[0] || "");
md.renderer.rules.code_block = (tokens, idx) => renderCodeBlock(tokens[idx].content, "");

export function toSanitizedMarkdownHtml(markdown: string): string {
  const input = markdown.trim();
  if (!input) return "";
  installHooks();
  if (input.length <= MARKDOWN_CACHE_MAX_CHARS) {
    const cached = getCachedMarkdown(input);
    if (cached !== null) return cached;
  }
  const truncated = truncateText(input, MARKDOWN_CHAR_LIMIT);
  const fullText = `${truncated.text}${truncated.truncated ? `\n\n… truncated (${truncated.total} chars, showing first ${truncated.text.length}).` : ""}`;
  let rendered: string;
  if (truncated.text.length > MARKDOWN_PARSE_LIMIT) {
    rendered = `<div class="markdown-plain-text-fallback">${escapeHtml(fullText.replace(/\r\n?/g, "\n"))}</div>`;
  } else {
    try { rendered = md.render(fullText); }
    catch (err) {
      console.warn("[markdown] md.render failed, falling back to plain text:", err);
      rendered = `<pre class="code-block">${escapeHtml(fullText)}</pre>`;
    }
  }
  const sanitized = DOMPurify.sanitize(rendered, sanitizeOptions);
  if (input.length <= MARKDOWN_CACHE_MAX_CHARS) setCachedMarkdown(input, sanitized);
  return sanitized;
}

/** Sanitize trusted-format documents without applying the Markdown HTML escape policy. */
export function toSanitizedDocumentHtml(documentHtml: string): string {
  if (!documentHtml.trim()) return "";
  installHooks();
  const doc = new DOMParser().parseFromString(documentHtml, "text/html");
  const container = doc.createElement("div");
  container.innerHTML = DOMPurify.sanitize(doc.body.innerHTML, sanitizeOptions);
  container.querySelectorAll("img").forEach(image => { if (!image.getAttribute("src")?.startsWith("/docs/")) image.remove(); });
  return container.innerHTML;
}
