import { html, nothing } from "lit";
import { extractCanvasFromText } from "../../src/chat/canvas-render.ts";
import { resolveCanvasIframeUrl } from "../canvas-url.ts";
import { resolveEmbedSandbox, type EmbedSandboxMode } from "../embed-sandbox.ts";
import { icons } from "../../../icons.js";
import { resolveChatToolIcon } from "./turn-process.ts";
import type { SidebarContent } from "../sidebar-content.ts";
import { formatToolDetail, resolveToolDisplay } from "../tool-display.ts";
import type { ToolCard } from "../types/chat-types.ts";
import { extractTextCached } from "./message-extract.ts";
import { isToolResultMessage, messagePartsDisplay } from "./message-normalizer.ts";
import { copyTextToClipboard } from "./copy-as-markdown.ts";
import { showToast } from "../components/app-toast-container.ts";
import {
  detectCredentialRefSuggestion,
  formatApprovalTime,
  isApprovalExpired,
  parseToolApprovalResult,
  redactToolApprovalArgs,
  redactToolValueForDisplay,
  type CredentialRefToolName,
  type InlineApprovalRecord,
  type ParsedToolApproval,
} from "./tool-approval.ts";
import { formatToolOutputForSidebar, getTruncatedPreview } from "./tool-helpers.ts";

export interface ToolCardApprovalContext {
  canApprove: boolean;
  canCompose: boolean;
  canIssueCredentialForTool?: (toolName: CredentialRefToolName) => boolean;
  getApprovalState: (approvalId: string, parsed: ParsedToolApproval) => InlineApprovalRecord;
  getApprovalNote?: (approvalId: string) => string;
  onApprovalNoteChange?: (approvalId: string, note: string) => void;
  onReviewApproval: (params: {
    approvalId: string;
    toolName: string;
    action: "approve" | "reject";
    continueAfter: boolean;
  }) => void;
  onContinueApproved: (params: { approvalId: string; toolName: string }) => void;
  onReconcileApproval: (approvalId: string) => void;
  onOpenCredentialDialog?: (toolName?: CredentialRefToolName) => void;
  resolveToolArgs?: (card: ToolCard) => unknown;
}

export type ToolPreview = NonNullable<ToolCard["preview"]>;

function resolveCanvasPreviewSandbox(preview: ToolPreview): string {
  return resolveEmbedSandbox(preview.kind === "canvas" ? "scripts" : "scripts");
}

function normalizeContent(content: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(content)) {
    return [];
  }
  return content.filter(Boolean) as Array<Record<string, unknown>>;
}

function coerceArgs(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return value;
  }
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return value;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function extractToolText(item: Record<string, unknown>): string | undefined {
  if (typeof item.text === "string") {
    return item.text;
  }
  if (typeof item.content === "string") {
    return item.content;
  }
  return undefined;
}

export function extractToolPreview(
  outputText: string | undefined,
  toolName: string | undefined,
): ToolCard["preview"] | undefined {
  return extractCanvasFromText(outputText, toolName);
}

function extractExplicitToolCallId(
  item: Record<string, unknown>,
  message: Record<string, unknown>,
): string | undefined {
  const explicitId =
    (typeof item.id === "string" && item.id.trim()) ||
    (typeof item.toolCallId === "string" && item.toolCallId.trim()) ||
    (typeof item.tool_call_id === "string" && item.tool_call_id.trim()) ||
    (typeof item.callId === "string" && item.callId.trim()) ||
    (typeof message.toolCallId === "string" && message.toolCallId.trim()) ||
    (typeof message.tool_call_id === "string" && message.tool_call_id.trim()) ||
    "";
  return explicitId || undefined;
}

function resolveToolCardId(
  item: Record<string, unknown>,
  message: Record<string, unknown>,
  index: number,
  prefix = "tool",
): string {
  const explicitId = extractExplicitToolCallId(item, message);
  if (explicitId) {
    return `${prefix}:${explicitId}`;
  }
  const name =
    (typeof item.name === "string" && item.name.trim()) ||
    (typeof message.toolName === "string" && message.toolName.trim()) ||
    (typeof message.tool_name === "string" && message.tool_name.trim()) ||
    "tool";
  return `${prefix}:${name}:${index}`;
}

function serializeToolInput(args: unknown): string | undefined {
  if (args === undefined || args === null) {
    return undefined;
  }
  const safeArgs = redactToolValueForDisplay(args);
  if (typeof safeArgs === "string") {
    return safeArgs;
  }
  try {
    return JSON.stringify(safeArgs, null, 2);
  } catch {
    if (typeof safeArgs === "number" || typeof safeArgs === "boolean" || typeof safeArgs === "bigint") {
      return String(safeArgs);
    }
    if (typeof safeArgs === "symbol") {
      return safeArgs.description ? `Symbol(${safeArgs.description})` : "Symbol()";
    }
    return Object.prototype.toString.call(safeArgs);
  }
}

function formatPayloadForSidebar(
  text: string | undefined,
  language: "json" | "text" = "text",
): string {
  if (!text?.trim()) {
    return "";
  }
  if (language === "json") {
    return `\`\`\`json
${text}
\`\`\``;
  }
  const formatted = formatToolOutputForSidebar(text);
  if (formatted.includes("```")) {
    return formatted;
  }
  return `\`\`\`text
${text}
\`\`\``;
}

function findLatestCard(cards: ToolCard[], id: string, name: string): ToolCard | undefined {
  for (let i = cards.length - 1; i >= 0; i--) {
    const card = cards[i];
    if (!card) {
      continue;
    }
    if (card.id === id || (card.name === name && !card.outputText)) {
      return card;
    }
  }
  return undefined;
}

export function extractToolCards(message: unknown, prefix = "tool"): ToolCard[] {
  const m = messagePartsDisplay(message);
  const content = normalizeContent(m.content);
  const cards: ToolCard[] = [];

  for (let index = 0; index < content.length; index++) {
    const item = content[index] ?? {};
    const kind = (typeof item.type === "string" ? item.type : "").toLowerCase();
    const isToolCall =
      ["toolcall", "tool_call", "tooluse", "tool_use"].includes(kind) ||
      (typeof item.name === "string" &&
        (item.arguments != null || item.args != null || item.input != null));
    if (isToolCall) {
      const args = coerceArgs(item.arguments ?? item.args ?? item.input);
      cards.push({
        kind: "call" as const,
        id: resolveToolCardId(item, m, index, prefix),
        toolCallId: extractExplicitToolCallId(item, m),
        name: (item.name as string) ?? "tool",
        args,
        inputText: serializeToolInput(args),
      } as ToolCard);
      continue;
    }

    if (kind === "toolresult" || kind === "tool_result") {
      const name = typeof item.name === "string" ? item.name : "tool";
      const cardId = resolveToolCardId(item, m, index, prefix);
      const explicitToolCallId = extractExplicitToolCallId(item, m);
      const existing = findLatestCard(cards, cardId, name);
      const text = extractToolText(item);
      const preview = extractToolPreview(text, name);
      if (existing) {
        existing.outputText = text;
        existing.preview = preview;
        if (!existing.toolCallId && explicitToolCallId) existing.toolCallId = explicitToolCallId;
        continue;
      }
      cards.push({
        kind: "result" as const,
        id: cardId,
        toolCallId: explicitToolCallId,
        name,
        outputText: text as string,
        preview,
      } as ToolCard);
    }
  }

  const role = typeof m.role === "string" ? m.role.toLowerCase() : "";
  const isStandaloneToolMessage =
    isToolResultMessage(message) ||
    role === "tool" ||
    role === "function" ||
    typeof m.toolName === "string" ||
    typeof m.tool_name === "string";

  if (isStandaloneToolMessage && cards.length === 0) {
    const name =
      (typeof m.toolName === "string" && m.toolName) ||
      (typeof m.tool_name === "string" && m.tool_name) ||
      (typeof m.name === "string" && m.name) ||
      "tool";
    const text = extractTextCached(message) ?? undefined;
    cards.push({
      kind: "result" as const,
      id: resolveToolCardId({}, m, 0, prefix),
      toolCallId: extractExplicitToolCallId({}, m),
      name,
      outputText: text as string,
      preview: extractToolPreview(text, name),
    } as ToolCard);
  }

  for (const card of cards) {
    card.phase = m.toolPhase as ToolCard['phase'];
    card.outcome = m.toolOutcome as ToolCard['outcome'];
    card.startedAt = typeof m.toolStartedAt === 'number' ? m.toolStartedAt : undefined;
    card.settledAt = typeof m.toolSettledAt === 'number' ? m.toolSettledAt : undefined;
    card.progress = m.toolProgress as Record<string, unknown> | undefined;
  }
  return cards;
}

export function toolLifecycleLabel(card: ToolCard): string | null {
  if (!card.phase) return null;
  try {
    const result = JSON.parse(card.outputText ?? card.text ?? '') as { errorCode?: string; data?: { approvalId?: unknown } };
    if (['APPROVAL_REQUIRED', 'APPROVAL_PENDING'].includes(result.errorCode ?? '') && result.data?.approvalId) return '等待审批 · 尚未执行';
  } catch { /* Non-JSON output retains its actual lifecycle label. */ }
  const labels = { planned: '已计划', queued: '排队中', running: '执行中', settled: '已结算', persisted: '已保存' };
  const outcome = card.outcome === 'unknown' ? '结算未知（待确认）' : card.outcome === 'cancelled' ? '已取消'
    : card.outcome === 'error' ? '执行失败' : labels[card.phase];
  const elapsed = card.startedAt !== undefined && card.settledAt !== undefined
    ? ` · ${Math.max(0, card.settledAt - card.startedAt)} ms` : '';
  const completed = card.progress?.completed;
  const total = card.progress?.total;
  const count = typeof completed === 'number' && typeof total === 'number' && Number.isFinite(completed) && Number.isFinite(total)
    ? ` · ${completed}/${total}` : '';
  return outcome + elapsed + count;
}

export function buildToolCardSidebarContent(card: ToolCard): string {
  const display = resolveToolDisplay({ name: card.name, args: card.args });
  const detail = formatToolDetail(display);
  const sections = [`## ${display.label}`, `**Tool:** \`${display.name}\``];

  const lifecycle = toolLifecycleLabel(card);
  if (lifecycle) sections.push(`**状态：** ${lifecycle}`);
  if (detail) {
    sections.push(`**Summary:** ${detail}`);
  }

  if (card.inputText?.trim()) {
    const inputIsJson = typeof card.args === "object" && card.args !== null;
    sections.push(
      `### 调用参数\n${formatPayloadForSidebar(card.inputText, inputIsJson ? "json" : "text")}`,
    );
  }

  if (card.outputText?.trim()) {
    sections.push(`### 返回结果\n${formatToolOutputForSidebar(card.outputText)}`);
  } else {
    sections.push(`### 返回结果\n*${toolLifecycleLabel(card) ?? '无输出内容，工具已执行完成。'}*`);
  }

  return sections.join("\n\n");
}

function handleRawDetailsToggle(event: Event) {
  const button = event.currentTarget as HTMLButtonElement | null;
  const root = button?.closest(".chat-tool-card__raw");
  const body = root?.querySelector<HTMLElement>(".chat-tool-card__raw-body");
  if (!button || !body) {
    return;
  }
  const expanded = button.getAttribute("aria-expanded") === "true";
  button.setAttribute("aria-expanded", String(!expanded));
  body.hidden = expanded;
}

function renderPreviewFrame(params: {
  title: string;
  src?: string;
  height?: number;
  sandbox?: string;
}) {
  return html`
    <iframe
      class="chat-tool-card__preview-frame"
      title=${params.title}
      sandbox=${params.sandbox ?? ""}
      src=${params.src ?? nothing}
      style=${params.height ? `height:${params.height}px` : ""}
    ></iframe>
  `;
}

export function renderToolPreview(
  preview: ToolPreview | undefined,
  surface: "chat_tool" | "chat_message" | "sidebar",
  options?: {
    onOpenSidebar?: (content: SidebarContent) => void;
    rawText?: string | null;
    canvasHostUrl?: string | null;
    embedSandboxMode?: EmbedSandboxMode;
    allowExternalEmbedUrls?: boolean;
  },
) {
  if (!preview) {
    return nothing;
  }
  if (preview.kind !== "canvas" || surface === "chat_tool") {
    return nothing;
  }
  if (preview.surface !== "assistant_message") {
    return nothing;
  }
  return html`
    <div class="chat-tool-card__preview" data-kind="canvas" data-surface=${surface}>
      <div class="chat-tool-card__preview-header">
        <span class="chat-tool-card__preview-label">${preview.title?.trim() || "Canvas"}</span>
      </div>
      <div class="chat-tool-card__preview-panel" data-side="canvas">
        ${renderPreviewFrame({
          title: preview.title?.trim() || "Canvas",
          src: resolveCanvasIframeUrl(
            preview.url,
            options?.canvasHostUrl,
            options?.allowExternalEmbedUrls ?? false,
          ),
          height: preview.preferredHeight,
          sandbox:
            preview.kind === "canvas"
              ? resolveEmbedSandbox(options?.embedSandboxMode ?? "scripts")
              : resolveCanvasPreviewSandbox(preview),
        })}
      </div>
    </div>
  `;
}

export function buildSidebarContent(value: string): SidebarContent {
  return {
    kind: "markdown",
    content: value,
  };
}

export function buildPreviewSidebarContent(
  preview: ToolPreview,
  rawText?: string | null,
): SidebarContent | null {
  if (preview.kind !== "canvas" || preview.render !== "url" || !preview.viewId || !preview.url) {
    return null;
  }
  return {
    kind: "canvas",
    docId: preview.viewId,
    entryUrl: preview.url,
    ...(preview.title ? { title: preview.title } : {}),
    ...(preview.preferredHeight ? { preferredHeight: preview.preferredHeight } : {}),
    ...(rawText ? { rawText } : {}),
  };
}

export function renderRawOutputToggle(text: string) {
  return html`
    <div class="chat-tool-card__raw">
      <button
        class="chat-tool-card__raw-toggle"
        type="button"
        aria-expanded="false"
        @click=${handleRawDetailsToggle}
      >
        <span>原始详情</span>
        <span class="chat-tool-card__raw-toggle-icon">${icons['chevron-down']}</span>
      </button>
      <div class="chat-tool-card__raw-body" hidden>
        ${renderToolDataBlock({
          label: "返回结果",
          text,
          expanded: true,
        })}
      </div>
    </div>
  `;
}

function renderToolDataBlock(params: {
  label: string;
  text: string;
  expanded: boolean;
  empty?: boolean;
}) {
  const { label, text, expanded, empty } = params;
  return html`
    <div class="chat-tool-card__block ${expanded ? "chat-tool-card__block--expanded" : ""}">
      <div class="chat-tool-card__block-header">
        <span class="chat-tool-card__block-icon">${icons[label === "调用参数" ? "dsh-command" : "dsh-browse"]}</span>
        <span class="chat-tool-card__block-label">${label}</span>
      </div>
      ${empty
        ? html`<div class="chat-tool-card__block-empty muted">${text}</div>`
        : expanded
          ? html`<pre class="chat-tool-card__block-content"><code>${text}</code></pre>`
          : html`<div class="chat-tool-card__block-preview mono">
              ${getTruncatedPreview(text)}
            </div>`}
    </div>
  `;
}

function renderCollapsedToolSummary(params: {
  label: string;
  name: string;
  detail?: string;
  state: "running" | "ok" | "error" | "approval";
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const { label, name, detail, state, expanded, onToggleExpanded } = params;
  const running = state === "running";
  return html`
    <button
      class="chat-tool-msg-summary"
      type="button"
      aria-expanded=${String(expanded)}
      @click=${() => onToggleExpanded()}
    >
      <span class="dsh-row-leading" aria-hidden="true">
        <span class="dsh-row-leading__icon chat-tool-msg-summary__icon">${icons[resolveChatToolIcon(name, state === "approval")]}</span>
        <span class="dsh-row-leading__chevron" data-expanded=${String(expanded)}>${icons['dsh-chevron']}</span>
      </span>
      <span class="chat-tool-msg-summary__names">${name}</span>
      <span class="dsh-row-sep" aria-hidden="true"></span>
      <span class="chat-tool-msg-summary__label">
        <span class="dsh-shimmer ${running ? "is-active" : ""}" data-text=${label}>
          <span class="dsh-shimmer__base">${label}</span>
        </span>
      </span>
      ${detail
        ? html`<span class="dsh-row-sep" aria-hidden="true"></span>
            <span class="chat-tool-msg-summary__preview">${detail}</span>`
        : nothing}
    </button>
  `;
}

export function resolveApprovalSummaryLabel(
  card: ToolCard,
  approvalCtx?: ToolCardApprovalContext,
): string | null {
  const parsed = parseToolApprovalResult(card.outputText ?? card.text);
  if (!parsed) return null;
  if (!approvalCtx) return "等待审批 · 尚未执行";
  const record = approvalCtx.getApprovalState(parsed.approvalId, parsed);
  switch (record.status) {
    case "submitting":
      return record.submittingAction === "reject" ? "正在提交驳回…" : "正在提交批准…";
    case "approved":
      if (record.settledReason === "consumed") return "已批准并执行";
      return record.continued ? "已批准 · 已发起续跑" : "已批准 · 可继续执行";
    case "rejected":
      return "已驳回 · 未执行";
    case "expired":
      return "审批已过期";
    case "stale":
      return "审批状态已变更";
    case "unknown":
      return "审批回执未知 · 待核对";
    case "error":
      return "等待审批 · 上次提交未成功";
    default:
      return isApprovalExpired(parsed.expiresAt) ? "审批已过期" : "等待审批 · 尚未执行";
  }
}

export function renderToolApprovalPanel(
  card: ToolCard,
  approvalCtx?: ToolCardApprovalContext,
) {
  const parsed = parseToolApprovalResult(card.outputText ?? card.text);
  if (!parsed) return nothing;

  const record: InlineApprovalRecord = approvalCtx
    ? approvalCtx.getApprovalState(parsed.approvalId, parsed)
    : { status: isApprovalExpired(parsed.expiresAt) ? "expired" : "idle" };
  const resolvedArgs = card.args ?? approvalCtx?.resolveToolArgs?.(card);
  const redactedSummary = redactToolApprovalArgs(resolvedArgs);
  const expiresLabel = formatApprovalTime(parsed.expiresAt);
  const isHighRisk = parsed.riskLevel === "high";
  const scopeLabel =
    parsed.approvalScope === "once"
      ? "单次有效"
      : parsed.approvalScope === "window"
        ? "短时窗口"
        : parsed.approvalScope === "session"
          ? "当前会话"
          : "单次有效";
  const canTakeAction = Boolean(approvalCtx?.canApprove) && (record.status === "idle" || record.status === "error");
  const isSubmitting = record.status === "submitting";
  const noteValue = approvalCtx?.getApprovalNote?.(parsed.approvalId) ?? "";

  return html`
    <section
      class="chat-tool-approval"
      data-approval-id=${parsed.approvalId}
      data-approval-status=${record.status}
      aria-label=${`工具 ${card.name} 审批 #${parsed.approvalId}`}
    >
      <div class="chat-tool-approval__head">
        <div class="chat-tool-approval__title">
          <span class="chat-tool-approval__icon" aria-hidden="true">${icons["dsh-shield"]}</span>
          <span class="chat-tool-approval__tool">${card.name}</span>
          <span class="chat-tool-approval__id">#${parsed.approvalId}</span>
        </div>
        <div class="chat-tool-approval__meta">
          <span class="chat-tool-approval__tag ${isHighRisk ? "chat-tool-approval__tag--high" : ""}">
            ${isHighRisk ? "高风险 · " : ""}${scopeLabel}
          </span>
          ${expiresLabel
            ? html`<span class="chat-tool-approval__expires">有效至 ${expiresLabel}</span>`
            : nothing}
        </div>
      </div>

      ${redactedSummary.entries.length > 0
        ? html`
            <dl class="chat-tool-approval__args" aria-label="脱敏参数摘要">
              ${redactedSummary.entries.map(
                (entry) => html`
                  <dt>${entry.key}</dt>
                  <dd class=${entry.redacted ? "is-redacted" : ""}>${entry.value}</dd>
                `,
              )}
            </dl>
            ${redactedSummary.truncatedCount > 0
              ? html`<div class="chat-tool-approval__more muted">
                  其余 ${redactedSummary.truncatedCount} 项参数可在展开详情中查看
                </div>`
              : nothing}
          `
        : html`<div class="chat-tool-approval__empty muted">本次调用无额外可见参数</div>`}

      ${record.message
        ? html`
            <div
              class="chat-tool-approval__feedback chat-tool-approval__feedback--${record.status}"
              role=${record.status === "error" || record.status === "unknown" ? "alert" : "status"}
            >
              ${record.message}
            </div>
          `
        : nothing}

      ${record.continueError
        ? html`
            <div
              class="chat-tool-approval__feedback ${record.continueUnknown
                ? "chat-tool-approval__feedback--unknown"
                : "chat-tool-approval__feedback--error"}"
              role="alert"
            >
              ${record.continueError}
            </div>
          `
        : nothing}

      ${canTakeAction || isSubmitting
        ? html`
            <div class="chat-tool-approval__controls">
              <input
                type="text"
                class="chat-tool-approval__note"
                maxlength="500"
                placeholder="审批备注（可选）"
                aria-label="审批备注（可选）"
                .value=${noteValue}
                ?disabled=${isSubmitting}
                @input=${(e: Event) => {
                  approvalCtx?.onApprovalNoteChange?.(
                    parsed.approvalId,
                    (e.target as HTMLInputElement).value,
                  );
                }}
              />
              <div class="chat-tool-approval__actions">
                <button
                  type="button"
                  class="btn-primary btn-sm"
                  data-approval-action="approve-continue"
                  ?disabled=${isSubmitting}
                  @click=${() =>
                    approvalCtx?.onReviewApproval({
                      approvalId: parsed.approvalId,
                      toolName: card.name,
                      action: "approve",
                      continueAfter: true,
                    })}
                >
                  ${isSubmitting && record.submittingAction === "approve" ? "提交中…" : "批准并继续"}
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  data-approval-action="approve-only"
                  ?disabled=${isSubmitting}
                  @click=${() =>
                    approvalCtx?.onReviewApproval({
                      approvalId: parsed.approvalId,
                      toolName: card.name,
                      action: "approve",
                      continueAfter: false,
                    })}
                >
                  仅批准
                </button>
                <button
                  type="button"
                  class="btn-sm btn-danger-outline"
                  data-approval-action="reject"
                  ?disabled=${isSubmitting}
                  @click=${() =>
                    approvalCtx?.onReviewApproval({
                      approvalId: parsed.approvalId,
                      toolName: card.name,
                      action: "reject",
                      continueAfter: false,
                    })}
                >
                  ${isSubmitting && record.submittingAction === "reject" ? "提交中…" : "驳回"}
                </button>
              </div>
            </div>
          `
        : record.status === "approved"
          ? html`
              <div class="chat-tool-approval__actions">
                ${record.settledReason !== "consumed"
                  && !record.continueUnknown
                  && (!record.continued || record.continueError)
                  ? html`
                      <button
                        type="button"
                        class="btn-primary btn-sm"
                        data-approval-action="continue"
                        ?disabled=${!approvalCtx?.canCompose || Boolean(record.continuing)}
                        @click=${() =>
                          approvalCtx?.onContinueApproved({
                            approvalId: parsed.approvalId,
                            toolName: card.name,
                          })}
                      >
                        ${record.continuing ? "正在发送续跑…" : "携带审批号继续执行"}
                      </button>
                    `
                  : nothing}
                <button
                  type="button"
                  class="btn-ghost btn-sm"
                  data-approval-action="copy-id"
                  @click=${() => {
                    void copyTextToClipboard(parsed.approvalId).then((copied) => {
                      showToast(
                        copied ? `已复制 approvalId：${parsed.approvalId}` : "复制失败，请手动复制",
                        copied ? "success" : "warning",
                      );
                    });
                  }}
                >
                  ${icons["copy"]} 复制 approvalId
                </button>
              </div>
            `
          : record.status === "unknown" && record.settledReason !== "unknown" && approvalCtx
            ? html`
                <div class="chat-tool-approval__actions">
                  <button
                    type="button"
                    class="btn btn-sm"
                    data-approval-action="reconcile"
                    ?disabled=${Boolean(record.checking)}
                    @click=${() => approvalCtx.onReconcileApproval(parsed.approvalId)}
                  >
                    ${record.checking ? "正在核对状态…" : "核对审批状态"}
                  </button>
                </div>
              `
            : record.status === "idle" && approvalCtx && !approvalCtx.canApprove
              ? html`
                  <div class="chat-tool-approval__readonly muted" role="status">
                    当前账号无审批权限（需要 <code>approval:approve</code>），请联系管理员审核后继续。
                  </div>
                `
              : nothing}
    </section>
  `;
}

export function renderCredentialRefShortcut(
  card: ToolCard,
  approvalCtx?: ToolCardApprovalContext,
) {
  if (!approvalCtx?.onOpenCredentialDialog) {
    return nothing;
  }
  const suggestion = detectCredentialRefSuggestion(card);
  if (!suggestion) return nothing;
  if (approvalCtx.canIssueCredentialForTool && !approvalCtx.canIssueCredentialForTool(suggestion.toolName)) {
    return nothing;
  }
  const promptText = suggestion.reason === "invalid_ref"
    ? html`<span>一次性凭据引用无效、已消费或已过期，请重新安全签发 <code>credential_ref</code>。</span>`
    : html`<span>明文凭据不可直接传入工具，请通过安全弹窗签发一次性 <code>credential_ref</code>。</span>`;
  return html`
    <div class="chat-tool-credential-hint" role="status">
      <span class="chat-tool-credential-hint__text">
        ${icons["lock"]}
        ${promptText}
      </span>
      <button
        type="button"
        class="btn btn-sm"
        data-credential-shortcut=${suggestion.toolName}
        @click=${() => approvalCtx.onOpenCredentialDialog?.(suggestion.toolName)}
      >
        安全签发凭据引用
      </button>
    </div>
  `;
}

export function renderToolCard(
  card: ToolCard,
  opts: {
    expanded: boolean;
    onToggleExpanded: (id: string) => void;
    onOpenSidebar?: (content: SidebarContent) => void;
    canvasHostUrl?: string | null;
    embedSandboxMode?: EmbedSandboxMode;
    allowExternalEmbedUrls?: boolean;
    approvalContext?: ToolCardApprovalContext;
  },
) {
  const hasOutput = Boolean(card.outputText?.trim());
  const approvalSummaryLabel = resolveApprovalSummaryLabel(card, opts.approvalContext);
  const previewLabel =
    approvalSummaryLabel ??
    toolLifecycleLabel(card) ??
    (card.kind === "result" || hasOutput ? "返回结果" : "调用参数");
  const display = resolveToolDisplay({ name: card.name, args: card.args });
  const inlineDetail = formatToolDetail(display) || undefined;
  const isRunning = card.phase === "planned" || card.phase === "queued" || card.phase === "running";
  const isApproval = Boolean(
    approvalSummaryLabel ||
      (card.outputText &&
        (card.outputText.includes("APPROVAL_REQUIRED") || card.outputText.includes("APPROVAL_PENDING"))),
  );
  const isError = card.outcome === "error" || card.outcome === "unknown" || card.outcome === "cancelled";
  const state: "running" | "ok" | "error" | "approval" = isApproval
    ? "approval"
    : isRunning
      ? "running"
      : isError
        ? "error"
        : "ok";

  return html`
    <div
      class="chat-tool-msg-collapse chat-tool-msg-collapse--manual ${opts.expanded
        ? "is-open"
        : ""}"
      data-state=${state}
    >
      ${renderCollapsedToolSummary({
        label: previewLabel,
        name: card.name,
        detail: inlineDetail,
        state,
        expanded: opts.expanded,
        onToggleExpanded: () => opts.onToggleExpanded(card.id),
      })}
      ${renderToolApprovalPanel(card, opts.approvalContext)}
      ${renderCredentialRefShortcut(card, opts.approvalContext)}
      ${opts.expanded
        ? html`
            <div class="chat-tool-msg-body">
              ${renderExpandedToolCardContent(
                card,
                opts.onOpenSidebar,
                opts.canvasHostUrl,
                opts.embedSandboxMode ?? "scripts",
                opts.allowExternalEmbedUrls ?? false,
              )}
            </div>
          `
        : nothing}
    </div>
  `;
}

export function renderExpandedToolCardContent(
  card: ToolCard,
  onOpenSidebar?: (content: SidebarContent) => void,
  canvasHostUrl?: string | null,
  embedSandboxMode: EmbedSandboxMode = "scripts",
  allowExternalEmbedUrls = false,
) {
  const display = resolveToolDisplay({ name: card.name, args: card.args });
  const detail = formatToolDetail(display);
  const hasOutput = Boolean(card.outputText?.trim());
  const hasInput = Boolean(card.inputText?.trim());
  const canOpenSidebar = Boolean(onOpenSidebar);
  const previewSidebarContent =
    card.preview?.kind === "canvas"
      ? buildPreviewSidebarContent(card.preview, card.outputText)
      : null;
  const sidebarActionContent =
    previewSidebarContent ?? buildSidebarContent(buildToolCardSidebarContent(card));
  const visiblePreview = card.preview
    ? renderToolPreview(card.preview, "chat_tool", {
        onOpenSidebar,
        rawText: card.outputText,
        canvasHostUrl,
        embedSandboxMode,
        allowExternalEmbedUrls,
      })
    : nothing;

  return html`
    <div class="chat-tool-card chat-tool-card--expanded">
      <div class="chat-tool-card__header">
        <div class="chat-tool-card__title">
          <span class="chat-tool-card__icon">${icons[display.icon]}</span>
          <span>${display.label}</span>
        </div>
        ${canOpenSidebar
          ? html`
              <div class="chat-tool-card__actions">
                <button
                  class="chat-tool-card__action-btn"
                  type="button"
                  @click=${() => onOpenSidebar?.(sidebarActionContent)}
                  title="Open in the side panel"
                  aria-label="Open tool details in side panel"
                >
                  <span class="chat-tool-card__action-icon">${icons['panel-right-open']}</span>
                </button>
              </div>
            `
          : nothing}
      </div>
      ${toolLifecycleLabel(card) ? html`<div class="chat-tool-card__status-text muted">${toolLifecycleLabel(card)}</div>` : nothing}
      ${detail ? html`<div class="chat-tool-card__detail">${detail}</div>` : nothing}
      ${hasInput
        ? renderToolDataBlock({
            label: "调用参数",
            text: card.inputText!,
            expanded: true,
          })
        : nothing}
      ${hasOutput
        ? card.preview
          ? html`${visiblePreview} ${renderRawOutputToggle(card.outputText!)}`
          : renderToolDataBlock({
              label: "返回结果",
              text: card.outputText!,
              expanded: true,
            })
        : nothing}
      ${!hasInput && !hasOutput
        ? renderToolDataBlock({
            label: card.kind === "call" ? "调用参数" : "返回结果",
            text: card.kind === "call" ? "无调用参数" : "无返回正文",
            expanded: true,
            empty: true,
          })
        : nothing}
    </div>
  `;
}

export function renderToolCardSidebar(
  card: ToolCard,
  onOpenSidebar?: (content: SidebarContent) => void,
  canvasHostUrl?: string | null,
  embedSandboxMode: EmbedSandboxMode = "scripts",
) {
  const display = resolveToolDisplay({ name: card.name, args: card.args });
  const detail = formatToolDetail(display);
  const preview = card.preview;
  const hasText = Boolean(card.outputText?.trim());
  const hasPreview = Boolean(preview);
  const sidebarContent =
    preview?.kind === "canvas"
      ? buildPreviewSidebarContent(preview, card.outputText)
      : buildSidebarContent(buildToolCardSidebarContent(card));
  const actionContent = sidebarContent ?? buildSidebarContent(buildToolCardSidebarContent(card));
  const canClick = Boolean(onOpenSidebar);
  const handleClick = canClick ? () => onOpenSidebar?.(actionContent) : undefined;
  const isShort = hasText && !hasPreview && (card.outputText?.length ?? 0) <= 240;
  const showCollapsed = hasText && !hasPreview && !isShort;
  const showInline = hasText && !hasPreview && isShort;
  const isEmpty = !hasText && !hasPreview;

  return html`
    <div
      class="chat-tool-card ${canClick ? "chat-tool-card--clickable" : ""}"
      @click=${handleClick}
      role=${canClick ? "button" : nothing}
      tabindex=${canClick ? "0" : nothing}
      @keydown=${canClick
        ? (e: KeyboardEvent) => {
            if (e.key !== "Enter" && e.key !== " ") {
              return;
            }
            e.preventDefault();
            handleClick?.();
          }
        : nothing}
    >
      <div class="chat-tool-card__header">
        <div class="chat-tool-card__title">
          <span class="chat-tool-card__icon">${icons[display.icon]}</span>
          <span>${display.label}</span>
        </div>
        ${canClick
          ? html`<span class="chat-tool-card__action"
              >${hasText || hasPreview ? "View" : ""} ${icons['check']}</span
            >`
          : nothing}
        ${isEmpty && !canClick && !card.phase
          ? html`<span class="chat-tool-card__status">${icons['check']}</span>`
          : nothing}
      </div>
      ${toolLifecycleLabel(card) ? html`<div class="chat-tool-card__status-text muted">${toolLifecycleLabel(card)}</div>` : nothing}
      ${detail ? html`<div class="chat-tool-card__detail">${detail}</div>` : nothing}
      ${isEmpty && !card.phase ? html`<div class="chat-tool-card__status-text muted">Completed</div>` : nothing}
      ${preview
        ? html`${renderToolPreview(preview, "chat_tool", {
            onOpenSidebar,
            rawText: card.outputText,
            canvasHostUrl,
            embedSandboxMode,
          })}`
        : nothing}
      ${showCollapsed
        ? html`<div class="chat-tool-card__preview mono">
            ${getTruncatedPreview(card.outputText!)}
          </div>`
        : nothing}
      ${showInline
        ? html`<div class="chat-tool-card__inline mono">${card.outputText}</div>`
        : nothing}
    </div>
  `;
}
