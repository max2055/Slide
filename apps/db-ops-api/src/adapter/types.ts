import type { ToolSchema, RuntimeResolution } from '@slide/agent-core';
import type { ToolWireEvent } from '@slide/agent-core/tool-stream';
import type { ProjectionFrame, ProjectionOperation } from '@slide/agent-core/message-projection';

export interface TextDeltaEvent {
  type: 'text_delta'; delta: string; partId?: string; partText?: string; reset?: boolean;
  thinkingContent?: string; anchorId?: string; sourceRequestId?: string; discardedBytes?: number;
}
export type ToolStartEvent = Extract<ToolWireEvent, { type: 'tool_start' }>;
export type ToolResultEvent = Extract<ToolWireEvent, { type: 'tool_result' }>;
export type ToolErrorEvent = Extract<ToolWireEvent, { type: 'tool_error' }>;
export type ToolStateEvent = Extract<ToolWireEvent, { type: 'tool_state' }>;
export type ToolProgressEvent = Extract<ToolWireEvent, { type: 'tool_progress' }>;

export interface ChatTerminalContent {
  projection?: ProjectionFrame; messageParts?: import('@slide/agent-core').MessageParts;
  resolution?: RuntimeResolution; finalContent?: string; thinkingContent?: string;
  stopReason?: string; messageSequence?: number; durationMs?: number;
}
export interface CompleteEvent extends ChatTerminalContent { type: 'complete'; }
export interface ThinkingDeltaEvent { type: 'thinking_delta'; delta: string; }
export interface ThinkingEndEvent { type: 'thinking_end'; }
export interface ErrorEvent extends ChatTerminalContent { type: 'error'; error: string; }
export interface CancelledEvent extends ChatTerminalContent { type: 'cancelled'; }

export type ChatEvent = (
  | { type: 'message_parts'; operations: ProjectionOperation[] }
  | TextDeltaEvent | ToolStartEvent | ToolResultEvent | ToolErrorEvent
  | ThinkingDeltaEvent | ThinkingEndEvent | ToolStateEvent | ToolProgressEvent
  | CompleteEvent | CancelledEvent | ErrorEvent
) & { projection?: ProjectionFrame; sequence?: number; attempt?: number };

export type ChatEventConsumer = ((event: ChatEvent, signal?: AbortSignal) => void)
  | ((event: ChatEvent, signal?: AbortSignal) => Promise<void>);

export type AgentFeature =
  | 'sessions' | 'files' | 'tools' | 'skills' | 'cron'
  | 'modelSelection' | 'fallback' | 'reload' | 'edit';

export interface AgentFeatureCapability { state: 'supported' | 'readonly' | 'unsupported'; reason?: string; }
export interface AgentCapabilities {
  streaming: boolean; toolCalling: boolean; maxContextTokens: number;
  supportsCustomSystemPrompt: boolean; features: Record<AgentFeature, AgentFeatureCapability>;
}

export interface ChatResult {
  resolution?: RuntimeResolution; thinkingContent?: string;
  finalContent: string | null; usage?: Record<string, number>; stopReason?: string;
}
export interface InvokeResult {
  resolution?: RuntimeResolution; content: string | null; usage?: Record<string, number>;
  toolEvents?: Array<{ name: string; status: string; detail: string }>;
  stopReason?: string; error?: string | null; iterationCount?: number;
}
export interface InvokeOptions {
  purpose?: string; signal?: AbortSignal; runtimeRunId?: string;
  beforeProviderRequest?: () => Promise<void>;
  recordAnalysisExecution?: (event: import('../analysis/analysis-execution.js').AnalysisExecutionEvent) => Promise<void>;
}

export interface IAgentEngine {
  configureInvestigationExecutor?(executor: import('../investigations/executor.js').InvestigationExecutor): void;
  executeInvestigation?(command: import('../investigations/executor.js').InvestigationExecuteCommand): Promise<import('./agent-run-service.js').AgentRun>;
  dispose?(): Promise<void>;
  start(): Promise<void>;
  chat(sessionKey: string, message: string, onEvent: ChatEventConsumer): Promise<ChatResult>;
  invoke(sessionKey: string, message: string, systemPrompt?: string, options?: InvokeOptions): Promise<InvokeResult>;
  listTools(): ToolSchema[];
  capabilities(): AgentCapabilities;
}
