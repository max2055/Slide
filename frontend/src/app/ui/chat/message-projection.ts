import { hydrateMessageProjection, type MessageProjection } from '../../../../../packages/agent-core/src/message-projection.ts';
import type { MessageParts } from '../../../../../packages/agent-core/src/message-parts.ts';
import { reduceDisplayStream, type DisplayStreamEvent, type DisplayStreamState } from '../../../../../packages/agent-core/src/display-stream.ts';
import { chatSessionHost } from '../chat-session-state.ts';

type Host = Record<string, unknown>;
type StoredSession = { sessionKey: string; runs: Map<string, MessageProjection>; streams: Map<string, DisplayStreamState> };
const projections = new WeakMap<object, StoredSession>();

function session(host: Host) {
  host = chatSessionHost(host);
  const sessionKey = String(host.sessionKey ?? '');
  let stored = projections.get(host);
  if (!stored || stored.sessionKey !== sessionKey) { stored = { sessionKey, runs: new Map(), streams: new Map() }; projections.set(host, stored); }
  return stored;
}

export function clearChatDisplayStream(host: Host, runId?: string): void {
  const stored = session(host);
  if (runId) { stored.streams.delete(runId); stored.runs.delete(runId); } else { stored.streams.clear(); stored.runs.clear(); }
}

export function resetChatProjection(host: Host): void {
  host.chatMessageProjection = null;
}

export const getChatProjection = (host: Host, runId = String(host.chatRunId ?? '')): MessageProjection | undefined => session(host).runs.get(runId);
export const hasActiveChatDisplayStream = (host: Host): boolean => { const a = session(host).streams.get(String(host.chatRunId ?? '')); return !!a?.projection && !a.projection.terminal; };

export function acceptChatDisplayStream(host: Host, event: DisplayStreamEvent): boolean {
  const stored = session(host), runId = event.stream.runId, prior = stored.streams.get(runId);
  const state = prior ? { ...prior, subscriptionId: event.stream.subscriptionId, recovering: prior.subscriptionId !== event.stream.subscriptionId || prior.recovering }
    : { subscriptionId: event.stream.subscriptionId, recovering: true };
  const result = reduceDisplayStream(state, event);
  if (result.result !== 'applied' || !result.state.projection) return false;
  stored.streams.set(runId, result.state); stored.runs.set(runId, result.state.projection);
  while (stored.streams.size > 64) { const oldest = stored.streams.keys().next().value!; stored.streams.delete(oldest); stored.runs.delete(oldest); }
  return true;
}

export function hydrateChatProjections(host: Host, messages: unknown[]): void {
  host = chatSessionHost(host);
  const grouped = new Map<string, MessageParts[]>();
  for (const message of messages) {
    const doc = (message as { messageParts?: MessageParts })?.messageParts;
    if (!doc || typeof doc.runId !== 'string') continue;
    const docs = grouped.get(doc.runId) ?? []; docs.push(doc); grouped.set(doc.runId, docs);
  }
  const runs = new Map<string, MessageProjection>();
  for (const [runId, docs] of grouped) runs.set(runId, hydrateMessageProjection(runId, docs));
  const stored = session(host), runId = String(host.chatRunId ?? ''), active = stored.streams.get(runId), streams = new Map<string, DisplayStreamState>();
  if (active?.projection && !active.projection.terminal) { streams.set(runId, active); runs.set(runId, active.projection); }
  projections.set(host, { sessionKey: String(host.sessionKey ?? ''), runs, streams });
}

export function renderChatProjection(host: Host, runId = String(host.chatRunId ?? '')): void {
  const stored = session(host), state = stored.runs.get(runId);
  if (!state) return;
  if (!state.terminal && !host.chatStreamStartedAt) host.chatStreamStartedAt = Date.now();
  host.chatRuntimePhase = state.phase; host.chatMessageProjection = state;
  const rows = state.parts.filter(p => p.part.status !== 'discarded');
  const thinking = rows.filter(p => p.part.type === 'reasoning');
  host.chatThinkingText = thinking.map(p => p.part.type === 'reasoning' ? p.part.text ?? '' : '').join('');
  host.chatThinkingComplete = thinking.length === 0 ? true : thinking.every(p => p.part.generation !== 'open');
  const text = rows.filter(p => p.part.type === 'text' || p.part.type === 'runtime_notice');
  const lastTool = rows.reduce((last, p, i) => p.part.type === 'tool_call' ? i : last, -1);
  const tail = text.filter(p => rows.indexOf(p) > lastTool);
  host.chatStream = tail.map(p => 'text' in p.part ? p.part.text : '').join('');
}
