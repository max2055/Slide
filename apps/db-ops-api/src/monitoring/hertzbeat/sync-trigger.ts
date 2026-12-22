import { timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'mysql2/promise';

export const hertzBeatSyncTriggerPath = '/api/monitoring/hertzbeat/events/sync-trigger';
export const HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV = 'SLIDE_HERTZBEAT_SYNC_WEBHOOK_TOKEN';
export const HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV = 'SLIDE_HERTZBEAT_SYNC_WEBHOOK_TOKEN_FILE';
export const HERTZBEAT_SYNC_TRIGGER_BODY_LIMIT = 4_096;
export const DEFAULT_HERTZBEAT_SYNC_TRIGGER_COOLDOWN_MS = 3_000;
export const DEFAULT_HERTZBEAT_SYNC_TRIGGER_RATE_LIMIT = {
  max: 30,
  timeWindow: '1 minute',
} as const;

const HEX_TOKEN_PATTERN = /^[a-f0-9]{64}$/u;
const BEARER_HEX_HEADER_PATTERN = /^Bearer ([a-f0-9]{64})$/u;
const MAX_TOKEN_FILE_BYTES = 4_096;

export type HertzBeatSyncTriggerConfigErrorCode =
  | 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_INVALID'
  | 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_UNREADABLE'
  | 'HERTZBEAT_SYNC_TRIGGER_TOKEN_INVALID';

export type HertzBeatSyncTriggerConfig =
  | { state: 'disabled' }
  | { state: 'misconfigured'; reasonCode: HertzBeatSyncTriggerConfigErrorCode }
  | { state: 'enabled'; source: 'file' | 'env'; tokenBuffer: Buffer; envFallbackIgnored: boolean };

export type HertzBeatIntegrationConfigState = 'enabled' | 'disabled' | 'unusable' | 'absent' | 'error';

export type HertzBeatSyncTriggerResult =
  | { accepted: true; status: 'triggered' | 'coalesced' }
  | { accepted: false; reason: 'unavailable' };

export const HertzBeatSyncTriggerResponseSchema = Type.Object(
  {
    status: Type.Union([Type.Literal('triggered'), Type.Literal('coalesced')]),
  },
  { additionalProperties: false },
);

const HertzBeatSyncTriggerErrorSchema = Type.Object(
  {
    error: Type.String(),
  },
  { additionalProperties: false },
);

/**
 * Loads the static 32-byte lowercase hex webhook token from environment config.
 * Precedence: SLIDE_HERTZBEAT_SYNC_WEBHOOK_TOKEN_FILE strictly overrides
 * SLIDE_HERTZBEAT_SYNC_WEBHOOK_TOKEN and never falls back to the env var when
 * the configured file is invalid or unreadable (fail-closed).
 */
export function readHertzBeatSyncTriggerConfig(
  env: NodeJS.ProcessEnv = process.env,
): HertzBeatSyncTriggerConfig {
  const tokenFileRaw = env[HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV];
  const tokenEnvRaw = env[HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV];
  const hasTokenFile = tokenFileRaw !== undefined && tokenFileRaw !== '';
  const hasTokenEnv = tokenEnvRaw !== undefined && tokenEnvRaw !== '';

  if (!hasTokenFile && !hasTokenEnv) {
    return { state: 'disabled' };
  }

  if (hasTokenFile) {
    if (
      tokenFileRaw !== tokenFileRaw.trim()
      || tokenFileRaw.includes('\0')
      || !isAbsolute(tokenFileRaw)
    ) {
      return { state: 'misconfigured', reasonCode: 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_INVALID' };
    }
    let rawContent: string;
    try {
      const stats = statSync(tokenFileRaw);
      if (!stats.isFile() || stats.size > MAX_TOKEN_FILE_BYTES) {
        return { state: 'misconfigured', reasonCode: 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_UNREADABLE' };
      }
      rawContent = readFileSync(tokenFileRaw, 'utf8');
    } catch {
      return { state: 'misconfigured', reasonCode: 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_UNREADABLE' };
    }
    const trimmed = rawContent.trim();
    if (!HEX_TOKEN_PATTERN.test(trimmed)) {
      return { state: 'misconfigured', reasonCode: 'HERTZBEAT_SYNC_TRIGGER_TOKEN_INVALID' };
    }
    return {
      state: 'enabled',
      source: 'file',
      tokenBuffer: Buffer.from(trimmed, 'ascii'),
      envFallbackIgnored: hasTokenEnv,
    };
  }

  const trimmed = tokenEnvRaw!.trim();
  if (!HEX_TOKEN_PATTERN.test(trimmed)) {
    return { state: 'misconfigured', reasonCode: 'HERTZBEAT_SYNC_TRIGGER_TOKEN_INVALID' };
  }
  return {
    state: 'enabled',
    source: 'env',
    tokenBuffer: Buffer.from(trimmed, 'ascii'),
    envFallbackIgnored: false,
  };
}

/**
 * Verifies exact `Authorization: Bearer <64-lowercase-hex>` format before
 * comparing fixed 64-byte buffers with crypto.timingSafeEqual.
 */
export function verifyHertzBeatSyncTriggerAuthHeader(
  authorization: string | string[] | undefined,
  expectedTokenBuffer: Buffer,
): boolean {
  if (typeof authorization !== 'string') return false;
  const match = BEARER_HEX_HEADER_PATTERN.exec(authorization);
  if (!match) return false;
  const presented = Buffer.from(match[1], 'ascii');
  if (presented.length !== expectedTokenBuffer.length) return false;
  return timingSafeEqual(presented, expectedTokenBuffer);
}

export interface HertzBeatSyncTriggerSchedulerOptions {
  cooldownMs?: number;
  now?: () => number;
}

export interface HertzBeatSyncTriggerSchedulerSnapshot {
  attached: boolean;
  running: boolean;
  pendingRerun: boolean;
  cooldownScheduled: boolean;
}

export interface HertzBeatSyncTriggerScheduler {
  attach(runner: () => Promise<unknown>, signal?: AbortSignal): void;
  isAttached(): boolean;
  poll(queueIfRunning?: boolean): boolean;
  trigger(): HertzBeatSyncTriggerResult;
  stop(): Promise<void>;
  snapshot(): HertzBeatSyncTriggerSchedulerSnapshot;
}

/**
 * Coordinates single-flight execution across periodic 30s Pull ticks,
 * config-change repolls, and debounced Webhook wake-up triggers.
 * Guarantees at most one active sync, coalesces in-flight or cooldown bursts
 * into at most one follow-up rerun, and clears all timers on abort/stop.
 */
export function createHertzBeatSyncTriggerScheduler(
  options: HertzBeatSyncTriggerSchedulerOptions = {},
): HertzBeatSyncTriggerScheduler {
  const cooldownMs = Math.max(0, Math.floor(options.cooldownMs ?? DEFAULT_HERTZBEAT_SYNC_TRIGGER_COOLDOWN_MS));
  const now = options.now ?? Date.now;

  let runner: (() => Promise<unknown>) | null = null;
  let signal: AbortSignal | undefined;
  let abortListener: (() => void) | undefined;
  let activeRun: Promise<void> | undefined;
  let generation = 0;
  let lastCompletedAt: number | null = null;
  let pendingRerun = false;
  let pendingBypassCooldown = false;
  let cooldownTimer: ReturnType<typeof setTimeout> | undefined;

  const clearCooldownTimer = () => {
    if (cooldownTimer !== undefined) {
      clearTimeout(cooldownTimer);
      cooldownTimer = undefined;
    }
  };

  const detachAbortListener = () => {
    if (signal && abortListener) {
      signal.removeEventListener('abort', abortListener);
    }
    abortListener = undefined;
  };

  const isAttached = (): boolean => runner !== null && !(signal?.aborted ?? false);

  const schedulePendingRerun = () => {
    if (!isAttached() || activeRun || !pendingRerun) return;
    const elapsed = lastCompletedAt === null ? cooldownMs : Math.max(0, now() - lastCompletedAt);
    const delayMs = pendingBypassCooldown || lastCompletedAt === null
      ? 0
      : Math.max(0, cooldownMs - elapsed);
    if (delayMs === 0) {
      launch();
      return;
    }
    if (cooldownTimer !== undefined) return;
    cooldownTimer = setTimeout(() => {
      cooldownTimer = undefined;
      if (!isAttached() || activeRun || !pendingRerun) return;
      launch();
    }, delayMs);
    cooldownTimer.unref?.();
  };

  const launch = () => {
    if (!isAttached()) {
      pendingRerun = false;
      pendingBypassCooldown = false;
      clearCooldownTimer();
      return;
    }
    if (activeRun) return;
    clearCooldownTimer();
    pendingRerun = false;
    pendingBypassCooldown = false;
    const currentRunner = runner!;
    const runGeneration = generation;
    let runPromise: Promise<unknown>;
    try {
      runPromise = Promise.resolve(currentRunner());
    } catch (error) {
      runPromise = Promise.reject(error);
    }
    const wrapped: Promise<void> = runPromise
      .then(() => undefined, () => undefined)
      .finally(() => {
        if (activeRun === wrapped) {
          activeRun = undefined;
        }
        if (runGeneration !== generation || !isAttached()) {
          pendingRerun = false;
          pendingBypassCooldown = false;
          clearCooldownTimer();
          return;
        }
        lastCompletedAt = now();
        if (pendingRerun) {
          schedulePendingRerun();
        }
      });
    activeRun = wrapped;
  };

  return {
    attach(nextRunner: () => Promise<unknown>, nextSignal?: AbortSignal): void {
      generation += 1;
      detachAbortListener();
      clearCooldownTimer();
      lastCompletedAt = null;
      pendingRerun = false;
      pendingBypassCooldown = false;
      if (nextSignal?.aborted) {
        runner = null;
        signal = undefined;
        return;
      }
      runner = nextRunner;
      signal = nextSignal;
      if (nextSignal) {
        abortListener = () => {
          generation += 1;
          runner = null;
          pendingRerun = false;
          pendingBypassCooldown = false;
          clearCooldownTimer();
        };
        nextSignal.addEventListener('abort', abortListener, { once: true });
      }
    },

    isAttached,

    poll(queueIfRunning = false): boolean {
      if (!isAttached()) return false;
      if (activeRun) {
        if (queueIfRunning) {
          pendingRerun = true;
          pendingBypassCooldown = true;
        }
        return false;
      }
      launch();
      return true;
    },

    trigger(): HertzBeatSyncTriggerResult {
      if (!isAttached()) {
        return { accepted: false, reason: 'unavailable' };
      }
      if (activeRun) {
        pendingRerun = true;
        return { accepted: true, status: 'coalesced' };
      }
      if (lastCompletedAt !== null) {
        const elapsed = Math.max(0, now() - lastCompletedAt);
        if (elapsed < cooldownMs) {
          pendingRerun = true;
          schedulePendingRerun();
          return { accepted: true, status: 'coalesced' };
        }
      }
      launch();
      return { accepted: true, status: 'triggered' };
    },

    stop(): Promise<void> {
      generation += 1;
      detachAbortListener();
      runner = null;
      signal = undefined;
      pendingRerun = false;
      pendingBypassCooldown = false;
      clearCooldownTimer();
      return activeRun ?? Promise.resolve();
    },

    snapshot(): HertzBeatSyncTriggerSchedulerSnapshot {
      return {
        attached: isAttached(),
        running: activeRun !== undefined,
        pendingRerun,
        cooldownScheduled: cooldownTimer !== undefined,
      };
    },
  };
}

export interface HertzBeatSyncTriggerRouteOptions {
  scheduler: HertzBeatSyncTriggerScheduler;
  pool: () => Pool | null;
  inspectConfigState: () => Promise<HertzBeatIntegrationConfigState>;
  env?: NodeJS.ProcessEnv;
  rateLimit?: {
    max: number;
    timeWindow: string | number;
  };
  bodyLimit?: number;
  warn?: (code: string) => void;
}

export async function registerHertzBeatSyncTriggerRoute(
  app: FastifyInstance,
  options: HertzBeatSyncTriggerRouteOptions,
): Promise<HertzBeatSyncTriggerConfig> {
  const config = readHertzBeatSyncTriggerConfig(options.env);
  const warn = options.warn ?? ((code: string) => { console.warn('[HertzBeat]', code); });
  if (config.state === 'misconfigured') {
    warn(config.reasonCode);
  } else if (config.state === 'enabled' && config.envFallbackIgnored) {
    warn('HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_PRECEDENCE');
  }

  const bodyLimit = options.bodyLimit ?? HERTZBEAT_SYNC_TRIGGER_BODY_LIMIT;
  const rateLimitConfig = options.rateLimit ?? DEFAULT_HERTZBEAT_SYNC_TRIGGER_RATE_LIMIT;

  await app.register(async (scoped) => {
    // Isolate content-type parsing to this wake-up-only route: enforce bodyLimit strictly
    // and discard payload bytes completely without ever parsing JSON or inspecting body fields.
    scoped.removeAllContentTypeParsers();
    scoped.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit }, (_request, _body, done) => {
      done(null, undefined);
    });

    const rateLimitHook = typeof scoped.createRateLimit === 'function'
      ? (() => {
        const check = scoped.createRateLimit({
          max: rateLimitConfig.max,
          timeWindow: rateLimitConfig.timeWindow,
          keyGenerator: request => `hb-sync-trigger:${request.ip}`,
        });
        return async (request: FastifyRequest, reply: FastifyReply) => {
          const result = await check(request);
          if (result.isAllowed === false && result.isExceeded) {
            return reply.header('retry-after', result.ttlInSeconds).code(429).send({
              statusCode: 429,
              error: 'Too Many Requests',
              message: 'HertzBeat sync trigger rate limit exceeded',
            });
          }
        };
      })()
      : undefined;

    scoped.post(hertzBeatSyncTriggerPath, {
      bodyLimit,
      schema: {
        response: {
          202: HertzBeatSyncTriggerResponseSchema,
          400: HertzBeatSyncTriggerErrorSchema,
          401: HertzBeatSyncTriggerErrorSchema,
          404: HertzBeatSyncTriggerErrorSchema,
          409: HertzBeatSyncTriggerErrorSchema,
          503: HertzBeatSyncTriggerErrorSchema,
        },
      },
      // Order: Cache-Control -> dedicated rate limit -> fail-closed config & constant-time auth -> bodyLimit & discard parser.
      onRequest: [
        async (_request, reply) => {
          reply.header('Cache-Control', 'private, no-store');
        },
        ...(rateLimitHook ? [rateLimitHook] : []),
        async (request, reply) => {
          if (config.state === 'disabled') {
            return reply.code(404).send({ error: 'HERTZBEAT_SYNC_TRIGGER_DISABLED' });
          }
          if (config.state === 'misconfigured') {
            return reply.code(503).send({ error: 'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE' });
          }
          if (!verifyHertzBeatSyncTriggerAuthHeader(request.headers.authorization, config.tokenBuffer)) {
            return reply.code(401).send({ error: 'HERTZBEAT_SYNC_TRIGGER_AUTH_REQUIRED' });
          }
        },
      ],
    }, async (request, reply) => {
      if (Object.keys(request.query as object).length > 0) {
        return reply.code(400).send({ error: 'HERTZBEAT_SYNC_TRIGGER_INVALID' });
      }
      if (!options.scheduler.isAttached() || !options.pool()) {
        return reply.code(503).send({ error: 'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE' });
      }
      let integrationState: HertzBeatIntegrationConfigState;
      try {
        integrationState = await options.inspectConfigState();
      } catch {
        return reply.code(503).send({ error: 'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE' });
      }
      if (integrationState === 'disabled' || integrationState === 'absent') {
        return reply.code(409).send({ error: 'HERTZBEAT_NOT_ENABLED' });
      }
      if (integrationState !== 'enabled') {
        return reply.code(503).send({ error: 'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE' });
      }
      const triggered = options.scheduler.trigger();
      if (!triggered.accepted) {
        return reply.code(503).send({ error: 'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE' });
      }
      return reply.code(202).send({ status: triggered.status });
    });
  });

  return config;
}
