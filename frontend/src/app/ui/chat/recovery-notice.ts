import { chatSessionHost } from '../chat-session-state.ts';
import type { DisplayStreamEvent } from '../../../../../packages/agent-core/src/display-stream.ts';

type Host = { sessionKey: string; chatRunId: string | null; chatRecoveryNotice?: string | null };
type RecoveryState = { sessionKey: string; serial: number; interruptedRun?: string; lostTailRun?: string; seen: Set<string> };
const recoveries = new WeakMap<object, RecoveryState>();
function recoveryFor(host: Host): RecoveryState {
  host = chatSessionHost(host);
  let state = recoveries.get(host);
  if (!state) {
    state = { sessionKey: host.sessionKey, serial: 0, seen: new Set() };
    recoveries.set(host, state);
  }
  if (state.sessionKey !== host.sessionKey) {
    state.sessionKey = host.sessionKey;
    state.interruptedRun = undefined;
    state.lostTailRun = undefined;
    host.chatRecoveryNotice = null;
  }
  return state;
}

/** Capture the execution that actually experienced a transport interruption. */
export function markChatRecoveryInterruption(host: Host): void {
  const state = recoveryFor(host);
  if (!host.chatRunId) return;
  state.serial++;
  state.interruptedRun = host.chatRunId;
}

/** Seen event identities survive dismissal, refresh and repeated watch snapshots. */
export function clearChatRecoveryNotice(host: Host): void {
  const state = recoveryFor(host);
  state.interruptedRun = undefined;
  state.lostTailRun = undefined;
  chatSessionHost(host).chatRecoveryNotice = null;
}
export function dismissChatRecoveryNotice(host: Host): void {
  recoveryFor(host).lostTailRun = undefined;
  chatSessionHost(host).chatRecoveryNotice = null;
}

/** Clear transient bounded-preview notice once a run completes and authoritative saved history applies,
 * while preserving any unresolved cold lost-tail warning. */
export function clearChatBoundedPreviewNotice(host: Host): void {
  const state = recoveryFor(host);
  if (state.lostTailRun) return;
  chatSessionHost(host).chatRecoveryNotice = null;
}

export function applyChatRecoveryNotice(host: Host, event: DisplayStreamEvent): void {
  const state = recoveryFor(host);
  const cold = event.recovery?.cold;
  const interruptedRun = state.interruptedRun;
  // cold means no live baseline. Only a locally interrupted execution proves
  // that an unsaved tail might have existed, including with older servers.
  if (cold && (!interruptedRun || host.chatRunId !== interruptedRun)) return;
  if (!cold && !event.recovery?.truncated) {
    state.interruptedRun = undefined;
    return; // Full replay/snapshot has recovered; no lasting success notice.
  }
  if (!cold && event.snapshot?.terminal === 'completed') {
    clearChatBoundedPreviewNotice(host);
    return; // Completed runs hydrate authoritative saved history; avoid stale preview banner.
  }
  const runId = cold ? interruptedRun! : event.stream.runId;
  if (!cold && state.lostTailRun === runId && chatSessionHost(host).chatRecoveryNotice) return;
  const identity = JSON.stringify([host.sessionKey, runId, cold ? 'cold' : event.stream.streamEpoch,
    state.serial, cold ? 'lost-tail' : 'bounded-preview']);
  if (state.seen.has(identity)) return;
  state.seen.add(identity);
  while (state.seen.size > 64) state.seen.delete(state.seen.values().next().value!);
  state.lostTailRun = cold ? runId : undefined;
  chatSessionHost(host).chatRecoveryNotice = cold
    ? '连接已恢复；仅恢复已保存边界，未保存的流尾部可能丢失。'
    : '恢复快照仅保留本轮尾部和结果预览；完整已保存内容请查看聊天历史。';
}
