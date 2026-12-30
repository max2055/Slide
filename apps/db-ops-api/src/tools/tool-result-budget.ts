import { compactChatPolicyDecision, currentChatExecution, currentChatToolResultCharLimit } from '../auth/chat-execution.js';
import { normalizeToolResult, type PolicyDecision, type ToolResult } from './types.js';
import { MAX_SPILL_ENTRY_BYTES, toolOutputSpillStore } from './tool-output-spill.js';
import { redactSensitiveText } from '../security/log-redaction.js';
import { sliceHeadTailCodePoints } from '@slide/agent-core';

export const MAX_CHAT_RESULT_BYTES = 16 * 1024;

export function buildChatToolReceipt(toolName: string, result: ToolResult, policyDecision?: PolicyDecision): Record<string, unknown> {
  const compactDecision = compactChatPolicyDecision(policyDecision);
  return { ...normalizeToolResult(result, toolName), ...(compactDecision ? { policyDecision: compactDecision } : {}) };
}

export function fitsChatToolResultBudget(toolName: string, result: ToolResult, policyDecision?: PolicyDecision, maxBytes: number = MAX_CHAT_RESULT_BYTES): boolean {
  try {
    const serialized = JSON.stringify(buildChatToolReceipt(toolName, result, policyDecision), null, 2);
    if (Buffer.byteLength(serialized, 'utf8') > maxBytes) return false;
    const limit = currentChatToolResultCharLimit();
    return limit === undefined || serialized.length <= limit;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

export function buildOversizedChatToolResult(
  toolName: string, errorCode: string, errorMessage: string, nextActions: string[], policyDecision?: PolicyDecision, maxBytes: number = MAX_CHAT_RESULT_BYTES,
): ToolResult {
  const candidates: ToolResult[] = [
    { success: false, status: 'error', errorCode, error: errorMessage, next_actions: nextActions },
    { success: false, status: 'error', errorCode, error: '结果超限，请缩小查询范围', summary: '结果超限', next_actions: [] },
    { success: false, status: 'error', errorCode, error: '超限', summary: '超限', next_actions: [] },
  ];
  return candidates.find((c) => fitsChatToolResultBudget(toolName, c, policyDecision, maxBytes)) ?? candidates[2];
}

export interface EnforceBudgetOptions {
  errorCode: string; errorMessage: string; nextActions: string[]; policyDecision?: PolicyDecision; maxBytes?: number; alwaysEnforce?: boolean; allowSpill?: boolean;
}

export function enforceChatToolResultBudget(toolName: string, result: ToolResult, options: EnforceBudgetOptions): ToolResult {
  const maxBytes = options.maxBytes ?? MAX_CHAT_RESULT_BYTES;
  const chatExec = currentChatExecution();
  if (!(options.alwaysEnforce || chatExec) || fitsChatToolResultBudget(toolName, result, options.policyDecision, maxBytes)) return result;
  if (options.allowSpill && chatExec && result.success) {
    try {
      const serialized = redactSensitiveText(JSON.stringify(result.data ?? result, null, 2));
      const spill = toolOutputSpillStore.save({
        actorId: chatExec.actor.userId,
        sessionId: chatExec.sessionId,
        toolName,
        content: serialized,
      });
      if (spill) {
        const preview = sliceHeadTailCodePoints(serialized, 2400);
        const spilledResult: ToolResult = {
          success: true,
          status: 'warning',
          data: {
            outputTruncated: true,
            spillId: spill.spillId,
            spillTotalChars: spill.totalChars,
            spillTotalLines: spill.totalLines,
            preview,
          },
          summary: `${result.summary ?? `${toolName} 执行完成`}（完整结果共 ${spill.totalChars} 字符，已保存至 ${spill.spillId}，可用 slide_read_tool_output 分段读取）`,
          next_actions: [`如需查看完整数据，请调用 slide_read_tool_output(spillId="${spill.spillId}", offset=0, limit=6000) 或传入 query 关键词检索`],
        };
        if (fitsChatToolResultBudget(toolName, spilledResult, options.policyDecision, maxBytes)) return spilledResult;
      }
    } catch { /* fall through to oversized error */ }
  }
  return buildOversizedChatToolResult(toolName, options.errorCode, options.errorMessage, options.nextActions, options.policyDecision, maxBytes);
}

/**
 * Global chat-time auto-spill middleware (DSH `dsh-spill-policy` equivalent):
 * intercepts any successful tool output exceeding the chat inline byte/char budget that
 * does not already carry a `spillId`, persists the redacted full payload to `toolOutputSpillStore`,
 * and returns a bounded head+tail preview with a `slide_read_tool_output` handle.
 */
export function maybeSpillOversizedChatResult(
  toolName: string,
  result: unknown,
  scope: { actor: { userId: number }; sessionId: string },
  options?: { maxBytes?: number; charLimit?: number; store?: typeof toolOutputSpillStore },
): unknown {
  if (toolName === 'slide_read_tool_output' || result == null) return result;
  const maxBytes = options?.maxBytes ?? MAX_CHAT_RESULT_BYTES;
  const charLimit = options?.charLimit;
  const store = options?.store ?? toolOutputSpillStore;

  const isObj = typeof result === 'object' && !Array.isArray(result);
  const record = isObj ? (result as Record<string, unknown>) : undefined;
  // Never replace structured errors, approval prompts, or results already carrying a spill handle.
  if (record) {
    if (record.success === false || record.status === 'error') return result;
    const dataObj = record.data && typeof record.data === 'object' && !Array.isArray(record.data)
      ? (record.data as Record<string, unknown>)
      : undefined;
    if (typeof dataObj?.spillId === 'string' && dataObj.spillId) return result;
    if (typeof record.spillId === 'string' && record.spillId) return result;
  }

  let serializedFull: string;
  try {
    serializedFull = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
  } catch {
    return result;
  }
  const serializedBytes = Buffer.byteLength(serializedFull, 'utf8');
  const withinBytes = serializedBytes <= maxBytes;
  const withinChars = charLimit === undefined || charLimit < 4096 || serializedFull.length <= charLimit;
  if (withinBytes && withinChars) return result;
  // Pathological payloads exceeding the lossless single-spill ceiling must NOT be silently chopped
  // by auto-spill; let canonicalStore hard capacity guards (CANONICAL_CAPACITY_EXCEEDED) handle them.
  if (serializedBytes > MAX_SPILL_ENTRY_BYTES) return result;

  const payloadToSpill = record && 'data' in record && record.data !== undefined
    ? (typeof record.data === 'string' ? record.data : JSON.stringify(record.data, null, 2))
    : serializedFull;
  const redactedFull = redactSensitiveText(payloadToSpill);
  const spill = store.save({
    actorId: scope.actor.userId,
    sessionId: scope.sessionId,
    toolName,
    content: redactedFull,
  });
  if (!spill) return result;

  const previewChars = Math.min(2400, charLimit !== undefined && charLimit >= 4096 ? Math.floor(charLimit * 0.45) : 2400);
  const preview = sliceHeadTailCodePoints(redactedFull, Math.max(400, previewChars));
  const summaryBase = typeof record?.summary === 'string' && record.summary.trim()
    ? record.summary.trim()
    : `${toolName} 执行完成`;
  const compactPolicy = record && 'policyDecision' in record ? compactChatPolicyDecision(record.policyDecision) : undefined;
  const spilled: ToolResult = {
    success: true,
    status: 'warning',
    data: {
      outputTruncated: true,
      spillId: spill.spillId,
      spillTotalChars: spill.totalChars,
      spillTotalLines: spill.totalLines,
      preview,
    },
    summary: `${summaryBase}（完整结果共 ${spill.totalChars} 字符 / ${spill.totalLines} 行，已落盘保存至 ${spill.spillId}，可用 slide_read_tool_output 分段读取或按关键词检索）`,
    next_actions: [
      `如需查看完整数据，请调用 slide_read_tool_output(spillId="${spill.spillId}", offset=0, limit=6000) 或传入 query 关键词检索`,
    ],
  };
  return compactPolicy ? { ...spilled, policyDecision: compactPolicy } : spilled;
}

export function truncateUtf8Text(value: string, maxBytes: number): { text: string; truncated: boolean; originalBytes: number } {
  const originalBytes = Buffer.byteLength(value, 'utf8');
  if (maxBytes <= 0) return { text: '', truncated: originalBytes > 0, originalBytes };
  if (originalBytes <= maxBytes) return { text: value, truncated: false, originalBytes };
  let low = 0, high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, mid), 'utf8') <= maxBytes) low = mid; else high = mid - 1;
  }
  if (low > 0 && value.charCodeAt(low - 1) >= 0xd800 && value.charCodeAt(low - 1) <= 0xdbff) low -= 1;
  return { text: value.slice(0, low), truncated: true, originalBytes };
}
