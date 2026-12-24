import type { NormalizedToolEvent, ToolPhase, ToolOutcome, ToolPreview } from '../../../../packages/agent-core/src/tool-stream.js';
import { formatUnknownText, truncateText } from "./format.ts";

const TOOL_STREAM_LIMIT = 50;
const TOOL_STREAM_THROTTLE_MS = 80;
const TOOL_OUTPUT_CHAR_LIMIT = 120_000;
const PHASE_RANK: ToolPhase[] = ['planned', 'queued', 'running', 'settled', 'persisted'];

export type AgentEventPayload = {
  runId: string;
  seq: number;
  stream: string;
  ts: number;
  sessionKey?: string;
  data: Record<string, unknown>;
};

export type ToolStreamEntry = {
  toolCallId: string;
  runId: string;
  sessionKey?: string;
  name: string;
  args?: unknown;
  output?: string;
  phase?: ToolPhase;
  outcome?: ToolOutcome;
  preview?: ToolPreview;
  progress?: Record<string, unknown>;
  settledAt?: number;
  persistedAt?: number;
  startedAt?: number;
  createdAt?: number;
  updatedAt: number;
  message: Record<string, unknown>;
};

type ToolStreamHost = {
  sessionKey: string;
  chatRunId: string | null;
  chatStream: string | null;
  chatStreamStartedAt: number | null;
  chatStreamSegments: Array<{ text: string; ts: number; partId?: string; beforeToolCallId?: string }>;
  chatStreamPartId?: string;
  toolStreamById: Map<string, ToolStreamEntry>;
  toolStreamOrder: string[];
  chatToolMessages: Record<string, unknown>[];
  toolStreamSyncTimer: number | null;
};

function extractToolOutputText(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.text === "string") return record.text;
  if (!Array.isArray(record.content)) return null;
  const parts = record.content
    .map((item) =>
      item && typeof item === "object" && (item as Record<string, unknown>).type === "text" &&
      typeof (item as Record<string, unknown>).text === "string"
        ? ((item as Record<string, unknown>).text as string)
        : null,
    )
    .filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join("\n") : null;
}

function formatToolOutput(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else {
    const contentText = extractToolOutputText(value);
    if (contentText) {
      text = contentText;
    } else {
      try {
        text = JSON.stringify(value, null, 2);
      } catch {
        text = formatUnknownText(value);
      }
    }
  }
  const truncated = truncateText(text, TOOL_OUTPUT_CHAR_LIMIT);
  return truncated.truncated
    ? `${truncated.text}\n\n… truncated (${truncated.total} chars, showing first ${truncated.text.length}).`
    : truncated.text;
}

function buildToolStreamMessage(entry: ToolStreamEntry): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [
    { type: "toolcall", id: entry.toolCallId, name: entry.name, arguments: entry.args ?? {} },
  ];
  if (entry.output) {
    content.push({
      type: "toolresult",
      toolCallId: entry.toolCallId,
      isError: entry.outcome !== "ok",
      name: entry.name,
      text: entry.output,
    });
  }
  return {
    role: "assistant",
    toolCallId: entry.toolCallId,
    runId: entry.runId,
    content,
    timestamp: entry.createdAt,
    toolPhase: entry.phase,
    toolOutcome: entry.outcome,
    toolStartedAt: entry.startedAt,
    toolSettledAt: entry.settledAt,
    toolPersistedAt: entry.persistedAt,
    toolProgress: entry.progress,
    toolPreview: entry.preview,
  };
}

function trimToolStream(host: ToolStreamHost) {
  if (host.toolStreamOrder.length <= TOOL_STREAM_LIMIT) return;
  for (const id of host.toolStreamOrder.splice(0, host.toolStreamOrder.length - TOOL_STREAM_LIMIT)) {
    host.toolStreamById.delete(id);
  }
}

export function flushToolStreamSync(host: ToolStreamHost) {
  if (host.toolStreamSyncTimer != null) {
    clearTimeout(host.toolStreamSyncTimer);
    host.toolStreamSyncTimer = null;
  }
  host.chatToolMessages = host.toolStreamOrder
    .map((id) => host.toolStreamById.get(id)?.message)
    .filter((msg): msg is Record<string, unknown> => Boolean(msg));
}

export function scheduleToolStreamSync(host: ToolStreamHost, force = false) {
  if (force) {
    flushToolStreamSync(host);
    return;
  }
  if (host.toolStreamSyncTimer == null) {
    host.toolStreamSyncTimer = window.setTimeout(
      () => flushToolStreamSync(host),
      TOOL_STREAM_THROTTLE_MS,
    );
  }
}

export function resetToolStream(host: ToolStreamHost) {
  (host as unknown as Record<string, unknown>).chatMessageProjection = null;
  if (host.toolStreamSyncTimer != null) {
    clearTimeout(host.toolStreamSyncTimer);
    host.toolStreamSyncTimer = null;
  }
  host.toolStreamById?.clear();
  host.toolStreamOrder = [];
  host.chatToolMessages = [];
  host.chatStreamSegments = [];
}

export function handleAgentEvent(host: ToolStreamHost, payload?: AgentEventPayload) {
  if (!payload || payload.stream !== "tool") return;
  const sessionKey = typeof payload.sessionKey === "string" ? payload.sessionKey : undefined;
  if (sessionKey && sessionKey !== host.sessionKey) return;
  const data = payload.data ?? {};
  if (typeof data.toolCallId !== 'string' || !data.toolCallId || typeof data.name !== 'string') return;
  const legacyPhase = data.phase;
  if (!['start', 'update', 'result'].includes(String(legacyPhase))) return;
  handleToolStreamEvent(host, {
    toolCallId: data.toolCallId,
    name: data.name,
    startedAt: legacyPhase === 'start' ? payload.ts : undefined,
    phase: legacyPhase === 'result' ? 'settled' : 'running',
    occurredAt: payload.ts,
    outcome: legacyPhase === 'result' ? (data.isError ? 'error' : 'ok') : undefined,
    args: legacyPhase === 'start' ? (data.args as Record<string, unknown>) : undefined,
    preview:
      legacyPhase !== 'start'
        ? { kind: 'text', text: (formatToolOutput(legacyPhase === 'update' ? data.partialResult : data.result) ?? '').slice(0, 4096), truncated: false }
        : undefined,
  }, payload.runId, sessionKey);
}

/** Native events arrive typed and validated by the sole wire normalization entry. */
export function handleToolStreamEvent(host: ToolStreamHost, event: NormalizedToolEvent, runId: string, sessionKey?: string) {
  if (sessionKey && sessionKey !== host.sessionKey) return;
  const { toolCallId, name, phase, occurredAt } = event;
  let entry = host.toolStreamById.get(toolCallId);
  if (entry && entry.runId !== runId) return;
  // Terminal tool facts cannot be regressed by duplicate or late progress/start.
  if (entry && (entry.phase === 'persisted' || entry.phase === 'settled') && phase !== 'persisted') return;
  if (entry?.phase && PHASE_RANK.indexOf(phase) < PHASE_RANK.indexOf(entry.phase)) return;
  if (!entry) {
    if (host.chatStream?.trim()) {
      host.chatStreamSegments = [
        ...host.chatStreamSegments,
        { text: host.chatStream, ts: occurredAt, partId: host.chatStreamPartId, beforeToolCallId: toolCallId },
      ];
      host.chatStream = null;
      host.chatStreamStartedAt = null;
    }
    entry = { toolCallId, runId, sessionKey, name, createdAt: occurredAt, updatedAt: occurredAt, message: {} };
    host.toolStreamById.set(toolCallId, entry);
    host.toolStreamOrder.push(toolCallId);
  }
  entry.name = name;
  entry.phase = phase;
  entry.updatedAt = occurredAt;
  if (event.args !== undefined) entry.args = event.args;
  if (event.preview) { entry.preview = event.preview; entry.output = event.preview.text; }
  if (event.progress) entry.progress = event.progress;
  if (event.outcome) entry.outcome = event.outcome;
  if (event.startedAt !== undefined && entry.startedAt === undefined) entry.startedAt = event.startedAt;
  if (phase === 'settled') entry.settledAt = occurredAt;
  if (phase === 'persisted') entry.persistedAt = occurredAt;
  entry.message = buildToolStreamMessage(entry);
  trimToolStream(host);
  scheduleToolStreamSync(host, phase === 'settled' || phase === 'persisted');
}
