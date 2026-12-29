import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { securityEventService } from './security-event-service.js';

export const API_BODY_LIMIT = 1_048_576;

export function resolveCorsOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = env.CORS_ORIGINS?.split(',').map((v) => v.trim()).filter(Boolean) ?? [];
  if (configured.length > 0) return configured;
  if (env.NODE_ENV === 'production') throw new Error('CORS_ORIGINS_REQUIRED');
  return ['http://localhost:5173', 'http://127.0.0.1:5173'];
}

export function loginRateLimitKey(request: FastifyRequest): string {
  const body = request.body as { username?: unknown } | undefined;
  const username = typeof body?.username === 'string' ? body.username.trim().toLowerCase().slice(0, 128) : 'unknown';
  return `account:${username || 'unknown'}`;
}

export const loginRateLimitConfig = {
  hook: 'preValidation',
  max: 5,
  timeWindow: '1 minute',
  keyGenerator: loginRateLimitKey,
  onExceeded(request: FastifyRequest) {
    void securityEventService.record({ eventType: 'login_rate_limited', reasonCode: 'LOGIN_RATE_LIMIT_EXCEEDED', resourceType: 'auth-login', requestId: request.id }).catch(() => undefined);
  },
} as const;

export function createLoginIpRateLimit(fastify: FastifyInstance) {
  const check = fastify.createRateLimit({ max: 30, timeWindow: '1 minute', keyGenerator: (r) => `ip:${r.ip}` });
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const result = await check(request);
    if (result.isAllowed === false && result.isExceeded) {
      loginRateLimitConfig.onExceeded(request);
      return reply.header('retry-after', result.ttlInSeconds).code(429).send({ statusCode: 429, error: 'Too Many Requests', message: 'Too many login attempts' });
    }
  };
}

export const sensitiveOperationRateLimitConfig = { max: 30, timeWindow: '1 minute' } as const;
export const expensiveOperationRateLimitConfig = { max: 10, timeWindow: '1 minute' } as const;

const PUBLIC_5XX_REASON_CODES = new Set([
  'CREDENTIAL_REFERENCE_CREATE_FAILED', 'AGENT_APPROVAL_SUBMIT_FAILED', 'AGENT_APPROVAL_REVIEW_FAILED',
  'AGENT_APPROVAL_BATCH_REVIEW_FAILED', 'AGENT_APPROVAL_BATCH_REVIEW_OUTCOME_UNKNOWN', 'AGENT_APPROVAL_LIST_UNAVAILABLE',
  'APPROVAL_LIST_UNAVAILABLE', 'RETRY_OUTCOME_UNCONFIRMED', 'AGENT_EXTENSION_STORE_UNAVAILABLE',
  'AGENT_EXTENSION_LIST_FAILED', 'SANDBOX_NOT_READY', 'SANDBOX_NETWORK_NOT_READY', 'SANDBOX_CONFIG_UPDATE_FAILED',
]);

const PUBLIC_5XX_ERROR_CODES = new Set([
  'PLATFORM_UNAVAILABLE', 'WORKFLOW_RUNTIME_UNAVAILABLE', 'INVESTIGATION_QUEUE_UNAVAILABLE',
  'REPORT_CONFIG_LIST_UNAVAILABLE', 'REPORT_LIST_UNAVAILABLE', 'REPORT_DETAIL_UNAVAILABLE',
  'SCHEMA_READ_FAILED', 'SSH_TARGET_DENIED', 'SSH_HOST_KEY_MISMATCH', 'SSH_HOST_KEY_FINGERPRINT_REQUIRED',
  'SSH_CONNECT_FAILED', 'SSH_CREDENTIAL_READ_FAILED', 'SSH_TRUST_AUDIT_UNAVAILABLE',
  'DIAGNOSTIC_COLLECTION_FAILED', 'SERVER_CREDENTIALS_UNAVAILABLE', 'SERVER_CREDENTIALS_INVALID',
  'CONFIG_BACKUP_VENDOR_UNSUPPORTED', 'SSH_COMMAND_FAILED', 'SSH_COMMAND_TIMEOUT', 'CONFIG_OUTPUT_LIMIT', 'CONFIG_EMPTY',
  'CONFIG_BACKUP_STORE_UNAVAILABLE', 'CONFIG_BACKUP_FAILED', 'SNMP_TIMEOUT', 'SNMP_AUTH_FAILED', 'SNMP_RESPONSE_INVALID',
  'SNMP_TARGET_DENIED', 'SNMP_TARGET_ADDRESS_DENIED', 'SNMP_TARGET_DNS_FAILED', 'SNMP_TARGET_INVALID_HOST',
  'SNMP_TARGET_INVALID_PORT', 'SNMP_TARGET_POLICY_NOT_CONFIGURED', 'SNMP_UNSUPPORTED_SECURITY', 'COLLECTION_DISABLED',
  'RESOURCE_STORE_UNAVAILABLE', 'INSTANCE_ENUMERATION_UNAVAILABLE', 'METRIC_QUERY_UNAVAILABLE',
  'LLM_CONFIGURATION_UNAVAILABLE', 'LLM_TEST_CONFIGURATION_UNAVAILABLE', 'MODEL_DISCOVERY_CONFIGURATION_UNAVAILABLE',
  'CAPABILITY_EVIDENCE_EXPIRED', 'CAPABILITY_EVIDENCE_INVALID', 'CAPABILITY_EVIDENCE_UNAVAILABLE',
  'CAPABILITY_EVIDENCE_COMMIT_UNKNOWN', 'HERTZBEAT_ENCRYPTION_UNAVAILABLE', 'HERTZBEAT_CONFIG_UNAVAILABLE',
  'HERTZBEAT_INVENTORY_UNAVAILABLE', 'HERTZBEAT_AUTH_FAILED', 'HERTZBEAT_UPSTREAM_UNAVAILABLE',
  'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE', 'HERTZBEAT_EVENT_UNAVAILABLE', 'HERTZBEAT_INCIDENT_STORE_UNAVAILABLE',
  'HERTZBEAT_INCIDENT_UNAVAILABLE', 'RECEIPT_UNAVAILABLE', 'ADOPT_FAILED',
  'DELIVERY_QUERY_UNAVAILABLE', 'DELIVERY_REPLAY_UNAVAILABLE', 'DELIVERY_RECOVERY_UNAVAILABLE',
  'OPERATIONS_DEPENDENCY_UNAVAILABLE', 'LOG_AVAILABILITY_UNAVAILABLE',
  'RUNTIME_SETTINGS_UNAVAILABLE', 'INSTANCE_REMOVAL_FAILED', 'INSTANCE_CLEANUP_UNAVAILABLE',
  'INSTANCE_REMOVAL_INTENT_FAILED', 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE', 'SOURCE_UNAVAILABLE',
]);

const PUBLIC_5XX_STATIC_MESSAGE_PATTERNS: readonly RegExp[] = [
  /^MODEL_DISCOVERY_CONNECTION_FAILED：模型列表请求失败或超时，请检查 Base URL 和网络$/,
  /^MODEL_DISCOVERY_HTTP_[45]\d{2}：加载模型失败，请检查认证、权限或供应商服务$/,
  /^MODEL_DISCOVERY_INVALID_RESPONSE：供应商未返回(?:有效 JSON 模型列表|模型数组)$/,
];

const PUBLIC_5XX_CODED_MESSAGES: Readonly<Record<string, ReadonlySet<string>>> = {
  SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE: new Set(['SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE', '无法获取结构目录，实例未连接']),
};

export async function registerHttpSecurity(fastify: FastifyInstance, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  await fastify.register(cors, { origin: resolveCorsOrigins(env) });
  await fastify.register(helmet, {
    contentSecurityPolicy: {
      directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:'], connectSrc: ["'self'", 'ws:', 'wss:'], objectSrc: ["'none'"], frameAncestors: ["'none'"] },
    },
  });
  await fastify.register(rateLimit, { global: false });

  fastify.addHook('preSerialization', async (request, reply, payload) => {
    if (reply.statusCode >= 500 && payload && typeof payload === 'object') {
      if (request.routeOptions.url === '/api/health/ready' && reply.statusCode === 503) return { ready: false };
      const { reasonCode, code, error } = payload as { reasonCode?: unknown; code?: unknown; error?: unknown };
      if (typeof reasonCode === 'string' && PUBLIC_5XX_REASON_CODES.has(reasonCode)) return { reasonCode };
      if (typeof code === 'string' && Object.hasOwn(PUBLIC_5XX_CODED_MESSAGES, code)) {
        return { error: typeof error === 'string' && PUBLIC_5XX_CODED_MESSAGES[code].has(error) ? error : code, code };
      }
      if (typeof error === 'string' && (PUBLIC_5XX_ERROR_CODES.has(error) || /^SOURCE_[A-Z0-9_]+$/.test(error)
        || PUBLIC_5XX_STATIC_MESSAGE_PATTERNS.some((pattern) => pattern.test(error)))) return { error };
      return { error: 'INTERNAL_ERROR' };
    }
    return payload;
  });
}
