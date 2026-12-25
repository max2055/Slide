import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { Value } from '@sinclair/typebox/value';
import { consistencyChecker } from '../consistency-checker.js';
import { readHertzBeatSyncObservation, type HertzBeatEventOptions } from '../monitoring/hertzbeat/events-sync.js';
import type { PlatformProbeName } from '../monitoring/hertzbeat/platform-alerts.js';
import { expensiveOperationRateLimitConfig } from '../security/http-security.js';
import type { QueueObservation } from '../workflows/worker-runtime.js';
import { PlatformProbeSchema, PlatformSelfCheckSchema, PlatformStatusSchema, type PlatformStatus } from './platform-status-contract.js';

type RuntimeStates = { agent: PlatformStatus['agent']['state']; websocket: PlatformStatus['websocket']['state'] };
type EventSource = Pick<HertzBeatEventOptions, 'reader' | 'pool' | 'sourceId'>;

function readRuntime(observeRuntime?: () => RuntimeStates): Pick<PlatformStatus, 'agent' | 'websocket'> {
  try {
    if (observeRuntime) {
      const { agent, websocket } = observeRuntime(), checkedAt = Date.now();
      return { agent: { state: agent, checkedAt }, websocket: { state: websocket, checkedAt } };
    }
  } catch { /* unavailable */ }
  return { agent: { state: 'unknown', checkedAt: null }, websocket: { state: 'unknown', checkedAt: null } };
}

async function readProbe(source: EventSource | undefined, probe: PlatformProbeName): Promise<PlatformStatus['liveness']> {
  const empty = { checkedAt: null, lastSuccessAt: null };
  if (!source) return { state: 'unconfigured', ...empty };
  try {
    const value = await source.reader.read('platformProbe', { probe });
    if (Value.Check(PlatformProbeSchema, value)) return value;
  } catch { /* unavailable */ }
  return { state: 'unknown', ...empty };
}

async function readQueue(observeQueue: () => Promise<QueueObservation>): Promise<PlatformStatus['queue']> {
  const unknown = { state: 'unknown' as const, checkedAt: null, ready: null, deadLetter: null, expiredLeases: null, oldestReadyWaitMs: null };
  try {
    const snapshot = await observeQueue(), checkedAt = Date.parse(snapshot.generatedAt);
    if (!Number.isSafeInteger(checkedAt) || checkedAt <= 0) return unknown;
    if (snapshot.quality !== 'good') return { ...unknown, checkedAt };
    let ready = 0, deadLetter = 0, expiredLeases = 0, oldestReadyWaitMs: number | null = null;
    const valid = (v: number) => Number.isSafeInteger(v) && v >= 0;
    for (const t of snapshot.types) {
      if (![t.ready, t.deadLetter, t.expiredLeases].every(valid)) return { ...unknown, checkedAt };
      ready += t.ready; deadLetter += t.deadLetter; expiredLeases += t.expiredLeases;
      if (t.oldestReadyWaitMs !== null) {
        if (!Number.isFinite(t.oldestReadyWaitMs) || t.oldestReadyWaitMs < 0) return { ...unknown, checkedAt };
        oldestReadyWaitMs = Math.max(oldestReadyWaitMs ?? 0, Math.ceil(t.oldestReadyWaitMs));
      }
    }
    if (![ready, deadLetter, expiredLeases].every(valid)) return { ...unknown, checkedAt };
    return { state: deadLetter || expiredLeases ? 'attention' : ready ? 'waiting' : 'idle', checkedAt, ready, deadLetter, expiredLeases, oldestReadyWaitMs };
  } catch { return unknown; }
}

async function readSync(source?: EventSource): Promise<PlatformStatus['sync']> {
  const empty = { checkedAt: null, lastSuccessAt: null, lagMs: null };
  if (!source) return { state: 'unconfigured', ...empty };
  try {
    const pool = source.pool();
    if (!pool) return { state: 'unknown', ...empty };
    const { upstreamStatus, lastSuccessAt, lastCheckedAt, observedAt } = await readHertzBeatSyncObservation(pool, source.sourceId);
    if (!lastCheckedAt || lastCheckedAt > observedAt) return { state: 'unknown', ...empty };
    return { state: upstreamStatus, checkedAt: lastCheckedAt, lastSuccessAt, lagMs: lastSuccessAt === null ? null : observedAt - lastSuccessAt };
  } catch { return { state: 'unknown', ...empty }; }
}

export function registerPlatformStatusRoutes(
  app: FastifyInstance, verifyToken: preHandlerHookHandler, observeQueue: () => Promise<QueueObservation>,
  source?: EventSource | (() => Promise<EventSource | undefined>), observeRuntime?: () => RuntimeStates,
) {
  const configView: preHandlerHookHandler = async (request, reply) => {
    const user = (request as FastifyRequest & { user?: { permissions?: string[] } }).user;
    if (!user) return reply.code(401).send({ error: 'ACTOR_REQUIRED' });
    if (!user.permissions?.some(p => ['*', 'config:*', 'config:view'].includes(p))) return reply.code(403).send({ error: 'PLATFORM_OBSERVATION_FORBIDDEN' });
  };
  app.get('/api/platform/status', { preHandler: [verifyToken, configView], schema: { response: { 200: PlatformStatusSchema } } }, async (_req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const resolved = typeof source === 'function' ? await source().catch(() => undefined) : source;
    const [liveness, readiness, queue, sync] = await Promise.all([readProbe(resolved, 'liveness'), readProbe(resolved, 'readiness'), readQueue(observeQueue), readSync(resolved)]);
    return { liveness, readiness, queue, sync, ...readRuntime(observeRuntime) };
  });
  app.get('/api/platform/self-check', { preHandler: [verifyToken, configView], config: { rateLimit: expensiveOperationRateLimitConfig }, schema: { response: { 200: PlatformSelfCheckSchema } } }, async (_req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return consistencyChecker.runPlatformChecks();
  });
}
