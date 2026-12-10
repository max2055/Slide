/**
 * Message normalization utilities for chat rendering.
 */

import { stripInboundMetadata } from "../../src/auto-reply/reply/strip-inbound-meta.ts";
import { extractCanvasShortcodes } from "../../src/chat/canvas-render.ts";
import {
  isToolCallContentType,
  isToolResultContentType,
  resolveToolBlockArgs,
} from "../../src/chat/tool-content.ts";
import { mediaKindFromMime } from "../../src/media/constants.ts";
import { splitMediaFromOutput } from "../../src/media/parse.ts";
import { parseInlineDirectives } from "../../src/utils/directive-tags.ts";
import type { NormalizedMessage, MessageContentItem } from "../types/chat-types.ts";
import { readMessageParts, type MessagePart } from '../../../../../packages/agent-core/src/message-parts.ts';

/** Model continuation boundaries do not add whitespace or split Markdown. */
function messagePartDisplayGroups(parts: MessagePart[]): MessagePart[][] {
  const groups: MessagePart[][] = [];
  for (const part of parts) {
    if (part.status === 'discarded') continue;
    const previous = groups.at(-1);
    if (part.type === 'text' && previous?.[0].type === 'text') previous.push(part);
    else groups.push([part]);
  }
  return groups;
}

/** Parts are additive. Future versions and invalid documents retain the old UI projection. */
export function messagePartsDisplay(message: unknown): Record<string, unknown> {
  const original = message as Record<string, unknown>;
  if (!original?.messageParts) return original;
  try {
    const doc = readMessageParts(original.messageParts);
    if (doc.id !== original.id || doc.role !== original.role) return original;
    if (doc.projectionMessageId || doc.parts.some(p => p.generation || !p.id.startsWith(`${doc.id}/part/`))) {
      const content = messagePartDisplayGroups(doc.parts).flatMap((parts): Record<string, unknown>[] => {
        const p = parts[0];
        switch (p.type) {
          case 'text': return [{ type: 'text', text: parts.map(part => part.type === 'text' ? part.text : '').join('') }];
          case 'runtime_notice': return [{ type: 'text', text: p.text }];
          case 'reasoning': return typeof p.text === 'string' ? [{ type: 'thinking', thinking: p.text }] : [];
          case 'tool_input': return []; // Partial arguments are process display, never executable tool calls.
          case 'tool_call': return [{ type: 'toolcall', id: p.call.id, name: p.call.function.name, arguments: p.call.function.arguments },
            ...(p.tool?.preview ? [{ type: 'toolresult', toolCallId: p.call.id, name: p.call.function.name, text: p.tool.preview.text, isError: p.tool.outcome !== 'ok' }] : [])];
          case 'tool_result': return [{ type: 'toolresult', toolCallId: p.toolCallId, name: p.name, text: typeof p.content === 'string' ? p.content : JSON.stringify(p.content) }];
          case 'attachment': return [{ type: 'attachment', attachment: { url: p.attachment.reference, kind: p.attachment.kind === 'image' ? 'image' : 'document',
            label: p.attachment.kind === 'image' ? '图片附件' : '文件附件', mimeType: p.attachment.mimeType } }];
        }
      });
      return { ...original, id: doc.id, role: doc.role, content };
    }
    const attachments = doc.parts.filter(part => part.type === 'attachment' && part.status !== 'discarded');
    if (!attachments.length) return { ...doc.legacy, ...original, id: doc.id, role: doc.role };
    const content = typeof doc.legacy.content === 'string' ? [{ type: 'text', text: doc.legacy.content }]
      : (doc.legacy.content ?? []).filter(block => block.type === 'text');
    return { ...original, id: doc.id, role: doc.role, content: [...content, ...attachments.map(part => {
      if (part.type !== 'attachment') return {};
      const a = part.attachment;
      return { type: 'attachment', attachment: { url: a.reference, kind: a.kind === 'image' ? 'image' : 'document',
        label: a.kind === 'image' ? '图片附件' : '文件附件', mimeType: a.mimeType } };
    })] };
  } catch { return original; }
}

/** Ordered render rows only; canonical records and history navigation retain their IDs. */
export function messagePartsToolOutputs(messages: unknown[]): Set<string> {
  const keys = new Set<string>();
  for (const message of messages) {
    try {
      const doc = readMessageParts((message as Record<string, unknown>)?.messageParts);
      if (doc.runId) for (const part of doc.parts) if (part.type === 'tool_call' && part.tool?.preview) keys.add(`${doc.runId}\0${part.call.id}`);
    } catch { /* legacy tools retain their original rendering */ }
  }
  return keys;
}
export function messagePartsRenderRows(message: unknown, toolOutputs = new Set<string>()): Array<{ partId: string; message: Record<string, unknown> }> | null {
  const original = message as Record<string, unknown>;
  try {
    const doc = readMessageParts(original?.messageParts);
    if (doc.id !== original.id || doc.role !== original.role || (doc.role !== 'assistant' && doc.role !== 'tool')) return null;
    if (doc.role === 'tool' && doc.runId && doc.parts.every(p => p.type === 'tool_result' && toolOutputs.has(`${doc.runId}\0${p.toolCallId}`))) return [];
    if (!(doc.projectionMessageId || doc.parts.some(p => p.generation))) return null;
    return messagePartDisplayGroups(doc.parts).filter(parts => parts[0].type !== 'tool_input'
      && !(parts[0].type === 'tool_result' && doc.runId && toolOutputs.has(`${doc.runId}\0${parts[0].toolCallId}`))).map((parts, index) => {
      const part = parts[0];
      return { partId: part.id,
      message: { ...original, ...(index > 0 ? { usage: undefined, cost: undefined } : {}),
        messageParts: { ...doc, parts },
        ...(part.type === 'reasoning' ? { thinkingStreaming: part.generation === 'open' } : {}),
        ...(part.type === 'tool_call' ? { toolCallId: part.call.id, toolPhase: part.tool?.phase, toolOutcome: part.tool?.outcome,
          toolStartedAt: part.tool?.startedAt, toolSettledAt: part.tool?.settledAt, toolProgress: part.tool?.progress } : {}),
      },
      };
    });
  } catch { return null; }
}

function coerceCanvasPreview(
  value: unknown,
):
  | Extract<NonNullable<NormalizedMessage["content"][number]>, { type: "canvas" }>["preview"]
  | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const preview = value as Record<string, unknown>;
  if (preview.kind !== "canvas" || preview.surface === "tool_card") {
    return null;
  }
  const render = preview.render === "url" ? "url" : null;
  if (!render) {
    return null;
  }
  return {
    kind: "canvas",
    surface: "assistant_message",
    render,
    ...(typeof preview.title === "string" ? { title: preview.title } : {}),
    ...(typeof preview.preferredHeight === "number"
      ? { preferredHeight: preview.preferredHeight }
      : {}),
    ...(typeof preview.url === "string" ? { url: preview.url } : {}),
    ...(typeof preview.viewId === "string" ? { viewId: preview.viewId } : {}),
    ...(typeof preview.className === "string" ? { className: preview.className } : {}),
    ...(typeof preview.style === "string" ? { style: preview.style } : {}),
  };
}

function isRenderableAssistantAttachment(url: string): boolean {
  const trimmed = url.trim();
  return (
    /^https?:\/\//i.test(trimmed) ||
    /^data:(?:image|audio|video)\//i.test(trimmed) ||
    /^\/(?:__slide__|media)\//.test(trimmed) ||
    trimmed.startsWith("file://") ||
    trimmed.startsWith("~") ||
    trimmed.startsWith("/") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed)
  );
}

function shouldPreserveRelativeAssistantAttachment(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) {
    return false;
  }
  return (
    !/^https?:\/\//i.test(trimmed) &&
    !/^data:(?:image|audio|video)\//i.test(trimmed) &&
    !/^\/(?:__slide__|media)\//.test(trimmed) &&
    !trimmed.startsWith("file://") &&
    !trimmed.startsWith("~") &&
    !trimmed.startsWith("/") &&
    !/^[a-zA-Z]:[\\/]/.test(trimmed)
  );
}

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  flac: "audio/flac",
  aac: "audio/aac",
  opus: "audio/opus",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  mov: "video/quicktime",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  zip: "application/zip",
};

function getFileExtension(url: string): string | undefined {
  const trimmed = url.trim();
  if (!trimmed) {
    return undefined;
  }
  const source = (() => {
    try {
      if (/^https?:\/\//i.test(trimmed)) {
        return new URL(trimmed).pathname;
      }
    } catch {}
    return trimmed;
  })();
  const fileName = source.split(/[\\/]/).pop() ?? source;
  const match = /\.([a-zA-Z0-9]+)$/.exec(fileName);
  return match?.[1]?.toLowerCase();
}

function mimeTypeFromUrl(url: string): string | undefined {
  const ext = getFileExtension(url);
  return ext ? MIME_BY_EXT[ext] : undefined;
}

function inferAttachmentKind(url: string): {
  kind: "image" | "audio" | "video" | "document";
  mimeType?: string;
  label: string;
} {
  const mimeType = mimeTypeFromUrl(url);
  const kind = mediaKindFromMime(mimeType) ?? "document";
  const label = (() => {
    try {
      if (/^https?:\/\//i.test(url)) {
        const parsed = new URL(url);
        const name = parsed.pathname.split("/").pop()?.trim();
        return name || parsed.hostname || url;
      }
    } catch {}
    const name = url.split(/[\\/]/).pop()?.trim();
    return name || url;
  })();
  return { kind, mimeType, label };
}

function mergeAdjacentTextItems(items: MessageContentItem[]): MessageContentItem[] {
  const merged: MessageContentItem[] = [];
  for (const item of items) {
    const previous = merged[merged.length - 1];
    if (item.type === "text" && previous?.type === "text") {
      previous.text = [previous.text, item.text].filter((value) => value !== undefined).join("\n");
      continue;
    }
    merged.push(item);
  }
  return merged.filter((item) => item.type !== "text" || Boolean(item.text?.trim()));
}

type TextItem = MessageContentItem & { type: "text"; text: string };

function isTextItem(item: MessageContentItem): item is TextItem {
  return item.type === "text" && typeof item.text === "string";
}

export function joinMessageText(content: MessageContentItem[]): string {
  return content.filter(isTextItem).map(item => item.text).join("\n");
}

function readAssistantReplyTarget(content: MessageContentItem[]): NormalizedMessage["replyTarget"] {
  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  const directives = parseInlineDirectives(joinMessageText(content), {
    onStripReplyTag: (start, end, replacement) => edits.push({ start, end, replacement }),
  });

  // Map edits on the assembled Markdown back to its text items so their positions
  // relative to attachments, previews and reasoning are preserved.
  if (edits.length > 0) {
    let itemStart = 0;
    let editIndex = 0;
    for (const item of content.filter(isTextItem)) {
      const itemEnd = itemStart + item.text.length;
      let cursor = itemStart;
      let cleaned = "";
      while (editIndex < edits.length && edits[editIndex].start < itemEnd) {
        const edit = edits[editIndex];
        if (edit.start >= itemStart) {
          cleaned += item.text.slice(cursor - itemStart, edit.start - itemStart) + edit.replacement;
        }
        cursor = Math.max(cursor, edit.end);
        if (edit.end > itemEnd) break;
        editIndex++;
      }
      item.text = cleaned + item.text.slice(cursor - itemStart);
      itemStart = itemEnd + 1; // Newline inserted by joinMessageText.
    }
  }

  if (directives.replyToExplicitId) return { kind: "id", id: directives.replyToExplicitId };
  return directives.replyToCurrent ? { kind: "current" } : null;
}

function expandTextContent(text: string): MessageContentItem[] {
  const extracted = extractCanvasShortcodes(text);
  // Handle stub return value (array) vs expected object shape
  const extractedText = Array.isArray(extracted) ? '' : (extracted.text ?? '');
  const extractedPreviews = Array.isArray(extracted) ? [] : (extracted.previews ?? []);

  const parsed = splitMediaFromOutput(extractedText);
  const parts: MessageContentItem[] = [];
  const segments = parsed.segments ?? [{ type: "text" as const, text: parsed.text }];

  for (const segment of segments) {
    if (segment.type === "media") {
      if (!isRenderableAssistantAttachment(segment.url)) {
        if (shouldPreserveRelativeAssistantAttachment(segment.url)) {
          parts.push({ type: "text", text: `MEDIA:${segment.url}` });
        }
        continue;
      }
      const inferred = inferAttachmentKind(segment.url);
      parts.push({
        type: "attachment",
        attachment: {
          url: segment.url,
          kind: inferred.kind,
          label: inferred.label,
          mimeType: inferred.mimeType,
        },
      });
      continue;
    }

    if (segment.text) parts.push({ type: "text", text: segment.text });
  }
  for (const preview of extractedPreviews) {
    parts.push({ type: "canvas", preview, rawText: null });
  }

  const content = mergeAdjacentTextItems(parts);
  if (content.length > 0) return content;
  const relativeMedia = (parsed.mediaUrls ?? []).filter(shouldPreserveRelativeAssistantAttachment);
  if (relativeMedia.length > 0) {
    return relativeMedia.map(url => ({ type: "text", text: `MEDIA:${url}` }));
  }
  return parsed.text.trim().length > 0 ? [{ type: "text", text: parsed.text }] : [];
}

/**
 * Normalize a raw message object into a consistent structure.
 */
export function normalizeMessage(message: unknown): NormalizedMessage {
  const m = messagePartsDisplay(message);
  let role = typeof m.role === "string" ? m.role : "unknown";

  // Detect tool messages by common gateway shapes.
  // Some tool events come through as assistant role with tool_* items in the content array.
  const hasToolId = typeof m.toolCallId === "string" || typeof m.tool_call_id === "string";

  const contentRaw = m.content;
  const contentItems = Array.isArray(contentRaw) ? contentRaw : null;
  const hasToolContent =
    Array.isArray(contentItems) &&
    contentItems.some((item) => {
      const x = item as Record<string, unknown>;
      return isToolResultContentType(x.type) || isToolCallContentType(x.type);
    });

  const hasToolName = typeof m.toolName === "string" || typeof m.tool_name === "string";

  if (hasToolId || hasToolContent || hasToolName) {
    role = "toolResult";
  }
  const isAssistantMessage = role === "assistant";

  // Extract content
  let content: MessageContentItem[] = [];

  if (typeof m.content === "string") {
    if (isAssistantMessage) {
      content = expandTextContent(m.content);
    } else {
      content = [{ type: "text", text: m.content }];
    }
  } else if (Array.isArray(m.content)) {
    content = m.content.flatMap((item: Record<string, unknown>) => {
      if (
        item.type === "attachment" &&
        item.attachment &&
        typeof item.attachment === "object" &&
        !Array.isArray(item.attachment)
      ) {
        const attachment = item.attachment as {
          url?: unknown;
          kind?: unknown;
          label?: unknown;
          mimeType?: unknown;
        };
        if (
          typeof attachment.url !== "string" ||
          (attachment.kind !== "image" &&
            attachment.kind !== "audio" &&
            attachment.kind !== "video" &&
            attachment.kind !== "document") ||
          typeof attachment.label !== "string"
        ) {
          return [];
        }
        return [
          {
            type: "attachment" as const,
            attachment: {
              url: attachment.url,
              kind: attachment.kind,
              label: attachment.label,
              ...(typeof attachment.mimeType === "string" ? { mimeType: attachment.mimeType } : {}),
            },
          },
        ];
      }
      if (
        item.type === "canvas" &&
        item.preview &&
        typeof item.preview === "object" &&
        !Array.isArray(item.preview)
      ) {
        const preview = coerceCanvasPreview(item.preview);
        if (!preview) {
          return [];
        }
        return [
          {
            type: "canvas" as const,
            preview,
            rawText: typeof item.rawText === "string" ? item.rawText : null,
          },
        ];
      }
      if (item.type === "text" && typeof item.text === "string" && isAssistantMessage) {
        return expandTextContent(item.text);
      }
      if (item.type === 'thinking' && typeof item.thinking === 'string') return [{ type: 'thinking', thinking: item.thinking }];
      return [
        {
          type:
            (item.type as Extract<
              MessageContentItem,
              { type: "text" | "tool_call" | "tool_result" }
            >["type"]) || "text",
          text: item.text as string | undefined,
          name: item.name as string | undefined,
          args: resolveToolBlockArgs(item),
        },
      ];
    });
  } else if (typeof m.text === "string") {
    if (isAssistantMessage) {
      content = expandTextContent(m.text);
    } else {
      content = [{ type: "text", text: m.text }];
    }
  }

  const replyTarget = isAssistantMessage ? readAssistantReplyTarget(content) : null;
  if (isAssistantMessage) {
    content = content.filter(item => !isTextItem(item) || Boolean(item.text.trim()));
  }

  const timestamp = typeof m.timestamp === "number" ? m.timestamp : Date.now();
  const id = typeof m.id === "string" ? m.id : undefined;
  const senderLabel =
    typeof m.senderLabel === "string" && m.senderLabel.trim() ? m.senderLabel.trim() : null;

  // Strip AI-injected metadata prefix blocks from user messages before display.
  if (role === "user" || role === "User") {
    content = content.map((item) => {
      if (item.type === "text" && typeof item.text === "string") {
        return { ...item, text: stripInboundMetadata(item.text) };
      }
      return item;
    });
  }

  return {
    role,
    content,
    timestamp,
    id,
    senderLabel,
    ...(replyTarget ? { replyTarget } : {}),
  };
}

/**
 * Normalize role for grouping purposes.
 */
export function normalizeRoleForGrouping(role: string): string {
  const lower = role.toLowerCase();
  // Preserve original casing when it's already a core role.
  if (role === "user" || role === "User") {
    return role;
  }
  if (role === "assistant") {
    return "assistant";
  }
  if (role === "system") {
    return "system";
  }
  // Keep tool-related roles distinct so the UI can style/toggle them.
  if (
    lower === "toolresult" ||
    lower === "tool_result" ||
    lower === "tool" ||
    lower === "function"
  ) {
    return "tool";
  }
  return role;
}

/**
 * Check if a message is a tool result message based on its role.
 */
export function isToolResultMessage(message: unknown): boolean {
  const m = message as Record<string, unknown>;
  const role = typeof m.role === "string" ? m.role.toLowerCase() : "";
  return role === "toolresult" || role === "tool_result";
}
