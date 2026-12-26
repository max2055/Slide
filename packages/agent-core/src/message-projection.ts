import { readMessageParts, type MessagePart, type MessageParts, type PartBoundary } from './message-parts.js';
import type { NormalizedToolEvent, ToolPhase } from './tool-stream.js';
import { boundedToolValue, buildToolPreview } from './tool-stream.js';

export type RunPhase = 'preparing' | 'waiting_model' | 'generating' | 'tools' | 'approval' | 'retrying' | 'saving';
export type RunTerminal = 'completed' | 'partial' | 'cancelled' | 'timed_out' | 'failed';
export interface ProjectedPart { messageId: string; part: MessagePart; factMessageId?: string; }
export interface ProjectionAnchor { id: string; parts: ProjectedPart[]; }
export interface MessageProjection {
  version: 1; runId: string; attempt: number; sequence: number; phase: RunPhase;
  runState?: 'running' | 'saving' | RunTerminal; parts: ProjectedPart[];
  anchorId?: string; terminal?: RunTerminal; error?: string; durable?: PartBoundary['durable'];
}
export type ProjectionOperation =
  | { type: 'run.status'; phase: RunPhase }
  | { type: 'part.start'; messageId: string; part: MessagePart }
  | { type: 'part.append' | 'part.replace'; partId: string; text: string }
  | { type: 'part.end'; partId: string }
  | { type: 'tool.state' | 'tool.progress'; messageId: string; partId: string; event: NormalizedToolEvent; durable?: PartBoundary['durable'] }
  | { type: 'stream.reset'; anchor: ProjectionAnchor }
  | { type: 'parts.persisted'; documents: ProjectionDocument[] }
  | { type: 'stream.snapshot'; snapshot: MessageProjection }
  | { type: 'run.terminal'; outcome: RunTerminal; durable?: PartBoundary['durable']; error?: string };
export interface ProjectionFrame { version: 1; runId: string; attempt: number; sequence: number; operations: ProjectionOperation[]; }
export type ProjectionDocument = Omit<MessageParts, 'contentHash'>;

export function projectionDocuments(documents: MessageParts[]): ProjectionDocument[] {
  return documents.map(value => {
    const doc = readMessageParts(value);
    return {
      version: doc.version,
      id: doc.id,
      role: doc.role,
      source: doc.source,
      status: doc.status,
      ...(doc.runId !== undefined ? { runId: doc.runId } : {}),
      ...(doc.turnId !== undefined ? { turnId: doc.turnId } : {}),
      ...(doc.projectionMessageId !== undefined ? { projectionMessageId: doc.projectionMessageId } : {}),
      ...(doc.runTerminal !== undefined ? { runTerminal: doc.runTerminal } : {}),
      ...(doc.durable !== undefined ? { durable: structuredClone(doc.durable) } : {}),
      ...(doc.attempt !== undefined ? { attempt: doc.attempt } : {}),
      ...(doc.sourceRequestId !== undefined ? { sourceRequestId: doc.sourceRequestId } : {}),
      parts: doc.parts.map(displayPart),
    };
  });
}

function displayPart(value: MessagePart): MessagePart {
  const part = structuredClone(value);
  if (part.type === 'tool_result') {
    let content = part.content;
    if (typeof content === 'string') { try { content = JSON.parse(content); } catch { /* plain */ } }
    part.content = buildToolPreview(content, part.toolCallId).text;
  }
  if (part.type === 'tool_call') {
    let args: unknown = part.call.function.arguments;
    try { args = JSON.parse(part.call.function.arguments); } catch { /* legacy */ }
    const safe = boundedToolValue(args);
    part.call.function.arguments = typeof safe === 'string' ? safe : JSON.stringify(safe);
  }
  return part;
}

const phases: RunPhase[] = ['preparing', 'waiting_model', 'generating', 'tools', 'approval', 'retrying', 'saving'];
const terminal: RunTerminal[] = ['completed', 'partial', 'cancelled', 'timed_out', 'failed'];
const ranks: ToolPhase[] = ['planned', 'queued', 'running', 'settled', 'persisted'];
const identity = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 512;
const ordinal = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const evidence = (v: PartBoundary['durable']) => !!v && ['jsonl', 'mysql', 'checkpoint'].includes(v.kind) && identity(v.reference);
const confirmed = (p: MessagePart) => !!p.durable || p.tool?.phase === 'settled' || p.tool?.phase === 'persisted';
const validToolEvent = (e: NormalizedToolEvent | undefined, durable?: PartBoundary['durable']) => Boolean(
  e && identity(e.toolCallId) && identity(e.name) && ranks.includes(e.phase) && Number.isFinite(e.occurredAt) && e.occurredAt >= 0
  && (e.outcome === undefined || ['ok', 'error', 'cancelled', 'unknown'].includes(e.outcome))
  && (e.phase !== 'persisted' || evidence(durable)),
);

export function createMessageProjection(runId: string): MessageProjection {
  if (!identity(runId)) throw new Error('INVALID_PROJECTION_RUN');
  return { version: 1, runId, attempt: 0, sequence: 0, phase: 'preparing', runState: 'running', parts: [] };
}

function validatePart(entry: ProjectedPart): void {
  if (!identity(entry?.messageId)) throw new Error('INVALID_PROJECTION_PART');
  readMessageParts({ version: 1, id: entry.messageId, role: 'assistant', source: 'fact', status: 'partial', parts: [entry.part] });
  if (entry.part.tool && !validToolEvent(entry.part.tool, entry.part.durable)) throw new Error('INVALID_PROJECTION_TOOL');
}

function validateParts(parts: ProjectedPart[]): void {
  if (!Array.isArray(parts)) throw new Error('INVALID_PROJECTION_PARTS');
  const ids = new Set<string>();
  for (const entry of parts) { validatePart(entry); if (ids.has(entry.part.id)) throw new Error('DUPLICATE_PROJECTION_PART'); ids.add(entry.part.id); }
}

export function assertValidMessageProjection(value: unknown): MessageProjection {
  const s = value as MessageProjection;
  if (!s || s.version !== 1 || !identity(s.runId) || !ordinal(s.attempt) || !ordinal(s.sequence)
    || !phases.includes(s.phase) || (s.runState !== undefined && !['running', 'saving', ...terminal].includes(s.runState))
    || (s.terminal !== undefined && !terminal.includes(s.terminal))
    || (s.terminal === 'completed' && !evidence(s.durable))) throw new Error('INVALID_PROJECTION_SNAPSHOT');
  validateParts(s.parts);
  return s;
}

export function validMessageProjection(value: unknown, runId?: string): value is MessageProjection {
  try { const s = assertValidMessageProjection(value); return runId === undefined || s.runId === runId; } catch { return false; }
}
export const restoreMessageProjection = (value: unknown): MessageProjection => structuredClone(assertValidMessageProjection(value));

function validateOperation(op: ProjectionOperation, runId: string): void {
  if (!op || typeof op !== 'object') throw new Error('INVALID_PROJECTION_OP');
  switch (op.type) {
    case 'run.status': if (!phases.includes(op.phase)) throw new Error('INVALID_PROJECTION_PHASE'); break;
    case 'part.start': validatePart(op); if (op.part.status !== 'partial' || op.part.durable || op.part.generation === 'ended') throw new Error('INVALID_PROJECTION_START'); break;
    case 'part.append': case 'part.replace': if (!identity(op.partId) || typeof op.text !== 'string') throw new Error('INVALID_PROJECTION_TEXT'); break;
    case 'part.end': if (!identity(op.partId)) throw new Error('INVALID_PROJECTION_END'); break;
    case 'tool.state': case 'tool.progress': if (!identity(op.partId) || !identity(op.messageId) || !validToolEvent(op.event, op.durable)) throw new Error('INVALID_PROJECTION_TOOL'); break;
    case 'stream.reset': if (!identity(op.anchor?.id)) throw new Error('INVALID_PROJECTION_ANCHOR'); validateParts(op.anchor.parts); break;
    case 'parts.persisted':
      if (!Array.isArray(op.documents)) throw new Error('INVALID_PROJECTION_FACTS');
      for (const doc of op.documents) { readMessageParts(doc); if (doc.runId !== runId || !evidence(doc.durable)) throw new Error('INVALID_PROJECTION_FACTS'); }
      break;
    case 'stream.snapshot': if (!validMessageProjection(op.snapshot, runId)) throw new Error('INVALID_PROJECTION_RUN'); break;
    case 'run.terminal': if (!terminal.includes(op.outcome) || (op.outcome === 'completed' && !evidence(op.durable))) throw new Error('INVALID_PROJECTION_TERMINAL'); break;
    default: throw new Error('INVALID_PROJECTION_OP');
  }
}

export function validProjectionFrame(value: unknown, runId: string): value is ProjectionFrame {
  const f = value as ProjectionFrame;
  if (!f || f.version !== 1 || f.runId !== runId || !ordinal(f.attempt) || !ordinal(f.sequence) || !Array.isArray(f.operations)) return false;
  try { f.operations.forEach(op => validateOperation(op, runId)); } catch { return false; }
  return true;
}

export function reduceMessageProjection(state: MessageProjection, value: unknown): MessageProjection {
  const frame = value as ProjectionFrame;
  if (!frame || frame.version !== 1 || frame.runId !== state.runId || !ordinal(frame.attempt) || !ordinal(frame.sequence)
    || !Array.isArray(frame.operations) || state.terminal || frame.attempt < state.attempt || frame.sequence <= state.sequence) return state;
  try { frame.operations.forEach(op => validateOperation(op, state.runId)); } catch { return state; }
  const next: MessageProjection = { ...state, attempt: frame.attempt, sequence: frame.sequence, parts: state.parts.slice() };
  for (const op of frame.operations) {
    if (next.terminal) break;
    switch (op.type) {
      case 'run.status': next.phase = op.phase; next.runState = op.phase === 'saving' ? 'saving' : 'running'; break;
      case 'part.start':
        if (!next.parts.some(p => p.part.id === op.part.id)) next.parts.push({ messageId: op.messageId, part: { ...structuredClone(op.part), generation: 'open' } });
        break;
      case 'part.append': case 'part.replace': {
        const idx = next.parts.findIndex(p => p.part.id === op.partId);
        if (idx < 0) break;
        const row = next.parts[idx], p = row.part;
        if (p.generation !== 'open' || p.durable || p.status !== 'partial' || !['text', 'reasoning', 'tool_input', 'runtime_notice'].includes(p.type) || !('text' in p)) break;
        next.parts[idx] = { ...row, part: { ...p, text: op.type === 'part.append' ? (p.text ?? '') + op.text : op.text } };
        break;
      }
      case 'part.end': {
        const idx = next.parts.findIndex(p => p.part.id === op.partId);
        if (idx >= 0 && next.parts[idx].part.generation === 'open') next.parts[idx] = { ...next.parts[idx], part: { ...next.parts[idx].part, generation: 'ended' } };
        break;
      }
      case 'tool.state': case 'tool.progress': {
        const e = op.event, existingIdx = next.parts.findIndex(p => p.part.id === op.partId), existingRow = existingIdx >= 0 ? next.parts[existingIdx] : undefined;
        if (existingRow && (existingRow.messageId !== op.messageId || existingRow.part.type !== 'tool_call' || existingRow.part.call.id !== e.toolCallId)) break;
        const prior = existingRow?.part.tool;
        if (prior && (prior.name !== e.name || (prior.outcome !== undefined && e.outcome !== undefined && prior.outcome !== e.outcome))) break;
        if (prior?.phase === 'persisted') {
          if (e.phase === 'persisted' && prior.persistedAt === undefined && existingRow) next.parts[existingIdx] = { ...existingRow, part: { ...existingRow.part, tool: { ...prior, persistedAt: e.occurredAt } } };
          break;
        }
        if (prior && (ranks.indexOf(e.phase) < ranks.indexOf(prior.phase) || (['settled', 'persisted'].includes(prior.phase) && e.phase !== 'persisted'))) break;
        const baseRow: ProjectedPart = existingRow
          ? { ...existingRow, part: { ...existingRow.part, ...(existingRow.part.type === 'tool_call' ? { call: { ...existingRow.part.call, function: { ...existingRow.part.call.function } } } : {}) } }
          : { messageId: op.messageId, part: { id: op.partId, type: 'tool_call', source: 'fact', status: 'partial', generation: 'ended', call: { id: e.toolCallId, type: 'function', function: { name: e.name, arguments: JSON.stringify(e.args ?? {}) } } } };
        baseRow.part.tool = { ...prior, ...structuredClone(e), outcome: e.outcome ?? prior?.outcome, args: e.args ?? prior?.args, preview: e.preview ?? prior?.preview, progress: e.progress ?? prior?.progress, startedAt: prior?.startedAt ?? e.startedAt, settledAt: prior?.settledAt ?? (e.phase === 'settled' ? e.occurredAt : undefined), persistedAt: prior?.persistedAt ?? (e.phase === 'persisted' ? e.occurredAt : undefined) };
        if (baseRow.part.type === 'tool_call' && e.args) baseRow.part.call.function.arguments = JSON.stringify(e.args);
        if (e.phase === 'persisted') { baseRow.part.durable = structuredClone(op.durable); baseRow.part.status = 'completed'; }
        if (existingIdx >= 0) next.parts[existingIdx] = baseRow; else next.parts.push(baseRow);
        if (next.parts.some(p => p.part.type === 'tool_input' && p.part.toolCallId === e.toolCallId)) next.parts = next.parts.filter(p => p.part.type !== 'tool_input' || p.part.toolCallId !== e.toolCallId);
        break;
      }
      case 'stream.reset': {
        const kept = next.parts.filter(p => confirmed(p.part));
        next.parts = structuredClone(op.anchor.parts).map(p => kept.find(k => k.part.id === p.part.id) ?? p);
        for (const p of kept) if (!next.parts.some(a => a.part.id === p.part.id)) {
          const orig = state.parts.findIndex(a => a.part.id === p.part.id);
          const succ = state.parts.slice(orig + 1).find(a => next.parts.some(n => n.part.id === a.part.id));
          const pred = state.parts.slice(0, orig).reverse().find(a => next.parts.some(n => n.part.id === a.part.id));
          const index = pred ? next.parts.findIndex(a => a.part.id === pred.part.id) + 1 : succ ? next.parts.findIndex(a => a.part.id === succ.part.id) : 0;
          next.parts.splice(index, 0, p);
        }
        next.anchorId = op.anchor.id; next.phase = 'retrying'; next.runState = 'running';
        break;
      }
      case 'parts.persisted': {
        for (const doc of op.documents) for (const part of doc.parts) {
          const row: ProjectedPart = { messageId: part.sourceMessageId ?? doc.projectionMessageId ?? doc.id, factMessageId: doc.id, part: { ...displayPart(part), generation: 'ended' as const } };
          const i = next.parts.findIndex(p => p.part.id === part.id);
          const priorTool = next.parts[i]?.part.tool;
          if (priorTool && (!row.part.tool || ranks.indexOf(priorTool.phase) >= ranks.indexOf(row.part.tool.phase))) row.part.tool = structuredClone(priorTool);
          if (row.part.tool?.phase === 'settled' && row.part.status === 'completed') row.part.tool.phase = 'persisted';
          if (i < 0) next.parts.push(row); else if (!next.parts[i].part.durable || next.parts[i].part.status !== 'completed') next.parts[i] = row;
        }
        break;
      }
      case 'stream.snapshot': {
        const restored = restoreMessageProjection(op.snapshot);
        if (restored.attempt < state.attempt || restored.sequence < state.sequence) break;
        const kept = next.parts.filter(p => confirmed(p.part));
        Object.assign(next, restored, { sequence: frame.sequence, attempt: frame.attempt });
        for (const p of kept) { const i = next.parts.findIndex(n => n.part.id === p.part.id); if (i < 0) next.parts.push(p); else next.parts[i] = p; }
        break;
      }
      case 'run.terminal':
        next.terminal = op.outcome; next.runState = op.outcome; next.error = op.error; next.durable = structuredClone(op.durable);
        next.parts = next.parts.map(p => (p.part.generation === 'ended' ? p : { ...p, part: { ...p.part, generation: 'ended' } }));
        break;
    }
  }
  return next;
}

export function hydrateMessageProjection(runId: string, documents: MessageParts[]): MessageProjection {
  const state = createMessageProjection(runId);
  let final: MessageParts | undefined;
  for (const value of documents) {
    try {
      const doc = readMessageParts(value);
      if (doc.runId !== runId || !doc.durable || doc.role === 'user' || doc.role === 'system') continue;
      Object.assign(state, reduceMessageProjection(state, { version: 1, runId, attempt: state.attempt, sequence: state.sequence + 1, operations: [{ type: 'parts.persisted', documents: projectionDocuments([doc]) }] }));
      if (doc.runTerminal) final = doc;
    } catch { /* fallback to legacy */ }
  }
  if (final) { state.terminal = final.runTerminal; state.runState = final.runTerminal; state.durable = structuredClone(final.durable); }
  return state;
}

export function projectionMessageParts(
  state: MessageProjection,
  messageId: string,
  meta: { id?: string; role: MessageParts['role']; turnId?: string; source?: MessageParts['source'] },
): MessageParts {
  return {
    version: 1, id: String(meta.id ?? messageId), projectionMessageId: messageId, role: meta.role,
    runId: state.runId, turnId: meta.turnId, source: meta.source ?? 'fact', status: 'partial',
    parts: structuredClone(state.parts.filter(p => p.messageId === messageId).map(p => ({ ...p.part, sourceMessageId: p.messageId }))),
  };
}
