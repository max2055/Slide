import {
  compactChatPolicyDecision,
  currentChatExecution,
  currentChatToolResultCharLimit,
} from '../auth/chat-execution.js';
import { normalizeToolResult, type PolicyDecision, type ToolResult } from './types.js';

/** Default UTF-8 byte ceiling for normalized Chat tool receipts (16 KiB). */
export const MAX_CHAT_RESULT_BYTES = 16 * 1024;

export function buildChatToolReceipt(
  toolName: string,
  result: ToolResult,
  policyDecision?: PolicyDecision,
): Record<string, unknown> {
  const compactDecision = compactChatPolicyDecision(policyDecision);
  return {
    ...normalizeToolResult(result, toolName),
    ...(compactDecision ? { policyDecision: compactDecision } : {}),
  };
}

/**
 * Check whether the normalized tool receipt (including compact policyDecision)
 * fits within both the UTF-8 byte ceiling and any active Chat character budget.
 */
export function fitsChatToolResultBudget(
  toolName: string,
  result: ToolResult,
  policyDecision?: PolicyDecision,
  maxBytes: number = MAX_CHAT_RESULT_BYTES,
): boolean {
  try {
    const serialized = JSON.stringify(buildChatToolReceipt(toolName, result, policyDecision), null, 2);
    if (Buffer.byteLength(serialized, 'utf8') > maxBytes) return false;
    const limit = currentChatToolResultCharLimit();
    return limit === undefined || serialized.length <= limit;
  } catch (error) {
    // Node cannot materialize a JSON string beyond its maximum string length.
    if (error instanceof RangeError) return false;
    throw error;
  }
}

export function buildOversizedChatToolResult(
  toolName: string,
  errorCode: string,
  errorMessage: string,
  nextActions: string[],
  policyDecision?: PolicyDecision,
  maxBytes: number = MAX_CHAT_RESULT_BYTES,
): ToolResult {
  const detailed: ToolResult = {
    success: false,
    status: 'error',
    errorCode,
    error: errorMessage,
    next_actions: nextActions,
  };
  if (fitsChatToolResultBudget(toolName, detailed, policyDecision, maxBytes)) {
    return detailed;
  }
  const minimal: ToolResult = {
    success: false,
    status: 'error',
    errorCode,
    error: '结果超限，请缩小查询范围',
    summary: '结果超限',
    next_actions: [],
  };
  if (fitsChatToolResultBudget(toolName, minimal, policyDecision, maxBytes)) {
    return minimal;
  }
  return {
    success: false,
    status: 'error',
    errorCode,
    error: '超限',
    summary: '超限',
    next_actions: [],
  };
}

export interface EnforceBudgetOptions {
  errorCode: string;
  errorMessage: string;
  nextActions: string[];
  policyDecision?: PolicyDecision;
  maxBytes?: number;
  /** When true, enforce maxBytes even outside an ordinary ChatExecution context. */
  alwaysEnforce?: boolean;
}

export function enforceChatToolResultBudget(
  toolName: string,
  result: ToolResult,
  options: EnforceBudgetOptions,
): ToolResult {
  const maxBytes = options.maxBytes ?? MAX_CHAT_RESULT_BYTES;
  const shouldEnforce = options.alwaysEnforce || Boolean(currentChatExecution());
  if (!shouldEnforce) return result;
  if (fitsChatToolResultBudget(toolName, result, options.policyDecision, maxBytes)) {
    return result;
  }
  return buildOversizedChatToolResult(
    toolName,
    options.errorCode,
    options.errorMessage,
    options.nextActions,
    options.policyDecision,
    maxBytes,
  );
}

/**
 * Truncate a UTF-8 string cleanly at a valid code-point boundary so its encoded
 * byte length does not exceed `maxBytes`.
 */
export function truncateUtf8Text(value: string, maxBytes: number): { text: string; truncated: boolean; originalBytes: number } {
  const originalBytes = Buffer.byteLength(value, 'utf8');
  if (maxBytes <= 0) return { text: '', truncated: originalBytes > 0, originalBytes };
  if (originalBytes <= maxBytes) return { text: value, truncated: false, originalBytes };
  let low = 0;
  let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, mid), 'utf8') <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  // Avoid splitting a UTF-16 surrogate pair at the boundary.
  if (low > 0) {
    const code = value.charCodeAt(low - 1);
    if (code >= 0xd800 && code <= 0xdbff) low -= 1;
  }
  return { text: value.slice(0, low), truncated: true, originalBytes };
}
