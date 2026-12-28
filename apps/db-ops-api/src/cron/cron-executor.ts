import { recordRuntimeEvent } from '../platform/runtime-events.js';
import { resolveRuntimePolicy, runtimeSpec } from '../adapter/runtime-policy.js';
import { applyDbAgentEnvOverrides, runtimeSettingsService } from '../platform/runtime-settings-service.js';
import { AgentRunner, NoopHook, ToolRegistry } from '@slide/agent-core';
import type { AgentHookContext, ToolEvent, Message, LLMProvider, AgentRunResult } from '@slide/agent-core';
import type { CronToolAuthority } from '../adapter/get-agent-engine.js';
import { cronCompletionContext, type CronCompletionContext } from './cron-completion-context.js';
import type { CronCompletion, CronRunStatus } from './cron-run-store.js';
import { loadAgentRuntimeLimits } from '../security/agent-runtime-limits.js';

export class CronHook extends NoopHook {
  public events: ToolEvent[] = [];
  override async afterIteration(ctx: AgentHookContext): Promise<void> { this.events.push(...ctx.toolEvents); }
}

export type CronExecutionResult = AgentRunResult & {
  businessStatus: CronRunStatus;
  structuredResult?: Record<string, unknown> | null;
  executionSettled: Promise<void>;
  cancellationPending: boolean;
};

export class CronExecutor {
  private readonly runtimeLimits = loadAgentRuntimeLimits();
  constructor(
    private runner: AgentRunner,
    private registry: ToolRegistry | ((authority: CronToolAuthority) => Promise<ToolRegistry>),
    private provider: LLMProvider,
  ) {}

  async execute(
    jobId: number, taskDescription: string, timeoutSeconds: number = 300,
    outputSchema?: Record<string, unknown> | null, authority?: CronToolAuthority,
    completionBinding?: { runId: string; signal?: AbortSignal; save(completion: CronCompletion): Promise<void> },
    removalSignal?: AbortSignal,
  ): Promise<CronExecutionResult> {
    const registry = typeof this.registry === 'function' ? await this.registry(authority!) : this.registry;
    const applied = applyDbAgentEnvOverrides(process.env, await runtimeSettingsService.resolveSafe());
    const policy = resolveRuntimePolicy('cron', { env: applied.env, cronTimeoutSeconds: timeoutSeconds, overrides: applied.overrides });
    const sessionKey = `cron:${jobId}:${completionBinding?.runId ?? Date.now()}`;
    const hook = new CronHook(), controller = new AbortController();
    const completionContext: CronCompletionContext | undefined = completionBinding ? { ...completionBinding, outputSchema, signal: controller.signal } : undefined;
    const externalSignal = completionBinding?.signal && removalSignal ? AbortSignal.any([completionBinding.signal, removalSignal]) : removalSignal ?? completionBinding?.signal;
    const externalAbort = () => controller.abort(externalSignal?.reason);
    externalSignal?.addEventListener('abort', externalAbort, { once: true });
    if (externalSignal?.aborted) externalAbort();
    let timer: ReturnType<typeof setTimeout> | undefined, timedOut = false, pendingOperations = 0, runSettled = false;
    let resolveSettled!: () => void;
    const executionSettled = new Promise<void>(resolve => { resolveSettled = resolve; });
    const maybeSettled = () => { if (runSettled && pendingOperations === 0) resolveSettled(); };
    const observeOperation = (req: Promise<unknown>) => { pendingOperations++; const done = () => { pendingOperations--; maybeSettled(); }; req.then(done, done); };
    const timeoutError = new Error(`Cron 任务执行超时（${timeoutSeconds}s）；已请求取消，未收敛操作结果不确定`);
    const completionStatus = (c?: CronCompletion): CronRunStatus | undefined => (c ? (c.status === 'failure' ? 'failed' : c.status) : undefined);

    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { timedOut = true; reject(timeoutError); controller.abort(timeoutError); }, timeoutSeconds * 1000);
      });
      const model = this.provider.getDefaultModel();
      let modelCapabilities: ReturnType<NonNullable<LLMProvider['getModelCapabilities']>> | undefined;
      try { modelCapabilities = this.provider.getModelCapabilities?.(model); } catch { /* deferred */ }
      const contextWindowTokens = modelCapabilities?.contextWindowTokens && Number.isSafeInteger(modelCapabilities.contextWindowTokens) && modelCapabilities.contextWindowTokens > 0
        ? Math.min(200_000, modelCapabilities.contextWindowTokens) : 200_000;
      const maxTokens = Math.min(4096, ...[modelCapabilities?.preferredOutputTokens, modelCapabilities?.maxOutputTokens, contextWindowTokens > 1025 ? contextWindowTokens - 1025 : undefined].filter((v): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0));
      const modelReasoning = modelCapabilities?.reasoning;
      const reasoningEffort = modelReasoning && modelReasoning.protocol !== 'none'
        ? modelReasoning.defaultLevel
        : undefined;
      const run = () => this.runner.run({
        initialMessages: [{ role: 'system', content: this.buildSystemPrompt(taskDescription, outputSchema) }, { role: 'user', content: taskDescription }] as Message[],
        tools: registry, model, ...runtimeSpec(policy), onRuntimeEvent: recordRuntimeEvent,
        maxToolResultChars: this.runtimeLimits.maxToolResultChars,
        temperature: modelCapabilities?.preferredTemperature ?? 0.0,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        hook, contextWindowTokens, maxTokens, failOnToolError: true, sessionKey, signal: controller.signal,
        onProviderRequest: observeOperation, onToolExecution: observeOperation,
      });
      const runPromise = Promise.resolve().then(() => (completionContext ? cronCompletionContext.run(completionContext, run) : run()));
      const finishRun = () => { runSettled = true; maybeSettled(); };
      runPromise.then(finishRun, finishRun);

      const result = await Promise.race([runPromise, timeoutPromise]);
      if (timedOut) throw timeoutError;
      const completion = completionContext?.completion;
      return {
        businessStatus: completionStatus(completion) ?? 'unknown',
        resolution: result.resolution, runtimeError: result.runtimeError, runtimeState: result.runtimeState,
        finalContent: result.finalContent, messages: result.messages, toolsUsed: result.toolsUsed,
        usage: result.usage, stopReason: result.stopReason, error: result.error, toolEvents: [...hook.events],
        hadInjections: result.hadInjections, structuredResult: completion ? { ...completion } : null,
        executionSettled, cancellationPending: !runSettled || pendingOperations > 0,
      };
    } catch (err: unknown) {
      const completion = completionContext?.completion;
      return {
        businessStatus: completionStatus(completion) ?? (timedOut || controller.signal.aborted ? 'unknown' : 'failed'),
        finalContent: null, messages: [], toolsUsed: [], usage: {}, stopReason: timedOut ? 'timeout' : 'error',
        resolution: { kind: timedOut ? 'timed_out' : 'failed', reasonCode: timedOut ? 'RUN_DEADLINE' : 'RUNTIME_ERROR', retryable: false },
        error: err instanceof Error ? err.message : String(err), toolEvents: [...hook.events], hadInjections: false,
        structuredResult: completion ? { ...completion } : null, executionSettled, cancellationPending: !runSettled || pendingOperations > 0,
      };
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', externalAbort);
    }
  }

  private buildSystemPrompt(task: string, outputSchema?: Record<string, unknown> | null): string {
    const schemaBlock = outputSchema ? `
## 输出格式要求
调用 slide_complete_cron 时，必须提供 \`result\` 参数，其值必须符合以下 JSON Schema：
\`\`\`json
${JSON.stringify(outputSchema, null, 2)}
\`\`\`

**重要字段说明：**
- \`instances\`: 必须统计 \`total\`（扫描总数）、\`succeeded\`（成功数）、\`failed\`（失败数）
- \`failures\`: 对每个失败的实例，记录 \`instance\` 名称和 \`reason\` 失败原因
- \`coverage_rate\`: 覆盖率 = succeeded / total，0.0-1.0 之间的小数
- 所有数字字段必须是实际数值，不能用占位符或估算值
` : '';
    return `你是一个数据库运维 Agent，负责根据自然语言描述自动执行数据库运维任务。

## 当前任务
TASK: ${task}
${schemaBlock}
## 执行约束
- 执行超时后将请求取消，不再启动新工具；已启动操作可能仍需等待底层结束
- 不自动重试审批拒绝、凭据已消费或副作用结果不确定的操作；先核对执行记录
- 自主执行，不需要请求用户确认
- 任务完成时务必调用 slide_complete_cron 工具保存结果
- **必须使用 slide_complete_cron 的 result 参数输出结构化数据**
- 仅允许只读操作，禁止 DDL/DML（CREATE/ALTER/DROP/INSERT/UPDATE/DELETE）
- 工作流建议：检查健康状态 → 执行诊断 → 分析结果 → 生成报告`;
  }
}
