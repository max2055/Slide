import { createHash } from 'node:crypto';
import { compatibleMessageParts, acknowledgeMessageParts, readMessageParts, statusForStopReason, type SessionEntry, type PartBoundary, type PartStatus } from '@slide/agent-core';
import { buildToolPreview, boundedToolValue } from '@slide/agent-core/tool-stream';
import { redactSensitiveData, stableJson } from '../security/sensitive-data.js';
import { redactSensitiveText } from '../security/log-redaction.js';

export const messageContentHash = (content: unknown): string =>
  createHash('sha256').update(JSON.stringify(content ?? null)).digest('hex');

const HERTZBEAT_TEMPLATE_TOOL_NAMES = new Set([
  'slide_get_hertzbeat_template',
  'slide_preview_hertzbeat_template_change',
  'slide_apply_hertzbeat_template',
  'slide_rollback_hertzbeat_template',
]);
// Matches a complete YAML line whose entire value is a HertzBeat `^_^param^_^` placeholder token.
const HERTZBEAT_YAML_PLACEHOLDER_LINE_RE = /^([ \t-]*[A-Za-z0-9_.-]+[ \t]*:[ \t]*['"]?\^_\^[a-zA-Z0-9_.-]{1,64}\^_\^['"]?[ \t]*)$/gm;

/**
 * Redacts credential keys/patterns inside serialized tool-call arguments while
 * preserving the exact original JSON string byte-for-byte when no secrets are present.
 */
export function redactToolCallArguments(raw: string): string {
  if (!raw) return raw;
  try {
    const parsed = JSON.parse(raw);
    const redacted = redactSensitiveData(parsed);
    if (stableJson(redacted) === stableJson(parsed)) return raw;
    return JSON.stringify(redacted);
  } catch {
    const redacted = redactSensitiveText(raw);
    return redacted === raw ? raw : redacted;
  }
}

function redactHertzBeatTemplateText(text: string): string {
  if (!text.includes('^_^')) return redactSensitiveText(text);
  const placeholders: string[] = [];
  const masked = text.replace(HERTZBEAT_YAML_PLACEHOLDER_LINE_RE, (line) => {
    const token = `__HB_TPL_PLACEHOLDER_LINE_${placeholders.length}__`;
    placeholders.push(line);
    return token;
  });
  let redacted = redactSensitiveText(masked);
  for (let i = 0; i < placeholders.length; i++) {
    redacted = redacted.replace(`__HB_TPL_PLACEHOLDER_LINE_${i}__`, placeholders[i]);
  }
  return redacted;
}

function redactHertzBeatTemplateValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactHertzBeatTemplateText(value);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactHertzBeatTemplateValue(item, seen));
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry === 'string' && /^\^_\^[a-zA-Z0-9_.-]{1,64}\^_\^$/.test(entry.trim())) {
        result[key] = entry;
      } else {
        const probe = redactSensitiveData({ [key]: 'probe' }) as Record<string, unknown>;
        result[key] = probe[key] === '[REDACTED]' ? '[REDACTED]' : redactHertzBeatTemplateValue(entry, seen);
      }
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

function redactToolOutputString(raw: string, toolName?: string): string {
  if (!raw) return raw;
  if (!toolName || !HERTZBEAT_TEMPLATE_TOOL_NAMES.has(toolName)) {
    return redactToolCallArguments(raw);
  }
  try {
    const parsed = JSON.parse(raw);
    const redacted = redactHertzBeatTemplateValue(parsed);
    if (stableJson(redacted) === stableJson(parsed)) return raw;
    return JSON.stringify(redacted);
  } catch {
    const redacted = redactHertzBeatTemplateText(raw);
    return redacted === raw ? raw : redacted;
  }
}

function sanitizeToolCallsArray(calls: unknown): { value: unknown; changed: boolean } {
  if (!Array.isArray(calls)) return { value: calls, changed: false };
  let changed = false;
  const next = calls.map((call) => {
    if (!call || typeof call !== 'object') return call;
    const c = call as { function?: { arguments?: unknown } };
    if (!c.function || typeof c.function.arguments !== 'string') return call;
    const safeArgs = redactToolCallArguments(c.function.arguments);
    if (safeArgs === c.function.arguments) return call;
    changed = true;
    return { ...c, function: { ...c.function, arguments: safeArgs } };
  });
  return changed ? { value: next, changed: true } : { value: calls, changed: false };
}

function computeToolPreviews(content: unknown, toolCallId: string): { preview: string; projectedPreview: string } {
  let parsed: unknown = content;
  if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { /* plain */ } }
  const preview = buildToolPreview(parsed, toolCallId).text;
  let secondInput: unknown = preview;
  try { secondInput = JSON.parse(preview); } catch { /* truncated or plain */ }
  const projectedPreview = buildToolPreview(secondInput, toolCallId).text;
  return { preview, projectedPreview };
}

function sanitizePartsArray(
  parts: unknown,
  defaultToolName?: string,
  knownSafePreviews?: { toolCallId: string; preview: string; projectedPreview: string },
): { value: unknown; changed: boolean } {
  if (!Array.isArray(parts)) return { value: parts, changed: false };
  let changed = false;
  const next = parts.map((item) => {
    if (!item || typeof item !== 'object') return item;
    // Handles both MessagePart and ProjectionPart ({ messageId, part }) shapes.
    const wrapper = item as { part?: Record<string, unknown> };
    const part = wrapper.part && typeof wrapper.part === 'object' ? wrapper.part : (item as Record<string, unknown>);
    let partChanged = false;
    let nextPart: Record<string, unknown> = part;
    if (part.type === 'tool_call') {
      const call = part.call as { function?: { name?: unknown; arguments?: unknown } } | undefined;
      if (call?.function && typeof call.function.arguments === 'string') {
        const safeArgs = redactToolCallArguments(call.function.arguments);
        if (safeArgs !== call.function.arguments) {
          partChanged = true;
          nextPart = { ...nextPart, call: { ...call, function: { ...call.function, arguments: safeArgs } } };
        }
      }
      const tool = nextPart.tool as { name?: unknown; args?: unknown; preview?: { text?: unknown; [k: string]: unknown }; progress?: unknown } | undefined;
      if (tool && typeof tool === 'object') {
        let nextTool = tool;
        let toolChanged = false;
        const toolName = typeof tool.name === 'string' ? tool.name : typeof call?.function?.name === 'string' ? call.function.name : defaultToolName;
        if (tool.args !== undefined) {
          const safeToolArgs = redactSensitiveData(tool.args);
          if (stableJson(safeToolArgs) !== stableJson(tool.args)) {
            toolChanged = true;
            nextTool = { ...nextTool, args: safeToolArgs };
          }
        }
        if (tool.preview && typeof tool.preview === 'object' && typeof tool.preview.text === 'string') {
          const safePreviewText = redactToolOutputString(tool.preview.text, toolName);
          if (safePreviewText !== tool.preview.text) {
            toolChanged = true;
            nextTool = { ...nextTool, preview: { ...tool.preview, text: safePreviewText } };
          }
        }
        if (tool.progress !== undefined) {
          const safeProgress = redactSensitiveData(tool.progress);
          if (stableJson(safeProgress) !== stableJson(tool.progress)) {
            toolChanged = true;
            nextTool = { ...nextTool, progress: safeProgress };
          }
        }
        if (toolChanged) {
          partChanged = true;
          nextPart = { ...nextPart, tool: nextTool };
        }
      }
    } else if (part.type === 'tool_input' && typeof part.text === 'string') {
      const safeText = redactToolCallArguments(part.text);
      if (safeText !== part.text) {
        partChanged = true;
        nextPart = { ...nextPart, text: safeText };
      }
    } else if (part.type === 'tool_result' && part.content !== undefined && part.content !== null) {
      const toolName = typeof part.name === 'string' ? part.name : defaultToolName;
      if (typeof part.content === 'string') {
        const isSafePreview = knownSafePreviews
          && part.toolCallId === knownSafePreviews.toolCallId
          && (part.content === knownSafePreviews.preview || part.content === knownSafePreviews.projectedPreview);
        if (!isSafePreview) {
          const safeContent = redactToolOutputString(part.content, toolName);
          if (safeContent !== part.content) {
            partChanged = true;
            nextPart = { ...nextPart, content: safeContent };
          }
        }
      } else {
        const safeContent = redactSensitiveData(part.content);
        if (stableJson(safeContent) !== stableJson(part.content)) {
          partChanged = true;
          nextPart = { ...nextPart, content: safeContent };
        }
      }
    }
    if (!partChanged) return item;
    changed = true;
    return wrapper.part && typeof wrapper.part === 'object' ? { ...item, part: nextPart } : nextPart;
  });
  return changed ? { value: next, changed: true } : { value: parts, changed: false };
}

export interface PersistedSanitizeOptions {
  /**
   * Preserve top-level `tool_calls[].function.arguments` and checkpoint pending/rejected
   * tool call arguments for model context when trusted intranet direct-credential mode is enabled.
   * Display `messageParts`, projections, and `role === 'tool'` outputs are ALWAYS redacted.
   */
  preservePlaintextToolCallArgs?: boolean;
  /** Preserve `context_summary_v1.markdown` inside internal checkpoints for model context. */
  preserveCompactionCredentials?: boolean;
}

/**
 * Strips plaintext credential arguments and tool outputs from persisted tool-call
 * and tool-result entries (top-level `tool_calls`, `role === 'tool'` content, and
 * embedded `messageParts`) without altering non-secret entries or user chat text.
 */
export function sanitizePersistedToolEntry<T extends SessionEntry>(entry: T, options?: PersistedSanitizeOptions): T {
  let changed = false;
  let next: T = entry;
  const oldContentHash = entry.role === 'tool' ? messageContentHash(entry.content) : undefined;
  let contentChanged = false;
  if (entry.role === 'tool' && typeof entry.content === 'string') {
    const safeContent = redactToolOutputString(entry.content, entry.name);
    if (safeContent !== entry.content) {
      changed = true;
      contentChanged = true;
      next = { ...next, content: safeContent };
    }
  }
  if (!options?.preservePlaintextToolCallArgs && entry.tool_calls?.length) {
    const res = sanitizeToolCallsArray(entry.tool_calls);
    if (res.changed) {
      changed = true;
      next = { ...next, tool_calls: res.value as T['tool_calls'] };
    }
  }
  if (next.messageParts?.parts?.length) {
    const knownSafePreviews = next.role === 'tool' && next.tool_call_id
      ? { toolCallId: next.tool_call_id, ...computeToolPreviews(next.content, next.tool_call_id) }
      : undefined;
    const res = sanitizePartsArray(next.messageParts.parts, entry.name, knownSafePreviews);
    const shouldRehash = contentChanged && next.messageParts.contentHash === oldContentHash;
    if (res.changed || shouldRehash) {
      changed = true;
      next = {
        ...next,
        messageParts: {
          ...next.messageParts,
          ...(res.changed ? { parts: res.value as NonNullable<T['messageParts']>['parts'] } : {}),
          ...(shouldRehash ? { contentHash: messageContentHash(next.content) } : {}),
        },
      };
    }
  }
  return changed ? next : entry;
}

function sanitizeProjectionObject(proj: unknown): { value: unknown; changed: boolean } {
  if (!proj || typeof proj !== 'object' || Array.isArray(proj)) return { value: proj, changed: false };
  const record = proj as Record<string, unknown>;
  if (!Array.isArray(record.parts)) return { value: proj, changed: false };
  const res = sanitizePartsArray(record.parts);
  return res.changed ? { value: { ...record, parts: res.value }, changed: true } : { value: proj, changed: false };
}

/**
 * Strips plaintext credentials from persisted runtime checkpoint fields
 * (`assistantMessage`, `completedToolResults`, `pendingToolCalls`, `rejectedToolCalls`,
 * and projection snapshots) while leaving non-secret checkpoints untouched.
 */
export function sanitizePersistedCheckpoint(checkpoint: Record<string, unknown>, options?: PersistedSanitizeOptions): Record<string, unknown> {
  let changed = false;
  let next: Record<string, unknown> = checkpoint;
  const assign = (key: string, value: unknown) => {
    if (!changed) { next = { ...checkpoint }; changed = true; }
    next[key] = value;
  };
  for (const key of ['assistantMessage', 'assistant_message'] as const) {
    const msg = checkpoint[key];
    if (msg && typeof msg === 'object' && !Array.isArray(msg)) {
      const sanitized = sanitizePersistedToolEntry(msg as SessionEntry, options);
      if (sanitized !== msg) assign(key, sanitized);
    }
  }
  for (const key of ['completedToolResults', 'completed_tool_results'] as const) {
    const list = checkpoint[key];
    if (Array.isArray(list)) {
      let listChanged = false;
      const sanitizedList = list.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        const sanitized = sanitizePersistedToolEntry(item as SessionEntry, options);
        if (sanitized !== item) listChanged = true;
        return sanitized;
      });
      if (listChanged) assign(key, sanitizedList);
    }
  }
  if (!options?.preservePlaintextToolCallArgs) {
    for (const key of ['pendingToolCalls', 'pending_tool_calls', 'rejectedToolCalls', 'rejected_tool_calls'] as const) {
      const res = sanitizeToolCallsArray(checkpoint[key]);
      if (res.changed) assign(key, res.value);
    }
  }
  for (const key of ['message_projection_v1', 'message_projection_anchor_v1'] as const) {
    const res = sanitizeProjectionObject(checkpoint[key]);
    if (res.changed) assign(key, res.value);
  }
  const summaryRec = checkpoint.context_summary_v1;
  if (!options?.preserveCompactionCredentials && summaryRec && typeof summaryRec === 'object' && !Array.isArray(summaryRec)) {
    const rec = summaryRec as { schemaVersion?: unknown; markdown?: unknown; preservedPlaintextCredentials?: unknown };
    if (rec.preservedPlaintextCredentials === true) {
      if (!changed) { next = { ...checkpoint }; changed = true; }
      delete next.context_summary_v1;
    } else if (rec.schemaVersion === 2 && typeof rec.markdown === 'string') {
      const safeMarkdown = redactSensitiveText(rec.markdown);
      if (safeMarkdown !== rec.markdown) assign('context_summary_v1', { ...rec, markdown: safeMarkdown });
    }
  }
  return next;
}

export function persistedMessageParts(
  entry: SessionEntry,
  kind: 'mysql' | 'checkpoint' | 'jsonl' = 'mysql',
  requestedStatus?: PartStatus,
  options?: PersistedSanitizeOptions,
): SessionEntry {
  const sanitizedEntry = entry.role === 'user' ? entry : sanitizePersistedToolEntry(entry, options);
  entry = { ...sanitizedEntry, runId: sanitizedEntry.runId ?? `legacy_run_${sanitizedEntry.id}`, turnId: sanitizedEntry.turnId ?? `legacy_turn_${sanitizedEntry.id}` };
  const stop = entry.metadata?.stopReason ?? (entry.messageParts?.status === 'failed' || entry.messageParts?.status === 'discarded' ? entry.messageParts.status : undefined);
  const boundary: PartBoundary = { status: requestedStatus ?? statusForStopReason(stop), durable: { kind, reference: entry.id! } };
  const scrubDisplayParts = (target: SessionEntry): SessionEntry => {
    if (!target.messageParts?.parts?.length) return target;
    const knownSafePreviews = target.role === 'tool' && target.tool_call_id
      ? { toolCallId: target.tool_call_id, ...computeToolPreviews(target.content, target.tool_call_id) }
      : undefined;
    const res = sanitizePartsArray(target.messageParts.parts, target.name, knownSafePreviews);
    if (!res.changed) return target;
    return {
      ...target,
      messageParts: {
        ...target.messageParts,
        parts: res.value as NonNullable<SessionEntry['messageParts']>['parts'],
      },
    };
  };
  try {
    const result = acknowledgeMessageParts(entry, boundary);
    const doc = result.messageParts;
    const expectedHash = messageContentHash(entry.content);
    if (doc.contentHash === undefined) doc.contentHash = expectedHash;
    if (kind === 'checkpoint') {
      if (doc.projectionMessageId === undefined && doc.runId === entry.runId
        && (doc.turnId === entry.turnId || (entry.role === 'tool' && doc.turnId === entry.runId))
        && doc.parts.every((part, i) => part.id === `${entry.id}/part/${i}` && part.sourceMessageId === undefined)) {
        doc.turnId = entry.turnId; doc.projectionMessageId = entry.id;
        doc.parts = doc.parts.map(part => ({ ...part, sourceMessageId: entry.id, generation: part.generation ?? 'ended' }));
      }
      if (doc.parts.length) {
        for (const key of ['attempt', 'sourceRequestId'] as const) {
          const v = doc.parts[0][key];
          if (doc[key] === undefined && v !== undefined && doc.parts.every(part => part[key] === v)) Object.assign(doc, { [key]: v });
        }
      }
      if (entry.role === 'tool' && doc.contentHash === expectedHash) {
        let content: unknown = entry.content;
        if (typeof content === 'string') { try { content = JSON.parse(content); } catch { /* plain */ } }
        const preview = buildToolPreview(content, entry.tool_call_id ?? '').text;
        let secondInput: unknown = preview;
        try { secondInput = JSON.parse(preview); } catch { /* truncated or plain */ }
        const projectedPreview = buildToolPreview(secondInput, entry.tool_call_id ?? '').text;
        doc.parts = doc.parts.map(part =>
          part.type === 'tool_result' && part.toolCallId === entry.tool_call_id && (part.content === preview || part.content === projectedPreview)
            ? { ...part, content: entry.content }
            : part
        );
      }
      if (entry.role === 'assistant') {
        doc.parts = doc.parts.map(part => {
          if (part.type !== 'tool_call') return part;
          const call = entry.tool_calls?.find(c => c.id === part.call.id);
          if (!call || call.function.name !== part.call.function.name || call.type !== part.call.type) return part;
          const safeCallArgs = redactToolCallArguments(call.function.arguments);
          const safePartArgs = redactToolCallArguments(part.call.function.arguments);
          // Never un-redact credential-bearing arguments back into persisted messageParts.
          if (safeCallArgs !== call.function.arguments || safePartArgs !== part.call.function.arguments) {
            return { ...part, call: { ...part.call, function: { ...part.call.function, arguments: safeCallArgs } } };
          }
          let args: unknown = safeCallArgs;
          try { args = JSON.parse(safeCallArgs); } catch { /* plain */ }
          const safe = boundedToolValue(args, redactSensitiveText);
          const preview = typeof safe === 'string' ? safe : JSON.stringify(safe);
          return safePartArgs === preview ? { ...part, call: { ...part.call, function: { ...part.call.function, arguments: safeCallArgs } } } : part;
        });
      }
    }
    const stopReason = entry.metadata?.stopReason;
    if (stopReason) result.messageParts.runTerminal = stopReason === 'completed' ? 'completed' : stopReason === 'cancelled' ? 'cancelled' : stopReason === 'timed_out' ? 'timed_out' : stopReason === 'max_iterations' ? 'partial' : 'failed';
    return scrubDisplayParts(result);
  } catch { return scrubDisplayParts(compatibleMessageParts(entry, boundary)); }
}

export function recordMessageParts(row: { message_id: string; role: SessionEntry['role']; content: string; metadata?: unknown; created_at?: unknown }, fallback?: { runId: string; turnId: string }): SessionEntry {
  let metadata: Record<string, unknown> = {};
  try { metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata as Record<string, unknown>) ?? {}; } catch { /* plain */ }
  const candidate = metadata.messageParts as SessionEntry['messageParts'];
  const expectedHash = messageContentHash(row.content);
  let doc: SessionEntry['messageParts'];
  try { if (candidate?.id === row.message_id && candidate.role === row.role && candidate.contentHash === expectedHash) doc = readMessageParts(candidate); } catch { /* re-derive */ }
  const entry = {
    id: row.message_id, role: row.role, content: row.content, source: 'fact',
    runId: typeof metadata.canonicalRunId === 'string' ? metadata.canonicalRunId : doc?.runId ?? fallback?.runId ?? `legacy_run_${row.message_id}`,
    turnId: typeof metadata.canonicalTurnId === 'string' ? metadata.canonicalTurnId : doc?.turnId ?? fallback?.turnId ?? `legacy_turn_${row.message_id}`,
    ...(row.created_at ? { timestamp: new Date(row.created_at as string).toISOString() } : {}),
    ...(metadata.stopReason ? { metadata: { stopReason: metadata.stopReason } } : {}),
    ...(doc ? { messageParts: doc } : {}),
  } as SessionEntry;
  return doc ? structuredClone(entry) : persistedMessageParts(entry);
}
