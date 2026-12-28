import type { AnyAgentTool, ToolResult } from '../types.js';
import { toolCatalog } from '../catalog.js';
import { toolOutputSpillStore } from '../tool-output-spill.js';

export const readToolOutputTool: AnyAgentTool = {
  name: 'slide_read_tool_output',
  description: '按 spillId 分段读取或按关键词检索当前会话中因超长而被落盘保存的工具完整输出（如网段扫描清单、SQL 查询结果或诊断日志），避免重复执行耗时工具',
  parameters: {
    type: 'object',
    properties: {
      spillId: { type: 'string', description: '工具截断返回中给出的 spillId 句柄（例如 spill_a1b2c3...）' },
      offset: { type: 'integer', minimum: 0, description: '起始字符偏移量（默认 0）' },
      limit: { type: 'integer', minimum: 200, maximum: 12000, description: '本次最多读取的字符数（默认 6000，上限 12000）' },
      query: { type: 'string', description: '可选：按关键词（不区分大小写）过滤匹配行后再分页返回' },
    },
    required: ['spillId'],
  },
  readOnly: true,
  pollingSafe: true,
  requiresApproval: false,
  dangerLevel: 0,
  group: 'db_ops',
  handler: async (args, context): Promise<ToolResult> => {
    const actor = context?.actor;
    const sessionId = context?.sessionId;
    if (!actor || !Number.isSafeInteger(actor.userId) || actor.userId <= 0 || !sessionId) {
      return {
        success: false,
        status: 'error',
        errorCode: 'SPILL_SESSION_REQUIRED',
        error: '读取工具落盘输出需要有效的对话会话上下文',
      };
    }
    const readResult = toolOutputSpillStore.read({
      actorId: actor.userId,
      sessionId,
      spillId: String(args.spillId ?? ''),
      offset: args.offset !== undefined ? Number(args.offset) : undefined,
      limit: args.limit !== undefined ? Number(args.limit) : undefined,
      query: typeof args.query === 'string' ? args.query : undefined,
    });
    if (readResult.ok === false) {
      return {
        success: false,
        status: 'error',
        errorCode: readResult.errorCode,
        error: readResult.error,
      };
    }
    return {
      success: true,
      status: 'success',
      data: {
        spillId: readResult.spillId,
        toolName: readResult.toolName,
        offset: readResult.offset,
        returnedChars: readResult.returnedChars,
        totalChars: readResult.totalChars,
        totalLines: readResult.totalLines,
        hasMore: readResult.hasMore,
        nextOffset: readResult.nextOffset,
        ...(readResult.matchedLines !== undefined ? { matchedLines: readResult.matchedLines } : {}),
        content: readResult.content,
      },
      summary: readResult.hasMore
        ? `已读取 ${readResult.toolName} 输出 [${readResult.offset}..${readResult.offset + readResult.returnedChars}/${readResult.totalChars}]，后续请用 offset=${readResult.nextOffset} 继续读取`
        : `已读完 ${readResult.toolName} 输出（共 ${readResult.totalChars} 字符）`,
      next_actions: readResult.hasMore
        ? [`如需继续查看剩余内容，请调用 slide_read_tool_output(spillId="${readResult.spillId}", offset=${readResult.nextOffset})`]
        : [],
    };
  },
};

toolCatalog.register(readToolOutputTool);
