import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentRunner, ToolRegistry } from '@slide/agent-core';
import { CronHook, CronExecutor } from '../cron/cron-executor.js';
import { completeCronTool } from '../cron/cron-completion-tool.js';
import { cronCompletionContext } from '../cron/cron-completion-context.js';
import { toolCatalog } from '../tools/catalog.js';

const baseDir = resolve(fileURLToPath(import.meta.url), '..');
const EXECUTOR_SRC = resolve(baseDir, '../cron/cron-executor.ts');
const TOOL_SRC = resolve(baseDir, '../cron/cron-completion-tool.ts');

describe('CronHook & CronExecutor', () => {
  it('exports CronHook and CronExecutor with expected source contracts', () => {
    const src = readFileSync(EXECUTOR_SRC, 'utf-8');
    expect(CronHook).toBeTypeOf('function');
    for (const snippet of [
      'export class CronHook', 'extends NoopHook', 'public events: ToolEvent[]', 'afterIteration', 'ctx.toolEvents',
      'export class CronExecutor', 'constructor(', 'private runner: AgentRunner', 'private registry: ToolRegistry',
      'private provider: LLMProvider', 'async execute(', 'jobId: number', 'taskDescription: string', 'timeoutSeconds',
      'buildSystemPrompt', 'TASK:',
    ]) expect(src).toContain(snippet);
    expect(src).toMatch(/import.*NoopHook.*from\s+['"]@slide\/agent-core['"]/);
  });

  it('passes job timeout and bound run ID to runner spec', async () => {
    const run = vi.fn(async () => ({ stopReason: 'completed', messages: [], toolEvents: [], toolsUsed: [], usage: {}, finalContent: 'ok' }));
    const executor = new CronExecutor({ run } as any, new ToolRegistry(), { getDefaultModel: () => 'fixture' } as any);
    await executor.execute(1, 'inspect', 77);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ llmTimeoutS: 77, runTimeoutMs: 77000, maxIterations: 40 }));
    await executor.execute(1, 'inspect', 77, null, undefined, { runId: 'run-1', save: async () => {} });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: 'cron:1:run-1' }));
  });

  it('caps maxTokens and contextWindowTokens to model capabilities so smaller output limits succeed', async () => {
    const chat = vi.fn(async () => ({ content: 'ok', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, finishReason: 'stop' as const, toolCalls: [], hasToolCalls: false, shouldExecuteTools: false }));
    const smallProvider = {
      getDefaultModel: () => 'small-output-model',
      getModelCapabilities: () => ({ model: 'small-output-model', contextWindowTokens: 8192, maxOutputTokens: 2048, preferredOutputTokens: 2048, source: 'configuration' as const, version: 'test/v1' }),
      chat,
    };
    const res = await new CronExecutor(new AgentRunner(smallProvider as any), new ToolRegistry(), smallProvider as any).execute(16, '每天生成一次平台任务状态摘要', 60);
    expect(res).toMatchObject({ error: null, stopReason: 'completed' });
    expect(chat).toHaveBeenCalledTimes(1);
    expect((chat.mock.calls[0] as any[])[2]?.maxTokens).toBe(2048);

    const runSpy = vi.fn(async () => ({ stopReason: 'completed', messages: [], toolEvents: [], toolsUsed: [], usage: {}, finalContent: 'ok' }));
    await new CronExecutor({ run: runSpy } as any, new ToolRegistry(), {
      getDefaultModel: () => 'tiny-window',
      getModelCapabilities: () => ({ model: 'tiny-window', contextWindowTokens: 4096, maxOutputTokens: 4096, source: 'configuration', version: 'test/v1' }),
    } as any).execute(17, 'inspect', 60);
    expect(runSpy).toHaveBeenCalledWith(expect.objectContaining({ contextWindowTokens: 4096, maxTokens: 3071 }));
  });

  it('scopes outputSchema field notes to declared properties and includes untrusted-data / gap redlines', async () => {
    const run = vi.fn(async () => ({ stopReason: 'completed', messages: [], toolEvents: [], toolsUsed: [], usage: {}, finalContent: 'ok' }));
    const executor = new CronExecutor({ run } as any, new ToolRegistry(), { getDefaultModel: () => 'fixture' } as any);

    await executor.execute(18, '检查慢查询', 60, {
      type: 'object',
      properties: { summary: { type: 'string' }, slow_queries: { type: 'array' } },
    });
    const customPrompt = String((run.mock.calls[0] as any[])[0].initialMessages[0].content);
    expect(customPrompt).toContain('不可信数据');
    expect(customPrompt).toContain('严禁推断为健康');
    expect(customPrompt).not.toContain('`coverage_rate`');
    expect(customPrompt).not.toContain('`instances`');

    await executor.execute(19, '实例覆盖巡检', 60, {
      type: 'object',
      properties: { instances: { type: 'object' }, failures: { type: 'array' }, coverage_rate: { type: 'number' } },
    });
    const patrolPrompt = String((run.mock.calls[1] as any[])[0].initialMessages[0].content);
    expect(patrolPrompt).toContain('`instances`');
    expect(patrolPrompt).toContain('`failures`');
    expect(patrolPrompt).toContain('`coverage_rate`');
  });
});

describe('slide_complete_cron tool', () => {
  it('defines expected parameter schema, catalog registration, and source exports', () => {
    const props = completeCronTool.parameters.properties;
    expect(completeCronTool).toMatchObject({ name: 'slide_complete_cron', group: 'db_ops' });
    expect(props.status.enum).toEqual(['success', 'failure', 'partial']);
    expect([props.summary.type, props.details.type]).toEqual(['string', 'object']);
    expect(completeCronTool.parameters.required).toEqual(['status', 'summary']);
    expect(Object.keys(props).sort()).toEqual(['details', 'result', 'status', 'summary']);
    expect(toolCatalog.has('slide_complete_cron')).toBe(true);

    const src = readFileSync(TOOL_SRC, 'utf-8');
    expect(src).toContain('toolCatalog.register');
    expect(src).toContain('export const completeCronTool');
    expect(src).toMatch(/import.*AnyAgentTool.*from.*tools\/types/);
    expect(src).toMatch(/import.*toolCatalog.*from.*tools\/catalog/);
  });

  const runHandler = (args: Record<string, unknown>) =>
    cronCompletionContext.run({ runId: 'fixture', signal: new AbortController().signal, save: async () => {} }, () => completeCronTool.handler(args));

  it.each([
    ['success', { status: 'success', summary: '任务执行完成，分析了 5 条慢查询记录', details: { queriesExamined: 5, anomaliesFound: 2 } }, true, '定时任务结果已记录'],
    ['partial', { status: 'partial', summary: '任务部分完成，超时前保存了中间结果' }, true, undefined],
    ['failure without details', { status: 'failure', summary: '数据库连接失败' }, true, undefined],
    ['invalid status', { status: 'invalid', summary: 'some summary' }, false, '状态值无效'],
    ['empty summary', { status: 'success', summary: '' }, false, '摘要不能为空'],
    ['whitespace summary', { status: 'failure', summary: '   ' }, false, '摘要不能为空'],
  ] as const)('handles %s', async (_label, args, ok, msg) => {
    const result = await runHandler(args as Record<string, unknown>);
    expect(result.success).toBe(ok);
    if (ok) {
      expect(result.data).toEqual({ saved: true, runId: 'fixture', result: undefined, status: args.status });
      if (msg) expect(result.summary).toBe(msg);
    } else {
      expect(result.error).toContain(msg);
    }
  });
});
