export interface ToolSchema {
  name: string;
  description: string;
  parameters: { type: "object"; properties: Record<string, JsonSchemaProperty>; required?: string[] };
  metadata?: {
    readOnly?: boolean; scope?: string[]; ownerOnly?: boolean; group?: string;
    pluginId?: string; requiresApproval?: boolean; dangerLevel?: number;
  };
}

export interface JsonSchemaProperty {
  type?: string | string[]; description?: string; enum?: unknown[];
  minimum?: number; maximum?: number; minLength?: number; maxLength?: number;
  minItems?: number; maxItems?: number; items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>; required?: string[]; nullable?: boolean;
}

export interface LLMResponse {
  requestId?: string; content: string | null; reasoningContent?: string | null; thinkingBlocks?: unknown[];
  finishReason: "stop" | "length" | "tool_calls" | "error" | string;
  toolCalls: ToolCallRequest[]; usage: Record<string, number>; rawResponse?: string;
  runtimeError?: import("./runtime/recovery-policy.js").RuntimeError; retryAfterMs?: number;
  errorKind?: string; error?: string; errorCode?: string; providerStatus?: number;
  shouldExecuteTools: boolean; hasToolCalls: boolean;
}

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Raw argument string preserved only when JSON parsing failed, for diagnostics without executing the tool. */
  rawArguments?: string;
  /** Non-empty when model emitted malformed or truncated JSON arguments. */
  parseError?: string;
}

export interface LLMProvider {
  projectMessages?(messages: Message[], model?: string): Message[];
  countPromptTokens?(messages: Message[], tools: ToolSchema[], model?: string): number | import('./token-estimation.js').PromptTokenEstimate | undefined;
  getModelCapabilities?(model?: string): import('./model-context.js').ModelCapabilities | undefined;
  getProviderIdentity?(): string;
  getDefaultModel(): string;
  chat(messages: Message[], tools: ToolSchema[], options?: LLMCallOptions): Promise<LLMResponse>;
  chatStream(messages: Message[], tools: ToolSchema[], callbacks: StreamCallbacks, options?: LLMCallOptions): Promise<LLMResponse>;
}

export interface LLMCallOptions {
  model?: string; temperature?: number; maxTokens?: number; reasoningEffort?: string;
  timeoutS?: number; streamIdleTimeoutS?: number; signal?: AbortSignal;
}

export interface StreamCallbacks {
  onActivity?: () => void;
  onContentDelta: (delta: string) => Promise<void> | void;
  onThinkingDelta?: (delta: string) => Promise<void> | void;
  onToolCallDelta?: (delta: Record<string, unknown>) => Promise<void> | void;
}

export interface Message {
  attachments?: import('./message-parts.js').AttachmentSource[];
  messageParts?: import('./message-parts.js').MessageParts;
  id?: string; runId?: string; turnId?: string;
  source?: 'fact' | 'derived' | 'runtime' | 'synthetic';
  contextAuthority?: 'policy';
  replayProvider?: string; replayModel?: string;
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentBlock[] | null;
  tool_calls?: ToolCall[]; tool_call_id?: string; name?: string;
  reasoning_content?: string | null; thinking_blocks?: unknown[];
}

export interface ToolCall { id: string; type: string; function: { name: string; arguments: string }; }

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string }; _meta?: Record<string, unknown> };

export interface AgentHookContext {
  messageId?: string; iteration: number; streamAttempt?: number; sourceRequestId?: string;
  providerInputHash?: string; provisionalBytes?: { text: number; reasoning: number; tool: number };
  streamReset?: import('./runtime/stream-boundary.js').StreamReset;
  messages: Message[]; response: LLMResponse | null; usage: Record<string, number>;
  toolCalls: ToolCallRequest[]; toolResults: unknown[]; toolEvents: ToolEvent[];
  streamedContent: boolean; streamedReasoning: boolean; finalContent: string | null;
  stopReason: string | null; error: string | null;
}

export interface ToolEvent {
  toolCallId: string; outcome?: import("./tool-stream.js").ToolOutcome;
  name: string; status: "ok" | "error"; detail: string;
}

export interface RuntimeResolution {
  kind: "response_ready" | "partial" | "cancelled" | "timed_out" | "failed";
  reasonCode: string; retryable: boolean; safePartialContent?: string;
}

export interface AgentHook {
  onToolInput?(ctx: AgentHookContext, delta: Record<string, unknown>, signal?: AbortSignal): Promise<void> | void;
  onCandidateRejected?(ctx: AgentHookContext, safeContent: string, reasonCode: string): Promise<void> | void;
  wantsStreaming(): boolean;
  beforeIteration(ctx: AgentHookContext): Promise<void> | void;
  onStream(ctx: AgentHookContext, delta: string, signal?: AbortSignal): Promise<void> | void;
  onStreamEnd(ctx: AgentHookContext, resuming: boolean): Promise<void> | void;
  beforeExecuteTools(ctx: AgentHookContext): Promise<void> | void;
  emitReasoning(text: string | null, signal?: AbortSignal): Promise<void> | void;
  emitReasoningEnd(): Promise<void> | void;
  afterIteration(ctx: AgentHookContext): Promise<void> | void;
  finalizeContent(ctx: AgentHookContext, content: string | null): string | null;
}

export interface AgentRunSpec {
  onRuntimePhase?: (phase: import('./message-projection.js').RunPhase) => Promise<void> | void;
  onToolEvent?: (event: import("./tool-stream.js").ToolLifecycleEvent) => Promise<void> | void;
  streamingLimits?: import('./runtime/streaming-coordinator.js').StreamingLimits;
  runtimeRunId?: string;
  contextEvidence?: (source: readonly Message[], summary?: import('./runtime/auto-compact.js').SummaryRecord) => {
    runId: string; requestId: string;
    receipts: Array<{ toolCallId: string; receiptHash: string; content: string }>;
    omitted: string[];
  };
  onRuntimeEvent?: (event: import("./runtime/events.js").RuntimeEvent) => void | Promise<void>;
  budgetLimits?: import("./runtime/contracts.js").RuntimeBudgetLimits;
  runTimeoutMs?: number; toolTimeoutMs?: number;
  toolTimeoutMode?: 'abort-run' | 'return-error';
  toolTimeoutGraceMs?: number;
  resumeCheckpoint?: Record<string, unknown>;
  recoveryLimits?: import("./runtime/recovery-policy.js").RecoveryLimits;
  streamIdleTimeoutS?: number; onToolExecution?: (execution: Promise<unknown>) => void;
  supervisorMode?: "observe" | "enforce";
  initialMessages: Message[]; tools: ToolRegistry; model: string;
  maxIterations: number; maxToolResultChars: number; temperature?: number; maxTokens?: number;
  reasoningEffort?: string; hook: AgentHook; errorMessage?: string; maxIterationsMessage?: string;
  concurrentTools?: boolean; failOnToolError?: boolean; loopGuardThreshold?: number;
  workspace?: string; sessionKey?: string;
  contextPolicy?: {
    watermark?: number; target?: number; summaryMaxTokens?: number; recentToolBatches?: 1 | 2;
    evidenceReferences?: 'full' | 'canonical';
    compactionMode?: 'strict-json' | 'cache-friendly';
    tokenMeter?: 'conservative' | 'anchored';
    dynamicOutputCap?: boolean;
    budgetNoticeMode?: 'always' | 'threshold';
    preservePlaintextCredentials?: boolean;
  };
  contextPins?: { goal?: string; constraints?: string[]; pending?: string[]; evidence?: string[]; uncertain?: string[] };
  contextWindowTokens?: number; contextBlockLimit?: number; providerRetryMode?: string;
  progressCallback?: ((incremental: string) => Promise<void>) | null;
  streamProgressDeltas?: boolean; retryWaitCallback?: ((content: string) => Promise<void>) | null;
  checkpointCallback?: ((payload: Record<string, unknown>) => Promise<void>) | null;
  injectionCallback?: ((limit?: number) => Promise<Message[]>) | null;
  llmTimeoutS?: number; signal?: AbortSignal;
  onProviderRequest?: (request: Promise<LLMResponse>) => void;
  validateFinalResponse?: (content: string) => Promise<{ ok: true } | { ok: false; repairPrompt: string; disableTools?: boolean }> | { ok: true } | { ok: false; repairPrompt: string; disableTools?: boolean };
  idempotencyKey?: string;
  toolProgressCallback?: ((event: Record<string, unknown>) => Promise<void> | void) | null;
}

export interface AgentRunResult {
  runtimeError?: import("./runtime/recovery-policy.js").RuntimeError;
  runtimeState?: import("./runtime/recovery-policy.js").RecoverySnapshot;
  resolution?: RuntimeResolution; finalContent: string | null; messages: Message[];
  toolsUsed: string[]; usage: Record<string, number>; lastPromptTokens?: number; stopReason: string;
  error: string | null; toolEvents: ToolEvent[]; hadInjections: boolean;
}

export interface ToolRegistry {
  register(tool: Tool): void;
  unregister(name: string): void;
  get(name: string): Tool | undefined;
  has(name: string): boolean;
  getDefinitions(): ToolSchema[];
  execute(name: string, params: Record<string, unknown>, context?: ToolExecutionContext): Promise<unknown>;
  readonly toolNames: string[];
}

export interface RuntimeCheckpoint {
  assistant_message?: Record<string, unknown>;
  completed_tool_results?: Record<string, unknown>[];
  pending_tool_calls?: Record<string, unknown>[];
}

export interface ToolExecutionContext {
  signal?: AbortSignal; sessionKey?: string; idempotencyKey?: string; toolCallId?: string;
  progressCallback?: ((event: Record<string, unknown>) => Promise<void> | void) | null;
  preserveErrors?: boolean;
}

export interface Tool {
  readonly timeoutMs?: number; readonly name: string; readonly description: string;
  readonly parameters: ToolSchema["parameters"]; readonly readOnly: boolean;
  readonly concurrencySafe: boolean; readonly exclusive: boolean;
  readonly pollingSafe?: boolean;
  readonly scope?: string[]; readonly ownerOnly?: boolean; readonly group?: string;
  readonly pluginId?: string; readonly requiresApproval?: boolean; readonly dangerLevel?: number;
  execute(params: Record<string, unknown>, context?: ToolExecutionContext): Promise<unknown>;
  castParams?(params: Record<string, unknown>): Record<string, unknown>;
}

export type { TurnPhase, RunControl, RuntimeStateSnapshot } from './runtime/contracts.js';
