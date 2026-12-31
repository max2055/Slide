import { html, nothing, type TemplateResult } from "lit";
import { streamingMarkdown } from "./streaming-markdown.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import type { AssistantIdentity } from "../assistant-identity.ts";
import type { EmbedSandboxMode } from "../embed-sandbox.ts";
import { icons } from "../../../icons.js";
import { openExternalUrlSafe } from "../open-external-url.ts";
import type { SidebarContent } from "../sidebar-content.ts";
import { detectTextDirection } from "../text-direction.ts";
import { prepareAssistantMarkdown } from "../../src/shared/text/reasoning-tags.ts";
import type { MessageContentItem, MessageGroup, NormalizedMessage, ToolCard } from "../types/chat-types.ts";
import { agentLogoUrl } from "../views/agents-utils.ts";
import { renderCopyAsMarkdownButton, renderCopyButton } from "./copy-as-markdown.ts";
import { extractThinkingCached } from "./message-extract.ts";
import { isToolResultMessage, joinMessageText, normalizeMessage, normalizeRoleForGrouping } from "./message-normalizer.ts";
import {
  extractToolCards,
  toolLifecycleLabel,
  renderCredentialRefShortcut,
  renderExpandedToolCardContent,
  renderRawOutputToggle,
  renderToolApprovalPanel,
  renderToolCard,
  renderToolPreview,
  resolveApprovalSummaryLabel,
  type ToolCardApprovalContext,
} from "./tool-cards.ts";
import { firstReasoningLine, inferReasoningVerb, latestCompletedReasoningLine, resolveChatToolIcon } from "./turn-process.ts";
import { renderResourceLinks, type VerifiedResource } from "./resource-links.ts";

type AssistantAttachmentAvailability =
  | { status: "checking" }
  | { status: "available" }
  | { status: "unavailable"; reason: string; checkedAt: number };

const assistantAttachmentAvailabilityCache = new Map<string, AssistantAttachmentAvailability>();
const ASSISTANT_ATTACHMENT_UNAVAILABLE_RETRY_MS = 5_000;
const SKIP_DELETE_CONFIRM_KEY = "slide:skipDeleteConfirm";
const MAX_JSON_AUTOPARSE_CHARS = 20_000;

type ImageBlock = { url: string; alt?: string };

const AVATAR_SVG: Record<"user" | "assistant" | "tool" | "other", TemplateResult> = {
  user: html`<svg viewBox="0 0 24 24" fill="currentColor" width="18" height="18"><circle cx="12" cy="8" r="4" /><path d="M20 21a8 8 0 1 0-16 0" /></svg>`,
  assistant: html`<svg viewBox="0 0 24 24" fill="currentColor" width="18" height="18"><path d="M12 2l2.4 7.2H22l-6 4.8 2.4 7.2L12 16l-6.4 5.2L8 14 2 9.2h7.6z" /></svg>`,
  tool: html`<svg viewBox="0 0 24 24" fill="currentColor" width="18" height="18"><path d="M12 15.5A3.5 3.5 0 0 1 8.5 12 3.5 3.5 0 0 1 12 8.5a3.5 3.5 0 0 1 3.5 3.5 3.5 3.5 0 0 1-3.5 3.5m7.43-2.53a7.76 7.76 0 0 0 .07-1 7.76 7.76 0 0 0-.07-.97l2.11-1.63a.5.5 0 0 0 .12-.64l-2-3.46a.5.5 0 0 0-.61-.22l-2.49 1a7.15 7.15 0 0 0-1.69-.98l-.38-2.65A.49.49 0 0 0 14 2h-4a.49.49 0 0 0-.49.42l-.38 2.65a7.15 7.15 0 0 0-1.69.98l-2.49-1a.5.5 0 0 0-.61.22l-2 3.46a.49.49 0 0 0 .12.64L4.57 11a7.9 7.9 0 0 0 0 1.94l-2.11 1.69a.49.49 0 0 0-.12.64l2 3.46a.5.5 0 0 0 .61.22l2.49-1c.52.4 1.08.72 1.69.98l.38 2.65c.05.24.26.42.49.42h4c.23 0 .44-.18.49-.42l.38-2.65a7.15 7.15 0 0 0 1.69-.98l2.49 1a.5.5 0 0 0 .61-.22l2-3.46a.49.49 0 0 0-.12-.64z" /></svg>`,
  other: html`<svg viewBox="0 0 24 24" fill="currentColor" width="18" height="18"><circle cx="12" cy="12" r="10" /><text x="12" y="16.5" text-anchor="middle" font-size="14" font-weight="600" fill="var(--bg, #fff)">?</text></svg>`,
};

function extractImages(message: unknown): ImageBlock[] {
  const content = (message as Record<string, unknown>).content;
  if (!Array.isArray(content)) return [];
  const images: ImageBlock[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "image") {
      const source = b.source as Record<string, unknown> | undefined;
      if (source?.type === "base64" && typeof source.data === "string") {
        const mediaType = (source.media_type as string) || "image/png";
        images.push({ url: source.data.startsWith("data:") ? source.data : `data:${mediaType};base64,${source.data}` });
      } else if (typeof b.url === "string") {
        images.push({ url: b.url });
      }
    } else if (b.type === "image_url") {
      const url = (b.image_url as Record<string, unknown> | undefined)?.url;
      if (typeof url === "string") images.push({ url });
    }
  }
  return images;
}

export function renderReadingIndicatorGroup(assistant?: AssistantIdentity, basePath?: string) {
  return html`
    <div class="chat-group assistant">
      ${renderAvatar("assistant", assistant, basePath)}
      <div class="chat-group-messages">
        <div class="chat-bubble chat-reading-indicator" aria-hidden="true">
          <span class="chat-reading-indicator__dots"><span></span><span></span><span></span></span>
        </div>
      </div>
    </div>
  `;
}

function renderThinkingDisclosure(text: string, complete: boolean) {
  const summary = complete ? firstReasoningLine(text) : latestCompletedReasoningLine(text);
  const running = !complete;
  const label = running ? inferReasoningVerb(text) : "思考过程";
  return html`
    <details class="chat-thinking-disclosure" data-state=${running ? "running" : "ok"}>
      <summary>
        <span class="dsh-row-leading" aria-hidden="true">
          <span class="dsh-row-leading__icon">${icons["dsh-think"]}</span>
          <span class="dsh-row-leading__chevron">${icons["dsh-chevron"]}</span>
        </span>
        <span class="chat-thinking-disclosure__label">
          ${running && !summary
            ? html`<span class="dsh-shimmer is-active" data-text=${label}><span class="dsh-shimmer__base">${label}</span></span>`
            : label}
        </span>
        ${summary
          ? html`
              <span class="dsh-row-dot" aria-hidden="true">·</span>
              <span class="chat-thinking-disclosure__summary" ?data-streaming=${running}>
                <span class="dsh-shimmer ${running ? "is-active" : ""}" data-text=${summary}>
                  <span class="dsh-shimmer__base">${summary}</span>
                </span>
              </span>
            `
          : nothing}
      </summary>
      <div class="chat-thinking-disclosure__body">${text}</div>
    </details>
  `;
}

export function renderMessageGroup(
  group: MessageGroup,
  opts: {
    onOpenSidebar?: (content: SidebarContent) => void;
    showReasoning: boolean;
    showToolCalls?: boolean;
    autoExpandToolCalls?: boolean;
    isToolMessageExpanded?: (messageId: string) => boolean;
    onToggleToolMessageExpanded?: (messageId: string) => void;
    isToolExpanded?: (toolCardId: string) => boolean;
    onToggleToolExpanded?: (toolCardId: string) => void;
    onRequestUpdate?: () => void;
    assistantName?: string;
    assistantAvatar?: string | null;
    basePath?: string;
    localMediaPreviewRoots?: readonly string[];
    assistantAttachmentAuthToken?: string | null;
    canvasHostUrl?: string | null;
    embedSandboxMode?: EmbedSandboxMode;
    allowExternalEmbedUrls?: boolean;
    contextWindow?: number | null;
    backLinks?: readonly VerifiedResource[];
    onDelete?: () => void;
    approvalContext?: ToolCardApprovalContext;
  },
) {
  const normalizedRole = normalizeRoleForGrouping(group.role);
  const assistantName = opts.assistantName ?? "Assistant";
  const who =
    normalizedRole === "user" ? (group.senderLabel?.trim() ?? "You")
    : normalizedRole === "assistant" ? assistantName
    : normalizedRole === "tool" ? "Tool"
    : normalizedRole;
  const roleClass = normalizedRole === "user" || normalizedRole === "assistant" || normalizedRole === "tool" ? normalizedRole : "other";
  const tsDate = new Date(group.timestamp);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const timestamp = Number.isNaN(tsDate.getTime())
    ? ""
    : `${tsDate.getFullYear()}-${pad2(tsDate.getMonth() + 1)}-${pad2(tsDate.getDate())} ${pad2(tsDate.getHours())}:${pad2(tsDate.getMinutes())}:${pad2(tsDate.getSeconds())}`;
  const meta = extractGroupMeta(group, opts.contextWindow ?? null);
  const userCopyText = normalizedRole === "user"
    ? group.messages.map(({ message }) => joinMessageText(normalizeMessage(message).content).trim()).filter(Boolean).join("\n\n")
    : "";
  const assistantCopyText = normalizedRole === "assistant" && !group.isStreaming
    ? group.messages.map(({ message }) => prepareAssistantMarkdown(joinMessageText(normalizeMessage(message).content)).trim()).filter(Boolean).join("\n\n")
    : "";

  return html`
    <div class="chat-group ${roleClass}" ?data-streaming=${group.isStreaming}>
      ${renderAvatar(group.role, { name: assistantName, avatar: opts.assistantAvatar ?? null }, opts.basePath)}
      <div class="chat-group-messages">
        ${group.messages.map((item, index) =>
          renderGroupedMessage(
            item.message,
            item.key,
            {
              isStreaming: group.isStreaming && index === group.messages.length - 1,
              showReasoning: opts.showReasoning,
              showToolCalls: opts.showToolCalls ?? true,
              autoExpandToolCalls: opts.autoExpandToolCalls ?? false,
              isToolMessageExpanded: opts.isToolMessageExpanded,
              onToggleToolMessageExpanded: opts.onToggleToolMessageExpanded,
              isToolExpanded: opts.isToolExpanded,
              onToggleToolExpanded: opts.onToggleToolExpanded,
              onRequestUpdate: opts.onRequestUpdate,
              canvasHostUrl: opts.canvasHostUrl,
              basePath: opts.basePath,
              localMediaPreviewRoots: opts.localMediaPreviewRoots,
              assistantAttachmentAuthToken: opts.assistantAttachmentAuthToken,
              embedSandboxMode: opts.embedSandboxMode,
              allowExternalEmbedUrls: opts.allowExternalEmbedUrls,
              approvalContext: opts.approvalContext,
            },
            opts.onOpenSidebar,
          ),
        )}
        ${normalizedRole === "assistant" && !group.isStreaming ? renderResourceLinks(opts.backLinks) : nothing}
        ${normalizedRole === "assistant"
          ? html`
              <div class="chat-group-footer chat-group-footer--assistant">
                ${assistantCopyText ? renderCopyAsMarkdownButton(assistantCopyText) : nothing}
                ${renderMessageMeta(meta)}
                <span class="chat-group-timestamp">${timestamp}</span>
                ${opts.onDelete ? renderDeleteButton(opts.onDelete, "right") : nothing}
              </div>
            `
          : normalizedRole === "user"
            ? html`
                <div class="chat-group-footer chat-group-footer--user">
                  <span class="chat-group-timestamp">${timestamp}</span>
                  ${userCopyText ? renderCopyButton(userCopyText, "复制") : nothing}
                  ${opts.onDelete ? renderDeleteButton(opts.onDelete, "left") : nothing}
                </div>
              `
            : html`
                <div class="chat-group-footer">
                  <span class="chat-sender-name">${who}</span>
                  <span class="chat-group-timestamp">${timestamp}</span>
                  ${renderMessageMeta(meta)}
                  ${opts.onDelete ? renderDeleteButton(opts.onDelete, "right") : nothing}
                </div>
              `}
      </div>
    </div>
  `;
}

type GroupMeta = {
  input: number; output: number; total: number; cacheRead: number; cacheWrite: number;
  cost: number; model: string | null; contextPercent: number | null;
};

function extractGroupMeta(group: MessageGroup, contextWindow: number | null): GroupMeta | null {
  let input = 0, output = 0, total = 0, cacheRead = 0, cacheWrite = 0, cost = 0, hasUsage = false;
  let model: string | null = null;
  for (const { message } of group.messages) {
    const m = message as Record<string, unknown>;
    if (m.role !== "assistant") continue;
    const usage = m.usage as Record<string, number> | undefined;
    if (usage) {
      hasUsage = true;
      const msgIn = usage.input ?? usage.inputTokens ?? usage.prompt_tokens ?? usage.promptTokens ?? 0;
      const msgOut = usage.output ?? usage.outputTokens ?? usage.completion_tokens ?? usage.completionTokens ?? 0;
      input += msgIn;
      output += msgOut;
      total += usage.total ?? usage.totalTokens ?? usage.total_tokens ?? msgIn + msgOut;
      cacheRead += usage.cacheRead ?? usage.cache_read_input_tokens ?? 0;
      cacheWrite += usage.cacheWrite ?? usage.cache_creation_input_tokens ?? 0;
    }
    const c = m.cost as Record<string, number> | undefined;
    if (c?.total) cost += c.total;
    if (typeof m.model === "string" && m.model !== "gateway-injected") model = m.model;
  }
  if (!hasUsage && !model) return null;
  const contextPercent = contextWindow && input > 0 ? Math.min(Math.round((input / contextWindow) * 100), 100) : null;
  return { input, output, total, cacheRead, cacheWrite, cost, model, contextPercent };
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(n);
}

function renderMessageMeta(meta: GroupMeta | null) {
  if (!meta) return nothing;
  const totalTokens = meta.total > 0 ? meta.total : meta.input + meta.output;
  if (totalTokens <= 0) return nothing;
  const parts: string[] = [];
  if (meta.input) parts.push(`输入 ↑${fmtTokens(meta.input)}`);
  if (meta.output) parts.push(`输出 ↓${fmtTokens(meta.output)}`);
  if (meta.cacheRead) parts.push(`缓存命中 R${fmtTokens(meta.cacheRead)}`);
  if (meta.cacheWrite) parts.push(`缓存写入 W${fmtTokens(meta.cacheWrite)}`);
  if (meta.contextPercent !== null) parts.push(`上下文 ${meta.contextPercent}%`);
  if (meta.cost > 0) parts.push(`$${meta.cost.toFixed(4)}`);
  if (meta.model) parts.push(meta.model.includes("/") ? meta.model.split("/").pop()! : meta.model);
  return html`
    <span class="dsh-turn-usage" title=${parts.join(" · ") || `总用量 ${fmtTokens(totalTokens)} tok`}>
      <span class="dsh-turn-usage__icon" aria-hidden="true">${icons["dsh-database"]}</span>
      <span>用量 ${fmtTokens(totalTokens)} tok</span>
    </span>
  `;
}

function shouldSkipDeleteConfirm(): boolean {
  try { return getSafeLocalStorage()?.getItem(SKIP_DELETE_CONFIRM_KEY) === "1"; } catch { return false; }
}

function renderDeleteButton(onDelete: () => void, side: "left" | "right") {
  return html`
    <span class="chat-delete-wrap">
      <button
        class="chat-group-delete"
        title="Delete"
        aria-label="Delete message"
        @click=${(e: Event) => {
          if (shouldSkipDeleteConfirm()) { onDelete(); return; }
          const btn = e.currentTarget as HTMLElement;
          const wrap = btn.closest(".chat-delete-wrap") as HTMLElement;
          const existing = wrap?.querySelector(".chat-delete-confirm");
          if (existing) { existing.remove(); return; }
          const popover = document.createElement("div");
          popover.className = `chat-delete-confirm chat-delete-confirm--${side}`;
          popover.setAttribute("role", "dialog");
          popover.setAttribute("aria-label", "确认删除消息");
          const text = document.createElement("p");
          text.className = "chat-delete-confirm__text";
          text.textContent = "确定删除这条消息吗？";
          const remember = document.createElement("label");
          remember.className = "chat-delete-confirm__remember";
          const check = document.createElement("input");
          check.type = "checkbox";
          check.className = "chat-delete-confirm__check";
          const rememberLabel = document.createElement("span");
          rememberLabel.textContent = "不再提示";
          remember.append(check, rememberLabel);
          const actions = document.createElement("div");
          actions.className = "chat-delete-confirm__actions";
          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button";
          cancelBtn.className = "chat-delete-confirm__cancel";
          cancelBtn.textContent = "取消";
          const yesBtn = document.createElement("button");
          yesBtn.type = "button";
          yesBtn.className = "chat-delete-confirm__yes";
          yesBtn.setAttribute("aria-label", "Delete");
          yesBtn.textContent = "删除";
          actions.append(cancelBtn, yesBtn);
          popover.append(text, remember, actions);
          wrap.appendChild(popover);
          const cleanup = () => {
            popover.remove();
            document.removeEventListener("click", closeOnOutside, true);
            document.removeEventListener("keydown", closeOnEsc, true);
          };
          const closeOnOutside = (evt: MouseEvent) => {
            if (!popover.contains(evt.target as Node) && evt.target !== btn) cleanup();
          };
          const closeOnEsc = (evt: KeyboardEvent) => {
            if (evt.key === "Escape") { evt.preventDefault(); cleanup(); btn.focus(); }
          };
          cancelBtn.addEventListener("click", () => { cleanup(); btn.focus(); });
          yesBtn.addEventListener("click", () => {
            if (check.checked) { try { getSafeLocalStorage()?.setItem(SKIP_DELETE_CONFIRM_KEY, "1"); } catch {} }
            cleanup();
            onDelete();
          });
          requestAnimationFrame(() => {
            document.addEventListener("click", closeOnOutside, true);
            document.addEventListener("keydown", closeOnEsc, true);
          });
        }}
      >${icons["trash"] ?? icons["x"]}</button>
    </span>
  `;
}

function renderAvatar(role: string, assistant?: Pick<AssistantIdentity, "name" | "avatar">, basePath?: string) {
  const normalized = normalizeRoleForGrouping(role);
  const roleKey: keyof typeof AVATAR_SVG = normalized === "user" || normalized === "assistant" || normalized === "tool" ? normalized : "other";
  const assistantName = assistant?.name?.trim() || "Assistant";
  const assistantAvatar = assistant?.avatar?.trim() || "";
  if (normalized === "assistant" && assistantAvatar) {
    const isUrl = /^https?:\/\//i.test(assistantAvatar) || /^data:image\//i.test(assistantAvatar) || assistantAvatar.startsWith("/");
    return isUrl
      ? html`<img class="chat-avatar assistant" src="${assistantAvatar}" alt="${assistantName}" />`
      : html`<img class="chat-avatar assistant chat-avatar--logo" src="${agentLogoUrl(basePath ?? "")}" alt="${assistantName}" />`;
  }
  if (normalized === "assistant" && basePath) {
    return html`<img class="chat-avatar assistant chat-avatar--logo" src="${agentLogoUrl(basePath)}" alt="${assistantName}" />`;
  }
  return html`<div class="chat-avatar ${roleKey}">${AVATAR_SVG[roleKey]}</div>`;
}

function renderMessageImages(images: ImageBlock[]) {
  if (images.length === 0) return nothing;
  return html`
    <div class="chat-message-images">
      ${images.map((img) => html`<img src=${img.url} alt=${img.alt ?? "Attached image"} class="chat-message-image" @click=${() => openExternalUrlSafe(img.url, { allowDataImage: true })} />`)}
    </div>
  `;
}

function renderReplyPill(replyTarget: NormalizedMessage["replyTarget"]) {
  if (!replyTarget) return nothing;
  return html`
    <div class="chat-reply-pill">
      <span class="chat-reply-pill__icon">${icons["message-square"]}</span>
      <span class="chat-reply-pill__label">${replyTarget.kind === "current" ? "Replying to current message" : `Replying to ${replyTarget.id}`}</span>
    </div>
  `;
}

function isLocalAssistantAttachmentSource(source: string): boolean {
  const trimmed = source.trim();
  if (/^\/(?:__slide__|media)\//.test(trimmed)) return false;
  return trimmed.startsWith("file://") || trimmed.startsWith("~") || trimmed.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(trimmed);
}

function canonicalizeLocalPath(value: string): string {
  let s = value.replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^\/[a-zA-Z]:\//.test(s)) s = s.slice(1);
  return /^[a-zA-Z]:\//.test(s) ? s.toLowerCase() : s;
}

function normalizeLocalAttachmentPath(source: string): string | null {
  const trimmed = source.trim();
  if (!isLocalAssistantAttachmentSource(trimmed) || trimmed.startsWith("~")) return null;
  if (trimmed.startsWith("file://")) {
    try {
      const pathname = decodeURIComponent(new URL(trimmed).pathname);
      return /^\/[a-zA-Z]:\//.test(pathname) ? pathname.slice(1) : pathname;
    } catch { return null; }
  }
  return trimmed;
}

function isLocalAttachmentPreviewAllowed(source: string, roots: readonly string[]): boolean {
  const normalizedSource = normalizeLocalAttachmentPath(source);
  let comparableSources: string[];
  if (normalizedSource) {
    comparableSources = [canonicalizeLocalPath(normalizedSource)];
  } else if (source.trim().startsWith("~")) {
    const homes = new Set<string>();
    for (const root of roots) {
      const norm = canonicalizeLocalPath(root.trim());
      const match = norm.match(/^(\/(?:Users|home)\/[^/]+|[a-z]:\/Users\/[^/]+)(?:\/|$)/i);
      if (match?.[1]) homes.add(match[1]);
    }
    comparableSources = [...homes].map((home) => canonicalizeLocalPath(source.trim().replace(/^~(?=$|[\\/])/, home)));
  } else {
    comparableSources = [];
  }
  if (comparableSources.length === 0) return false;
  return roots.some((root) => {
    const normalizedRoot = canonicalizeLocalPath(root.trim());
    return normalizedRoot.length > 0 && comparableSources.some((src) => src === normalizedRoot || src.startsWith(`${normalizedRoot}/`));
  });
}

function buildAssistantAttachmentUrl(source: string, basePath?: string, authToken?: string | null): string {
  if (!isLocalAssistantAttachmentSource(source)) return source;
  const normalizedBase = basePath && basePath !== "/" ? basePath.replace(/\/$/, "") : "";
  const params = new URLSearchParams({ source });
  if (authToken?.trim()) params.set("token", authToken.trim());
  return `${normalizedBase}/__slide__/assistant-media?${params.toString()}`;
}

function resolveAssistantAttachmentAvailability(
  source: string,
  roots: readonly string[],
  basePath: string | undefined,
  authToken: string | null | undefined,
  onRequestUpdate: (() => void) | undefined,
): AssistantAttachmentAvailability {
  if (!isLocalAssistantAttachmentSource(source)) return { status: "available" };
  if (!isLocalAttachmentPreviewAllowed(source, roots)) {
    return { status: "unavailable", reason: "Outside allowed folders", checkedAt: Date.now() };
  }
  const cacheKey = `${basePath ?? ""}::${authToken?.trim() ?? ""}::${source}`;
  const cached = assistantAttachmentAvailabilityCache.get(cacheKey);
  if (cached) {
    if (cached.status === "unavailable" && Date.now() - cached.checkedAt >= ASSISTANT_ATTACHMENT_UNAVAILABLE_RETRY_MS) {
      assistantAttachmentAvailabilityCache.delete(cacheKey);
    } else return cached;
  }
  assistantAttachmentAvailabilityCache.set(cacheKey, { status: "checking" });
  if (typeof fetch === "function") {
    const url = buildAssistantAttachmentUrl(source, basePath, authToken);
    void fetch(`${url}${url.includes("?") ? "&" : "?"}meta=1`, {
      method: "GET", headers: { Accept: "application/json" }, credentials: "same-origin",
    })
      .then(async (res) => {
        const payload = (await res.json().catch(() => null)) as { available?: boolean; reason?: string } | null;
        assistantAttachmentAvailabilityCache.set(
          cacheKey,
          payload?.available === true
            ? { status: "available" }
            : { status: "unavailable", reason: payload?.reason?.trim() || "Attachment unavailable", checkedAt: Date.now() },
        );
      })
      .catch(() => {
        assistantAttachmentAvailabilityCache.set(cacheKey, { status: "unavailable", reason: "Attachment unavailable", checkedAt: Date.now() });
      })
      .finally(() => onRequestUpdate?.());
  }
  return { status: "checking" };
}

const ATTACHMENT_ICONS = { image: "image", audio: "mic", video: "monitor", document: "paperclip" } as const;

function renderAssistantAttachmentStatusCard(kind: string, label: string, availability: AssistantAttachmentAvailability) {
  const iconKey = kind === "image" || kind === "audio" || kind === "video" || kind === "document" ? ATTACHMENT_ICONS[kind] : "paperclip";
  return html`
    <div class="chat-assistant-attachment-card chat-assistant-attachment-card--blocked">
      <div class="chat-assistant-attachment-card__header">
        <span class="chat-assistant-attachment-card__icon">${icons[iconKey]}</span>
        <span class="chat-assistant-attachment-card__title">${label}</span>
        <span class="chat-assistant-attachment-badge chat-assistant-attachment-badge--muted">${availability.status === "checking" ? "Checking..." : "Unavailable"}</span>
      </div>
      ${availability.status === "unavailable" ? html`<div class="chat-assistant-attachment-card__reason">${availability.reason}</div>` : nothing}
    </div>
  `;
}

function renderAssistantAttachments(
  attachments: Array<Extract<MessageContentItem, { type: "attachment" }>>,
  roots: readonly string[],
  basePath?: string,
  authToken?: string | null,
  onRequestUpdate?: () => void,
) {
  if (attachments.length === 0) return nothing;
  return html`
    <div class="chat-assistant-attachments">
      ${attachments.map(({ attachment }) => {
        const availability = resolveAssistantAttachmentAvailability(attachment.url, roots, basePath, authToken, onRequestUpdate);
        const attachmentUrl = availability.status === "available" ? buildAssistantAttachmentUrl(attachment.url, basePath, authToken) : null;
        if (attachment.kind === "audio") {
          return html`
            <div class="chat-assistant-attachment-card chat-assistant-attachment-card--audio">
              <div class="chat-assistant-attachment-card__header">
                <span class="chat-assistant-attachment-card__title">${attachment.label}</span>
                ${!attachmentUrl ? html`<span class="chat-assistant-attachment-badge chat-assistant-attachment-badge--muted">${availability.status === "checking" ? "Checking..." : "Unavailable"}</span>` : nothing}
              </div>
              ${availability.status === "unavailable" ? html`<div class="chat-assistant-attachment-card__reason">${availability.reason}</div>` : nothing}
            </div>
          `;
        }
        if (!attachmentUrl) return renderAssistantAttachmentStatusCard(attachment.kind, attachment.label, availability);
        if (attachment.kind === "image") {
          return html`<img src=${attachmentUrl} alt=${attachment.label} class="chat-message-image" @click=${() => openExternalUrlSafe(attachmentUrl, { allowDataImage: true })} />`;
        }
        if (attachment.kind === "video") {
          return html`<div class="chat-assistant-attachment-card chat-assistant-attachment-card--video"><video controls preload="metadata" src=${attachmentUrl}></video><a class="chat-assistant-attachment-card__link" href=${attachmentUrl} target="_blank" rel="noreferrer">${attachment.label}</a></div>`;
        }
        return html`<div class="chat-assistant-attachment-card"><span class="chat-assistant-attachment-card__icon">${icons["paperclip"]}</span><a class="chat-assistant-attachment-card__link" href=${attachmentUrl} target="_blank" rel="noreferrer">${attachment.label}</a></div>`;
      })}
    </div>
  `;
}

function renderInlineToolCards(
  toolCards: ToolCard[],
  opts: {
    messageKey: string;
    onOpenSidebar?: (content: SidebarContent) => void;
    isToolExpanded?: (toolCardId: string) => boolean;
    onToggleToolExpanded?: (toolCardId: string) => void;
    canvasHostUrl?: string | null;
    embedSandboxMode?: EmbedSandboxMode;
    allowExternalEmbedUrls?: boolean;
    approvalContext?: ToolCardApprovalContext;
  },
) {
  return html`
    <div class="chat-tools-inline">
      ${toolCards.map((card, index) => {
        const cardKey = `${opts.messageKey}:toolcard:${index}`;
        return renderToolCard(card, {
          expanded: opts.isToolExpanded?.(cardKey) ?? false,
          onToggleExpanded: opts.onToggleToolExpanded ? () => opts.onToggleToolExpanded?.(cardKey) : () => undefined,
          onOpenSidebar: opts.onOpenSidebar,
          canvasHostUrl: opts.canvasHostUrl,
          embedSandboxMode: opts.embedSandboxMode ?? "scripts",
          allowExternalEmbedUrls: opts.allowExternalEmbedUrls ?? false,
          approvalContext: opts.approvalContext,
        });
      })}
    </div>
  `;
}

function detectJson(text: string): { parsed: unknown; pretty: string } | null {
  const t = text.trim();
  if (t.length > MAX_JSON_AUTOPARSE_CHARS) return null;
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try {
      const parsed = JSON.parse(t);
      return { parsed, pretty: JSON.stringify(parsed, null, 2) };
    } catch { return null; }
  }
  return null;
}

function jsonSummaryLabel(parsed: unknown): string {
  if (Array.isArray(parsed)) return `Array (${parsed.length} item${parsed.length === 1 ? "" : "s"})`;
  if (parsed && typeof parsed === "object") {
    const keys = Object.keys(parsed as Record<string, unknown>);
    return keys.length <= 4 ? `{ ${keys.join(", ")} }` : `Object (${keys.length} keys)`;
  }
  return "JSON";
}

function renderJsonOrMarkdown(
  jsonResult: { parsed: unknown; pretty: string } | null,
  markdown: string | null,
  autoOpenJson = false,
) {
  if (jsonResult) {
    return html`
      <details class="chat-json-collapse" ?open=${autoOpenJson}>
        <summary class="chat-json-summary">
          <span class="chat-json-badge">JSON</span>
          <span class="chat-json-label">${jsonSummaryLabel(jsonResult.parsed)}</span>
        </summary>
        <pre class="chat-json-content"><code>${jsonResult.pretty}</code></pre>
      </details>
    `;
  }
  return markdown ? html`<div class="chat-text" dir="${detectTextDirection(markdown)}">${streamingMarkdown(markdown)}</div>` : nothing;
}

function renderGroupedMessage(
  message: unknown,
  messageKey: string,
  opts: {
    isStreaming: boolean;
    showReasoning: boolean;
    showToolCalls?: boolean;
    autoExpandToolCalls?: boolean;
    isToolMessageExpanded?: (messageId: string) => boolean;
    onToggleToolMessageExpanded?: (messageId: string) => void;
    isToolExpanded?: (toolCardId: string) => boolean;
    onToggleToolExpanded?: (toolCardId: string) => void;
    onRequestUpdate?: () => void;
    canvasHostUrl?: string | null;
    basePath?: string;
    localMediaPreviewRoots?: readonly string[];
    assistantAttachmentAuthToken?: string | null;
    embedSandboxMode?: EmbedSandboxMode;
    allowExternalEmbedUrls?: boolean;
    approvalContext?: ToolCardApprovalContext;
  },
  onOpenSidebar?: (content: SidebarContent) => void,
) {
  const m = message as Record<string, unknown>;
  const role = typeof m.role === "string" ? m.role : "unknown";
  const normalizedRole = normalizeRoleForGrouping(role);
  const roleLower = role.toLowerCase();
  const isToolResult =
    isToolResultMessage(message) || roleLower === "toolresult" || roleLower === "tool_result" ||
    typeof m.toolCallId === "string" || typeof m.tool_call_id === "string";

  const showTools = opts.showToolCalls ?? true;
  const extractedToolCards = extractToolCards(message, messageKey);
  const toolCards = showTools
    ? extractedToolCards
    : extractedToolCards.filter((card) =>
        Boolean(card.outputText && (card.outputText.includes("APPROVAL_REQUIRED") || card.outputText.includes("APPROVAL_PENDING"))),
      );
  const hasToolCards = toolCards.length > 0;
  const normalizedMessage = normalizeMessage(message);
  const normalizedText = joinMessageText(normalizedMessage.content);
  const extractedText = normalizedRole === "assistant" ? prepareAssistantMarkdown(normalizedText) : normalizedText.trim();
  const assistantAttachments = normalizedMessage.content.filter(
    (item): item is Extract<MessageContentItem, { type: "attachment" }> => item.type === "attachment",
  );
  const images = extractImages(message).filter(
    (image) => !assistantAttachments.some((item) => item.attachment.kind === "image" && item.attachment.url === image.url),
  );
  const assistantViewBlocks = normalizedMessage.content.filter(
    (item): item is Extract<MessageContentItem, { type: "canvas" }> => item.type === "canvas",
  );
  const thinkingDisclosureText = opts.showReasoning && role === "assistant" ? extractThinkingCached(message) : null;
  const markdown = extractedText?.trim() ? extractedText : null;
  const thinkingDisclosureComplete = (message as { thinkingStreaming?: boolean }).thinkingStreaming !== true;
  const jsonResult = markdown && !opts.isStreaming ? detectJson(markdown) : null;
  const bubbleClasses = opts.isStreaming ? "chat-bubble streaming" : "chat-bubble";

  if (!markdown && !hasToolCards && !images.length && !assistantAttachments.length && !assistantViewBlocks.length && !normalizedMessage.replyTarget && !thinkingDisclosureText) {
    return nothing;
  }

  const sharedMediaAndThinking = html`
    ${renderMessageImages(images)}
    ${renderAssistantAttachments(assistantAttachments, opts.localMediaPreviewRoots ?? [], opts.basePath, opts.assistantAttachmentAuthToken, opts.onRequestUpdate)}
    ${thinkingDisclosureText ? renderThinkingDisclosure(thinkingDisclosureText, thinkingDisclosureComplete) : nothing}
  `;
  const inlineToolOpts = {
    messageKey,
    onOpenSidebar,
    isToolExpanded: opts.isToolExpanded,
    onToggleToolExpanded: opts.onToggleToolExpanded,
    canvasHostUrl: opts.canvasHostUrl,
    embedSandboxMode: opts.embedSandboxMode ?? "scripts",
    allowExternalEmbedUrls: opts.allowExternalEmbedUrls ?? false,
  };

  if (normalizedRole === "tool" || isToolResult) {
    const toolMessageDisclosureId = `toolmsg:${messageKey}`;
    const expanded = opts.isToolMessageExpanded?.(toolMessageDisclosureId) ?? false;
    const toolNames = [...new Set(toolCards.map((c) => c.name))];
    const toolSummaryLabel = toolNames.length <= 3 ? toolNames.join(", ") : `${toolNames.slice(0, 2).join(", ")} +${toolNames.length - 2} 项`;
    const toolPreview = markdown && !toolSummaryLabel ? markdown.trim().replace(/\s+/g, " ").slice(0, 120) : "";
    const singleToolCard = toolCards.length === 1 ? toolCards[0] : null;
    const firstApprovalLabel = toolCards.map((card) => resolveApprovalSummaryLabel(card, opts.approvalContext)).find((l): l is string => Boolean(l)) ?? null;
    const toolMessageLabel =
      firstApprovalLabel ??
      (singleToolCard ? toolLifecycleLabel(singleToolCard) : null) ??
      (singleToolCard && !markdown && !images.length ? (singleToolCard.kind === "result" || singleToolCard.outputText?.trim() ? "返回结果" : "调用参数") : "返回结果");
    const singleToolRunning = singleToolCard?.phase === "planned" || singleToolCard?.phase === "queued" || singleToolCard?.phase === "running";
    const singleToolApproval = Boolean(
      firstApprovalLabel || toolCards.some((c) => c.outputText && (c.outputText.includes("APPROVAL_REQUIRED") || c.outputText.includes("APPROVAL_PENDING"))),
    );
    const singleToolError = singleToolCard?.outcome === "error" || singleToolCard?.outcome === "unknown" || singleToolCard?.outcome === "cancelled";
    const toolRowState = singleToolApproval ? "approval" : singleToolRunning ? "running" : singleToolError ? "error" : "ok";

    return html`
      <div class="${bubbleClasses}">
        ${renderReplyPill(normalizedMessage.replyTarget)}
        <div class="chat-tool-msg-collapse chat-tool-msg-collapse--manual ${expanded ? "is-open" : ""}" data-state=${toolRowState}>
          <button class="chat-tool-msg-summary" type="button" aria-expanded=${String(expanded)} @click=${() => opts.onToggleToolMessageExpanded?.(toolMessageDisclosureId)}>
            <span class="dsh-row-leading" aria-hidden="true">
              <span class="dsh-row-leading__icon chat-tool-msg-summary__icon">${icons[resolveChatToolIcon(singleToolCard?.name ?? toolNames[0], singleToolApproval)]}</span>
              <span class="dsh-row-leading__chevron" data-expanded=${String(expanded)}>${icons["dsh-chevron"]}</span>
            </span>
            ${toolSummaryLabel ? html`<span class="chat-tool-msg-summary__names">${toolSummaryLabel}</span>` : nothing}
            ${toolSummaryLabel && toolMessageLabel ? html`<span class="dsh-row-sep" aria-hidden="true"></span>` : nothing}
            <span class="chat-tool-msg-summary__label">
              <span class="dsh-shimmer ${singleToolRunning ? "is-active" : ""}" data-text=${toolMessageLabel}><span class="dsh-shimmer__base">${toolMessageLabel}</span></span>
            </span>
            ${!toolSummaryLabel && toolPreview ? html`<span class="dsh-row-sep" aria-hidden="true"></span><span class="chat-tool-msg-summary__preview">${toolPreview}</span>` : nothing}
          </button>
          ${toolCards.map((card) => html`${renderToolApprovalPanel(card, opts.approvalContext)}${renderCredentialRefShortcut(card, opts.approvalContext)}`)}
          ${expanded
            ? html`
                <div class="chat-tool-msg-body">
                  ${sharedMediaAndThinking}
                  ${renderJsonOrMarkdown(jsonResult, markdown, Boolean(opts.autoExpandToolCalls))}
                  ${hasToolCards
                    ? singleToolCard && !markdown && !images.length
                      ? renderExpandedToolCardContent(singleToolCard, onOpenSidebar, opts.canvasHostUrl, opts.embedSandboxMode ?? "scripts", opts.allowExternalEmbedUrls ?? false)
                      : renderInlineToolCards(toolCards, { ...inlineToolOpts, approvalContext: undefined })
                    : nothing}
                  ${!images.length && !assistantAttachments.length && !thinkingDisclosureText && !jsonResult && !markdown && !hasToolCards
                    ? html`<div class="chat-tool-card__block-empty muted">无返回正文</div>`
                    : nothing}
                </div>
              `
            : nothing}
        </div>
      </div>
    `;
  }

  return html`
    <div class="${bubbleClasses}">
      ${renderReplyPill(normalizedMessage.replyTarget)}
      ${sharedMediaAndThinking}
      ${normalizedRole === "assistant" && assistantViewBlocks.length > 0
        ? assistantViewBlocks.map((block) => html`
            ${renderToolPreview(block.preview, "chat_message", { onOpenSidebar, rawText: block.rawText ?? null, canvasHostUrl: opts.canvasHostUrl, embedSandboxMode: opts.embedSandboxMode ?? "scripts" })}
            ${block.rawText ? renderRawOutputToggle(block.rawText) : nothing}
          `)
        : nothing}
      ${renderJsonOrMarkdown(jsonResult, markdown)}
      ${hasToolCards ? renderInlineToolCards(toolCards, { ...inlineToolOpts, approvalContext: opts.approvalContext }) : nothing}
    </div>
  `;
}
