import { createHash } from 'node:crypto';
import type { ActorContext } from '../auth/actor-context.js';
import { freezeInvestigationCaller } from './authorization.js';
import { validateOperationalEvent, type OperationalEvent } from './contracts.js';
import { resolveInvestigationProfile } from './profiles.js';
import type { InvestigationResource } from './store.js';

export class EventIngestError extends Error {
  constructor(readonly code: 'EVENT_INPUT_INVALID' | 'EVENT_DELIVERY_CONFLICT' | 'TRIGGER_POLICY_CONFLICT' | 'EVENT_STORE_UNAVAILABLE') { super(code); }
}
export type EventInput = Omit<OperationalEvent, 'id' | 'source' | 'receivedAt'> & { stableErrorCode: string; callsite: string; httpStatus?: number };
export interface TriggerBinding {
  source: string; verified: boolean; allowedOrigins: readonly OperationalEvent['origin'][];
  policy: {
    id: string; version: number; domain: string; actor: ActorContext;
    profileId: 'ops' | 'system'; profileVersion: number; kinds: readonly string[];
    resources: readonly InvestigationResource[]; component?: string;
    threshold: number; windowMs: number; cooldownMs: number; criticalSingle: boolean; reserveTokens: number;
  };
}
export type TriggerSuppression = 'ORIGIN_LOOP' | 'UNVERIFIED_SOURCE' | 'KIND_UNSUPPORTED' | 'STATUS_EXCLUDED'
  | 'SCOPE_UNSUPPORTED' | 'BELOW_THRESHOLD' | 'COOLDOWN' | 'OPEN_INVESTIGATION' | 'AUTHORITY_DENIED';

export function stableHash(value: unknown): string {
  const canonical = (v: any): any => Array.isArray(v) ? v.map(canonical)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}
const text = (v: unknown, max = 128): v is string => typeof v === 'string' && !!v.trim() && Buffer.byteLength(v) <= max;
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const actorHashFields = (a: ActorContext) => ({ id: a.userId, sessionVersion: a.sessionVersion, permissions: a.permissions, instanceScopes: a.instanceScopes, boundary: a.resourceBoundary });

export function freezeTriggerBinding(value: TriggerBinding): TriggerBinding {
  const p = value?.policy as (TriggerBinding['policy'] & { reserveCostMicros?: unknown; prices?: unknown }) | undefined;
  if (!value || !text(value.source) || typeof value.verified !== 'boolean' || !Array.isArray(value.allowedOrigins)
    || !value.allowedOrigins.length || value.allowedOrigins.some(o => !['collector', 'workflow', 'user_operation', 'investigation_engine'].includes(o))
    || !p || p.reserveCostMicros !== undefined || p.prices !== undefined
    || !text(p.id) || !text(p.domain) || !positive(p.version) || !positive(p.threshold) || p.threshold > 10_000
    || !positive(p.windowMs) || !positive(p.cooldownMs) || p.windowMs > 3_600_000 || p.cooldownMs > 86_400_000
    || typeof p.criticalSingle !== 'boolean' || !positive(p.reserveTokens)
    || !Array.isArray(p.kinds) || !p.kinds.length || p.kinds.some(k => !text(k))
    || !Array.isArray(p.resources) || p.resources.length > 20
    || p.resources.some(r => !r || !['instance', 'server', 'network_device'].includes(r.type) || !positive(r.id) || r.id > 4_294_967_295 || !['primary', 'related'].includes(r.role))
    || new Set(p.resources.map(r => `${r.type}:${r.id}`)).size !== p.resources.length
    || p.actor?.principalKind !== 'service' || !p.actor.resourceBoundary || !positive(p.actor.userId) || !positive(p.actor.sessionVersion))
    throw new EventIngestError('EVENT_INPUT_INVALID');
  const profile = resolveInvestigationProfile(p.profileId, p.profileVersion);
  if (p.reserveTokens > profile.budget.maxTokens || (p.profileId === 'system' ? !text(p.component) || !!p.resources.length : !p.resources.length || p.component !== undefined))
    throw new EventIngestError('EVENT_INPUT_INVALID');
  return Object.freeze({
    source: value.source, verified: value.verified, allowedOrigins: Object.freeze([...value.allowedOrigins]),
    policy: Object.freeze({ ...p, actor: freezeInvestigationCaller(p.actor), kinds: Object.freeze([...p.kinds].sort()),
      resources: Object.freeze(p.resources.map(r => Object.freeze({ ...r })).sort((a, b) => a.type.localeCompare(b.type) || a.id - b.id)) }),
  });
}

const ALLOWED_EVENT_KEYS = new Set(['schemaVersion', 'sourceEventId', 'kind', 'subject', 'occurredAt', 'severity', 'summary', 'correlationId', 'releaseId', 'commitSha', 'origin', 'rawRef', 'stableErrorCode', 'callsite', 'httpStatus']);

export function normalizeEvent(input: EventInput, binding: TriggerBinding, id: string, receivedAt: string): OperationalEvent & Pick<EventInput, 'stableErrorCode' | 'callsite' | 'httpStatus'> {
  if (!input || !text(input.stableErrorCode) || !text(input.callsite, 512)
    || (input.httpStatus !== undefined && (!Number.isInteger(input.httpStatus) || input.httpStatus < 100 || input.httpStatus > 599))
    || Object.keys(input).some(k => !ALLOWED_EVENT_KEYS.has(k))) throw new EventIngestError('EVENT_INPUT_INVALID');
  const { stableErrorCode, callsite, httpStatus, ...envelope } = input;
  const event = { ...envelope, id, source: binding.source, receivedAt };
  if (!validateOperationalEvent(event).ok || !binding.allowedOrigins.includes(event.origin)
    || (event.subject.kind === 'platform' && event.subject.releaseId !== undefined && event.subject.releaseId !== event.releaseId))
    throw new EventIngestError('EVENT_INPUT_INVALID');
  return structuredClone({ ...event, stableErrorCode, callsite, ...(httpStatus === undefined ? {} : { httpStatus }) });
}

export function scopeSupported(event: OperationalEvent, binding: TriggerBinding): boolean {
  const p = binding.policy, s = event.subject;
  return s.kind === 'platform' ? p.profileId === 'system' && p.component === s.component
    : p.profileId === 'ops' && p.resources.some(r => r.type === s.resource.type && r.id === s.resource.id);
}

export function policyExclusion(event: OperationalEvent & { httpStatus?: number }, binding: TriggerBinding): TriggerSuppression | undefined {
  if (event.origin === 'investigation_engine') return 'ORIGIN_LOOP';
  if (!binding.verified) return 'UNVERIFIED_SOURCE';
  if (!binding.policy.kinds.includes(event.kind)) return 'KIND_UNSUPPORTED';
  if ((event.httpStatus !== undefined && event.httpStatus < 500) || event.severity === 'info') return 'STATUS_EXCLUDED';
  return scopeSupported(event, binding) ? undefined : 'SCOPE_UNSUPPORTED';
}

export function triggerIdentity(event: ReturnType<typeof normalizeEvent>, binding: TriggerBinding) {
  const p = binding.policy;
  const scopeHash = stableHash({ domain: p.domain, actorId: p.actor.userId, sessionVersion: p.actor.sessionVersion, resources: p.resources, component: p.component ?? null, profile: [p.profileId, p.profileVersion] });
  const fingerprint = stableHash({ policy: [p.id, p.version], scopeHash, subject: event.subject, code: event.stableErrorCode, callsite: event.callsite, release: event.releaseId ?? null, commit: event.commitSha ?? null });
  return { scopeHash, fingerprint, policyHash: stableHash({ ...p, actor: actorHashFields(p.actor) }) };
}

export function legacyTriggerPolicyHash(binding: TriggerBinding, legacy: { reserveCostMicros: number; prices?: { input: number; cachedInput: number; output: number } }): string {
  const p = binding.policy;
  return stableHash({ ...p, reserveCostMicros: legacy.reserveCostMicros, ...(legacy.prices ? { prices: legacy.prices } : {}), actor: actorHashFields(p.actor) });
}
