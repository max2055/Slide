import { createHash } from 'node:crypto';
import { RapidRefill } from './rapid-refill.js';
import { validateSummaryRecord } from './auto-compact.js';
import { validateRecoverySnapshot } from "./recovery-policy.js";
import type { AgentRunSpec } from "../types.js";
import type { SessionEntry } from '../session.js';
import { compatibleMessageParts } from '../message-parts.js';

export function checkpointFacts(payload: Record<string, unknown>, scope: string): SessionEntry[] {
  const runId = typeof payload.canonical_run_id === 'string' ? payload.canonical_run_id : scope;
  const turnId = typeof payload.canonical_turn_id === 'string' ? payload.canonical_turn_id : runId;
  const assistant = (payload.assistantMessage ?? payload.assistant_message) as SessionEntry | undefined;
  const results = (payload.completedToolResults ?? payload.completed_tool_results ?? []) as SessionEntry[];
  const stream = payload.stream_state_v1 as { attempt?: number; sourceRequestId?: string } | undefined;
  return [assistant, ...results].filter((m): m is SessionEntry => !!m && (!m.source || m.source === 'fact')).map(m => compatibleMessageParts({
    ...m, source: 'fact' as const, runId: m.runId ?? runId, turnId: m.turnId ?? turnId,
    id: m.id ?? `cp_${createHash('sha256').update(JSON.stringify([runId, payload.iteration ?? 0, m.role, m.role === 'tool' ? m.tool_call_id : m.tool_calls?.map(c => c.id) ?? m.content])).digest('hex')}`,
  }, { status: 'partial', attempt: stream?.attempt, sourceRequestId: stream?.sourceRequestId }));
}

export class LegacyCheckpoint {
  private static readonly _RUNTIME_CHECKPOINT_KEY = 'runtime_checkpoint';

  _setRuntimeCheckpoint(session: { metadata: Record<string, unknown> }, payload: Record<string, unknown>): void {
    session.metadata[LegacyCheckpoint._RUNTIME_CHECKPOINT_KEY] = payload;
  }

  _clearRuntimeCheckpoint(session: { metadata: Record<string, unknown> }): void {
    delete session.metadata[LegacyCheckpoint._RUNTIME_CHECKPOINT_KEY];
  }

  static _checkpointMessageKey(message: Record<string, unknown>): unknown[] {
    if (message.id) return ['id', message.id];
    return [message.role, message.content, message.tool_call_id, message.name, message.tool_calls, message.reasoning_content, message.thinking_blocks];
  }

  _restoreRuntimeCheckpoint(session: {
    metadata: Record<string, unknown>; messages: Record<string, unknown>[];
    sessionKey?: string; appendFacts?: (entries: SessionEntry[]) => void;
  }): boolean {
    const cp = session.metadata[LegacyCheckpoint._RUNTIME_CHECKPOINT_KEY] as Record<string, unknown> | undefined;
    if (!cp || typeof cp !== 'object' || Array.isArray(cp)) return false;
    if (cp.context_state_v1 !== undefined) new RapidRefill(cp.context_state_v1);
    if (cp.context_summary_v1 !== undefined) validateSummaryRecord(cp.context_summary_v1);
    if (cp.runtime_state_v1 !== undefined) validateRecoverySnapshot(cp.runtime_state_v1);
    if (cp.messages_restored === true) return false;
    if (cp.stream_state_v1 && cp.phase === 'final_response') { cp.messages_restored = true; return false; }

    const assistantMessage = (cp.assistant_message ?? cp.assistantMessage) as Record<string, unknown> | undefined;
    const completedToolResults = ((cp.completed_tool_results ?? cp.completedToolResults) as Record<string, unknown>[]) || [];
    const pendingToolCalls = ((cp.pending_tool_calls ?? cp.pendingToolCalls) as Record<string, unknown>[]) || [];
    const withTs = (m: Record<string, unknown>) => ({ ...m, timestamp: m.timestamp ?? new Date().toISOString() });
    const restoredMessages: Record<string, unknown>[] = [
      ...(assistantMessage && typeof assistantMessage === 'object' ? [withTs(assistantMessage)] : []),
      ...completedToolResults.filter(m => m && typeof m === 'object').map(withTs),
      ...(!session.appendFacts ? pendingToolCalls.filter(tc => tc && typeof tc === 'object').map(tc => ({
        role: 'tool', tool_call_id: tc.id as string | undefined,
        name: ((tc.function as Record<string, unknown> | undefined)?.name as string) || 'tool',
        content: '[Task interrupted before this tool finished.]', timestamp: new Date().toISOString(),
      })) : []),
    ];

    let overlap = 0;
    for (let size = Math.min(session.messages.length, restoredMessages.length); size > 0; size--) {
      const existing = session.messages.slice(-size);
      if (existing.every((m, i) => JSON.stringify(LegacyCheckpoint._checkpointMessageKey(restoredMessages[i].id ? m : { ...m, id: undefined })) === JSON.stringify(LegacyCheckpoint._checkpointMessageKey(restoredMessages[i])))) {
        overlap = size; break;
      }
    }
    if (session.appendFacts) {
      const facts = checkpointFacts(cp, `legacy_checkpoint_${session.sessionKey ?? ''}_${JSON.stringify(LegacyCheckpoint._checkpointMessageKey(assistantMessage ?? {}))}`);
      session.appendFacts(facts.slice(assistantMessage?.id ? 0 : overlap));
    } else session.messages.push(...restoredMessages.slice(overlap));

    if (cp.runtime_state_v1 === undefined) this._clearRuntimeCheckpoint(session);
    else cp.messages_restored = true;
    return restoredMessages.length > 0;
  }

  _restoreRuntimeCheckpointForMessages(session: { metadata: Record<string, unknown>; messages: Record<string, unknown>[] }): Array<{ role: string; content: string | null }> {
    this._restoreRuntimeCheckpoint(session);
    return session.messages.map(m => ({ role: (m.role as string) || 'user', content: (m.content as string | null) || null }));
  }
}

export async function emitCheckpoint(spec: AgentRunSpec, payload: Record<string, unknown>): Promise<void> {
  if (!spec.checkpointCallback) return;
  const scope = spec.runtimeRunId ?? spec.idempotencyKey ?? spec.sessionKey ?? 'legacy';
  const facts = checkpointFacts(payload, scope);
  const next: Record<string, unknown> = { ...payload, canonical_run_id: scope };
  if (payload.assistantMessage) next.assistantMessage = facts.find(m => m.role === 'assistant');
  if (payload.completedToolResults) next.completedToolResults = facts.filter(m => m.role === 'tool');
  await spec.checkpointCallback(next);
}
