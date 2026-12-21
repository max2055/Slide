/**
 * Slide 状态检查工具
 *
 * 检查 Slide 前后端服务状态、数据库连接、LLM 连接等
 */

import type { AnyAgentTool, ToolResult } from '../../types.js';
import { toolCatalog } from '../../catalog.js';
import { databaseService } from '../../../database-service.js';
import { dbConnection } from '../../../db-connection.js';
import { instanceDatabaseService } from '../../../instance-database-service.js';
import { llmDatabaseService, type LLMProvider } from '../../../llm-database-service.js';
import { LLM_SCENES, LLMConfigurationError, selectSceneModel, type SceneBinding } from '../../../llm/scene-routing.js';
import { resolveProviderConnection } from '../../../llm/provider-connection.js';
import { readApiProbe } from '../../../config/api-listen.js';

/**
 * 服务状态检查结果
 */
interface ServiceStatus {
  name: string;
  status: 'running' | 'on_demand' | 'stopped' | 'error' | 'unknown';
  connectionMode?: 'persistent' | 'on_demand';
  port?: number;
  responseTimeMs?: number;
  error?: string;
  /** 核心组件。整体故障判定只看这个标记，不看展示名。 */
  critical?: boolean;
}

/**
 * Slide 整体状态
 */
interface SlideStatus {
  overall: 'healthy' | 'degraded' | 'unhealthy' | 'unknown';
  services: ServiceStatus[];
  timestamp: string;
  version?: string;
}

export const checkStatusTool: AnyAgentTool = {
  name: 'slide_check_status',
  description: '检查 Slide 平台整体状态，包括后端 API 服务（按进程实际监听端口探活）、前端服务（按部署配置探活，生产探活失败仅作警告，不代表服务停止）、数据库连接、LLM 连接等。用于快速了解系统各个组件是否正常运行。可选参数：include_details（返回详情）、test_db_connections（测试DB连接）、test_llm（测试LLM连接）',
  parameters: {
    type: 'object',
    properties: {
      /** 是否检查详细状态 */
      include_details: {
        type: 'boolean',
        description: '是否返回详细状态信息',
        default: false,
      },
      /** 是否测试数据库连接 */
      test_db_connections: {
        type: 'boolean',
        description: '是否测试所有数据库连接',
        default: false,
      },
      /** 是否测试 LLM 连接 */
      test_llm: {
        type: 'boolean',
        description: '是否测试 LLM 连接',
        default: false,
      },
      approvalId: {
        type: 'string',
        description: '可选：经审批通过后服务端签发的审批 ID',
      },
    },
  },
  group: 'slide_self_mgmt',
  handler: async (args) => {
    const includeDetails = args.include_details as boolean;
    const testDbConnections = args.test_db_connections as boolean;
    const testLlm = args.test_llm as boolean;

    try {
      const status: SlideStatus = {
        overall: 'unknown',
        services: [],
        timestamp: new Date().toISOString(),
      };

      // 1. 检查后端 API 服务
      const backendStatus = await checkBackendService();
      status.services.push(backendStatus);
      status.version = backendStatus.status !== 'unknown' ? getBackendVersion() : undefined;

      // 2. 检查前端服务
      const frontendCheck = await checkFrontendService();
      status.services.push(frontendCheck.status);

      // 3. 检查数据库连接（可选）
      if (testDbConnections) {
        const dbStatus = await checkDatabaseConnections();
        status.services.push(...dbStatus);
      }

      // 4. 检查 LLM 连接（可选）
      if (testLlm) {
        const llmStatus = await checkLlmConnection();
        status.services.push(llmStatus);
      }

      // 计算整体状态
      status.overall = calculateOverallStatus(status.services);

      // 构建响应内容
      const content = buildStatusReport(status, includeDetails);

      return {
        success: true,
        status: toolOutcome(status.overall, frontendCheck),
        data: status,
        summary: `Slide 状态：${translateStatus(status.overall)}，${status.services.length} 个服务组件`,
        details: {
          status,
          includeDetails,
          report: content,
        },
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        status: 'error',
        error: `状态检查失败：${errorMessage}`,
        errorCode: 'STATUS_CHECK_FAILED',
      };
    }
  },
};

// ============== 状态检查实现 ==============

/**
 * 检查后端服务状态
 */
function connectionRefused(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    if ('code' in current && (current as { code?: unknown }).code === 'ECONNREFUSED') return true;
    if ('message' in current && String((current as { message?: unknown }).message).includes('ECONNREFUSED')) return true;
    current = 'cause' in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

async function checkBackendService(): Promise<ServiceStatus> {
  const target = readApiProbe();
  if (!target.probeUrl || target.port === undefined) {
    return {
      name: '后端 API 服务',
      critical: true,
      status: 'error',
      error: target.error ?? '无法确定 API 监听端口',
    };
  }

  const startTime = Date.now();
  try {
    const response = await fetch(target.probeUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(5000),
    });
    const responseTimeMs = Date.now() - startTime;
    if (response.ok) {
      return {
        name: '后端 API 服务',
        critical: true,
        status: 'running',
        port: target.port,
        responseTimeMs,
      };
    }
    return {
      name: '后端 API 服务',
      critical: true,
      status: 'error',
      port: target.port,
      responseTimeMs,
      error: `HTTP ${response.status}`,
    };
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      name: '后端 API 服务',
      critical: true,
      status: 'stopped',
      port: target.port,
      error: connectionRefused(error)
        ? '服务未启动或端口不可达'
        : errorMessage,
    };
  }
}

interface FrontendCheck {
  status: ServiceStatus;
  /** 是否向配置地址发起了探活。未配置或地址无效时为 false。 */
  probed: boolean;
}

/**
 * 检查前端服务状态
 */
async function checkFrontendService(): Promise<FrontendCheck> {
  const production = process.env.NODE_ENV === 'production';
  const frontendUrl = process.env.FRONTEND_URL?.trim()
    || process.env.SLIDE_PUBLIC_ORIGIN?.trim()
    || (production ? undefined : 'http://localhost:5173');
  if (!frontendUrl) {
    return {
      probed: false,
      status: {
        name: '前端服务',
        status: 'unknown',
        error: '未配置 FRONTEND_URL 或 SLIDE_PUBLIC_ORIGIN，跳过前端探活；无法确认前端状态',
      },
    };
  }

  let port: number;
  try {
    const url = new URL(frontendUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Invalid frontend URL');
    }
    port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  } catch {
    return {
      probed: false,
      status: {
        name: '前端服务',
        status: 'unknown',
        error: '前端探活地址配置无效，需使用不含凭证的 HTTP(S) URL；无法确认前端状态',
      },
    };
  }

  const startTime = Date.now();
  try {
    const response = await fetch(frontendUrl, {
      method: 'HEAD',
      signal: AbortSignal.timeout(5000),
    });
    const responseTimeMs = Date.now() - startTime;
    if (response.ok || response.status === 304) {
      return { probed: true, status: { name: '前端服务', status: 'running', port, responseTimeMs } };
    }
    return {
      probed: true,
      status: {
        name: '前端服务',
        status: production ? 'unknown' : 'error',
        port,
        responseTimeMs,
        error: `前端探活返回 HTTP ${response.status}，无法确认前端状态`,
      },
    };
  } catch {
    return {
      probed: true,
      status: {
        name: '前端服务',
        status: 'unknown',
        port,
        error: '前端探活不可达或超时，无法确认前端状态；请检查部署地址与网络，不能据此认定服务停止',
      },
    };
  }
}

/**
 * 平台库身份与 db-connection 的默认配置保持一致。
 * 比较主机、端口和库名，不比较实例展示名。
 */
function platformDatabaseIdentity(): { host: string; port: number; database: string } {
  const port = Number(process.env.DB_PORT || 3306);
  return {
    host: (process.env.DB_HOST || 'localhost').trim(),
    port: Number.isInteger(port) && port > 0 ? port : 3306,
    database: (process.env.DB_NAME || 'db_ops_ai').trim(),
  };
}

function sameDatabaseHost(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const host = value.trim().toLowerCase();
    return host === 'localhost' || host === '::1' ? '127.0.0.1' : host;
  };
  return normalize(left) === normalize(right);
}

function isPlatformDatabase(inst: {
  db_type?: string | null;
  host?: string | null;
  port?: number | null;
  database_name?: string | null;
}): boolean {
  if ((inst.db_type || '').toLowerCase() !== 'mysql') return false;
  const platform = platformDatabaseIdentity();
  return sameDatabaseHost(inst.host || '', platform.host)
    && Number(inst.port) === platform.port
    && (inst.database_name || '').trim() === platform.database;
}

function tagTexts(tags: unknown): string[] {
  if (typeof tags === 'string') {
    const trimmed = tags.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try { return tagTexts(JSON.parse(trimmed)); } catch { /* 按普通标签文本处理 */ }
    }
    return [trimmed.toLowerCase()];
  }
  if (Array.isArray(tags)) return tags.flatMap(tagTexts);
  if (tags && typeof tags === 'object') return Object.values(tags as Record<string, unknown>).flatMap(tagTexts);
  return [];
}

/** 实例标签中的 core / 核心 是稳定标记，展示名不算标记。 */
function isMarkedCore(tags: unknown): boolean {
  return tagTexts(tags).some(tag => tag === 'core' || tag === '核心');
}

const DIRECT_PROBE_DB_TYPES = new Set(['mysql', 'postgresql', 'oracle', 'dameng']);
const DB_PROBE_TIMEOUT_MS = 5000;

async function probeOnDemandInstance(inst: {
  id: number;
  name: string;
  db_type?: string | null;
  host?: string | null;
  port?: number;
  database_name?: string | null;
  password_encrypted?: string | null;
  tags?: unknown;
}): Promise<ServiceStatus> {
  const base = {
    name: `${inst.name} (${inst.db_type?.toUpperCase()})`,
    critical: isPlatformDatabase(inst) || isMarkedCore(inst.tags),
    connectionMode: 'on_demand' as const,
    port: inst.port,
  };
  const dbType = (inst.db_type || '').toLowerCase();
  if (!DIRECT_PROBE_DB_TYPES.has(dbType)) {
    return {
      ...base,
      status: 'unknown',
      error: `按需连接模式：${inst.db_type || '未知类型'}暂不支持直连探测`,
    };
  }
  if (Object.prototype.hasOwnProperty.call(inst, 'password_encrypted')
    && (typeof inst.password_encrypted !== 'string' || inst.password_encrypted.trim().length === 0)) {
    return {
      ...base,
      status: 'unknown',
      error: '按需连接模式：实例未配置连接凭据，无法探测',
    };
  }
  if (typeof databaseService.withConnection !== 'function') {
    return {
      ...base,
      status: 'unknown',
      error: '按需连接模式：当前运行时未提供按需探测入口',
    };
  }

  const startTime = Date.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      databaseService.withConnection(
        inst.id,
        async (conn) => Boolean(conn.connected),
        { signal: controller.signal, destroyOnError: true },
      ).then(
        (ok) => (ok === true ? 'ok' as const : 'failed' as const),
        () => 'failed' as const,
      ),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve('timeout');
        }, DB_PROBE_TIMEOUT_MS);
      }),
    ]);
    const responseTimeMs = Date.now() - startTime;
    if (outcome === 'ok') {
      return {
        ...base,
        status: 'on_demand',
        responseTimeMs,
      };
    }
    return {
      ...base,
      status: 'error',
      responseTimeMs,
      error: outcome === 'timeout' ? '按需连接探测超时' : '按需连接探测失败',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 检查数据库连接状态
 */
async function checkDatabaseConnections(): Promise<ServiceStatus[]> {
  const statuses: ServiceStatus[] = [await checkPlatformDatabase()];

  try {
    const instances = await instanceDatabaseService.getAllInstances();
    const active = instances.filter((inst) => inst.status === 'active');
    const onDemandMode = typeof databaseService.isOnDemandMode === 'function' && databaseService.isOnDemandMode();
    const persistentDisabled = typeof databaseService.isPersistentConnectionsDisabled === 'function'
      && databaseService.isPersistentConnectionsDisabled();

    if (onDemandMode) {
      const results = await Promise.all(active.map((inst) => probeOnDemandInstance(inst)));
      statuses.push(...results);
    } else if (persistentDisabled) {
      statuses.push(...active.map((inst) => ({
        name: `${inst.name} (${inst.db_type?.toUpperCase()})`,
        critical: isPlatformDatabase(inst) || isMarkedCore(inst.tags),
        status: 'unknown' as const,
        port: inst.port,
        error: '已禁用持久化直连，请通过监控采集状态查看实例健康',
      } satisfies ServiceStatus)));
    } else {
      const conns = databaseService.getAllConnections();
      const results = await Promise.all(active.map(async (inst) => {
        const conn = conns.find(c => c.id === inst.id);
        const alive = conn ? await withTimeout(databaseService.checkConnectionAlive(inst.id), DB_PROBE_TIMEOUT_MS, false) : false;
        return {
          name: `${inst.name} (${inst.db_type?.toUpperCase()})`,
          critical: isPlatformDatabase(inst) || isMarkedCore(inst.tags),
          connectionMode: 'persistent',
          status: alive ? 'running' : 'error',
          port: inst.port,
          error: conn && !alive ? '连接已断开' : !conn ? '未建立连接' : undefined,
        } satisfies ServiceStatus;
      }));
      statuses.push(...results);
    }
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    statuses.push({
      name: '数据库连接检查',
      status: 'error',
      error: errorMessage,
    });
  }

  return statuses;
}

async function checkPlatformDatabase(): Promise<ServiceStatus> {
  const status: ServiceStatus = { name: '平台数据库', critical: true, status: 'error' };
  const pool = dbConnection.isConnected() ? dbConnection.getPool() : null;
  if (!pool) return { ...status, error: '平台数据库未连接' };
  try {
    const alive = await pingPlatformPool(pool);
    return alive ? { ...status, status: 'running' } : { ...status, error: '平台数据库连接已断开' };
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return { ...status, error: errorMessage };
  }
}

/** 平台库探活上限。到点后 ping 可能仍未结束，连接不能归还复用。 */
const PLATFORM_DB_PING_TIMEOUT_MS = 5000;

type PlatformPool = NonNullable<ReturnType<typeof dbConnection.getPool>>;
type PlatformPoolConnection = Awaited<ReturnType<PlatformPool['getConnection']>>;

function releasePlatformConnection(connection: PlatformPoolConnection): void {
  try {
    connection.release();
  } catch {
    retirePlatformConnection(connection);
  }
}

function retirePlatformConnection(connection: PlatformPoolConnection): void {
  try {
    connection.destroy();
  } catch {
    // 连接已经关闭。不要再 release，避免把未完成探活的连接借给下一次查询。
  }
}

async function pingPlatformPool(pool: PlatformPool): Promise<boolean> {
  let connection: PlatformPoolConnection | undefined;
  let abandoned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const acquired = pool.getConnection().then((conn) => {
    if (abandoned) {
      retirePlatformConnection(conn);
      return undefined;
    }
    connection = conn;
    return conn;
  });

  const timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      abandoned = true;
      resolve(undefined);
    }, PLATFORM_DB_PING_TIMEOUT_MS);
  });

  try {
    const conn = await Promise.race([acquired, timedOut]);
    if (!conn || abandoned) return false;

    let failure: unknown;
    const alive = await Promise.race([
      conn.ping().then(() => true, (error: unknown) => {
        failure = error;
        return false;
      }),
      timedOut.then(() => false),
    ]);
    if (!alive || abandoned) {
      if (failure !== undefined && !abandoned) throw failure;
      return false;
    }
    return true;
  } finally {
    if (timer) clearTimeout(timer);
    const current = connection;
    connection = undefined;
    const reuse = !abandoned;
    abandoned = true;
    if (current && reuse) releasePlatformConnection(current);
    else if (current) retirePlatformConnection(current);
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const LLM_PROBE_TIMEOUT_MS = 5000;

interface LlmCandidateResult {
  provider: LLMProvider;
  state: 'reachable' | 'unreachable' | 'missing_credential' | 'invalid_config';
  httpStatus?: number;
  error?: string;
}

function sanitizeLlmProbeError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return '端点连接超时';
    if (connectionRefused(error)) return '端点服务未启动或拒绝连接';
    if (error.message === 'LLM_CREDENTIAL_NOT_CONFIGURED') return '未配置有效的 API Key';
    if (error.message === 'LLM_API_FORMAT_UNSUPPORTED') return '不支持的 API 协议格式';
    if (error.message.startsWith('LLM_DESTINATION_INVALID')) return '提供商 Base URL 配置无效';
    if (error.message.toLowerCase().includes('redirect')) return '端点发生不允许的重定向';
  }
  return '端点不可达或请求失败';
}

/**
 * 检查 LLM 连接状态
 *
 * 读取 llmDatabaseService 中已启用的提供商和场景路由，校验凭据配置并探测端点可达性。
 * 探测与返回结果均不包含明文 API Key 或敏感凭据。
 */
async function checkLlmConnection(): Promise<ServiceStatus> {
  const startTime = Date.now();

  let providers: LLMProvider[];
  let bindings: SceneBinding[] = [];
  try {
    providers = await llmDatabaseService.getAllProviders();
  } catch {
    return {
      name: 'LLM 服务',
      status: 'unknown',
      error: '无法读取 LLM 提供商配置（平台数据库不可用）',
    };
  }

  try {
    bindings = await llmDatabaseService.getSceneBindings();
  } catch {
    bindings = [];
  }

  const enabledProviders = providers.filter((p) => p.enabled);
  if (enabledProviders.length === 0) {
    return {
      name: 'LLM 服务',
      status: 'stopped',
      error: '没有启用的 LLM 提供商',
    };
  }

  let chatRoute: { provider: LLMProvider; model: string; source: 'scene' | 'default' } | undefined;
  let chatRouteError: string | undefined;
  try {
    chatRoute = selectSceneModel(providers, bindings, 'chat', { requiresFunctionCall: true });
  } catch (error) {
    if (error instanceof LLMConfigurationError) chatRouteError = error.message;
  }

  const routedProviders: LLMProvider[] = [];
  const seenIds = new Set<number>();
  const addCandidate = (provider: LLMProvider | undefined) => {
    if (!provider || !provider.enabled || seenIds.has(provider.id)) return;
    seenIds.add(provider.id);
    routedProviders.push(provider);
  };

  addCandidate(chatRoute?.provider);
  for (const scene of LLM_SCENES) {
    if (scene === 'chat') continue;
    try {
      addCandidate(selectSceneModel(providers, bindings, scene, { requiresFunctionCall: false }).provider);
    } catch {
      // 该场景未配置有效路由时继续检查其他场景
    }
  }
  try {
    addCandidate(selectSceneModel(providers, bindings, undefined, { requiresFunctionCall: false }).provider);
  } catch {
    // 无全局默认时由下方路由判断处理
  }

  const candidates: LLMProvider[] = [...routedProviders];
  for (const provider of enabledProviders) {
    if (!seenIds.has(provider.id)) {
      seenIds.add(provider.id);
      candidates.push(provider);
    }
  }

  const probeResults: LlmCandidateResult[] = await Promise.all(
    candidates.map(async (provider): Promise<LlmCandidateResult> => {
      let rawKey: string | null = null;
      if (provider.deployment_type !== 'local') {
        try {
          rawKey = await llmDatabaseService.getProviderApiKey(provider.name, provider);
        } catch {
          return { provider, state: 'invalid_config', error: '无法读取或校验提供商凭据' };
        }
      }
      const trimmedKey = rawKey?.trim() ?? '';
      const effectiveKey = trimmedKey && trimmedKey !== 'your-api-key' ? trimmedKey : null;

      let baseURL: string;
      try {
        const connection = resolveProviderConnection(provider, effectiveKey);
        baseURL = connection.baseURL;
      } catch (error) {
        if (error instanceof Error && error.message === 'LLM_CREDENTIAL_NOT_CONFIGURED') {
          return { provider, state: 'missing_credential', error: '未配置有效的 API Key' };
        }
        return { provider, state: 'invalid_config', error: sanitizeLlmProbeError(error) };
      }

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), LLM_PROBE_TIMEOUT_MS);
      try {
        const resp = await fetch(baseURL, {
          method: 'GET',
          redirect: 'error',
          signal: controller.signal,
        });
        // 只要能收到响应（包括 4xx/5xx），说明端点可达
        return { provider, state: 'reachable', httpStatus: resp.status };
      } catch (error) {
        return { provider, state: 'unreachable', error: sanitizeLlmProbeError(error) };
      } finally {
        clearTimeout(timeout);
      }
    }),
  );

  const byId = new Map(probeResults.map((item) => [item.provider.id, item]));
  const responseTimeMs = Date.now() - startTime;

  if (chatRoute) {
    const primary = byId.get(chatRoute.provider.id);
    if (primary?.state === 'reachable') {
      return {
        name: `LLM 服务 (${chatRoute.provider.name})`,
        status: 'running',
        responseTimeMs,
      };
    }
    if (primary?.state === 'missing_credential') {
      return {
        name: `LLM 服务 (${chatRoute.provider.name})`,
        status: 'stopped',
        error: `当前路由提供商 ${chatRoute.provider.name} 未配置有效 API Key`,
      };
    }
    return {
      name: `LLM 服务 (${chatRoute.provider.name})`,
      status: 'error',
      error: primary?.error || '当前路由提供商端点不可达',
    };
  }

  const hasExplicitChatBinding = bindings.some((binding) => binding.scene === 'chat');
  if (hasExplicitChatBinding && chatRouteError) {
    return {
      name: 'LLM 服务',
      status: 'error',
      error: chatRouteError,
    };
  }

  const reachableRouted = routedProviders
    .map((provider) => byId.get(provider.id))
    .find((item): item is LlmCandidateResult => item?.state === 'reachable');
  if (reachableRouted) {
    return {
      name: `LLM 服务 (${reachableRouted.provider.name})`,
      status: 'running',
      responseTimeMs,
    };
  }

  if (probeResults.every((item) => item.state === 'missing_credential')) {
    return {
      name: 'LLM 服务',
      status: 'stopped',
      error: '已启用的 LLM 提供商未配置有效 API Key',
    };
  }

  if (routedProviders.length === 0) {
    return {
      name: 'LLM 服务',
      status: 'error',
      error: chatRouteError || '已启用 LLM 提供商但未设置默认提供商或场景路由',
    };
  }

  const firstRoutedIssue = routedProviders
    .map((provider) => byId.get(provider.id))
    .find((item) => item && item.state !== 'reachable');
  return {
    name: firstRoutedIssue ? `LLM 服务 (${firstRoutedIssue.provider.name})` : 'LLM 服务',
    status: firstRoutedIssue?.state === 'missing_credential' ? 'stopped' : 'error',
    error: firstRoutedIssue?.error || '所有已路由 LLM 提供商端点均不可达',
  };
}

// ============== 辅助函数 ==============

/**
 * 获取后端版本号
 */
function getBackendVersion(): string | undefined {
  // 从 package.json 或环境变量读取版本
  return process.env.npm_package_version || 'unknown';
}

/**
 * 工具 status 与 overall 对齐。
 * 生产环境跳过前端探活时，前端不计入 overall，健康结果保持 success。
 * 已发起的生产探活失败仍返回 warning，诊断留在服务条目里。
 */
function toolOutcome(
  overall: SlideStatus['overall'],
  frontend: FrontendCheck,
): 'success' | 'warning' {
  const skippedProductionProbe = process.env.NODE_ENV === 'production' && !frontend.probed;
  if (overall === 'healthy' && (frontend.status.status === 'running' || skippedProductionProbe)) {
    return 'success';
  }
  return 'warning';
}

/**
 * 计算整体状态
 */
function calculateOverallStatus(services: ServiceStatus[]): 'healthy' | 'degraded' | 'unhealthy' | 'unknown' {
  // 生产前端可能位于独立容器或外部代理后；探活仅作诊断提示。
  if (process.env.NODE_ENV === 'production') {
    services = services.filter(service => service.name !== '前端服务');
  }
  if (services.length === 0) return 'unknown';

  const statusCounts = {
    running: services.filter(s => s.status === 'running').length,
    on_demand: services.filter(s => s.status === 'on_demand').length,
    stopped: services.filter(s => s.status === 'stopped').length,
    error: services.filter(s => s.status === 'error').length,
    unknown: services.filter(s => s.status === 'unknown').length,
  };

  // 所有服务都正常运行（按需探测就绪的实例同样视为正常）
  if (statusCounts.running + statusCounts.on_demand === services.length) {
    return 'healthy';
  }

  // 核心故障看组件标记。展示名变化不能把平台库或核心库降成普通故障。
  if (statusCounts.stopped > 0 || statusCounts.error > 0) {
    const coreServiceIssues = services.some(
      s => s.critical === true && (s.status === 'stopped' || s.status === 'error')
    );
    return coreServiceIssues ? 'unhealthy' : 'degraded';
  }

  // 大部分是 unknown
  if (statusCounts.unknown > services.length / 2) {
    return 'unknown';
  }

  return 'degraded';
}

/**
 * 翻译状态文本
 */
function translateStatus(status: string): string {
  const map: Record<string, string> = {
    healthy: '健康',
    degraded: '降级',
    unhealthy: '不健康',
    unknown: '未知',
  };
  return map[status] || status;
}

/**
 * 构建状态报告文本
 */
function buildStatusReport(status: SlideStatus, includeDetails: boolean): string {
  const lines: string[] = [];

  lines.push(`📊 Slide 平台状态报告`);
  lines.push('');
  lines.push(`整体状态：${translateStatus(status.overall)}`);
  lines.push(`检查时间：${new Date(status.timestamp).toLocaleString('zh-CN')}`);
  if (status.version) {
    lines.push(`版本：${status.version}`);
  }
  lines.push('');
  lines.push('服务组件状态:');
  lines.push('');

  for (const service of status.services) {
    const icon = service.status === 'running' || service.status === 'on_demand' ? '✅' : service.status === 'error' ? '❌' : '⚠️';
    lines.push(`${icon} ${service.name}: ${translateServiceStatus(service.status)}`);

    if (includeDetails || service.error) {
      if (service.port) {
        lines.push(`   端口：${service.port}`);
      }
      if (service.responseTimeMs) {
        lines.push(`   响应时间：${service.responseTimeMs}ms`);
      }
      if (service.error) {
        lines.push(`   错误：${service.error}`);
      }
    }
    lines.push('');
  }

  if (!includeDetails) {
    lines.push('💡 提示：使用 include_details=true 获取详细信息');
  }

  return lines.join('\n');
}

/**
 * 翻译服务状态
 */
function translateServiceStatus(status: string): string {
  const map: Record<string, string> = {
    running: '运行中',
    on_demand: '按需就绪',
    stopped: '已停止',
    error: '错误',
    unknown: '未知',
  };
  return map[status] || status;
}

// 注册工具到全局目录
toolCatalog.register(checkStatusTool);
