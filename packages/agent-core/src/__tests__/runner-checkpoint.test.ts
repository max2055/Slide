import { describe, it, expect, beforeEach } from 'vitest';
import { AgentRunner } from '../runner.js';
import { InMemorySessionStore } from '../session.js';
import { checkpointFacts } from '../runtime/checkpoint.js';
import { RecoveryPolicy } from '../runtime/recovery-policy.js';
import { makeProvider, makeReply } from './test-helpers.js';

interface TestSession { sessionKey: string; messages: Array<Record<string, any>>; metadata: Record<string, unknown>; }
const makeSession = (sessionKey = 'test-session'): TestSession => ({ sessionKey, messages: [], metadata: {} });

describe('AgentRunner checkpoint restore', () => {
  let runner: AgentRunner;
  beforeEach(() => { runner = new AgentRunner(makeProvider({ model: 'test-model', chat: async () => makeReply('test') })); });

  it('canonical restore deduplicates stable IDs beyond suffix and keeps placeholders in projection only', async () => {
    const manager = new InMemorySessionStore(), session = manager.getOrCreate('restore');
    session.addMessage('user', 'execute');
    const cp = {
      canonical_run_id: 'run1', iteration: 1,
      assistantMessage: { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'read', arguments: '{}' } }, { id: 'b', type: 'function', function: { name: 'write', arguments: '{}' } }] },
      completedToolResults: [{ role: 'tool', content: 'real result', tool_call_id: 'a' }],
      pendingToolCalls: [{ id: 'b', function: { name: 'write' } }],
      runtime_state_v1: { schemaVersion: 1, modelSteps: 2, providerAttempts: 2, toolCalls: 2, total: 0, counts: { empty: 0, repetition: 0, continuation: 0, stream: 0, context: 0 }, unknownRequests: 0, reservedTokens: 0, usage: {} },
    };
    session.appendFacts(checkpointFacts(cp, 'restore'));
    session.addMessage('user', 'later unrelated text');
    session.metadata.runtime_checkpoint = cp;
    runner._restoreRuntimeCheckpoint(session as any);
    expect([session.messages.length, session.messages.every(m => !m.content?.includes('interrupted'))]).toEqual([4, true]);
    expect(session.getHistory().some(m => m.role === 'tool' && m.tool_call_id === 'b' && m.content?.includes('interrupted'))).toBe(true);
    await manager.save(session); manager.invalidate('restore');
    const cold = manager.getOrCreate('restore'), hash = cold.canonicalHash();
    runner._restoreRuntimeCheckpoint(cold as any);
    expect([cold.canonicalHash(), (cold.metadata.runtime_checkpoint as any)?.runtime_state_v1]).toEqual([hash, cp.runtime_state_v1]);
  });

  it('builds message keys and sets/overwrites/clears runtime_checkpoint cleanly', () => {
    const msg = { role: 'assistant', content: 'Hello', tool_call_id: 'call_123', name: 'test_tool', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'f', arguments: '{}' } }], reasoning_content: 'thinking...', thinking_blocks: [{ type: 'thinking', content: 'deep' }] };
    expect(AgentRunner._checkpointMessageKey(msg)).toEqual(['assistant', 'Hello', 'call_123', 'test_tool', msg.tool_calls, 'thinking...', msg.thinking_blocks]);

    const s = makeSession();
    const p1 = { assistant_message: { role: 'assistant', content: 'Thinking...' }, completed_tool_results: [{ role: 'tool', content: 'Result', tool_call_id: 'call_1', name: 'read_file' }], pending_tool_calls: [] };
    (runner as any)._setRuntimeCheckpoint(s, p1); expect(s.metadata.runtime_checkpoint).toEqual(p1);
    const p2 = { assistant_message: null, completed_tool_results: [], pending_tool_calls: [] };
    (runner as any)._setRuntimeCheckpoint(s, p2); expect(s.metadata.runtime_checkpoint).toEqual(p2);
    s.metadata.other_key = 'keep_me';
    (runner as any)._clearRuntimeCheckpoint(s); expect([s.metadata.runtime_checkpoint, s.metadata.other_key]).toEqual([undefined, 'keep_me']);
    (runner as any)._clearRuntimeCheckpoint(s); expect(s.metadata.other_key).toBe('keep_me');
  });

  it('restores assistant/tool/backfill messages, deduplicates overlaps, supports camelCase & ledger retention, and clears metadata', () => {
    // Missing or invalid checkpoint returns false
    expect((runner as any)._restoreRuntimeCheckpoint(makeSession())).toBe(false);
    const sBad = makeSession(); sBad.metadata.runtime_checkpoint = 'not-a-dict';
    expect((runner as any)._restoreRuntimeCheckpoint(sBad)).toBe(false);

    // Assistant + completed tool + pending backfill + metadata clear
    const s1 = makeSession(); s1.messages.push({ role: 'user', content: 'Run two tools' });
    s1.metadata.runtime_checkpoint = {
      assistant_message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }, { id: 'call_2', type: 'function', function: { name: 'write_file', arguments: '{}' } }] },
      completed_tool_results: [{ role: 'tool', content: 'data', tool_call_id: 'call_1', name: 'read_file' }],
      pending_tool_calls: [{ id: 'call_2', function: { name: 'write_file' } }],
    };
    expect((runner as any)._restoreRuntimeCheckpoint(s1)).toBe(true);
    expect([s1.messages.length, s1.messages[2].content, s1.messages[3].role, s1.messages[3].tool_call_id, s1.metadata.runtime_checkpoint]).toEqual([4, 'data', 'tool', 'call_2', undefined]);
    expect(s1.messages[3].content).toContain('[Task interrupted before this tool finished.]');

    // Deduplicates overlapping messages & returns messages via _restoreRuntimeCheckpointForMessages
    const s2 = makeSession(); s2.messages.push({ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'I was thinking...' });
    s2.metadata.runtime_checkpoint = { assistant_message: { role: 'assistant', content: 'I was thinking...' }, completed_tool_results: [], pending_tool_calls: [] };
    expect([(runner as any)._restoreRuntimeCheckpoint(s2), s2.messages.length]).toEqual([true, 2]);

    const s3 = makeSession(); s3.messages.push({ role: 'user', content: 'Hello' });
    s3.metadata.runtime_checkpoint = { assistant_message: { role: 'assistant', content: 'Hi there!' }, completed_tool_results: [], pending_tool_calls: [] };
    const msgs = (runner as any)._restoreRuntimeCheckpointForMessages(s3) as any[];
    expect([Array.isArray(msgs), msgs.some(m => m.content === 'Hi there!')]).toEqual([true, true]);

    // Emitted camelCase checkpoint + one-time restore retaining cumulative runtime_state_v1 ledger
    const s4 = makeSession('camel');
    s4.metadata.runtime_checkpoint = { assistantMessage: { role: 'assistant', content: 'tool intent' }, completedToolResults: [{ role: 'tool', content: 'done', tool_call_id: 'one' }], pendingToolCalls: [] };
    expect([runner._restoreRuntimeCheckpoint(s4), s4.messages.map(m => m.content)]).toEqual([true, ['tool intent', 'done']]);

    const s5 = makeSession('persistent-ledger'), rec = new RecoveryPolicy(); rec.consume('empty');
    s5.metadata.runtime_checkpoint = { assistantMessage: { role: 'assistant', content: 'evidence' }, runtime_state_v1: rec.snapshot() };
    runner._restoreRuntimeCheckpoint(s5); s5.messages.push({ role: 'user', content: 'new message' });
    expect([runner._restoreRuntimeCheckpoint(s5), s5.messages.filter(m => m.content === 'evidence').length, (s5.metadata.runtime_checkpoint as any).runtime_state_v1.total]).toEqual([false, 1, 1]);
  });
});
