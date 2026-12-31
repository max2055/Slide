import type {
  GatewayAgentRow as SharedGatewayAgentRow,
  SessionsListResultBase,
  SessionsPatchResultBase,
} from "../src/shared/session-types.js";

export type ModelReasoningProtocol =
  | "none"
  | "openai_effort"
  | "deepseek_thinking"
  | "enable_thinking"
  | "chat_template_kwargs"
  | "anthropic_thinking";

export type ModelReasoningConfig = {
  protocol: ModelReasoningProtocol;
  levels?: string[];
  defaultLevel?: string;
};

export type GatewaySessionsDefaults = {
  modelProvider: string | null;
  model: string | null;
  contextTokens: number | null;
  supportsVision?: boolean;
  reasoningProtocol?: ModelReasoningProtocol;
  thinkingLevels?: string[];
  thinkingOptions?: GatewayThinkingLevelOption[];
  thinkingDefault?: string;
};

export type GatewayThinkingLevelOption = {
  id: string;
  label: string;
};

export type ChatModelOverride = import("./chat-model-ref.types.ts").ChatModelOverride;

export type GatewayAgentRow = SharedGatewayAgentRow;

export type AgentsListResult = {
  defaultId: string;
  mainKey: string;
  scope: string;
  agents: GatewayAgentRow[];
  capabilities?: AgentUiCapabilities;
};

export type AgentUiCapability = { state: 'supported' | 'readonly' | 'unsupported'; reason?: string };
export type AgentUiCapabilities = Record<
  'sessions' | 'files' | 'tools' | 'skills' | 'cron' | 'modelSelection' | 'fallback' | 'reload' | 'edit',
  AgentUiCapability
>;

export type AgentIdentityResult = {
  agentId: string;
  name: string;
  avatar: string;
  emoji?: string;
};

export type SessionRunStatus = "running" | "done" | "failed" | "killed" | "timeout";

export type SessionCompactionCheckpointReason =
  | "manual"
  | "auto-threshold"
  | "overflow-retry"
  | "timeout-retry";

export type SessionCompactionTranscriptReference = {
  sessionId: string;
  sessionFile?: string;
  leafId?: string;
  entryId?: string;
};

export type SessionCompactionCheckpoint = {
  checkpointId: string;
  sessionKey: string;
  sessionId: string;
  createdAt: number;
  reason: SessionCompactionCheckpointReason;
  tokensBefore?: number;
  tokensAfter?: number;
  summary?: string;
  firstKeptEntryId?: string;
  preCompaction: SessionCompactionTranscriptReference;
  postCompaction: SessionCompactionTranscriptReference;
};

export type GatewaySessionRow = {
  key: string;
  spawnedBy?: string;
  kind: "direct" | "group" | "global" | "unknown";
  label?: string;
  displayName?: string;
  surface?: string;
  subject?: string;
  room?: string;
  space?: string;
  updatedAt: number | null;
  sessionId?: string;
  systemSent?: boolean;
  abortedLastRun?: boolean;
  thinkingLevel?: string;
  thinkingLevels?: string[];
  thinkingOptions?: GatewayThinkingLevelOption[];
  thinkingDefault?: string;
  hasActiveRun?: boolean;
  fastMode?: boolean;
  linkedInvestigationId?: string | null;
  linkedInvestigationSource?: "alert" | "manual" | null;
  verboseLevel?: string;
  reasoningLevel?: string;
  elevatedLevel?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  totalTokensFresh?: boolean;
  lastPromptTokens?: number;
  lastPromptTokensFresh?: boolean;
  status?: SessionRunStatus;
  startedAt?: number;
  endedAt?: number;
  runtimeMs?: number;
  childSessions?: string[];
  model?: string;
  modelProvider?: string;
  contextTokens?: number;
  compactionCheckpointCount?: number;
  latestCompactionCheckpoint?: SessionCompactionCheckpoint;
};

export type SessionsListResult = SessionsListResultBase<GatewaySessionsDefaults, GatewaySessionRow> & {
  queriedActiveMinutes?: number;
};

export type SessionsPatchResult = SessionsPatchResultBase<{
  sessionId: string;
  updatedAt?: number;
  thinkingLevel?: string;
  fastMode?: boolean;
  verboseLevel?: string;
  reasoningLevel?: string;
  elevatedLevel?: string;
}> & {
  resolved?: {
    modelProvider?: string;
    model?: string;
  };
};

/** A model entry returned by the gateway model-catalog endpoint. */
export type ModelCatalogEntry = {
  id: string;
  name: string;
  provider: string;
  alias?: string;
  contextWindow?: number;
  reasoning?: boolean;
  reasoningConfig?: ModelReasoningConfig;
  supportsVision?: boolean;
  input?: Array<"text" | "image" | "document">;
};

export type AttentionSeverity = "error" | "warning" | "info";

export type AttentionItem = {
  severity: AttentionSeverity;
  icon: string;
  title: string;
  description: string;
  href?: string;
  external?: boolean;
};
