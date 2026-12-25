import { compactChatPolicyDecision, currentChatExecution, currentChatToolResultCharLimit } from '../auth/chat-execution.js';
import { normalizeToolResult, type PolicyDecision, type ToolResult } from './types.js';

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
  errorCode: string; errorMessage: string; nextActions: string[]; policyDecision?: PolicyDecision; maxBytes?: number; alwaysEnforce?: boolean;
}

export function enforceChatToolResultBudget(toolName: string, result: ToolResult, options: EnforceBudgetOptions): ToolResult {
  const maxBytes = options.maxBytes ?? MAX_CHAT_RESULT_BYTES;
  if (!(options.alwaysEnforce || currentChatExecution()) || fitsChatToolResultBudget(toolName, result, options.policyDecision, maxBytes)) return result;
  return buildOversizedChatToolResult(toolName, options.errorCode, options.errorMessage, options.nextActions, options.policyDecision, maxBytes);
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
