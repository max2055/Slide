/** Single source of truth for Slide branding strings (compile-time defaults + runtime API overrides). */
import { apiClient, authFetch } from '../../api/index.js';

export interface BrandingConfig {
  cli_name: string;
  product_name: string;
  env_prefix: string;
  state_dir: string;
}

const DEFAULTS = { CLI_NAME: "slide", PRODUCT_NAME: "Slide", ENV_PREFIX: "SLIDE", STATE_DIR: ".slide" } as const;

let _cache: BrandingConfig | null = null;
let requestVersion = 0;
let activeRequest: AbortController | null = null;
const listeners = new Set<() => void>();

export function subscribeBranding(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const notifyConsumers = () => { for (const listener of listeners) listener(); };

export function resetBrandingCache(): void {
  activeRequest?.abort();
  activeRequest = null;
  requestVersion++;
  _cache = null;
  notifyConsumers();
}

async function _loadFromApi(): Promise<void> {
  activeRequest?.abort();
  activeRequest = null;
  const version = ++requestVersion;
  if (typeof window === "undefined") return;
  const controller = new AbortController();
  activeRequest = controller;
  try {
    if (!apiClient.getToken()) return;
    const session = apiClient.getSessionContext();
    const resp = await authFetch("/api/branding/config", { signal: controller.signal });
    if (!resp.ok) return;
    const data: unknown = await resp.json();
    if (version !== requestVersion || session !== apiClient.getSessionContext() || !apiClient.getToken()) return;
    if (!data || typeof data !== "object") return;
    const config = data as BrandingConfig;
    if (![config.cli_name, config.product_name, config.env_prefix, config.state_dir].every((v) => typeof v === "string")) return;
    _cache = config;
    notifyConsumers();
  } catch { /* keep defaults or last valid snapshot */ } finally {
    if (activeRequest === controller) activeRequest = null;
  }
}

export const getCliName = (): string => _cache?.cli_name ?? DEFAULTS.CLI_NAME;
export const getProductName = (): string => _cache?.product_name ?? DEFAULTS.PRODUCT_NAME;
export const getEnvPrefix = (): string => _cache?.env_prefix ?? DEFAULTS.ENV_PREFIX;
export const getStateDir = (): string => _cache?.state_dir ?? DEFAULTS.STATE_DIR;

export const buildEnvVar = (suffix: string): string => `${getEnvPrefix()}_${suffix}`;
export const buildSymbolKey = (key: string): string => `${getProductName().toLowerCase()}.${key}`;
export const buildCliCmd = (sub?: string): string => (sub ? `${getCliName()} ${sub}` : getCliName());
export const buildUserAgent = (): string => `${getProductName()}-Gateway/1.0`;

export async function refreshBrandingCache(): Promise<void> { await _loadFromApi(); }

export const getBrandingSnapshot = (): BrandingConfig => ({
  cli_name: getCliName(), product_name: getProductName(), env_prefix: getEnvPrefix(), state_dir: getStateDir(),
});
