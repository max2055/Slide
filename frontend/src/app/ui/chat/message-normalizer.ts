import { isToolCallContentType, isToolResultContentType, resolveToolBlockArgs } from "../../src/chat/tool-content.ts";
import { mediaKindFromMime } from "../../src/media/constants.ts";
import { splitMediaFromOutput } from "../../src/media/parse.ts";
import { parseInlineDirectives } from "../../src/utils/directive-tags.ts";
import type { NormalizedMessage, MessageContentItem } from "../types/chat-types.ts";
import { readMessageParts, type MessagePart } from '../../../../../packages/agent-core/src/message-parts.ts';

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

function formatPartAttachment(a: { reference: string; kind: string; mimeType?: string }) {
  return { type: 'attachment', attachment: { url: a.reference, kind: a.kind === 'image' ? 'image' : 'document', label: a.kind === 'image' ? '图片附件' : '文件附件', mimeType: a.mimeType } };
}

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
          case 'tool_input': return [];
          case 'tool_call': return [{ type: 'toolcall', id: p.call.id, name: p.call.function.name, arguments: p.call.function.arguments },
            ...(p.tool?.preview ? [{ type: 'toolresult', toolCallId: p.call.id, name: p.call.function.name, text: p.tool.preview.text, isError: p.tool.outcome !== 'ok' }] : [])];
          case 'tool_result': return [{ type: 'toolresult', toolCallId: p.toolCallId, name: p.name, text: typeof p.content === 'string' ? p.content : JSON.stringify(p.content) }];
          case 'attachment': return [formatPartAttachment(p.attachment)];
        }
      });
      return { ...original, id: doc.id, role: doc.role, content };
    }
    const attachments = doc.parts.filter((part): part is Extract<MessagePart, { type: 'attachment' }> => part.type === 'attachment' && part.status !== 'discarded');
    const derivedText = doc.parts
      .filter((p): p is Extract<MessagePart, { type: 'text' | 'runtime_notice' }> => (p.type === 'text' || p.type === 'runtime_notice') && p.status !== 'discarded')
      .map(p => p.text)
      .join('');
    if (!attachments.length) return { ...original, id: doc.id, role: doc.role, ...(original.content === undefined ? { content: derivedText } : {}) };
    const content = typeof original.content === 'string'
      ? [{ type: 'text', text: original.content }]
      : Array.isArray(original.content)
        ? original.content.filter((b: Record<string, unknown>) => b?.type === 'text')
        : derivedText ? [{ type: 'text', text: derivedText }] : [];
    return { ...original, id: doc.id, role: doc.role, content: [...content, ...attachments.map(p => formatPartAttachment(p.attachment))] };
  } catch { return original; }
}

export function messagePartsToolOutputs(messages: unknown[]): Set<string> {
  const keys = new Set<string>();
  for (const message of messages) {
    try {
      const doc = readMessageParts((message as Record<string, unknown>)?.messageParts);
      if (doc.runId) for (const p of doc.parts) if (p.type === 'tool_call' && p.tool?.preview) keys.add(`${doc.runId}\0${p.call.id}`);
    } catch { /* legacy tools retain original rendering */ }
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
    return messagePartDisplayGroups(doc.parts)
      .filter(parts => parts[0].type !== 'tool_input' && !(parts[0].type === 'tool_result' && doc.runId && toolOutputs.has(`${doc.runId}\0${parts[0].toolCallId}`)))
      .map((parts, index) => {
        const part = parts[0];
        return {
          partId: part.id,
          message: {
            ...original, ...(index > 0 ? { usage: undefined, cost: undefined } : {}), messageParts: { ...doc, parts },
            ...(part.type === 'reasoning' ? { thinkingStreaming: part.generation === 'open' } : {}),
            ...(part.type === 'tool_call' ? { toolCallId: part.call.id, toolPhase: part.tool?.phase, toolOutcome: part.tool?.outcome, toolStartedAt: part.tool?.startedAt, toolSettledAt: part.tool?.settledAt, toolProgress: part.tool?.progress } : {}),
          },
        };
      });
  } catch { return null; }
}

function coerceCanvasPreview(value: unknown): Extract<NonNullable<NormalizedMessage["content"][number]>, { type: "canvas" }>["preview"] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const p = value as Record<string, unknown>;
  if (p.kind !== "canvas" || p.surface === "tool_card" || p.render !== "url") return null;
  return {
    kind: "canvas", surface: "assistant_message", render: "url",
    ...(typeof p.title === "string" ? { title: p.title } : {}),
    ...(typeof p.preferredHeight === "number" ? { preferredHeight: p.preferredHeight } : {}),
    ...(typeof p.url === "string" ? { url: p.url } : {}),
    ...(typeof p.viewId === "string" ? { viewId: p.viewId } : {}),
    ...(typeof p.className === "string" ? { className: p.className } : {}),
    ...(typeof p.style === "string" ? { style: p.style } : {}),
  };
}

const isRenderableAssistantAttachment = (url: string) => {
  const t = url.trim();
  return /^(?:https?:\/\/|data:(?:image|audio|video)\/|\/(?:__slide__|media)\/|file:\/\/|~|\/|[a-zA-Z]:[\\/])/i.test(t);
};
const shouldPreserveRelativeAssistantAttachment = (url: string) => Boolean(url.trim()) && !isRenderableAssistantAttachment(url);

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", heic: "image/heic", heif: "image/heif",
  ogg: "audio/ogg", oga: "audio/ogg", mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac", aac: "audio/aac", opus: "audio/opus", m4a: "audio/mp4",
  mp4: "video/mp4", mov: "video/quicktime", pdf: "application/pdf", txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json", zip: "application/zip",
};

function inferAttachmentKind(url: string): { kind: "image" | "audio" | "video" | "document"; mimeType?: string; label: string } {
  const trimmed = url.trim();
  let parsedUrl: URL | null = null;
  try { if (/^https?:\/\//i.test(trimmed)) parsedUrl = new URL(trimmed); } catch { /* fallback */ }
  const source = parsedUrl ? parsedUrl.pathname : trimmed;
  const ext = /\.([a-zA-Z0-9]+)$/.exec(source.split(/[\\/]/).pop() ?? source)?.[1]?.toLowerCase();
  const mimeType = ext ? MIME_BY_EXT[ext] : undefined;
  const label = (parsedUrl ? parsedUrl.pathname.split("/").pop()?.trim() || parsedUrl.hostname : url.split(/[\\/]/).pop()?.trim()) || url;
  return { kind: mediaKindFromMime(mimeType) ?? "document", mimeType, label };
}

type TextItem = MessageContentItem & { type: "text"; text: string };
const isTextItem = (item: MessageContentItem): item is TextItem => item.type === "text" && typeof item.text === "string";
export const joinMessageText = (content: MessageContentItem[]): string => content.filter(isTextItem).map(i => i.text).join("\n");

function readAssistantReplyTarget(content: MessageContentItem[]): NormalizedMessage["replyTarget"] {
  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  const directives = parseInlineDirectives(joinMessageText(content), { onStripReplyTag: (start, end, replacement) => edits.push({ start, end, replacement }) });
  if (edits.length > 0) {
    let itemStart = 0, editIndex = 0;
    for (const item of content.filter(isTextItem)) {
      const itemEnd = itemStart + item.text.length;
      let cursor = itemStart, cleaned = "";
      while (editIndex < edits.length && edits[editIndex].start < itemEnd) {
        const edit = edits[editIndex];
        if (edit.start >= itemStart) cleaned += item.text.slice(cursor - itemStart, edit.start - itemStart) + edit.replacement;
        cursor = Math.max(cursor, edit.end);
        if (edit.end > itemEnd) break;
        editIndex++;
      }
      item.text = cleaned + item.text.slice(cursor - itemStart);
      itemStart = itemEnd + 1;
    }
  }
  return directives.replyToExplicitId ? { kind: "id", id: directives.replyToExplicitId } : directives.replyToCurrent ? { kind: "current" } : null;
}

function expandTextContent(text: string): MessageContentItem[] {
  const parsed = splitMediaFromOutput(text), parts: MessageContentItem[] = [];
  for (const segment of parsed.segments ?? [{ type: "text" as const, text: parsed.text }]) {
    if (segment.type === "media") {
      if (!isRenderableAssistantAttachment(segment.url)) {
        if (shouldPreserveRelativeAssistantAttachment(segment.url)) parts.push({ type: "text", text: `MEDIA:${segment.url}` });
      } else {
        parts.push({ type: "attachment", attachment: { url: segment.url, ...inferAttachmentKind(segment.url) } });
      }
    } else if (segment.text) parts.push({ type: "text", text: segment.text });
  }
  const merged: MessageContentItem[] = [];
  for (const item of parts) {
    const prev = merged.at(-1);
    if (item.type === "text" && prev?.type === "text") prev.text = [prev.text, item.text].filter(v => v !== undefined).join("\n");
    else merged.push(item);
  }
  const content = merged.filter(item => item.type !== "text" || Boolean(item.text?.trim()));
  if (content.length > 0) return content;
  const relativeMedia = (parsed.mediaUrls ?? []).filter(shouldPreserveRelativeAssistantAttachment);
  if (relativeMedia.length > 0) return relativeMedia.map(url => ({ type: "text", text: `MEDIA:${url}` }));
  return parsed.text.trim() ? [{ type: "text", text: parsed.text }] : [];
}

export function normalizeMessage(message: unknown): NormalizedMessage {
  const m = messagePartsDisplay(message);
  let role = typeof m.role === "string" ? m.role : "unknown";
  const contentItems = Array.isArray(m.content) ? m.content : null;
  const hasToolContent = Boolean(contentItems?.some(i => { const x = i as Record<string, unknown>; return isToolResultContentType(x.type) || isToolCallContentType(x.type); }));
  if (typeof m.toolCallId === "string" || typeof m.tool_call_id === "string" || hasToolContent || typeof m.toolName === "string" || typeof m.tool_name === "string") {
    role = "toolResult";
  }
  const isAssistant = role === "assistant";
  let content: MessageContentItem[] = [];
  if (typeof m.content === "string") {
    content = isAssistant ? expandTextContent(m.content) : [{ type: "text", text: m.content }];
  } else if (contentItems) {
    content = contentItems.flatMap((item: Record<string, unknown>) => {
      if (item.type === "attachment" && item.attachment && typeof item.attachment === "object" && !Array.isArray(item.attachment)) {
        const a = item.attachment as { url?: unknown; kind?: unknown; label?: unknown; mimeType?: unknown };
        if (typeof a.url !== "string" || !["image", "audio", "video", "document"].includes(String(a.kind)) || typeof a.label !== "string") return [];
        return [{ type: "attachment" as const, attachment: { url: a.url, kind: a.kind as "image" | "audio" | "video" | "document", label: a.label, ...(typeof a.mimeType === "string" ? { mimeType: a.mimeType } : {}) } }];
      }
      if (item.type === "canvas" && item.preview && typeof item.preview === "object" && !Array.isArray(item.preview)) {
        const preview = coerceCanvasPreview(item.preview);
        return preview ? [{ type: "canvas" as const, preview, rawText: typeof item.rawText === "string" ? item.rawText : null }] : [];
      }
      if (item.type === "text" && typeof item.text === "string" && isAssistant) return expandTextContent(item.text);
      if (item.type === "thinking" && typeof item.thinking === "string") return [{ type: "thinking", thinking: item.thinking }];
      return [{ type: (item.type as Extract<MessageContentItem, { type: "text" | "tool_call" | "tool_result" }>["type"]) || "text", text: item.text as string | undefined, name: item.name as string | undefined, args: resolveToolBlockArgs(item) }];
    });
  } else if (typeof m.text === "string") {
    content = isAssistant ? expandTextContent(m.text) : [{ type: "text", text: m.text }];
  }
  const replyTarget = isAssistant ? readAssistantReplyTarget(content) : null;
  if (isAssistant) content = content.filter(item => !isTextItem(item) || Boolean(item.text.trim()));
  return {
    role, content, timestamp: typeof m.timestamp === "number" ? m.timestamp : Date.now(),
    id: typeof m.id === "string" ? m.id : undefined,
    senderLabel: typeof m.senderLabel === "string" && m.senderLabel.trim() ? m.senderLabel.trim() : null,
    ...(replyTarget ? { replyTarget } : {}),
  };
}

export function normalizeRoleForGrouping(role: string): string {
  if (role === "user" || role === "User" || role === "assistant" || role === "system") return role;
  return ["toolresult", "tool_result", "tool", "function"].includes(role.toLowerCase()) ? "tool" : role;
}

export function isToolResultMessage(message: unknown): boolean {
  const role = typeof (message as Record<string, unknown>).role === "string" ? String((message as Record<string, unknown>).role).toLowerCase() : "";
  return role === "toolresult" || role === "tool_result";
}
