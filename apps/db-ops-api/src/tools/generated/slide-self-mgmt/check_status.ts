/** Slide 状态检查工具：检查前后端服务状态、数据库连接、LLM 连接等 */
import type { AnyAgentTool } from '../../types.js';
import { toolCatalog } from '../../catalog.js';
import { databaseService } from '../../../database-service.js';
import { dbConnection } from '../../../db-connection.js';
import { instanceDatabaseService } from '../../../instance-database-service.js';
import { llmDatabaseService, type LLMProvider } from '../../../llm-database-service.js';
import { LLM_SCENES, LLMConfigurationError, selectSceneModel, type SceneBinding } from '../../../llm/scene-routing.js';
import { resolveProviderConnection } from '../../../llm/provider-connection.js';
import { readApiProbe } from '../../../config/api-listen.js';

interface ServiceStatus {
  name: string;
  status: 'running' | 'on_demand' | 'stopped' | 'error' | 'unknown';
  connectionMode?: 'persistent' | 'on_demand';
  port?: number;
  responseTimeMs?: number;
  error?: string;
  critical?: boolean;
}
interface SlideStatus {
  overall: 'healthy' | 'degraded' | 'unhealthy' | 'unknown';
  services: ServiceStatus[];
  timestamp: string;
  version?: string;
}
interface FrontendCheck { status: ServiceStatus; probed: boolean; }
interface LlmCandidateResult {
  provider: LLMProvider;
  state: 'reachable' | 'unreachable' | 'missing_credential' | 'invalid_config';
  httpStatus?: number;
  error?: string;
}

const DIRECT_PROBE_DB_TYPES = new Set(['mysql', 'postgresql', 'oracle', 'dameng']);
const PROBE_TIMEOUT_MS = 5000;
function translateStatus(status: string): string {
  const map: Record<string, string> = { healthy: '健康', degraded: '降级', unhealthy: '不健康', unknown: '未知' };
  return map[status] || status;
}
function translateServiceStatus(status: string): string {
  const map: Record<string, string> = { running: '运行中', on_demand: '按需就绪', stopped: '已停止', error: '错误', unknown: '未知' };
  return map[status] || status;
}

export const checkStatusTool: AnyAgentTool = {
  name: 'slide_check_status',
  description: '检查 Slide 平台整体状态，包括后端 API 服务（按进程实际监听端口探活）、前端服务（按部署配置探活，生产探活失败仅作警告，不代表服务停止）、数据库连接、LLM 连接等。用于快速了解系统各个组件是否正常运行。可选参数：include_details（返回详情）、test_db_connections（测试DB连接）、test_llm（测试LLM连接）',
  parameters: {
    type: 'object',
    properties: {
      include_details: { type: 'boolean', description: '是否返回详细状态信息', default: false },
      test_db_connections: { type: 'boolean', description: '是否测试所有数据库连接', default: false },
      test_llm: { type: 'boolean', description: '是否测试 LLM 连接', default: false },
      approvalId: { type: 'string', description: '可选：经审批通过后服务端签发的审批 ID' },
    },
  },
  group: 'slide_self_mgmt',
  handler: async (args) => {
    const includeDetails = args.include_details as boolean;
    try {
      const backend = await checkBackendService();
      const frontend = await checkFrontendService();
      const services: ServiceStatus[] = [backend, frontend.status];
      if (args.test_db_connections) services.push(...(await checkDatabaseConnections()));
      if (args.test_llm) services.push(await checkLlmConnection());
      const status: SlideStatus = {
        overall: calculateOverallStatus(services),
        services,
        timestamp: new Date().toISOString(),
        version: backend.status !== 'unknown' ? (process.env.npm_package_version || 'unknown') : undefined,
      };
      return {
        success: true,
        status: toolOutcome(status.overall, frontend),
        data: status,
        summary: `Slide 状态：${translateStatus(status.overall)}，${services.length} 个服务组件`,
        details: { status, includeDetails, report: buildStatusReport(status, includeDetails) },
      };
    } catch (error: unknown) {
      return { success: false, status: 'error', error: `状态检查失败：${error instanceof Error ? error.message : String(error)}`, errorCode: 'STATUS_CHECK_FAILED' };
    }
  },
};

function connectionRefused(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let cur: unknown = error; cur && typeof cur === 'object' && !seen.has(cur); cur = 'cause' in cur ? (cur as { cause?: unknown }).cause : undefined) {
    seen.add(cur);
    if (('code' in cur && (cur as { code?: unknown }).code === 'ECONNREFUSED')
      || ('message' in cur && String((cur as { message?: unknown }).message).includes('ECONNREFUSED'))) return true;
  }
  return false;
}

async function checkBackendService(): Promise<ServiceStatus> {
  const target = readApiProbe();
  if (!target.probeUrl || target.port === undefined) {
    return { name: '后端 API 服务', critical: true, status: 'error', error: target.error ?? '无法确定 API 监听端口' };
  }
  const startTime = Date.now();
  try {
    const res = await fetch(target.probeUrl, { method: 'GET', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    const responseTimeMs = Date.now() - startTime;
    return res.ok
      ? { name: '后端 API 服务', critical: true, status: 'running', port: target.port, responseTimeMs }
      : { name: '后端 API 服务', critical: true, status: 'error', port: target.port, responseTimeMs, error: `HTTP ${res.status}` };
  } catch (error: unknown) {
    return {
      name: '后端 API 服务', critical: true, status: 'stopped', port: target.port,
      error: connectionRefused(error) ? '服务未启动或端口不可达' : error instanceof Error ? error.message : String(error),
    };
  }
}

async function checkFrontendService(): Promise<FrontendCheck> {
  const production = process.env.NODE_ENV === 'production';
  const frontendUrl = process.env.FRONTEND_URL?.trim() || process.env.SLIDE_PUBLIC_ORIGIN?.trim() || (production ? undefined : 'http://localhost:5173');
  if (!frontendUrl) {
    return { probed: false, status: { name: '前端服务', status: 'unknown', error: '未配置 FRONTEND_URL 或 SLIDE_PUBLIC_ORIGIN，跳过前端探活；无法确认前端状态' } };
  }
  let port: number;
  try {
    const url = new URL(frontendUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
    port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  } catch {
    return { probed: false, status: { name: '前端服务', status: 'unknown', error: '前端探活地址配置无效，需使用不含凭证的 HTTP(S) URL；无法确认前端状态' } };
  }
  const startTime = Date.now();
  try {
    const res = await fetch(frontendUrl, { method: 'HEAD', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    const responseTimeMs = Date.now() - startTime;
    if (res.ok || res.status === 304) return { probed: true, status: { name: '前端服务', status: 'running', port, responseTimeMs } };
    return { probed: true, status: { name: '前端服务', status: production ? 'unknown' : 'error', port, responseTimeMs, error: `前端探活返回 HTTP ${res.status}，无法确认前端状态` } };
  } catch {
    return { probed: true, status: { name: '前端服务', status: 'unknown', port, error: '前端探活不可达或超时，无法确认前端状态；请检查部署地址与网络，不能据此认定服务停止' } };
  }
}

function isPlatformDatabase(inst: { db_type?: string | null; host?: string | null; port?: number | null; database_name?: string | null }): boolean {
  if ((inst.db_type || '').toLowerCase() !== 'mysql') return false;
  const rawPort = Number(process.env.DB_PORT || 3306);
  const normHost = (v: string) => { const h = v.trim().toLowerCase(); return h === 'localhost' || h === '::1' ? '127.0.0.1' : h; };
  return normHost(inst.host || '') === normHost((process.env.DB_HOST || 'localhost').trim())
    && Number(inst.port) === (Number.isInteger(rawPort) && rawPort > 0 ? rawPort : 3306)
    && (inst.database_name || '').trim() === (process.env.DB_NAME || 'db_ops_ai').trim();
}

function tagTexts(tags: unknown): string[] {
  if (typeof tags === 'string') {
    const trimmed = tags.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) { try { return tagTexts(JSON.parse(trimmed)); } catch { /* plain text */ } }
    return [trimmed.toLowerCase()];
  }
  if (Array.isArray(tags)) return tags.flatMap(tagTexts);
  if (tags && typeof tags === 'object') return Object.values(tags as Record<string, unknown>).flatMap(tagTexts);
  return [];
}

const isCriticalInstance = (inst: { db_type?: string | null; host?: string | null; port?: number | null; database_name?: string | null; tags?: unknown }) =>
  isPlatformDatabase(inst) || tagTexts(inst.tags).some((t) => t === 'core' || t === '核心');

async function probeOnDemandInstance(inst: {
  id: number; name: string; db_type?: string | null; host?: string | null; port?: number;
  database_name?: string | null; password_encrypted?: string | null; tags?: unknown;
}): Promise<ServiceStatus> {
  const base = { name: `${inst.name} (${inst.db_type?.toUpperCase()})`, critical: isCriticalInstance(inst), connectionMode: 'on_demand' as const, port: inst.port };
  if (!DIRECT_PROBE_DB_TYPES.has((inst.db_type || '').toLowerCase())) {
    return { ...base, status: 'unknown', error: `按需连接模式：${inst.db_type || '未知类型'}暂不支持直连探测` };
  }
  if (Object.prototype.hasOwnProperty.call(inst, 'password_encrypted') && (typeof inst.password_encrypted !== 'string' || !inst.password_encrypted.trim())) {
    return { ...base, status: 'unknown', error: '按需连接模式：实例未配置连接凭据，无法探测' };
  }
  if (typeof databaseService.withConnection !== 'function') {
    return { ...base, status: 'unknown', error: '按需连接模式：当前运行时未提供按需探测入口' };
  }
  const startTime = Date.now(), controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      databaseService.withConnection(inst.id, async (c) => Boolean(c.connected), { signal: controller.signal, destroyOnError: true })
        .then((ok) => (ok === true ? 'ok' as const : 'failed' as const), () => 'failed' as const),
      new Promise<'timeout'>((resolve) => { timer = setTimeout(() => { controller.abort(); resolve('timeout'); }, PROBE_TIMEOUT_MS); }),
    ]);
    const responseTimeMs = Date.now() - startTime;
    return outcome === 'ok'
      ? { ...base, status: 'on_demand', responseTimeMs }
      : { ...base, status: 'error', responseTimeMs, error: outcome === 'timeout' ? '按需连接探测超时' : '按需连接探测失败' };
  } finally { if (timer) clearTimeout(timer); }
}

async function checkDatabaseConnections(): Promise<ServiceStatus[]> {
  const statuses: ServiceStatus[] = [await checkPlatformDatabase()];
  try {
    const active = (await instanceDatabaseService.getAllInstances()).filter((i) => i.status === 'active');
    if (typeof databaseService.isOnDemandMode === 'function' && databaseService.isOnDemandMode()) {
      statuses.push(...(await Promise.all(active.map(probeOnDemandInstance))));
    } else if (typeof databaseService.isPersistentConnectionsDisabled === 'function' && databaseService.isPersistentConnectionsDisabled()) {
      statuses.push(...active.map((i) => ({
        name: `${i.name} (${i.db_type?.toUpperCase()})`, critical: isCriticalInstance(i),
        status: 'unknown' as const, port: i.port, error: '已禁用持久化直连，请通过监控采集状态查看实例健康',
      })));
    } else {
      const conns = databaseService.getAllConnections();
      statuses.push(...(await Promise.all(active.map(async (inst) => {
        const conn = conns.find((c) => c.id === inst.id);
        const alive = conn ? await withTimeout(databaseService.checkConnectionAlive(inst.id), PROBE_TIMEOUT_MS, false) : false;
        return {
          name: `${inst.name} (${inst.db_type?.toUpperCase()})`, critical: isCriticalInstance(inst),
          connectionMode: 'persistent' as const, status: alive ? 'running' as const : 'error' as const, port: inst.port,
          error: conn && !alive ? '连接已断开' : !conn ? '未建立连接' : undefined,
        };
      }))));
    }
  } catch (error: unknown) {
    statuses.push({ name: '数据库连接检查', status: 'error', error: error instanceof Error ? error.message : String(error) });
  }
  return statuses;
}

async function checkPlatformDatabase(): Promise<ServiceStatus> {
  const base: ServiceStatus = { name: '平台数据库', critical: true, status: 'error' };
  const pool = dbConnection.isConnected() ? dbConnection.getPool() : null;
  if (!pool) return { ...base, error: '平台数据库未连接' };
  try {
    return (await pingPlatformPool(pool)) ? { ...base, status: 'running' } : { ...base, error: '平台数据库连接已断开' };
  } catch (error: unknown) {
    return { ...base, error: error instanceof Error ? error.message : String(error) };
  }
}

type PlatformPool = NonNullable<ReturnType<typeof dbConnection.getPool>>;
type PlatformPoolConnection = Awaited<ReturnType<PlatformPool['getConnection']>>;

const retireConn = (c: PlatformPoolConnection) => { try { c.destroy(); } catch { /* already closed */ } };
const releaseConn = (c: PlatformPoolConnection) => { try { c.release(); } catch { retireConn(c); } };

async function pingPlatformPool(pool: PlatformPool): Promise<boolean> {
  let connection: PlatformPoolConnection | undefined, abandoned = false, timer: ReturnType<typeof setTimeout> | undefined;
  const acquired = pool.getConnection().then((conn) => { if (abandoned) { retireConn(conn); return undefined; } connection = conn; return conn; });
  const timedOut = new Promise<undefined>((resolve) => { timer = setTimeout(() => { abandoned = true; resolve(undefined); }, PROBE_TIMEOUT_MS); });
  try {
    const conn = await Promise.race([acquired, timedOut]);
    if (!conn || abandoned) return false;
    let failure: unknown;
    const alive = await Promise.race([conn.ping().then(() => true, (e: unknown) => { failure = e; return false; }), timedOut.then(() => false)]);
    if (!alive || abandoned) { if (failure !== undefined && !abandoned) throw failure; return false; }
    return true;
  } finally {
    if (timer) clearTimeout(timer);
    const cur = connection; connection = undefined;
    const reuse = !abandoned; abandoned = true;
    if (cur) (reuse ? releaseConn : retireConn)(cur);
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), timeoutMs); })]); }
  finally { if (timer) clearTimeout(timer); }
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

async function checkLlmConnection(): Promise<ServiceStatus> {
  const startTime = Date.now();
  let providers: LLMProvider[];
  try { providers = await llmDatabaseService.getAllProviders(); }
  catch { return { name: 'LLM 服务', status: 'unknown', error: '无法读取 LLM 提供商配置（平台数据库不可用）' }; }
  const bindings: SceneBinding[] = await llmDatabaseService.getSceneBindings().catch(() => []);
  const enabled = providers.filter((p) => p.enabled);
  if (!enabled.length) return { name: 'LLM 服务', status: 'stopped', error: '没有启用的 LLM 提供商' };

  let chatRoute: { provider: LLMProvider; model: string; source: 'scene' | 'default' } | undefined, chatRouteError: string | undefined;
  try { chatRoute = selectSceneModel(providers, bindings, 'chat', { requiresFunctionCall: true }); }
  catch (error) { if (error instanceof LLMConfigurationError) chatRouteError = error.message; }

  const routedProviders: LLMProvider[] = [], seenIds = new Set<number>();
  const addCandidate = (p: LLMProvider | undefined) => { if (p && p.enabled && !seenIds.has(p.id)) { seenIds.add(p.id); routedProviders.push(p); } };
  addCandidate(chatRoute?.provider);
  for (const scene of [...LLM_SCENES.filter((s) => s !== 'chat'), undefined] as const) {
    try { addCandidate(selectSceneModel(providers, bindings, scene, { requiresFunctionCall: false }).provider); } catch { /* no route */ }
  }
  const candidates = [...routedProviders, ...enabled.filter((p) => !seenIds.has(p.id))];

  const probeResults = await Promise.all(candidates.map(async (provider): Promise<LlmCandidateResult> => {
    let rawKey: string | null = null;
    if (provider.deployment_type !== 'local') {
      try { rawKey = await llmDatabaseService.getProviderApiKey(provider.name, provider); }
      catch { return { provider, state: 'invalid_config', error: '无法读取或校验提供商凭据' }; }
    }
    const trimmed = rawKey?.trim() ?? '';
    let baseURL: string;
    try { baseURL = resolveProviderConnection(provider, trimmed && trimmed !== 'your-api-key' ? trimmed : null).baseURL; }
    catch (error) {
      return error instanceof Error && error.message === 'LLM_CREDENTIAL_NOT_CONFIGURED'
        ? { provider, state: 'missing_credential', error: '未配置有效的 API Key' }
        : { provider, state: 'invalid_config', error: sanitizeLlmProbeError(error) };
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const resp = await fetch(baseURL, { method: 'GET', redirect: 'error', signal: controller.signal });
      return { provider, state: 'reachable', httpStatus: resp.status };
    } catch (error) { return { provider, state: 'unreachable', error: sanitizeLlmProbeError(error) }; }
    finally { clearTimeout(timeout); }
  }));

  const byId = new Map(probeResults.map((i) => [i.provider.id, i])), responseTimeMs = Date.now() - startTime;
  if (chatRoute) {
    const primary = byId.get(chatRoute.provider.id), name = `LLM 服务 (${chatRoute.provider.name})`;
    if (primary?.state === 'reachable') return { name, status: 'running', responseTimeMs };
    if (primary?.state === 'missing_credential') return { name, status: 'stopped', error: `当前路由提供商 ${chatRoute.provider.name} 未配置有效 API Key` };
    return { name, status: 'error', error: primary?.error || '当前路由提供商端点不可达' };
  }
  if (bindings.some((b) => b.scene === 'chat') && chatRouteError) return { name: 'LLM 服务', status: 'error', error: chatRouteError };
  const reachable = routedProviders.map((p) => byId.get(p.id)).find((i): i is LlmCandidateResult => i?.state === 'reachable');
  if (reachable) return { name: `LLM 服务 (${reachable.provider.name})`, status: 'running', responseTimeMs };
  if (probeResults.every((i) => i.state === 'missing_credential')) return { name: 'LLM 服务', status: 'stopped', error: '已启用的 LLM 提供商未配置有效 API Key' };
  if (!routedProviders.length) return { name: 'LLM 服务', status: 'error', error: chatRouteError || '已启用 LLM 提供商但未设置默认提供商或场景路由' };
  const issue = routedProviders.map((p) => byId.get(p.id)).find((i) => i && i.state !== 'reachable');
  return {
    name: issue ? `LLM 服务 (${issue.provider.name})` : 'LLM 服务',
    status: issue?.state === 'missing_credential' ? 'stopped' : 'error',
    error: issue?.error || '所有已路由 LLM 提供商端点均不可达',
  };
}

function toolOutcome(overall: SlideStatus['overall'], frontend: FrontendCheck): 'success' | 'warning' {
  return overall === 'healthy' && (frontend.status.status === 'running' || (process.env.NODE_ENV === 'production' && !frontend.probed)) ? 'success' : 'warning';
}

function calculateOverallStatus(services: ServiceStatus[]): SlideStatus['overall'] {
  if (process.env.NODE_ENV === 'production') services = services.filter((s) => s.name !== '前端服务');
  if (!services.length) return 'unknown';
  if (services.every((s) => s.status === 'running' || s.status === 'on_demand')) return 'healthy';
  if (services.some((s) => s.status === 'stopped' || s.status === 'error')) {
    return services.some((s) => s.critical === true && (s.status === 'stopped' || s.status === 'error')) ? 'unhealthy' : 'degraded';
  }
  return services.filter((s) => s.status === 'unknown').length > services.length / 2 ? 'unknown' : 'degraded';
}

function buildStatusReport(status: SlideStatus, includeDetails: boolean): string {
  const lines = ['📊 Slide 平台状态报告', '', `整体状态：${translateStatus(status.overall)}`, `检查时间：${new Date(status.timestamp).toLocaleString('zh-CN')}`];
  if (status.version) lines.push(`版本：${status.version}`);
  lines.push('', '服务组件状态:', '');
  for (const service of status.services) {
    const icon = service.status === 'running' || service.status === 'on_demand' ? '✅' : service.status === 'error' ? '❌' : '⚠️';
    lines.push(`${icon} ${service.name}: ${translateServiceStatus(service.status)}`);
    if (includeDetails || service.error) {
      if (service.port) lines.push(`   端口：${service.port}`);
      if (service.responseTimeMs) lines.push(`   响应时间：${service.responseTimeMs}ms`);
      if (service.error) lines.push(`   错误：${service.error}`);
    }
    lines.push('');
  }
  if (!includeDetails) lines.push('💡 提示：使用 include_details=true 获取详细信息');
  return lines.join('\n');
}

toolCatalog.register(checkStatusTool);
