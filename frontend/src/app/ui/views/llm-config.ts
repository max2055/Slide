import { LitElement, html, css, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { apiClient } from "../../../api/index.js";
import { icons } from "../../../icons.js";
import { sharedSettingsPageStyles, settingsWidePageStyles, settingsControlStyles, settingsSkeletonStyles } from "../../styles/shared-settings-page-styles.ts";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedSkeletonStyles } from "../../styles/shared-skeleton-styles.ts";
import { showToast } from "../components/app-toast-container.js";
import "../components/app-card.js";
import "../components/app-form-field.js";
import "../components/app-notice.js";
import "../components/app-dialog.js";
import "../components/app-badge.js";
import "../components/app-toggle.js";

interface LLMProvider {
  id: number; name: string; display_name: string; deployment_type: string; api_format?: string;
  api_base_url?: string; default_model?: string; models_supported?: ModelConfig[];
  enabled: boolean; is_default: boolean; supports_function_call?: boolean;
  context_window?: number; max_tokens?: number; supports_vision?: boolean;
}
type ModelReasoningProtocol =
  | "none"
  | "openai_effort"
  | "deepseek_thinking"
  | "enable_thinking"
  | "chat_template_kwargs"
  | "anthropic_thinking";
interface ModelReasoningConfig {
  protocol: ModelReasoningProtocol;
  levels?: string[];
  defaultLevel?: string;
}
interface ModelConfig {
  id: string; name?: string; contextWindow?: number; maxTokens?: number;
  cost?: { input?: number; output?: number }; supportsFunctionCall?: boolean; supportsVision?: boolean;
  parameterSource?: "api" | "catalog" | "unknown" | "manual"; parameterProvider?: string;
  reasoning?: ModelReasoningConfig;
}
interface FormData {
  name: string; display_name: string; api_base_url: string; default_model: string; deployment_type: string;
  api_format: string; api_key: string; enabled: boolean; is_default: boolean; models: ModelConfig[];
  supports_function_call?: boolean; context_window?: number; supports_vision?: boolean; provider_type?: string;
}
interface ProviderTemplate {
  id: string; name: string; displayName: string; color: string; bg: string;
  baseUrl: string; defaultModel: string; deploymentType: string; description: string; models: string[];
}
interface SceneConfig {
  scene: string; binding: { provider_id: number; model: string } | null;
  effective: { provider_id: number; provider_name: string; model: string; source: string } | null; error: string | null;
}
interface LLMConfigMutationResult { success?: boolean; error?: string; applied?: boolean; reloadError?: string }
interface ApplyWarning { message: string; retry?: () => void }
type ViewMode = "placeholder" | "picker" | "form";

const API_FORMATS = [
  { value: "", label: "自动检测" }, { value: "openai-completions", label: "OpenAI Completions" },
  { value: "anthropic-messages", label: "Anthropic Messages" }, { value: "ollama", label: "Ollama" },
];
const DEPLOY_TYPES = [
  { value: "api", label: "API (云端)" }, { value: "local", label: "本地 (Ollama/vLLM)" }, { value: "cloud", label: "Cloud (代理)" },
];
const PROVIDER_TEMPLATES: ProviderTemplate[] = [
  { id: "stepfun", name: "stepfun", displayName: "StepFun 阶跃星辰", color: "var(--accent)", bg: "var(--accent-subtle)", baseUrl: "https://api.stepfun.com/v1", defaultModel: "step-3.5-flash-2603", deploymentType: "api", description: "Step 3.5 / 3.7 Flash", models: ["step-3.5-flash-2603", "step-3.5-flash", "step-3.7-flash"] },
  { id: "mimo", name: "mimo", displayName: "Xiaomi MiMo", color: "var(--accent)", bg: "var(--accent-subtle)", baseUrl: "https://api.xiaomimimo.com/v1", defaultModel: "mimo-v2-flash", deploymentType: "api", description: "MiMo Flash / Pro", models: ["mimo-v2-flash", "mimo-v2-pro", "mimo-v2.6-flash", "mimo-v2.6-pro"] },
  { id: "anthropic", name: "anthropic", displayName: "Anthropic Claude", color: "#d97706", bg: "rgba(217,119,6,0.12)", baseUrl: "https://api.anthropic.com/v1", defaultModel: "claude-sonnet-4-6", deploymentType: "api", description: "Claude Sonnet / Opus / Haiku", models: ["claude-opus-4-7", "claude-sonnet-4-6", "claude-haiku-4-5", "claude-opus-4-5", "claude-sonnet-4-5", "claude-3.5-sonnet", "claude-3.5-haiku"] },
  { id: "openai", name: "openai", displayName: "OpenAI", color: "#10a37f", bg: "rgba(16,163,127,0.12)", baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-4.1", deploymentType: "api", description: "GPT-4.1 / GPT-4o / o4-mini", models: ["gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "gpt-4o", "gpt-4o-mini", "o4-mini", "o3-mini", "gpt-4-turbo"] },
  { id: "deepseek", name: "deepseek", displayName: "DeepSeek", color: "#4f46e5", bg: "rgba(79,70,229,0.12)", baseUrl: "https://api.deepseek.com/v1", defaultModel: "deepseek-v4-pro", deploymentType: "api", description: "DeepSeek V4 Pro / Flash", models: ["deepseek-v4-pro", "deepseek-v4-flash", "deepseek-reasoner", "deepseek-chat", "deepseek-coder"] },
  { id: "ollama", name: "ollama", displayName: "Ollama", color: "#374151", bg: "rgba(55,65,81,0.12)", baseUrl: "http://localhost:11434/v1", defaultModel: "qwen2.5-coder:32b", deploymentType: "local", description: "本地部署 · 开源模型", models: ["qwen2.5-coder:32b", "qwen2.5:72b", "llama3.3:70b", "deepseek-r1:70b", "codellama:70b", "mistral:7b", "gemma3:27b", "phi4:14b"] },
];
const SCENE_LABELS: Record<string, string> = { default: "全局默认", chat: "智能对话", sql_analysis: "SQL 分析", fault_diagnosis: "故障诊断", health_check: "健康检查" };
const APPLY_ERROR_REASONS: Record<string, string> = { LLM_CONFIGURATION_UNAVAILABLE: "运行时未能建立可用的模型客户端，请检查凭据和模型配置；运行时继续使用上一份可用配置。" };
const PARAM_SOURCE_LABELS: Record<string, string> = { api: "供应商 API", catalog: "内置目录", manual: "手动覆盖", unknown: "未知" };
const NON_CHAT_MODEL_RE = /(?:^|[-_./:])(tts|asr|whisper|realtime|embed|embedding|embeddings|rerank|reranker|moderation|image-edit|dall-e|sora|audio-preview|transcribe|speech)(?:$|[-_./:\d])/i;
const isNonChatModel = (id: string): boolean => NON_CHAT_MODEL_RE.test(id.trim());
const RECOGNIZED_PROVIDER_NAMES = new Set(["deepseek", "stepfun", "step", "mimo", "xiaomi", "xiaomimimo", "openai", "anthropic", "ollama"]);
const RECOGNIZED_PROVIDER_HOSTS = new Set(["api.deepseek.com", "api.stepfun.com", "api.stepfun.ai", "api.xiaomimimo.com", "api.openai.com", "api.anthropic.com"]);
function isRecognizedProvider(name: string, baseUrl: string): boolean {
  if (RECOGNIZED_PROVIDER_NAMES.has(name.trim().toLowerCase())) return true;
  try {
    const host = new URL(baseUrl.trim()).hostname.toLowerCase();
    return RECOGNIZED_PROVIDER_HOSTS.has(host) || /^token-plan-(cn|ams|sgp)\.xiaomimimo\.com$/.test(host);
  } catch {
    return false;
  }
}
const LLM_CONFIGS_UPDATED_STORAGE_KEY = "slide:llm-configs-updated";
function notifyLlmConfigsUpdated() {
  try { localStorage.setItem(LLM_CONFIGS_UPDATED_STORAGE_KEY, String(Date.now())); } catch { /* ignore */ }
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("slide-llm-configs-updated"));
}
const REASONING_PROTOCOL_OPTIONS: ReadonlyArray<{ value: ModelReasoningProtocol; label: string }> = [
  { value: "none", label: "不控制（跟随模型 / 非推理模型）" },
  { value: "deepseek_thinking", label: "DeepSeek 推理（reasoning_effort + thinking）" },
  { value: "openai_effort", label: "OpenAI 兼容（reasoning_effort）" },
  { value: "enable_thinking", label: "开关型（enable_thinking）" },
  { value: "chat_template_kwargs", label: "vLLM / SGLang（chat_template_kwargs）" },
  { value: "anthropic_thinking", label: "Anthropic Thinking（budget_tokens / adaptive）" },
];
const REASONING_PROTOCOL_DEFAULTS: Record<Exclude<ModelReasoningProtocol, "none">, { levels: string[]; defaultLevel?: string }> = {
  deepseek_thinking: { levels: ["none", "low", "high", "max"], defaultLevel: "low" },
  openai_effort: { levels: ["low", "medium", "high"], defaultLevel: "low" },
  enable_thinking: { levels: ["off", "on"], defaultLevel: "off" },
  chat_template_kwargs: { levels: ["none", "low", "high", "max"], defaultLevel: "low" },
  anthropic_thinking: { levels: ["off", "low", "medium", "high", "max"], defaultLevel: "off" },
};
const REASONING_LEVEL_TOKEN_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const blankForm = (): FormData => ({ name: "", display_name: "", api_base_url: "", default_model: "", deployment_type: "api", api_format: "", api_key: "", enabled: true, is_default: false, models: [] });

@customElement("llm-config-page")
export class LLMConfigPage extends LitElement {
  @property({ type: String }) activeTab = "providers";
  @property({ type: Boolean }) embedded = false;
  @state() private scenes: SceneConfig[] = [];
  @state() private sceneDrafts: Record<string, { provider_id: number | null; model: string }> = {};
  @state() private sceneMessage = "";
  @state() private sceneSaving = "";
  @state() private providers: LLMProvider[] = [];
  @state() private loading = true;
  @state() private error: string | null = null;
  @state() private selectedId: number | null = null;
  @state() private viewMode: ViewMode = "placeholder";
  @state() private editing: LLMProvider | null = null;
  @state() private form: FormData = blankForm();
  @state() private saving = false;
  @state() private testing = false;
  @state() private testResult: string | null = null;
  @state() private testResultOk: boolean | null = null;
  @state() private formMsg: string | null = null;
  @state() private savedOk = false;
  @state() private applyWarning: ApplyWarning | null = null;
  @state() private applyingRuntime = false;
  @state() private mutationOk: string | null = null;
  @state() private showKey = false;
  @state() private modelSuggestions: string[] = [];
  @state() private modelsLoading = false;
  @state() private modelsMessage = "";
  @state() private modelDraft: ModelConfig | null = null;
  @state() private modelLevelsText = "";
  @state() private modelIndex = -1;
  @state() private modelError = "";
  @state() private modelSaving = false;
  @state() private modelFeedback = "";
  @state() private modelFilter = "";
  @state() private modelOverrideUnlocked = false;
  @state() private discardOpen = false;
  @state() private deleteTarget: LLMProvider | null = null;
  @state() private advancedOpen = false;

  private pendingNavigation: (() => void) | null = null;
  private selectedTemplateId = "custom";
  private savedForm = "";
  private modelSyncedOriginal: ModelConfig | null = null;
  private _syncedModelSnapshots = new Map<string, ModelConfig>();
  private _modelRequestVersion = 0;
  private _loadRequestVersion = 0;
  private _sceneRequestVersion = 0;
  private _testRequestVersion = 0;
  private _savedOkTimer: ReturnType<typeof setTimeout> | null = null;

  static styles = [sharedFieldStyles, sharedBtnStyles, sharedSkeletonStyles, sharedSettingsPageStyles, settingsWidePageStyles, settingsControlStyles, settingsSkeletonStyles, css`
    :host { container-type: inline-size; }
    .shell, .detail, .detail-inner, .section-body, .model-summary { min-width: 0; }
    .provider-selector { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm) var(--space-md); margin-bottom: var(--space-lg); }
    .provider-selector label { font-size: var(--text-md); font-weight: 500; color: var(--text); }
    .provider-selector select { flex: 1; min-width: 0; max-width: 32rem; }
    .provider-selector .btn, .model-toolbar-actions .btn, .model-row .btn { flex-shrink: 0; }
    .provider-count, .model-feedback { font-size: var(--text-sm); color: var(--muted); }
    .config-section { padding: var(--space-lg) 0; border-bottom: 1px solid var(--border); }
    .config-section:first-child { padding-top: 0; }
    .section-intro { display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--space-xs) var(--space-md); margin-bottom: var(--space-md); }
    .connection-intro { align-items: center; }
    .connection-intro .btn-primary { margin-inline-start: auto; }
    .section-intro h2, .model-toolbar h2 { margin: 0; font-size: var(--text-lg); font-weight: 600; color: var(--text-strong); }
    .section-intro p, .scope-hint { margin: 0; font-size: var(--text-sm); line-height: 1.6; color: var(--muted); }
    .connection-identity { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-md); }
    .connection-identity > .form-group { min-width: 0; margin-bottom: 0; }
    .connection-hint { margin: var(--space-xs) 0 var(--space-md); }
    @container (max-width: 620px) { .connection-identity { grid-template-columns: minmax(0, 1fr); } .provider-selector select { flex-basis: calc(100% - 5rem); } .provider-count { margin-right: auto; } }
    .section-body .form-label, .section-body .form-input, .section-body .form-select { font-size: var(--text-base); }
    .model-toolbar, .model-row, .dialog-actions { display: flex; align-items: center; gap: var(--space-sm); }
    .model-toolbar { flex-wrap: wrap; margin-bottom: var(--space-xs); }
    .model-toolbar .scope-hint { flex: 1 1 16rem; min-width: min(100%, 16rem); overflow-wrap: anywhere; }
    .model-toolbar-actions { display: flex; flex-wrap: wrap; gap: var(--space-sm); max-width: 100%; }
    .connection-card::part(header), .connection-card::part(footer) { display: none; }
    .model-row { justify-content: space-between; align-items: flex-start; flex-wrap: wrap; gap: var(--space-sm) var(--space-md); padding: var(--space-md) 0; border-bottom: 1px solid var(--border); }
    .model-row:last-child { border-bottom: 0; }
    .model-summary { flex: 1 1 16rem; }
    .model-title-line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-xs); }
    .model-summary strong { font-size: var(--text-md); color: var(--text-strong); overflow-wrap: anywhere; }
    .model-summary p { margin: var(--space-xs) 0 0; font-size: var(--text-sm); line-height: 1.6; color: var(--muted); overflow-wrap: anywhere; }
    .model-row-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-xs); flex-shrink: 0; }
    .local-no-key-toggle { display: inline-flex; align-items: center; gap: var(--space-xs); margin-top: var(--space-xs); font-size: var(--text-sm); color: var(--text); cursor: pointer; }
    .local-no-key-toggle input { accent-color: var(--accent); }
    .model-filter-row { margin: var(--space-sm) 0; }
    .model-filter-row .form-input { max-width: 24rem; }
    .nonchat-banner { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-sm); margin: var(--space-sm) 0; padding: var(--space-sm) var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--panel-strong); font-size: var(--text-sm); color: var(--text); }
    .spec-lock-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-sm); margin: var(--space-md) 0; padding: var(--space-sm) var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--panel-strong); font-size: var(--text-sm); color: var(--text); }
    .spec-lock-bar--warn { background: var(--warn-subtle); border-color: color-mix(in srgb, var(--warn) 28%, transparent); }
    .model-list { max-height: 26rem; overflow-y: auto; scrollbar-gutter: stable; }
    .advanced summary, .model-advanced summary { cursor: pointer; font-size: var(--text-md); color: var(--text); padding: var(--space-xs) 0; }
    .advanced-body { padding-top: var(--space-lg); }
    .model-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-md); margin: var(--space-lg) 0; }
    .model-fields app-form-field { min-width: 0; margin: 0; }
    .raw-parameters { white-space: pre-wrap; overflow-wrap: anywhere; font-size: var(--text-sm); }
    @media (max-width: 600px) { .model-fields { grid-template-columns: minmax(0, 1fr); } .actions-bar { flex-wrap: wrap; } .dialog-actions { flex-wrap: wrap; justify-content: end; } }
    .picker-section-label { font-size: var(--text-xs); font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; margin: 4px 0 8px; }
    .template-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 10px; }
    .template-card { display: flex; flex-direction: column; align-items: center; gap: var(--space-sm); padding: 16px 12px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--card); font: inherit; cursor: pointer; text-align: center; transition: border-color var(--duration-fast) ease, background var(--duration-fast) ease; }
    .template-card:hover { border-color: var(--accent); background: var(--bg-accent); }
    .template-card:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
    .template-card .t-circle { width: 36px; height: 36px; border-radius: var(--radius-md); display: flex; align-items: center; justify-content: center; font-size: var(--text-md); font-weight: 700; }
    .template-card .t-name { font-size: var(--text-sm); font-weight: 600; color: var(--text-strong); }
    .template-card .t-desc { font-size: var(--text-xs); color: var(--muted); line-height: 1.35; }
    .template-card.custom .t-circle { border: 1.5px dashed var(--border); background: transparent; color: var(--muted); }
    .form-section-title { font-size: var(--text-xs); font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: var(--space-md); }
    .form-group { display: flex; flex-direction: column; gap: var(--space-xs); margin-bottom: var(--space-md); }
    .form-label { font-size: var(--text-sm); font-weight: 500; color: var(--text-strong); }
    .form-input, .form-select { width: 100%; min-height: var(--control-height, 40px); padding: var(--space-sm) var(--space-md); border: 1px solid var(--input, var(--border)); border-radius: var(--radius-sm); font-size: var(--text-base); background: var(--card); color: var(--text-strong); box-sizing: border-box; transition: border-color var(--duration-fast) ease, box-shadow var(--duration-fast) ease; }
    .form-input:focus-visible, .form-select:focus-visible { outline: none; border-color: var(--ring, var(--accent)); box-shadow: var(--focus-ring); }
    .form-input:disabled { opacity: 0.65; background: var(--bg-muted); cursor: not-allowed; }
    .form-hint { font-size: var(--text-xs); color: var(--muted); margin-top: 2px; }
    .model-controls { display: flex; flex-wrap: wrap; align-items: start; gap: var(--space-md); margin-bottom: var(--space-md); }
    .model-controls app-form-field { flex: 1; min-width: 180px; margin: 0; }
    .key-wrapper { position: relative; }
    .key-wrapper .form-input { padding-right: 34px; }
    .key-toggle { position: absolute; right: 6px; top: 50%; transform: translateY(-50%); width: 24px; height: 24px; padding: 0; border: none; background: transparent; color: var(--muted); cursor: pointer; display: flex; align-items: center; justify-content: center; }
    .actions-bar { display: flex; flex-wrap: wrap; gap: var(--space-sm); align-items: center; margin-top: var(--space-lg); padding-top: var(--space-md); border-top: 1px solid var(--border); }
    .actions-bar .spacer { flex: 1; }
    .test-result-region { margin-top: var(--space-sm); scroll-margin-bottom: var(--space-xl); }
    .toggle-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-md); margin: var(--space-md) 0; }
    .msg-err { margin-bottom: var(--space-md); }
    .placeholder { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; color: var(--muted); text-align: center; padding: 40px; gap: var(--space-md); }
    .placeholder svg { opacity: 0.25; }
    .placeholder p { font-size: var(--text-base); margin: 0; }
    .scene-stack { display: grid; gap: var(--space-md); }
    .scene-card-footer { display: flex; align-items: center; justify-content: space-between; gap: var(--space-md); flex-wrap: wrap; width: 100%; }
    .dialog-copy { margin: 0; color: var(--text); line-height: 1.6; }
  `];

  override connectedCallback() { super.connectedCallback(); this._load(); }
  override disconnectedCallback() {
    super.disconnectedCallback();
    this._loadRequestVersion++; this._sceneRequestVersion++; this._modelRequestVersion++;
    if (this._savedOkTimer) clearTimeout(this._savedOkTimer);
    this._resetTest();
  }

  private async _load(silent = false) {
    const version = ++this._loadRequestVersion;
    if (!silent) this.loading = true;
    this.error = null;
    try {
      const data = await apiClient.get<LLMProvider[]>("/llm/configs");
      if (version !== this._loadRequestVersion) return;
      this.providers = Array.isArray(data) ? data : [];
      await this._loadScenes(version);
      if (version !== this._loadRequestVersion) return;
      if (this.selectedId && !this.providers.some((p) => p.id === this.selectedId)) {
        this.selectedId = null; this.editing = null;
        this.viewMode = this.providers.length === 0 ? "picker" : "placeholder";
      }
      if (this.editing) {
        const fresh = this.providers.find((p) => p.id === this.editing!.id);
        if (fresh) {
          this.editing = fresh;
          this.form = { ...this.form, enabled: fresh.enabled, is_default: fresh.is_default };
          if (this.savedForm) this.savedForm = JSON.stringify({ ...(JSON.parse(this.savedForm) as FormData), enabled: fresh.enabled, is_default: fresh.is_default });
        } else this.editing = null;
      }
      if (!this.providers.length) this.viewMode = "picker";
      else if (this.viewMode === "placeholder") this._selectProvider(this.providers.find((p) => p.is_default) ?? this.providers.find((p) => p.enabled) ?? this.providers[0]);
    } catch (e: any) { if (version === this._loadRequestVersion) this.error = e.message || "加载失败"; }
    finally { if (version === this._loadRequestVersion) this.loading = false; }
  }

  private get connectionDirty() { return this.viewMode === "form" && JSON.stringify(this.form) !== this.savedForm; }
  private _navigate(action: () => void) {
    if (this.saving || this.modelSaving) return;
    if (this.connectionDirty) { this.pendingNavigation = action; this.discardOpen = true; }
    else action();
  }

  _selectProvider(p: LLMProvider) {
    this.modelDraft = null; this.modelFeedback = ""; this.modelFilter = ""; this._syncedModelSnapshots.clear();
    this._beginMutation(); this._resetTest(); this._resetDiscovery();
    const models = (p.models_supported || [])
      .filter((m: any) => Boolean(m && typeof m.id === "string" && m.id.trim()))
      .map((m: any) => ({ ...m, id: m.id.trim(), name: m.name || "", contextWindow: m.contextWindow || m.context_window, maxTokens: m.maxTokens || m.max_tokens, cost: m.cost || undefined }));
    for (const m of models) {
      if (m.parameterSource === "api" || m.parameterSource === "catalog") this._syncedModelSnapshots.set(m.id, structuredClone(m));
    }
    const sel = models.find((m) => m.id === p.default_model);
    this.selectedId = p.id; this.editing = p;
    this.form = {
      name: p.name, display_name: p.display_name || "", api_base_url: p.api_base_url || "", default_model: p.default_model || "",
      deployment_type: p.deployment_type || "api", api_format: p.api_format || "", api_key: "",
      enabled: p.enabled, is_default: p.is_default,
      supports_function_call: sel?.supportsFunctionCall ?? Boolean(p.supports_function_call),
      context_window: sel?.contextWindow ?? p.context_window,
      supports_vision: sel?.supportsVision ?? Boolean(p.supports_vision), provider_type: sel?.parameterProvider,
      models,
    };
    this.viewMode = "form"; this.formMsg = null; this.testResult = null; this.showKey = false;
    this.modelSuggestions = this.form.models.map((m) => m.id);
    this.savedForm = JSON.stringify(this.form);
  }

  _openAddPicker() {
    this.modelDraft = null; this.modelFeedback = ""; this.modelFilter = ""; this._syncedModelSnapshots.clear();
    this._beginMutation(); this._resetDiscovery(); this._resetTest();
    this.selectedId = null; this.editing = null; this.viewMode = "picker"; this.formMsg = null; this.testResult = null;
  }

  private async _focusElement(selector: string) {
    await this.updateComplete;
    this.renderRoot.querySelector<HTMLElement>(selector)?.focus();
  }
  private async _returnToPicker() { this._openAddPicker(); await this._focusElement(`#provider-template-${this.selectedTemplateId}`); }

  _selectTemplate(tpl: ProviderTemplate) {
    this.modelFilter = ""; this._syncedModelSnapshots.clear();
    this._beginMutation(); this._resetTest(); this._resetDiscovery();
    this.editing = null;
    this.form = {
      name: tpl.name, display_name: tpl.displayName, api_base_url: tpl.baseUrl, default_model: tpl.defaultModel,
      deployment_type: tpl.deploymentType, api_format: "", api_key: "", enabled: true, is_default: !this.providers.length,
      models: [], provider_type: ["deepseek", "stepfun", "mimo"].includes(tpl.id) ? tpl.id : undefined,
    };
    this.modelSuggestions = tpl.models; this.viewMode = "form"; this.formMsg = null; this.testResult = null; this.showKey = false;
    this.selectedTemplateId = tpl.id;
    void this._focusElement("#provider-name");
  }

  _openCustomForm() {
    this.modelFilter = ""; this._syncedModelSnapshots.clear();
    this._resetTest(); this._resetDiscovery();
    this.editing = null;
    this.form = { ...blankForm(), is_default: !this.providers.length };
    this.viewMode = "form"; this.formMsg = null; this.testResult = null; this.showKey = false;
    this.selectedTemplateId = "custom";
    void this._focusElement("#provider-name");
  }

  private _beginMutation() {
    if (this._savedOkTimer) { clearTimeout(this._savedOkTimer); this._savedOkTimer = null; }
    this.savedOk = false; this.formMsg = null; this.applyWarning = null; this.mutationOk = null;
  }

  private _reportApplyOutcome(savedLabel: string, result: LLMConfigMutationResult, retry?: () => void): boolean {
    const code = typeof result.reloadError === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(result.reloadError) ? result.reloadError : null;
    if (result.applied !== false) return false;
    this.applyWarning = {
      message: `${savedLabel}，但尚未应用到运行时。${(code && APPLY_ERROR_REASONS[code]) || "运行时未能确认应用结果。"}${code ? `（${code}）` : ""}`,
      retry,
    };
    return true;
  }

  private async _retryRuntime(savedLabel: string) {
    if (!this.applyWarning || this.applyingRuntime) return;
    const warning = this.applyWarning, retry = () => void this._retryRuntime(savedLabel);
    this.applyingRuntime = true;
    try {
      const result = await apiClient.post<LLMConfigMutationResult>("/llm/configs/reload");
      if (this.applyWarning !== warning) return;
      if (result?.applied !== true) { this._reportApplyOutcome(savedLabel, { ...result, applied: false }, retry); return; }
      this.applyWarning = null;
      this.mutationOk = `${savedLabel}，并已应用到运行时。`;
    } catch {
      if (this.applyWarning === warning) this._reportApplyOutcome(savedLabel, { applied: false }, retry);
    } finally { this.applyingRuntime = false; }
  }

  private async _save() {
    if (this.saving || this.modelSaving) return;
    this.saving = true; this._beginMutation();
    try {
      if (!API_FORMATS.some((f) => f.value === this.form.api_format)) throw new Error("LLM_API_FORMAT_UNSUPPORTED：此历史协议不受支持，请迁移到服务商支持的协议及对应端点后保存");
      if ([...this.form.display_name].length > 100) throw new Error("显示名称最多 100 个字符");
      const selected = this.form.models.find((m) => m.id === this.form.default_model);
      if (!this.form.default_model.trim()) throw new Error("请先加载或添加模型，并设置默认模型。");
      const win = selected?.contextWindow ?? this.form.context_window;
      if (!Number.isSafeInteger(win) || !win || win <= 1025) {
        throw new Error(`默认模型「${this.form.default_model}」缺少有效的上下文窗口，请点击该模型的「编辑」补充上下文窗口后保存。`);
      }
      const supportsFunctionCall = selected?.supportsFunctionCall ?? Boolean(this.form.supports_function_call);
      const supportsVision = selected?.supportsVision ?? Boolean(this.form.supports_vision);
      const models = selected ? this.form.models : [...this.form.models, {
        id: this.form.default_model, name: this.form.default_model, contextWindow: win,
        supportsFunctionCall, supportsVision,
        parameterProvider: this.form.provider_type || undefined, parameterSource: "manual" as const,
      }];
      const body: Record<string, unknown> = {
        name: this.form.name, displayName: this.form.display_name, deploymentType: this.form.deployment_type,
        apiFormat: this.form.api_format, baseURL: this.form.api_base_url || undefined, model: this.form.default_model || undefined,
        enabled: this.form.enabled, supportsFunctionCall, supportsVision, contextWindow: win, modelsSupported: models,
        ...(this.form.api_key ? { apiKey: this.form.api_key } : {}),
      };
      const result = this.editing
        ? await apiClient.put<LLMConfigMutationResult>(`/llm/configs/${this.editing.id}`, body)
        : await apiClient.post<LLMConfigMutationResult>("/llm/configs", body);
      if (result?.success === false) throw new Error(result.error || "保存失败");
      this.form = { ...this.form, api_key: "", context_window: win, supports_function_call: supportsFunctionCall, supports_vision: supportsVision, models };
      this.savedForm = JSON.stringify(this.form);
      this._resetTest();
      notifyLlmConfigsUpdated();
      const unapplied = this._reportApplyOutcome("配置已保存", result ?? {}, () => this._save());
      this.savedOk = !unapplied;
      if (!unapplied) this._savedOkTimer = setTimeout(() => { this.savedOk = false; }, 2500);
      await this._load(true);
      const found = this.editing ? this.providers.find((p) => p.id === this.editing!.id) : this.providers.find((p) => p.name === this.form.name);
      if (found) { this.selectedId = found.id; this.editing = found; }
    } catch (e: any) { this.formMsg = e.message || "保存失败"; }
    finally { this.saving = false; }
  }

  private async _mutateProvider(p: LLMProvider, endpoint: string, savedLabel: string, okMessage: string, isDelete = false) {
    try {
      this._beginMutation();
      const result = isDelete
        ? await apiClient.delete<LLMConfigMutationResult>(endpoint)
        : await apiClient.post<LLMConfigMutationResult>(endpoint);
      if (result?.success === false) throw new Error(result.error || (isDelete ? "删除失败" : "操作失败"));
      if (isDelete) {
        this._resetTest();
        if (this.selectedId === p.id) { this.selectedId = null; this.viewMode = "placeholder"; this.editing = null; }
      }
      await this._load(true);
      if (!isDelete && this.editing?.id === p.id) {
        const fresh = this.providers.find((prov) => prov.id === p.id);
        if (fresh) { this.editing = fresh; this.form = { ...this.form, enabled: fresh.enabled, is_default: fresh.is_default }; }
      }
      notifyLlmConfigsUpdated();
      if (!this._reportApplyOutcome(savedLabel, result ?? {}, () => this._retryRuntime(savedLabel))) this.mutationOk = okMessage;
    } catch (e: any) { this.formMsg = e.message || (isDelete ? "删除失败" : "操作失败"); }
  }

  private _toggle(p: LLMProvider) { return this._mutateProvider(p, `/llm/configs/${p.id}/toggle`, "启用状态已保存", "启用状态已保存，并已应用到运行时。"); }
  private _setDefault(p: LLMProvider) { return this._mutateProvider(p, `/llm/configs/${p.id}/default`, "默认提供商已保存", "默认提供商已更新，并已应用到运行时。"); }
  private _requestDelete(p: LLMProvider) { this.deleteTarget = p; }
  private async _delete(p: LLMProvider) {
    this.deleteTarget = null;
    await this._mutateProvider(p, `/llm/configs/${p.id}`, "提供商已删除", "提供商已删除，并已应用到运行时。", true);
  }

  _addModel() { this._editModel(-1); }
  private _editModel(index: number) {
    this.modelIndex = index;
    const draft = index < 0 ? { id: "" } : structuredClone(this.form.models[index]);
    const isAutoSynced = index >= 0 && (draft.parameterSource === "api" || draft.parameterSource === "catalog");
    const cachedSync = index >= 0 ? this._syncedModelSnapshots.get(draft.id) : undefined;
    this.modelSyncedOriginal = isAutoSynced ? structuredClone(draft) : cachedSync ? structuredClone(cachedSync) : null;
    this.modelOverrideUnlocked = !isAutoSynced;
    this.modelDraft = draft;
    this.modelLevelsText = draft.reasoning?.levels?.join(", ") ?? "";
    this.modelError = "";
  }
  private _restoreSyncedModelSpecs() {
    if (!this.modelDraft || !this.modelSyncedOriginal) return;
    const orig = this.modelSyncedOriginal;
    this.modelDraft = {
      ...this.modelDraft,
      contextWindow: orig.contextWindow,
      maxTokens: orig.maxTokens,
      supportsFunctionCall: orig.supportsFunctionCall,
      supportsVision: orig.supportsVision,
      parameterSource: orig.parameterSource,
      parameterProvider: orig.parameterProvider,
    };
    this.modelOverrideUnlocked = false;
  }
  private _patchModel(patch: Partial<ModelConfig>) {
    const editedSpec = Object.keys(patch).some((k) => ["contextWindow", "maxTokens", "supportsFunctionCall", "supportsVision"].includes(k));
    this.modelDraft = {
      ...this.modelDraft!, ...patch,
      ...(editedSpec ? { parameterSource: "manual" as const } : {}),
    };
  }
  private _setModelReasoningProtocol(protocol: ModelReasoningProtocol) {
    if (!this.modelDraft) return;
    if (protocol === "none") {
      this.modelLevelsText = "";
      this._patchModel({ reasoning: { protocol: "none" } });
      return;
    }
    const current = this.modelDraft.reasoning;
    const preset = REASONING_PROTOCOL_DEFAULTS[protocol];
    const shouldPrefill = !current || current.protocol === "none" || !this.modelLevelsText.trim();
    const levels = shouldPrefill ? [...preset.levels] : current.levels;
    const defaultLevel = shouldPrefill ? preset.defaultLevel : current.defaultLevel;
    if (shouldPrefill) this.modelLevelsText = preset.levels.join(", ");
    this._patchModel({ reasoning: { protocol, ...(levels?.length ? { levels } : {}), ...(defaultLevel ? { defaultLevel } : {}) } });
  }

  private async _saveModel() {
    if (!this.modelDraft || this.modelSaving) return;
    this.modelError = "";
    const model = { ...this.modelDraft, id: this.modelDraft.id.trim() };
    const original = this.form.models[this.modelIndex];
    try {
      if (!model.id) throw new Error("请填写模型 ID。");
      if (this.form.models.some((m, i) => i !== this.modelIndex && m.id === model.id)) throw new Error("模型 ID 已存在，请使用不同 ID。");
      for (const [label, value, min] of [["上下文窗口", model.contextWindow, 1026], ["最大输出限制", model.maxTokens, 1]] as const) {
        if (value !== undefined && (!Number.isSafeInteger(value) || value < min)) throw new Error(`${label}必须为不小于 ${min} 的整数。`);
      }
      for (const price of [model.cost?.input, model.cost?.output]) {
        if (price !== undefined && (!Number.isFinite(price) || price < 0)) throw new Error("价格必须为不小于 0 的数值；未知时留空。");
      }
      if (model.reasoning && model.reasoning.protocol !== "none") {
        const parsedLevels = [...new Set(this.modelLevelsText.split(/[\s,，]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
        if (!parsedLevels.length) throw new Error("启用推理控制时，请至少填写一个推理档位（例如 none, low, high, max）。");
        if (parsedLevels.length > 12) throw new Error("推理档位最多配置 12 个。");
        if (parsedLevels.some((token) => !REASONING_LEVEL_TOKEN_RE.test(token))) {
          throw new Error("推理档位仅支持字母、数字、下划线或连字符（最长 32 字符）。");
        }
        const defaultLevel = model.reasoning.defaultLevel?.trim().toLowerCase();
        if (defaultLevel && !REASONING_LEVEL_TOKEN_RE.test(defaultLevel)) {
          throw new Error("模型默认推理档位仅支持字母、数字、下划线或连字符（最长 32 字符）。");
        }
        model.reasoning = {
          protocol: model.reasoning.protocol,
          levels: parsedLevels,
          ...(defaultLevel ? { defaultLevel } : {}),
        };
      } else if (model.reasoning?.protocol === "none") {
        model.reasoning = { protocol: "none" };
      }
      const apply = (list: ModelConfig[]) => {
        const idx = original ? list.findIndex((m) => m.id === original.id) : -1;
        return idx < 0 ? [...list, model] : list.map((m, i) => (i === idx ? model : m));
      };
      if (this.editing) {
        this.modelSaving = true;
        const models = apply(this.editing.models_supported || []);
        const body: Record<string, unknown> = { modelsSupported: models };
        const isDefault = original?.id === this.editing.default_model || model.id === this.editing.default_model || !this.editing.default_model;
        if (isDefault) {
          body.model = model.id;
          if (model.contextWindow !== undefined) body.contextWindow = model.contextWindow;
          if (model.supportsFunctionCall !== undefined) body.supportsFunctionCall = model.supportsFunctionCall;
          if (model.supportsVision !== undefined) body.supportsVision = model.supportsVision;
        }
        const res = await apiClient.put<{ success: boolean; error?: string }>(`/llm/configs/${this.editing.id}`, body);
        if (res?.success === false) throw new Error(res.error || "保存模型失败");
        const fresh = {
          ...this.editing, models_supported: models,
          ...(isDefault ? { default_model: model.id, context_window: model.contextWindow ?? this.editing.context_window, supports_function_call: model.supportsFunctionCall ?? this.editing.supports_function_call, supports_vision: model.supportsVision ?? this.editing.supports_vision } : {}),
        };
        this.editing = fresh;
        this.providers = this.providers.map((p) => (p.id === fresh.id ? fresh : p));
        const saved = JSON.parse(this.savedForm) as FormData;
        saved.models = apply(saved.models);
        if (saved.default_model === original?.id || !saved.default_model) {
          Object.assign(saved, { default_model: model.id, context_window: model.contextWindow ?? saved.context_window, supports_function_call: model.supportsFunctionCall ?? saved.supports_function_call, supports_vision: model.supportsVision ?? saved.supports_vision });
        }
        this.savedForm = JSON.stringify(saved);
        notifyLlmConfigsUpdated();
      }
      const nextModels = apply(this.form.models);
      const shouldUpdateDefault = this.form.default_model === original?.id || !this.form.default_model.trim();
      this.form = {
        ...this.form,
        models: nextModels,
        ...(shouldUpdateDefault ? {
          default_model: model.id,
          context_window: model.contextWindow ?? this.form.context_window,
          supports_function_call: model.supportsFunctionCall ?? this.form.supports_function_call,
          supports_vision: model.supportsVision ?? this.form.supports_vision,
        } : {}),
      };
      this.modelFeedback = this.editing ? `模型「${model.name || model.id}」已保存；连接草稿未提交。` : "模型已加入待保存配置，请保存配置后生效。";
      this.modelDraft = null;
      this._resetTest();
    } catch (e: any) { this.modelError = e.message || "保存模型失败"; }
    finally { this.modelSaving = false; }
  }

  _removeModel(idx: number) {
    const removed = this.form.models[idx];
    const nextModels = this.form.models.filter((_, i) => i !== idx);
    if (removed && removed.id === this.form.default_model) {
      const fallback = nextModels.find((m) => !isNonChatModel(m.id)) ?? nextModels[0];
      this.form = {
        ...this.form,
        models: nextModels,
        default_model: fallback?.id ?? "",
        context_window: fallback?.contextWindow,
        supports_function_call: fallback?.supportsFunctionCall ?? false,
        supports_vision: fallback?.supportsVision ?? false,
      };
    } else {
      this.form = { ...this.form, models: nextModels };
    }
    this.modelFeedback = "模型移除尚未保存，保存配置后生效；场景引用请在场景分配中核对。";
  }

  private _removeNonChatModels() {
    const removedCount = this.form.models.filter((m) => isNonChatModel(m.id)).length;
    if (!removedCount) return;
    const nextModels = this.form.models.filter((m) => !isNonChatModel(m.id));
    const defaultKept = nextModels.some((m) => m.id === this.form.default_model);
    const fallback = defaultKept ? nextModels.find((m) => m.id === this.form.default_model) : nextModels[0];
    this.form = {
      ...this.form,
      models: nextModels,
      default_model: fallback?.id ?? "",
      context_window: fallback?.contextWindow,
      supports_function_call: fallback?.supportsFunctionCall ?? false,
      supports_vision: fallback?.supportsVision ?? false,
    };
    this.modelsMessage = `已移除 ${removedCount} 个非对话模型，点击「保存配置」后生效。`;
  }

  _updateModel(idx: number, patch: Partial<ModelConfig>) {
    const models = this.form.models.map((m, i) => (i === idx ? { ...m, ...patch } : m));
    this.form = { ...this.form, models, ...(models[idx]?.id === this.form.default_model && patch.contextWindow !== undefined ? { context_window: patch.contextWindow } : {}) };
  }

  private _resetDiscovery() { this._modelRequestVersion++; this.modelsLoading = false; this.modelsMessage = ""; this.modelSuggestions = []; }
  private _resetTest() { this._testRequestVersion++; this.testing = false; this.testResult = null; this.testResultOk = null; }

  _selectModel(id: string) {
    this._resetTest();
    const sel = this.form.models.find((m) => m.id === id);
    this.form = {
      ...this.form,
      default_model: id,
      context_window: sel?.contextWindow,
      supports_function_call: sel?.supportsFunctionCall ?? false,
      supports_vision: sel?.supportsVision ?? false,
    };
    this.modelsMessage = sel?.contextWindow
      ? `已将「${sel.name || sel.id}」设为默认模型，点击「保存配置」后生效。`
      : id
        ? `模型「${id}」参数未知，请点击该模型的「编辑」补充上下文窗口后保存。`
        : "";
  }

  private async _fetchModels() {
    const url = this.form.api_base_url.trim();
    if (!url || !this.form.name.trim() || this.modelsLoading) return;
    const version = ++this._modelRequestVersion, name = this.form.name, type = this.form.provider_type;
    this.modelsLoading = true; this.modelsMessage = "";
    try {
      const res = await apiClient.post<{ models: ModelConfig[]; source: string; warning?: string }>("/llm/models", {
        providerName: name, baseURL: url, apiKey: this.form.api_key.trim() || undefined,
        apiFormat: this.form.api_format || undefined, deploymentType: this.form.deployment_type, providerType: type || undefined,
      });
      if (version !== this._modelRequestVersion || this.form.name !== name || this.form.api_base_url.trim() !== url || this.form.provider_type !== type) return;
      if (!Array.isArray(res?.models)) throw new Error("供应商未返回有效模型列表");
      this._syncedModelSnapshots.clear();
      for (const m of res.models) {
        if (m.parameterSource === "api" || m.parameterSource === "catalog") this._syncedModelSnapshots.set(m.id, structuredClone(m));
      }
      this.modelFilter = "";
      this.form = { ...this.form, models: res.models };
      this.modelSuggestions = res.models.map((m) => m.id);
      if (res.models.some((m) => m.id === this.form.default_model)) {
        this._selectModel(this.form.default_model);
      } else if (!this.form.default_model && res.models.length) {
        const autoDefault = res.models.find((m) => !isNonChatModel(m.id)) ?? res.models[0];
        this._selectModel(autoDefault.id);
      }
      const nonChatCount = res.models.filter((m) => isNonChatModel(m.id)).length;
      this.modelsMessage = res.warning || `已加载 ${res.models.length} 个模型${nonChatCount ? `（含 ${nonChatCount} 个非对话模型）` : ""}，请确认默认模型后保存配置。`;
    } catch (e: any) { if (version === this._modelRequestVersion) this.modelsMessage = `加载模型失败：${e.message}`; }
    finally { if (version === this._modelRequestVersion) this.modelsLoading = false; }
  }

  private _testDraft(p: LLMProvider) {
    const draft: Record<string, string> = { providerName: p.name };
    for (const [k, v] of [["apiKey", this.form.api_key], ["baseURL", this.form.api_base_url], ["model", this.form.default_model], ["apiFormat", this.form.api_format], ["deploymentType", this.form.deployment_type]] as const) {
      if (v.trim()) draft[k] = v.trim();
    }
    return draft;
  }

  private async _test(p: LLMProvider) {
    const version = ++this._testRequestVersion, draft = this._testDraft(p);
    const isCurrent = () => version === this._testRequestVersion && this.editing?.id === p.id && JSON.stringify(draft) === JSON.stringify(this._testDraft(this.editing));
    this.testing = true; this.testResult = null; this.testResultOk = null;
    try {
      const r = await apiClient.post<any>("/llm/test", draft);
      if (isCurrent()) {
        this.testResultOk = Boolean(r.success);
        this.testResult = r.success ? (r.message || "连接成功") : (r.error || r.message || "连接失败");
      }
    } catch (e: any) { if (isCurrent()) { this.testResultOk = false; this.testResult = e.message || "连接失败"; } }
    finally { if (version === this._testRequestVersion) this.testing = false; }
  }

  protected override async updated(changed: Map<PropertyKey, unknown>) {
    if ((changed.has("testing") || changed.has("testResult")) && (this.testing || this.testResult)) {
      const region = this.renderRoot.querySelector('[aria-label="连接测试结果"]');
      await region?.querySelector<LitElement>("app-notice")?.updateComplete;
      if (region?.isConnected && (this.testing || this.testResult)) region.scrollIntoView?.({ block: "nearest" });
    }
  }

  private async _loadScenes(providerVersion?: number, savedScene?: string) {
    const version = ++this._sceneRequestVersion;
    const current = () => version === this._sceneRequestVersion && (providerVersion === undefined || providerVersion === this._loadRequestVersion);
    try {
      const scenes = await apiClient.get<SceneConfig[]>("/llm/scenes");
      if (!current()) return;
      const prev = new Map(this.scenes.map((r) => [r.scene, r.binding]));
      this.sceneDrafts = Object.fromEntries(scenes.map((row) => {
        const draft = this.sceneDrafts[row.scene], p = prev.get(row.scene);
        const edited = draft && (draft.provider_id !== (p?.provider_id ?? null) || draft.model !== (p?.model ?? ""));
        return [row.scene, edited && row.scene !== savedScene ? draft : row.binding ? { ...row.binding } : { provider_id: null, model: "" }];
      }));
      this.scenes = scenes; this.sceneMessage = "";
    } catch (e: any) { if (current()) this.sceneMessage = e.message || "场景配置加载失败"; }
  }

  private async _saveScene(scene: string) {
    this.sceneSaving = scene; this.sceneMessage = "";
    const draft = this.sceneDrafts[scene];
    try {
      await apiClient.put(`/llm/scenes/${scene}`, draft.provider_id === null ? { provider_id: null } : draft);
      await this._loadScenes(undefined, scene);
      showToast(`${SCENE_LABELS[scene] ?? scene}场景分配已保存`, "success");
    } catch (e: any) { this.sceneMessage = e.message || "场景配置保存失败"; }
    finally { this.sceneSaving = ""; }
  }

  override render() {
    const scenes = this.activeTab === "scenes";
    return html`
      ${this.embedded ? nothing : html`<div class="page-header">
        <div class="page-header__copy">
          <h1>${scenes ? "场景分配" : "模型配置"}</h1>
          <p>${scenes ? "为不同场景分配提供商和模型，未单独分配时跟随全局默认。" : "配置提供商连接并统一在模型清单中管理模型规格与默认模型。"}</p>
        </div>
        <div class="page-header__actions">
          <button type="button" class="btn btn-refresh" aria-busy=${String(this.loading)} ?disabled=${this.loading || this.saving} @click=${() => void this._load()}>刷新</button>
        </div>
      </div>`}
      ${!scenes && this.viewMode !== "form" ? this._renderMutationOutcome() : nothing}
      ${this.loading ? html`<div class="settings-skeleton" role="status" aria-label="正在读取模型配置"><div class="skeleton settings-skeleton__title"></div><div class="skeleton settings-skeleton__block"></div><div class="skeleton skeleton-line skeleton-line--long"></div></div>`
        : this.error ? html`<app-notice severity="error"><div role="alert">${this.error}</div><button class="btn" @click=${() => this._load()}>重新读取</button></app-notice>`
        : html`<div class="shell ${scenes ? "scenes" : ""}">${scenes ? nothing : this._renderSidebar()}${this._renderDetail()}</div>
          ${this._renderModelDialog()}
          <app-dialog .open=${this.discardOpen} title="放弃未保存修改？" size="sm" @app-dialog-close=${() => { this.discardOpen = false; this.pendingNavigation = null; }}>
            <p class="dialog-copy">当前连接配置有未保存修改，离开后将丢弃。</p>
            <div slot="footer" class="dialog-actions">
              <button class="btn" @click=${() => { this.discardOpen = false; this.pendingNavigation = null; }}>继续编辑</button>
              <button class="btn-primary" @click=${() => { const a = this.pendingNavigation; this.discardOpen = false; this.pendingNavigation = null; a?.(); }}>放弃并离开</button>
            </div>
          </app-dialog>
          ${this.deleteTarget ? html`<app-dialog .open=${true} title="删除提供商" size="sm" @app-dialog-close=${() => { this.deleteTarget = null; }}>
            <p class="dialog-copy">确定删除提供商「${this.deleteTarget.display_name || this.deleteTarget.name}」吗？删除后绑定该提供商的场景将失效。</p>
            <div slot="footer" class="dialog-actions">
              <button type="button" class="btn" @click=${() => { this.deleteTarget = null; }}>取消</button>
              <button type="button" class="btn-primary btn-danger" data-action="confirm-delete-provider" @click=${() => { const target = this.deleteTarget; if (target) void this._delete(target); }}>确认删除</button>
            </div>
          </app-dialog>` : nothing}`}
    `;
  }

  private _renderScenes() {
    return html`
      <p class="scope-hint" style="margin-bottom:var(--space-md);">未单独分配的场景跟随全局默认。全局默认在「模型提供商」中设置。健康检查的规则评分不调用模型。</p>
      ${this.sceneMessage ? html`<div class="msg-err" role="alert"><app-notice severity="error">${this.sceneMessage} <button type="button" class="btn btn-sm" @click=${() => this._loadScenes()}>重新加载</button></app-notice></div>` : nothing}
      <div class="scene-stack">
      ${this.scenes.map((row) => {
        const draft = this.sceneDrafts[row.scene];
        const provider = this.providers.find((p) => p.id === draft?.provider_id);
        const models = [...new Set([provider?.default_model, ...(provider?.models_supported || []).map((m) => m.id)].filter(Boolean))] as string[];
        return html`<app-card>
          <span slot="header">${SCENE_LABELS[row.scene]}</span>
          ${row.scene !== "default" ? html`
            <app-form-field label="提供商"><select class="form-select" aria-label=${`${SCENE_LABELS[row.scene]}提供商`} .value=${String(draft.provider_id ?? "")} .disabled=${Boolean(this.sceneSaving)}
              @change=${(e: Event) => { const id = Number((e.target as HTMLSelectElement).value) || null; this.sceneDrafts = { ...this.sceneDrafts, [row.scene]: { provider_id: id, model: this.providers.find((p) => p.id === id)?.default_model || "" } }; }}>
              <option value="" .selected=${draft.provider_id === null}>跟随全局默认</option>
              ${draft.provider_id && !provider ? html`<option value=${String(draft.provider_id)} .selected=${true}>已删除的提供商 #${draft.provider_id}</option>` : ""}
              ${this.providers.map((p) => html`<option value=${String(p.id)} .selected=${p.id === draft.provider_id} .disabled=${!p.enabled}>${p.display_name || p.name}${p.enabled ? "" : "（已禁用）"}</option>`)}
            </select></app-form-field>
            ${draft.provider_id !== null ? html`<app-form-field label="模型"><select class="form-select" aria-label=${`${SCENE_LABELS[row.scene]}模型`} .value=${draft.model} .disabled=${Boolean(this.sceneSaving)}
              @change=${(e: Event) => { this.sceneDrafts = { ...this.sceneDrafts, [row.scene]: { ...draft, model: (e.target as HTMLSelectElement).value } }; }}>
              ${!models.includes(draft.model) ? html`<option value=${draft.model} .selected=${true}>${draft.model || "请选择模型"}（不可用）</option>` : ""}
              ${models.map((m) => html`<option value=${m} .selected=${m === draft.model}>${m}</option>`)}
            </select></app-form-field>` : nothing}
          ` : nothing}
          <div slot=${row.scene !== "default" ? "footer" : nothing} class="scene-card-footer">
            <p class="form-hint" aria-live="polite" style="margin:0;">${row.error || `当前生效：${row.effective?.provider_name} / ${row.effective?.model}${row.effective?.source === "default" ? "（全局默认）" : ""}`}</p>
            ${row.scene !== "default" ? html`<button class="btn-primary" .disabled=${Boolean(this.sceneSaving) || (draft.provider_id !== null && !draft.model)} @click=${() => this._saveScene(row.scene)}>${this.sceneSaving === row.scene ? "保存中…" : "保存分配"}</button>` : nothing}
          </div>
        </app-card>`;
      })}
      </div>
    `;
  }

  _renderSidebar() {
    return html`<div class="provider-selector" ?inert=${this.saving || this.modelSaving}>
      <label for="provider-select">提供商</label>
      <select id="provider-select" class="form-select" .value=${String(this.selectedId ?? "")} @change=${(e: Event) => {
        const sel = e.target as HTMLSelectElement, prov = this.providers.find((p) => p.id === Number(sel.value));
        sel.value = String(this.selectedId ?? "");
        if (prov) this._navigate(() => this._selectProvider(prov));
      }}>
        <option value="" .selected=${this.selectedId === null} disabled>${this.providers.length ? "选择提供商" : "尚无提供商"}</option>
        ${this.providers.map((p) => html`<option value=${String(p.id)} .selected=${this.selectedId === p.id}>${p.display_name || p.name}${p.is_default ? " · 默认" : ""}${p.enabled ? "" : " · 已禁用"}</option>`)}
      </select>
      <span class="provider-count">共 ${this.providers.length} 个</span>
      ${this.viewMode === "form" ? html`<app-badge variant=${this.connectionDirty ? "warn" : "muted"}>${this.connectionDirty ? "未保存修改" : this.editing ? "已保存配置" : "新建配置"}</app-badge>` : ""}
      <button class="btn add-btn" @click=${() => this._navigate(() => this._openAddPicker())}>+ 添加提供商</button>
    </div>`;
  }

  _renderDetail() {
    if (this.activeTab === "scenes") return html`<div class="detail"><div class="detail-inner">${this._renderScenes()}</div></div>`;
    if (this.viewMode === "picker") return html`<div class="detail"><div class="detail-inner">${this._renderPicker()}</div></div>`;
    if (this.viewMode === "form") {
      return html`<div class="detail"><div class="detail-inner" ?inert=${this.saving || this.modelSaving} @input=${() => { this._resetTest(); this.requestUpdate(); }} @change=${() => { this._resetTest(); this.requestUpdate(); }}>${this._renderForm()}</div></div>`;
    }
    return html`<div class="detail"><div class="placeholder">
      <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/></svg>
      <p>${this.providers.length === 0 ? "选择下方模板快速配置 AI 提供商" : "选择一个提供商查看详情"}</p>
    </div></div>`;
  }

  _renderPicker() {
    return html`
      <div class="form-section-title">新建提供商</div>
      <div class="picker-section-label">自定义</div>
      <div class="template-grid" style="margin-bottom:18px">
        <button type="button" class="template-card custom" id="provider-template-custom" @click=${this._openCustomForm}>
          <span class="t-circle" aria-hidden="true" style="font-size:16px;font-weight:300">+</span>
          <span class="t-name">OpenAI / Anthropic 兼容</span><span class="t-desc">自定义 API 端点 · 手动填写</span>
        </button>
      </div>
      <div class="picker-section-label">预置提供商</div>
      <div class="template-grid" style="margin-bottom:20px">
        ${PROVIDER_TEMPLATES.map((tpl) => html`<button type="button" class="template-card" id=${`provider-template-${tpl.id}`} @click=${() => this._selectTemplate(tpl)}>
          <span class="t-circle" aria-hidden="true" style="background:${tpl.bg};color:${tpl.color}">${tpl.displayName.charAt(0)}</span>
          <span class="t-name">${tpl.displayName}</span><span class="t-desc">${tpl.description}</span>
        </button>`)}
      </div>
    `;
  }

  private _renderMutationOutcome() {
    return html`
      ${this.mutationOk ? html`<div role="status" aria-label="操作结果"><app-notice severity="info">${this.mutationOk}</app-notice></div>` : ""}
      ${this.applyWarning ? html`<div role="alert" aria-label="运行时应用结果"><app-notice severity="warning"><span>${this.applyWarning.message}</span>${this.applyWarning.retry ? html`<button class="btn btn-sm" style="margin-inline-start:var(--space-md)" ?disabled=${this.applyingRuntime} @click=${() => this.applyWarning?.retry?.()}>重试应用</button>` : ""}</app-notice></div>` : ""}
    `;
  }

  private _renderModelSourceBadge(m: ModelConfig) {
    if (m.contextWindow === undefined || m.parameterSource === "unknown") {
      return html`<app-badge variant="warn">参数待补充</app-badge>`;
    }
    if (m.parameterSource === "api") return html`<app-badge variant="ok">API 同步</app-badge>`;
    if (m.parameterSource === "catalog") return html`<app-badge variant="muted">内置目录</app-badge>`;
    if (m.parameterSource === "manual") return html`<app-badge variant="warn">手动覆盖</app-badge>`;
    return "";
  }

  private _formatModelMeta(m: ModelConfig): string {
    const parts: string[] = [m.id];
    parts.push(`上下文 ${m.contextWindow === undefined ? "未知" : m.contextWindow.toLocaleString()}`);
    if (m.maxTokens !== undefined) parts.push(`最大输出 ${m.maxTokens.toLocaleString()}`);
    if (m.supportsFunctionCall === true) parts.push("工具调用");
    else if (m.supportsFunctionCall === false) parts.push("无工具");
    if (m.supportsVision === true) parts.push("视觉");
    if (m.reasoning && m.reasoning.protocol !== "none" && m.reasoning.levels?.length) {
      parts.push(`推理 ${m.reasoning.levels.join("/")}`);
    }
    return parts.join(" · ");
  }

  _renderForm() {
    const isEdit = Boolean(this.editing);
    const apiFormatSupported = API_FORMATS.some((f) => f.value === this.form.api_format);
    const activeModel = this.form.models.find((m) => m.id === this.form.default_model);
    const recognizedProvider = isRecognizedProvider(this.form.name, this.form.api_base_url);
    const showLocalToggle = recognizedProvider && (this.form.name.trim().toLowerCase() === "ollama" || this.form.api_format === "ollama" || this.form.deployment_type === "local");
    const nonChatCount = this.form.models.filter((m) => isNonChatModel(m.id)).length;
    const filterTerm = this.modelFilter.trim().toLowerCase();
    const visibleModels = this.form.models
      .map((m, index) => ({ m, index }))
      .filter(({ m }) => !filterTerm || m.id.toLowerCase().includes(filterTerm) || (m.name || "").toLowerCase().includes(filterTerm));
    return html`<app-card class="connection-card">
      <section class="config-section">
        <div class="section-intro connection-intro">
          <h2>基础连接</h2><p>先配置供应商连接，再在模型清单管理默认模型与规格。</p>
          <button class="btn-primary ${this.savedOk ? "btn-success" : ""}" @click=${this._save} ?disabled=${this.saving || this.modelSaving || !this.form.name}>${this.savedOk ? "✓ 已保存配置" : this.saving ? "保存中…" : "保存配置"}</button>
        </div>
        ${this._renderMutationOutcome()}
        ${this.formMsg ? html`<div class="msg-err" role="alert"><app-notice severity="error">${this.formMsg}</app-notice></div>` : nothing}
        <div class="section-body">
          <div class="connection-identity">
            <div class="form-group"><label class="form-label" for="provider-name">标识名 ${!isEdit ? html`<span style="color:var(--danger)">*</span>` : ""}</label><input id="provider-name" class="form-input" .value=${this.form.name} @input=${(e: any) => { this.form.name = e.target.value; }} placeholder="anthropic" ?disabled=${isEdit} style="font-family:var(--font-mono,monospace)" /></div>
            <div class="form-group">
              <label class="form-label" for="provider-display">显示名称</label>
              <input id="provider-display" class="form-input" .value=${this.form.display_name} @input=${(e: any) => { this.form.display_name = e.target.value; }} aria-describedby="provider-display-hint" placeholder="Anthropic Claude" />
              <span id="provider-display-hint" class="muted">最多 100 个字符</span>
            </div>
            <div class="form-group"><label class="form-label" for="api-format">API 兼容格式</label><select id="api-format" class="form-select" .value=${this.form.api_format} @change=${(e: any) => { this.form.api_format = e.target.value; }}>
              ${!apiFormatSupported ? html`<option .value=${this.form.api_format} selected disabled>${this.form.api_format}（历史配置，不支持）</option>` : ""}
              ${API_FORMATS.map((f) => html`<option value=${f.value} .selected=${f.value === this.form.api_format}>${f.label}</option>`)}
            </select></div>
          </div>
          ${!apiFormatSupported ? html`<p role="alert" class="msg msg-err">此历史协议不受运行时支持。请迁移到服务商支持的协议及对应端点后保存；原值已保留，不会自动转换。</p>` : ""}
          <p class="form-hint connection-hint">自定义提供商需指定 API 格式，预置模板可自动检测</p>
          <app-form-field label="Base URL"><input class="form-input" aria-label="Base URL" .value=${this.form.api_base_url} @input=${(e: Event) => { this._resetDiscovery(); this.form = { ...this.form, api_base_url: (e.target as HTMLInputElement).value }; }} /></app-form-field>
          <div class="form-group">
            <label class="form-label" for="provider-key">API Key</label>
            <div class="key-wrapper">
              <input id="provider-key" class="form-input" type=${this.showKey ? "text" : "password"} autocomplete="new-password" .value=${this.form.api_key} @input=${(e: any) => { this.form.api_key = e.target.value; }} placeholder=${isEdit ? "留空不修改" : "sk-..."} style="font-family:var(--font-mono,monospace)" />
              <button class="key-toggle" type="button" @click=${() => { this.showKey = !this.showKey; }} title=${this.showKey ? "隐藏 API Key" : "显示 API Key"}>${this.showKey ? icons["eye-off"] : icons.eye}</button>
            </div>
            <span class="form-hint">Key 将加密存储到数据库${isEdit ? " · 留空则不修改" : ""}</span>
            ${showLocalToggle ? html`<label class="local-no-key-toggle"><input type="checkbox" .checked=${this.form.deployment_type === "local"} @change=${(e: Event) => { this.form = { ...this.form, deployment_type: (e.target as HTMLInputElement).checked ? "local" : "api" }; }} /><span>本地部署（允许无 API Key 连接）</span></label>` : ""}
          </div>
        </div>
      </section>

      <section class="config-section"><div class="section-body">
        <div class="model-toolbar">
          <h2>模型清单</h2>
          <span class="scope-hint">${this.form.models.length} 个模型 · 默认 ${activeModel ? (activeModel.name && activeModel.name !== activeModel.id ? `${activeModel.name}（${activeModel.id}）` : activeModel.id) : this.form.default_model || "未选择"}</span>
          <div class="model-toolbar-actions">
            <button class="btn" data-testid="load-models" .disabled=${this.modelsLoading || !this.form.name.trim() || !this.form.api_base_url.trim()} @click=${this._fetchModels}>${this.modelsLoading ? "加载中…" : "加载模型"}</button>
            <button class="btn" @click=${this._addModel}>+ 添加模型</button>
          </div>
        </div>
        ${this.modelsMessage ? html`<p class="form-hint" role="status" aria-live="polite">${this.modelsMessage}</p>` : ""}
        ${nonChatCount > 0 ? html`<div class="nonchat-banner" role="status">
          <span>检测到 ${nonChatCount} 个非对话模型（如语音、生图或向量模型），可一键移除避免出现在对话列表。</span>
          <button type="button" class="btn btn-sm" @click=${this._removeNonChatModels}>移除非对话模型</button>
        </div>` : ""}
        ${this.form.models.length > 6 ? html`<div class="model-filter-row">
          <input class="form-input" type="search" aria-label="筛选模型" placeholder="按模型名称或 ID 筛选…" .value=${this.modelFilter} @input=${(e: Event) => { this.modelFilter = (e.target as HTMLInputElement).value; }} />
        </div>` : ""}
        <div class="model-list" aria-label="模型清单">
          ${visibleModels.length ? visibleModels.map(({ m, index }) => html`<div class="model-row">
            <div class="model-summary">
              <div class="model-title-line">
                <strong>${m.name || m.id}</strong>
                ${m.id === this.form.default_model ? html`<app-badge variant="info">默认</app-badge>` : ""}
                ${this._renderModelSourceBadge(m)}
                ${isNonChatModel(m.id) ? html`<app-badge variant="muted">非对话</app-badge>` : ""}
              </div>
              <p>${this._formatModelMeta(m)}</p>
            </div>
            <div class="model-row-actions">
              ${m.id !== this.form.default_model ? html`<button type="button" class="btn btn-sm" @click=${() => this._selectModel(m.id)} aria-label=${`将 ${m.name || m.id} 设为默认模型`}>设为默认</button>` : ""}
              <button type="button" class="btn btn-sm" @click=${() => this._editModel(index)} aria-label=${`编辑模型 ${m.name || m.id}`}>编辑</button>
              <button type="button" class="btn btn-sm" @click=${() => this._removeModel(index)} aria-label=${`移除模型 ${m.name || m.id}`}>移除</button>
            </div>
          </div>`) : this.form.models.length ? html`<p class="scope-hint">没有匹配「${this.modelFilter}」的模型。</p>` : html`<p class="scope-hint">${this.form.default_model ? `当前默认模型为 ${this.form.default_model}（历史配置），建议点击「加载模型」同步完整规格，或点击「+ 添加模型」手动补充。` : "尚无模型清单。请点击「加载模型」从供应商同步，或点击「+ 添加模型」手动添加。"}</p>`}
        </div>
        <p class="scope-hint">${isEdit ? "加载、移除或切换默认模型后需保存配置；编辑单个模型会立即保存。" : "新连接：所有改动需点击「保存配置」后生效。"}</p>
        ${this.modelFeedback ? html`<p class="model-feedback" role="status">${this.modelFeedback}</p>` : ""}
      </div></section>

      ${!recognizedProvider ? html`<section class="config-section">
        <div class="section-intro"><h2>连接高级项</h2><p>自定义代理或本地服务可按需调整部署方式与参数目录；官方提供商自动识别，无需配置。</p></div>
        <div class="section-body"><details class="advanced" .open=${this.advancedOpen} @toggle=${(e: Event) => { this.advancedOpen = (e.target as HTMLDetailsElement).open; }}>
          <summary>部署类型与参数目录</summary>
          <div class="advanced-body">
            <div class="model-controls">
              <app-form-field label="部署类型" hint="云端官方 API、本地 Ollama/vLLM 或代理服务。"><select id="deployment" class="form-select" aria-label="部署类型" .value=${this.form.deployment_type} @change=${(e: any) => { this.form.deployment_type = e.target.value; }}>${DEPLOY_TYPES.map((d) => html`<option value=${d.value} .selected=${d.value === this.form.deployment_type}>${d.label}</option>`)}</select></app-form-field>
              <app-form-field label="供应商参数目录" hint="自定义代理可指定供应商以匹配内置参数目录。"><select class="form-select" aria-label="供应商参数目录" .value=${this.form.provider_type || ""} @change=${(e: Event) => { this._resetDiscovery(); this.form = { ...this.form, provider_type: (e.target as HTMLSelectElement).value }; }}><option value="">自动识别 / 其他</option><option value="deepseek">DeepSeek</option><option value="stepfun">StepFun 阶跃星辰</option><option value="mimo">Xiaomi MiMo</option></select></app-form-field>
            </div>
          </div>
        </details></div>
      </section>` : ""}
      <p class="scope-hint">保存配置会提交此连接的基础项、默认模型与待保存模型清单。启停、设为默认提供商和删除即时生效。</p>
      ${isEdit ? html`<div class="toggle-row">
        <app-toggle .checked=${this.editing!.enabled} .controlled=${true} aria-label="启用或禁用提供商" @change=${() => void this._toggle(this.editing!)}>${this.editing!.enabled ? "已启用" : "已禁用"}</app-toggle>
        ${this.editing!.is_default ? html`<app-badge variant="info">默认提供商</app-badge>` : html`<button type="button" class="btn btn-sm" ?disabled=${!this.editing!.enabled} @click=${() => this._setDefault(this.editing!)}>设为默认</button>`}
      </div>` : nothing}
      <div class="actions-bar">
        ${isEdit ? html`<button class="btn" @click=${() => this._test(this.editing!)} .disabled=${this.testing}>${this.testing ? "测试中…" : "测试连接"}</button>` : nothing}
        <span class="spacer"></span>
        ${isEdit ? html`<button class="btn-danger-outline" @click=${() => this._requestDelete(this.editing!)}>删除</button>` : html`<button class="btn" @click=${() => this._navigate(() => void this._returnToPicker())}>返回模板</button>`}
      </div>
      ${isEdit ? html`<div class="test-result-region" role="status" aria-live="polite" aria-atomic="true" aria-label="连接测试结果">${this.testing || this.testResult ? html`<app-notice severity=${this.testing ? "info" : this.testResultOk === false ? "error" : "success"}>${this.testing ? "正在测试连接…" : this.testResult}</app-notice>` : nothing}</div>` : nothing}
    </app-card>`;
  }

  private _renderModelDialog() {
    const m = this.modelDraft;
    const isAdd = this.modelIndex < 0;
    const specsLocked = !this.modelOverrideUnlocked;
    const hasSyncedSnapshot = Boolean(this.modelSyncedOriginal);
    const numberField = (label: string, value: number | undefined, update: (n: number | undefined) => void, min = 0, step = "1", disabled = false, hint = "留空表示未知") => html`
      <app-form-field label=${label} hint=${hint}><input class="form-input" aria-label=${label} type="number" min=${min} step=${step} ?disabled=${disabled} .value=${value === undefined ? "" : String(value)} @input=${(e: Event) => { const v = (e.target as HTMLInputElement).value; update(v === "" ? undefined : Number(v)); }} /></app-form-field>`;
    const capability = (label: string, key: "supportsFunctionCall" | "supportsVision", disabled = false) => html`
      <app-form-field label=${label}><select class="form-select" aria-label=${label} ?disabled=${disabled} .value=${m?.[key] === undefined ? "" : String(m[key])} @change=${(e: Event) => { const v = (e.target as HTMLSelectElement).value; this._patchModel({ [key]: v === "" ? undefined : v === "true" }); }}>
        <option value="" .selected=${m?.[key] === undefined}>未知</option><option value="true" .selected=${m?.[key] === true}>支持</option><option value="false" .selected=${m?.[key] === false}>不支持</option>
      </select></app-form-field>`;
    return html`<app-dialog .open=${Boolean(m)} title=${isAdd ? "添加模型" : "编辑模型"} size="lg" .closable=${!this.modelSaving} .closeOnOverlay=${false} @app-dialog-close=${() => { this.modelDraft = null; }}>
      ${m ? html`
        <p class="scope-hint">${this.editing ? "保存仅更新当前模型及其默认参数，不提交连接草稿。" : "新连接：应用后仍需保存配置。"}取消或 Esc 放弃本次编辑。</p>
        <fieldset ?disabled=${this.modelSaving} style="border:0;padding:0;margin:0;min-width:0">
          <div class="model-fields">
            <app-form-field label="模型 ID"><input class="form-input" aria-label="模型 ID" .value=${m.id} list="model-suggestions" autocomplete="off" @input=${(e: Event) => this._patchModel({ id: (e.target as HTMLInputElement).value })} /><datalist id="model-suggestions">${this.modelSuggestions.map((item) => html`<option value=${item} />`)}</datalist></app-form-field>
            <app-form-field label="显示名称"><input class="form-input" aria-label="模型显示名称" .value=${m.name || ""} @input=${(e: Event) => this._patchModel({ name: (e.target as HTMLInputElement).value || undefined })} /></app-form-field>
          </div>
          ${specsLocked ? html`<div class="spec-lock-bar" role="status">
            <span>参数由「${PARAM_SOURCE_LABELS[m.parameterSource || "api"]}」自动同步，默认锁定以防与真实规格不一致。</span>
            <button type="button" class="btn btn-sm" @click=${() => { this.modelOverrideUnlocked = true; }}>手动覆盖</button>
          </div>` : hasSyncedSnapshot ? html`<div class="spec-lock-bar spec-lock-bar--warn" role="status">
            <span>当前处于手动覆盖模式，修改规格后将标记为「手动覆盖」。</span>
            <button type="button" class="btn btn-sm" @click=${this._restoreSyncedModelSpecs}>恢复同步值</button>
          </div>` : ""}
          <div class="model-fields">
            ${numberField("模型上下文窗口", m.contextWindow, (n) => this._patchModel({ contextWindow: n }), 1026, "1", specsLocked, specsLocked ? "自动同步（锁定）" : "输入、系统提示词、工具和输出共享此窗口")}
            ${numberField("最大输出限制", m.maxTokens, (n) => this._patchModel({ maxTokens: n }), 1, "1", specsLocked, specsLocked ? "自动同步（锁定）" : "模型单次最大输出上限；留空表示未知")}
            ${capability("模型工具调用能力", "supportsFunctionCall", specsLocked)}
            ${capability("模型视觉能力", "supportsVision", specsLocked)}
          </div>
          <div class="model-fields">
            <app-form-field label="推理控制协议" hint="对话选「默认」时使用下方默认档位；留空则不传参数、跟随模型默认。">
              <select class="form-select" aria-label="推理控制协议" .value=${m.reasoning?.protocol ?? "none"}
                @change=${(e: Event) => this._setModelReasoningProtocol((e.target as HTMLSelectElement).value as ModelReasoningProtocol)}>
                ${REASONING_PROTOCOL_OPTIONS.map((opt) => html`<option value=${opt.value} .selected=${(m.reasoning?.protocol ?? "none") === opt.value}>${opt.label}</option>`)}
              </select>
            </app-form-field>
            ${m.reasoning && m.reasoning.protocol !== "none" ? html`
              <app-form-field label="模型默认推理档位" hint="对话处于「默认」时实际生效的档位；留空表示不传参数、跟随模型默认。">
                <input class="form-input" aria-label="模型默认推理档位" placeholder="如 low / none / high"
                  .value=${m.reasoning.defaultLevel || ""}
                  @input=${(e: Event) => this._patchModel({ reasoning: { ...m.reasoning!, defaultLevel: (e.target as HTMLInputElement).value.trim() || undefined } })} />
              </app-form-field>
              <app-form-field label="允许的推理档位" hint="逗号分隔，可自由增删自定义档位（如 none, low, high, max）。" style="grid-column: 1 / -1">
                <input class="form-input" aria-label="允许的推理档位" placeholder="none, low, high, max"
                  .value=${this.modelLevelsText}
                  @input=${(e: Event) => { this.modelLevelsText = (e.target as HTMLInputElement).value; }} />
              </app-form-field>
            ` : ""}
          </div>
          <details class="model-advanced"><summary>计价与原始参数</summary>
            <div class="model-fields">
              ${numberField("输入价格（$/1M tokens）", m.cost?.input, (n) => this._patchModel({ cost: { ...m.cost, input: n } }), 0, "any")}
              ${numberField("输出价格（$/1M tokens）", m.cost?.output, (n) => this._patchModel({ cost: { ...m.cost, output: n } }), 0, "any")}
              <app-form-field label="参数来源"><input class="form-input" aria-label="参数来源" disabled .value=${PARAM_SOURCE_LABELS[m.parameterSource || "unknown"] || m.parameterSource || "未知"} /></app-form-field>
              <app-form-field label="参数供应商"><input class="form-input" aria-label="参数供应商" .value=${m.parameterProvider || ""} @input=${(e: Event) => this._patchModel({ parameterProvider: (e.target as HTMLInputElement).value || undefined })} /></app-form-field>
            </div>
            <details><summary>原始参数（包含保留的扩展字段）</summary><pre class="raw-parameters">${JSON.stringify(m, null, 2)}</pre></details>
          </details>
        </fieldset>
        ${this.modelError ? html`<div class="msg-err" role="alert"><app-notice severity="error">${this.modelError}</app-notice></div>` : nothing}
      ` : ""}
      <div slot="footer" class="dialog-actions">
        ${this.modelIndex >= 0 ? html`<button class="btn" ?disabled=${this.modelSaving} @click=${() => { this._removeModel(this.modelIndex); this.modelDraft = null; }}>从配置中移除（待保存）</button>` : ""}
        <button class="btn" ?disabled=${this.modelSaving} @click=${() => { this.modelDraft = null; }}>取消</button>
        <button class="btn-primary" ?disabled=${this.modelSaving} @click=${this._saveModel}>${this.modelSaving ? "保存中…" : this.editing ? "保存模型" : "应用到待保存配置"}</button>
      </div>
    </app-dialog>`;
  }
}

declare global { interface HTMLElementTagNameMap { "llm-config-page": LLMConfigPage; } }
