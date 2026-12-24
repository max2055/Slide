/**
 * LLM Provider Catalog — declarative registry for supported LLM providers.
 */
import type { ModelDefinitionConfig, ModelProviderConfig } from './types.js';

export const SUPPORTED_PROVIDER_IDS = ['anthropic', 'openai', 'bailian', 'deepseek', 'minimax', 'glm', 'ollama'] as const;
export type SupportedProviderId = typeof SUPPORTED_PROVIDER_IDS[number];

type ModelCost = { input: number; output: number; cacheRead: number; cacheWrite: number };
type ModelTuple = readonly [
  id: string,
  name: string,
  reasoning: boolean,
  input: readonly ('text' | 'image')[],
  cost: readonly [number, number, number, number],
  contextWindow: number,
  maxTokens: number,
];

interface ProviderSpec {
  id: SupportedProviderId;
  name: string;
  api: ModelProviderConfig['api'];
  baseUrl: string;
  defaultModelId: string;
  hosts: readonly string[];
  port?: string;
  models: readonly ModelTuple[];
}

const ZERO_COST: readonly [number, number, number, number] = [0, 0, 0, 0];
const TXT = ['text'] as const;
const IMG = ['text', 'image'] as const;

const toModel = ([id, name, reasoning, input, [ci, co, cr, cw], contextWindow, maxTokens]: ModelTuple): ModelDefinitionConfig => ({
  id, name, reasoning, input: [...input],
  cost: { input: ci, output: co, cacheRead: cr, cacheWrite: cw } as ModelCost,
  contextWindow, maxTokens,
});

function isNativeEndpoint(baseUrl: string | undefined, hosts: readonly string[], port?: string): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && hosts.includes(url.hostname) && (port === undefined || url.port === port);
  } catch {
    return false;
  }
}

const PROVIDER_SPECS: Record<SupportedProviderId, ProviderSpec> = {
  anthropic: {
    id: 'anthropic', name: 'Anthropic', api: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1', defaultModelId: 'claude-sonnet-4-20250929',
    hosts: ['api.anthropic.com'],
    models: [
      ['claude-sonnet-4-20250929', 'Claude Sonnet 4', false, IMG, [3.0, 15.0, 0.3, 3.75], 200000, 64000],
      ['claude-opus-4-20250514', 'Claude Opus 4', false, IMG, [15.0, 75.0, 1.5, 18.75], 200000, 64000],
      ['claude-haiku-4-5-20251001', 'Claude Haiku 4.5', false, IMG, [0.8, 4.0, 0.08, 1.0], 200000, 64000],
    ],
  },
  openai: {
    id: 'openai', name: 'OpenAI', api: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1', defaultModelId: 'gpt-4o',
    hosts: ['api.openai.com'],
    models: [
      ['gpt-4o', 'GPT-4o', false, IMG, [2.5, 10.0, 1.25, 0], 128000, 16384],
      ['gpt-4o-mini', 'GPT-4o Mini', false, IMG, [0.15, 0.6, 0.075, 0], 128000, 16384],
      ['gpt-4.1', 'GPT-4.1', false, IMG, [2.0, 8.0, 0.5, 0], 1000000, 32768],
      ['o4-mini', 'o4 Mini', true, TXT, [1.1, 4.4, 0.275, 0], 200000, 100000],
    ],
  },
  bailian: {
    id: 'bailian', name: '阿里云百炼', api: 'openai-completions',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', defaultModelId: 'qwen-plus',
    hosts: ['dashscope.aliyuncs.com'],
    models: [
      ['qwen-plus', 'Qwen-Plus', false, IMG, [0.0005, 0.002, 0, 0], 131072, 65536],
      ['qwen-max', 'Qwen-Max', false, IMG, [0.004, 0.012, 0, 0], 32768, 8192],
      ['qwen-turbo', 'Qwen-Turbo', false, IMG, [0.0003, 0.0009, 0, 0], 131072, 65536],
      ['qwen-long', 'Qwen-Long', false, TXT, [0.0005, 0.002, 0, 0], 1000000, 65536],
      ['deepseek-v3', 'DeepSeek-V3 (阿里云)', false, TXT, [0.0014, 0.004, 0, 0], 65536, 8192],
    ],
  },
  deepseek: {
    id: 'deepseek', name: 'DeepSeek', api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com/v1', defaultModelId: 'deepseek-chat',
    hosts: ['api.deepseek.com'],
    models: [
      ['deepseek-chat', 'DeepSeek Chat', false, TXT, [0.00039, 0.0016, 0, 0], 65536, 4096],
      ['deepseek-coder', 'DeepSeek Coder', false, TXT, [0.00039, 0.0016, 0, 0], 16384, 4096],
      ['deepseek-reasoner', 'DeepSeek Reasoner', true, TXT, [0.00077, 0.0032, 0, 0], 65536, 8192],
    ],
  },
  minimax: {
    id: 'minimax', name: 'MiniMax', api: 'openai-completions',
    baseUrl: 'https://api.minimax.chat/v1', defaultModelId: 'MiniMax-Text-01',
    hosts: ['api.minimax.chat'],
    models: [
      ['MiniMax-Text-01', 'MiniMax Text 01', false, TXT, [0.001, 0.001, 0, 0], 245760, 65536],
      ['MiniMax-VL-01', 'MiniMax VL 01', false, IMG, [0.001, 0.001, 0, 0], 245760, 65536],
      ['abab6.5s', 'abab6.5s', false, TXT, [0.0007, 0.0007, 0, 0], 32768, 8192],
      ['abab6.5g', 'abab6.5g', false, TXT, [0.0035, 0.0035, 0, 0], 32768, 8192],
      ['abab5.5s', 'abab5.5s', false, TXT, [0.0007, 0.0007, 0, 0], 8192, 4096],
    ],
  },
  glm: {
    id: 'glm', name: '智谱 GLM', api: 'openai-completions',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4', defaultModelId: 'glm-4',
    hosts: ['open.bigmodel.cn'],
    models: [
      ['glm-4', 'GLM-4', false, TXT, [0.0014, 0.0014, 0, 0], 128000, 4096],
      ['glm-4-flash', 'GLM-4 Flash', false, TXT, [0.00014, 0.00014, 0, 0], 128000, 4096],
      ['glm-4-plus', 'GLM-4 Plus', false, TXT, [0.0007, 0.0007, 0, 0], 128000, 4096],
      ['glm-4-long', 'GLM-4 Long', false, TXT, [0.00014, 0.00014, 0, 0], 1000000, 4096],
      ['glm-3-turbo', 'GLM-3 Turbo', false, TXT, [0.00007, 0.00007, 0, 0], 128000, 4096],
      ['chatglm-4', 'ChatGLM-4', false, TXT, [0.0014, 0.0014, 0, 0], 128000, 4096],
    ],
  },
  ollama: {
    id: 'ollama', name: 'Ollama 本地', api: 'openai-completions',
    baseUrl: 'http://localhost:11434/v1', defaultModelId: 'qwen2.5-coder:32b',
    hosts: ['localhost', '127.0.0.1'], port: '11434',
    models: [
      ['qwen2.5-coder:32b', 'Qwen2.5-Coder 32B', false, TXT, ZERO_COST, 32768, 8192],
      ['qwen2.5-coder:14b', 'Qwen2.5-Coder 14B', false, TXT, ZERO_COST, 32768, 8192],
      ['qwen2.5:32b', 'Qwen2.5 32B', false, TXT, ZERO_COST, 32768, 8192],
      ['qwen2.5:14b', 'Qwen2.5 14B', false, TXT, ZERO_COST, 32768, 8192],
      ['deepseek-coder:33b', 'DeepSeek-Coder 33B', false, TXT, ZERO_COST, 16384, 4096],
      ['deepseek-r1:8b', 'DeepSeek-R1 8B', true, TXT, ZERO_COST, 32768, 8192],
      ['llama3.1:70b', 'Llama 3.1 70B', false, TXT, ZERO_COST, 8192, 4096],
      ['llama3.1:8b', 'Llama 3.1 8B', false, TXT, ZERO_COST, 8192, 2048],
      ['codellama:34b', 'Code Llama 34B', false, TXT, ZERO_COST, 16384, 4096],
    ],
  },
};

const buildProvider = (id: SupportedProviderId, baseUrl?: string): ModelProviderConfig => {
  const spec = PROVIDER_SPECS[id];
  return {
    id: spec.id,
    name: spec.name,
    baseUrl: baseUrl ?? spec.baseUrl,
    api: spec.api,
    models: spec.models.map(toModel),
    defaultModelId: spec.defaultModelId,
  };
};

const isNative = (id: SupportedProviderId) => (baseUrl: string | undefined) =>
  isNativeEndpoint(baseUrl, PROVIDER_SPECS[id].hosts, PROVIDER_SPECS[id].port);

export const getAllProviders = (): ModelProviderConfig[] => SUPPORTED_PROVIDER_IDS.map((id) => buildProvider(id));
export const getProvider = (providerId: string): ModelProviderConfig | null =>
  isSupportedProvider(providerId) ? buildProvider(providerId) : null;
export const isSupportedProvider = (providerId: string): providerId is SupportedProviderId =>
  SUPPORTED_PROVIDER_IDS.includes(providerId as SupportedProviderId);
export const resolveProviderFromBaseUrl = (baseUrl: string): SupportedProviderId | null =>
  SUPPORTED_PROVIDER_IDS.find((id) => isNativeEndpoint(baseUrl, PROVIDER_SPECS[id].hosts, PROVIDER_SPECS[id].port)) ?? null;
export const getDefaultProvider = (): ModelProviderConfig => buildProvider('bailian');

export const ANTHROPIC_BASE_URL = PROVIDER_SPECS.anthropic.baseUrl;
export const ANTHROPIC_DEFAULT_MODEL_ID = PROVIDER_SPECS.anthropic.defaultModelId;
export const ANTHROPIC_MODEL_CATALOG = PROVIDER_SPECS.anthropic.models.map(toModel);
export const isNativeAnthropicBaseUrl = isNative('anthropic');
export const buildAnthropicProvider = () => buildProvider('anthropic');

export const OPENAI_BASE_URL = PROVIDER_SPECS.openai.baseUrl;
export const OPENAI_DEFAULT_MODEL_ID = PROVIDER_SPECS.openai.defaultModelId;
export const OPENAI_MODEL_CATALOG = PROVIDER_SPECS.openai.models.map(toModel);
export const isNativeOpenAIBaseUrl = isNative('openai');
export const buildOpenAIProvider = () => buildProvider('openai');

export const BAILIAN_BASE_URL = PROVIDER_SPECS.bailian.baseUrl;
export const BAILIAN_DEFAULT_MODEL_ID = PROVIDER_SPECS.bailian.defaultModelId;
export const BAILIAN_MODEL_CATALOG = PROVIDER_SPECS.bailian.models.map(toModel);
export const isNativeBailianBaseUrl = isNative('bailian');
export const buildBailianProvider = () => buildProvider('bailian');

export const DEEPSEEK_BASE_URL = PROVIDER_SPECS.deepseek.baseUrl;
export const DEEPSEEK_DEFAULT_MODEL_ID = PROVIDER_SPECS.deepseek.defaultModelId;
export const DEEPSEEK_MODEL_CATALOG = PROVIDER_SPECS.deepseek.models.map(toModel);
export const isNativeDeepSeekBaseUrl = isNative('deepseek');
export const buildDeepSeekProvider = () => buildProvider('deepseek');

export const MINIMAX_BASE_URL = PROVIDER_SPECS.minimax.baseUrl;
export const MINIMAX_DEFAULT_MODEL_ID = PROVIDER_SPECS.minimax.defaultModelId;
export const MINIMAX_MODEL_CATALOG = PROVIDER_SPECS.minimax.models.map(toModel);
export const isNativeMiniMaxBaseUrl = isNative('minimax');
export const buildMiniMaxProvider = () => buildProvider('minimax');

export const GLM_BASE_URL = PROVIDER_SPECS.glm.baseUrl;
export const GLM_DEFAULT_MODEL_ID = PROVIDER_SPECS.glm.defaultModelId;
export const GLM_MODEL_CATALOG = PROVIDER_SPECS.glm.models.map(toModel);
export const isNativeGlmBaseUrl = isNative('glm');
export const buildGlmProvider = () => buildProvider('glm');

export const OLLAMA_DEFAULT_BASE_URL = PROVIDER_SPECS.ollama.baseUrl;
export const OLLAMA_DEFAULT_MODEL_ID = PROVIDER_SPECS.ollama.defaultModelId;
export const OLLAMA_MODEL_CATALOG = PROVIDER_SPECS.ollama.models.map(toModel);
export const isNativeOllamaBaseUrl = isNative('ollama');
export const buildOllamaProvider = (baseUrl?: string) => buildProvider('ollama', baseUrl);
