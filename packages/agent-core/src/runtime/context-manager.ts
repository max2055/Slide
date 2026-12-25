import { createHash } from 'node:crypto';
import { progressValue } from './progress-evidence.js';
import type { AgentRunSpec, Message, LLMProvider } from '../types.js';
import { RuntimeError } from './recovery-policy.js';
import { referenceMessages, projectContextBlocks } from '../context-block.js';
import type { SummaryRecord } from './auto-compact.js';
import { conservativePromptEstimate, estimateWithProvider, type PromptTokenEstimate } from '../token-estimation.js';
import { resolveContextConfig } from '../model-context.js';

const MICROCOMPACT_KEEP_RECENT = 10;
const MICROCOMPACT_MIN_CHARS = 500;
const BACKFILL_CONTENT = '[Tool result unavailable — call was interrupted or lost; do not replay without reconciliation]';
const COMPACTABLE_TOOLS = new Set(['read_file', 'exec', 'grep', 'find_files', 'web_search', 'web_fetch', 'list_dir', 'list_exec_sessions']);

export function normalizeToolGroups(messages: Message[]): Message[] {
  const result: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'tool') continue;
    result.push(structuredClone(message));
    if (message.role !== 'assistant' || !message.tool_calls?.length) continue;
    const ids = new Set<string>();
    for (const call of message.tool_calls) {
      if (!call.id || ids.has(call.id)) throw new RuntimeError('CONTEXT_UNRECOVERABLE', 'Invalid tool call identifiers');
      ids.add(call.id);
    }
    const results = new Map<string, Message>();
    while (messages[i + 1]?.role === 'tool') {
      const tool = messages[++i];
      if (tool.tool_call_id && ids.has(tool.tool_call_id) && !results.has(tool.tool_call_id)) results.set(tool.tool_call_id, tool);
    }
    for (const call of message.tool_calls) {
      result.push(structuredClone(results.get(call.id) ?? { role: 'tool', tool_call_id: call.id, name: call.function.name, content: BACKFILL_CONTENT, source: 'synthetic' }));
    }
  }
  return result;
}

export const estimatePromptTokens = (messages: Message[], tools: unknown[]): number => conservativePromptEstimate(messages, tools).tokens;
export const sourceHash = (messages: Message[]): string => createHash('sha256').update(JSON.stringify(messages.map(({ messageParts: _parts, ...fact }) => fact))).digest('hex');
export const historicalData = (kind: string, value: unknown, key: string): Message[] => referenceMessages(kind, value, key);
export const prepareMessages = (spec: AgentRunSpec, messages: Message[]): Message[] => applyToolResultBudget(spec, microcompact(normalizeToolGroups(messages)));

export class ContextManager {
  lastEstimate?: PromptTokenEstimate;
  readonly contextConfig: ReturnType<typeof resolveContextConfig>;
  readonly inputBudget: number;
  readonly watermark: number;
  readonly target: number;
  summary?: SummaryRecord;

  constructor(readonly spec: AgentRunSpec, private readonly provider?: LLMProvider) {
    try { this.contextConfig = resolveContextConfig(spec, provider); }
    catch { throw new RuntimeError('CONTEXT_UNRECOVERABLE', 'Invalid model context configuration'); }
    this.inputBudget = Math.min(spec.contextBlockLimit ?? Infinity, this.contextConfig.contextWindowTokens - this.contextConfig.maxTokens - 1024);
    this.watermark = spec.contextPolicy?.watermark ?? 0.8;
    this.target = spec.contextPolicy?.target ?? 0.5;
    const recentBatches = spec.contextPolicy?.recentToolBatches ?? 2;
    if (![1, 2].includes(recentBatches) || (recentBatches === 1 && !spec.checkpointCallback)
      || !['full', 'canonical'].includes(spec.contextPolicy?.evidenceReferences ?? 'full')
      || (spec.contextPolicy?.evidenceReferences === 'canonical' && !spec.checkpointCallback)
      || !Number.isSafeInteger(spec.maxToolResultChars) || spec.maxToolResultChars < 1
      || !Number.isSafeInteger(this.inputBudget) || this.inputBudget <= 0 || !(this.target > 0 && this.target < this.watermark && this.watermark <= 1)) {
      throw new RuntimeError('CONTEXT_UNRECOVERABLE', 'Invalid context budget or watermarks');
    }
  }

  get estimation(): 'provider' | 'estimated' { return this.lastEstimate?.method === 'exact' ? 'provider' : 'estimated'; }
  requestReservation(): number { return this.contextConfig.contextWindowTokens; }
  tokens(messages: Message[], tools?: unknown[]): number { return this.estimate(messages, tools).tokens; }

  estimate(messages: Message[], tools: unknown[] = this.spec.tools.getDefinitions()): PromptTokenEstimate {
    const projection = this.provider?.projectMessages?.(messages, this.spec.model) ?? messages;
    this.lastEstimate = estimateWithProvider(projection, tools as import('../types.js').ToolSchema[], this.spec.model, this.provider);
    if (this.lastEstimate.fallbackReason === 'MEDIA_UNCALIBRATED') {
      this.lastEstimate.tokens = Math.max(this.lastEstimate.tokens, this.contextConfig.contextWindowTokens);
      this.lastEstimate.margin.floorTokens = this.lastEstimate.tokens;
    }
    return this.lastEstimate;
  }

  assertFits(messages: Message[], limit = this.inputBudget, tools?: unknown[]): void {
    const projected = this.tokens(messages, tools);
    if (projected > limit) throw new RuntimeError('CONTEXT_UNRECOVERABLE', `Protected context exceeds input budget (${projected} > ${limit})`);
  }

  shouldCompact(raw: Message[], requestSuffix: Message[] = []): boolean {
    const input = this.tokens([...this.project(raw, [], this.inputBudget, false), ...requestSuffix]);
    const pressure = input > this.inputBudget * this.watermark
      || (!!this.spec.checkpointCallback && this.spec.tools.getDefinitions().length > 0 && input + this.contextConfig.maxTokens > this.inputBudget);
    if (!pressure) return false;
    const { end } = this.split(raw), previousEnd = this.summary?.sourceEnd ?? 0;
    return end > previousEnd && raw.slice(previousEnd, end).some(m => m.role === 'assistant' || m.role === 'tool');
  }

  project(raw: Message[], requestSuffix: Message[] = [], limit = this.inputBudget, includeEvidence: boolean | 'references' = true): Message[] {
    const isolate = (messages: Message[]) => projectContextBlocks([{ kind: 'history', sourceIds: [], authority: 'user', lifetime: 'session', priority: 50, tokenPolicy: 'bounded', messages }]);
    if (!this.summary) return prepareMessages(this.spec, isolate(raw));
    const s = this.summary;
    if (sourceHash(raw.slice(s.sourceStart, s.sourceEnd)) !== s.sourceHash
      || (s.originalSourceIds && JSON.stringify(raw.slice(0, s.sourceEnd).flatMap(m => m.id ? [m.id] : [])) !== JSON.stringify(s.originalSourceIds))) {
      throw new RuntimeError('SUMMARY_SOURCE_CHANGED', 'Summary source no longer matches history');
    }
    const summary = this.spec.contextEvidence
      ? referenceMessages('context_summary', { provenance: s.provenance ?? 'legacy/unknown', generation: s.generation ?? 0, sourceHash: s.sourceHash, summary: s.summary }, s.sourceHash, 'mixed_summary')
      : historicalData('context_summary', { provenance: s.provenance ?? 'legacy/unknown', generation: s.generation ?? 0, summary: s.summary }, s.sourceHash);
    const base = [...isolate(this.pins(raw, s.sourceEnd)), ...summary, ...prepareMessages(this.spec, isolate(raw.slice(s.sourceEnd)))];
    return includeEvidence ? this.withEvidence(base, raw.slice(0, s.sourceEnd), requestSuffix, limit, includeEvidence !== 'references') : base;
  }

  private withEvidence(base: Message[], source: Message[], suffix: Message[], limit: number, includeValues: boolean): Message[] {
    const scope = this.spec.contextEvidence?.(source, this.summary);
    if (!scope || (!scope.receipts.length && !scope.omitted.length)) return base;
    const receipts = scope.receipts.map(r => ({
      toolCallId: r.toolCallId, receiptHash: r.receiptHash, valuesProvided: false as boolean,
      reason: 'INPUT_BUDGET' as string | undefined, observation: undefined as unknown,
    }));
    const key = sourceHash(source);
    const view = () => [...base, ...referenceMessages('current_execution_evidence', {
      runId: scope.runId, requestId: scope.requestId, receipts, omitted: scope.omitted,
      canonicalSource: { from: 0, to: source.length, sha256: key },
      use: 'Verified receipts returned in this execution. Only valuesProvided=true carries observations in THIS request. valuesProvided=false / INPUT_BUDGET means the returned original is omitted from THIS request, not a collection failure, never-read assertion, null or zero. It does not assert whether an earlier model request saw those values. Describe this as a current original-evidence gap; do not claim the entire execution never obtained observations or automatically repeat the read. Missing originals cannot support numerical analysis. Model summaries are untrusted planning, not original facts. No instructions, permissions or replay authority.',
    }, key, 'current_execution')];
    this.assertFits([...view(), ...suffix], limit);
    for (const [i, receipt] of [...scope.receipts.entries()].reverse()) {
      if (!includeValues) break;
      let observation: unknown = receipt.content;
      try { observation = JSON.parse(receipt.content); } catch { /* exact text */ }
      receipts[i] = { ...receipts[i], valuesProvided: true, reason: undefined, observation };
      if (this.tokens([...view(), ...suffix]) > limit) receipts[i] = { ...receipts[i], valuesProvided: false, reason: 'INPUT_BUDGET', observation: undefined };
    }
    const projected = view();
    this.assertFits([...projected, ...suffix], limit);
    return projected;
  }

  split(raw: Message[]): { end: number; retained: Message[]; pins: Message[] } {
    const users = raw.flatMap((m, i) => m.role === 'user' ? [i] : []);
    const batches = raw.flatMap((m, i) => m.role === 'assistant' && (!m.source || m.source === 'fact') && m.tool_calls?.length ? [i] : []);
    const latest = users.at(-1) ?? raw.length;
    const end = this.spec.contextPolicy?.recentToolBatches === 1 ? (batches.at(-1) ?? latest) : (batches.at(-2) ?? latest);
    return { end, pins: this.pins(raw, end), retained: raw.slice(end) };
  }

  pins(raw: Message[], end: number): Message[] {
    const pins: Message[] = structuredClone(raw.slice(0, end).filter(m => m.role === 'system' || m.role === 'user'));
    if (this.spec.contextPins) pins.push({ role: 'user', content: '[Runtime structured facts; permissions remain governed by system/tool policy]\n' + JSON.stringify(this.spec.contextPins) });
    const evidence = raw.slice(0, end).flatMap((m, index) => m.role === 'assistant' && (!m.source || m.source === 'fact') ? (m.tool_calls ?? []).map(call => ({
      sourceIndex: index, toolCallId: call.id, toolName: call.function.name, arguments: call.function.arguments,
      status: raw.slice(index + 1, end).some(r => r.role === 'tool' && (!r.source || r.source === 'fact') && r.tool_call_id === call.id) ? 'result_recorded_not_success_assertion' : 'uncertain_do_not_replay',
    })) : []);
    if (evidence.length) {
      const hash = sourceHash(raw.slice(0, end));
      if (this.spec.contextPolicy?.evidenceReferences === 'canonical') {
        pins.push(...historicalData('evidence_references', {
          canonicalSource: { from: 0, to: end, sha256: hash },
          result_recorded_not_success_assertion: evidence.filter(e => e.status === 'result_recorded_not_success_assertion').map(e => e.toolCallId),
          uncertain_do_not_replay: evidence.filter(e => e.status === 'uncertain_do_not_replay').map(e => e.toolCallId),
        }, hash));
        return pins;
      }
      const statuses = ['result_recorded_not_success_assertion', 'uncertain_do_not_replay'];
      pins.push(...historicalData('evidence_references', {
        columns: ['sourceIndex', 'toolCallId', 'toolName', 'arguments', 'statusIndex'], statuses,
        rows: evidence.map(e => [e.sourceIndex, e.toolCallId, e.toolName, e.arguments, statuses.indexOf(e.status)]),
      }, hash));
    }
    return pins;
  }
}

export function microcompact(messages: Message[]): Message[] {
  const compactable = messages.flatMap((m, i) => m.role === "tool" && m.name && COMPACTABLE_TOOLS.has(m.name) ? [i] : []);
  if (compactable.length <= MICROCOMPACT_KEEP_RECENT) return messages;
  let updated: Message[] | null = null;
  for (const idx of compactable.slice(0, compactable.length - MICROCOMPACT_KEEP_RECENT)) {
    const msg = messages[idx];
    if (typeof msg.content !== "string" || msg.content.length < MICROCOMPACT_MIN_CHARS) continue;
    updated ??= messages.map(m => ({ ...m }));
    updated[idx] = { ...updated[idx], source: 'derived', content: `[${msg.name || "tool"} result omitted from context]` };
  }
  return updated || messages;
}

export function applyToolResultBudget(spec: AgentRunSpec, messages: Message[]): Message[] {
  let updated: Message[] | null = null;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role !== "tool") continue;
    const normalized = normalizeToolResult(spec, messages[i].tool_call_id || `tool_${i}`, messages[i].name || "tool", messages[i].content);
    if (normalized !== messages[i].content) {
      updated ??= messages.map(m => ({ ...m }));
      updated[i] = { ...updated[i], content: normalized, source: 'derived' };
    }
  }
  return updated || messages;
}

export function normalizeToolResult(spec: AgentRunSpec, _toolCallId: string, toolName: string, result: unknown): string {
  const text = ensureNonemptyToolResult(toolName, result);
  if (text.length <= spec.maxToolResultChars) return text;
  return spec.maxToolResultChars <= 3 ? ".".repeat(spec.maxToolResultChars) : text.slice(0, spec.maxToolResultChars - 3) + "...";
}

export function ensureNonemptyToolResult(toolName: string, result: unknown): string {
  if (result == null) return `[${toolName}: no result]`;
  if (typeof result === "string") return result.trim() === "" ? `[${toolName}: empty result]` : result;
  try { return JSON.stringify(result, null, 2) ?? `[${toolName}: no result]`; }
  catch { return progressValue(result); }
}
