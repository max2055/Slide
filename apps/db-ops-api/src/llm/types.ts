export type ModelInputType = 'text' | 'image' | 'audio' | 'video';

export interface ModelDefinitionConfig {
  id: string;
  name: string;
  reasoning: boolean;
  input: ModelInputType[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
}

export interface ModelProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  api: 'openai-completions' | 'anthropic' | 'native';
  models: ModelDefinitionConfig[];
  defaultModelId?: string;
  apiKey?: string;
}

export interface LLMUsageRecord {
  providerId: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  timestamp: number;
  purpose?: string;
  userId?: string;
  sessionId?: string;
}

export interface LLMResponse {
  success: boolean;
  content?: string;
  usage?: { input_tokens: number; output_tokens: number; total_tokens: number };
  model?: string;
  provider?: string;
  duration_ms?: number;
  error?: string;
}
