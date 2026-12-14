/** Internal V23 contracts. Public HTTP/generated types are assembled by P10.
 * These facts do not grant execution authority and do not alter V1 Operation. */
import { createHash } from 'node:crypto';
import { tb, type TbInfer } from '../validation/typebox-schema.js';
import type { ResourceRef } from '../resources/types.js';

export const OPERATIONS_SCHEMA_VERSION = 1 as const;
export const ACTION_PLAN_VALIDITY = Object.freeze({ defaultMs: 15 * 60_000, maximumMs: 30 * 60_000 });
const positive = tb.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const key = tb.string().min(1).max(128);
const hash = tb.string().regex(/^[a-f0-9]{64}$/);
const utc = tb.iso.datetime({ precision: 3 });
export const resourceRefSchema = tb.strictObject({ type: tb.enum(['instance', 'server', 'network_device']), id: positive });
export const principalSchema = tb.strictObject({ kind: tb.enum(['user', 'service']), id: positive });
export type OperationsPrincipal = TbInfer<typeof principalSchema>;
export const versionReferenceSchema = tb.strictObject({ id: key, version: positive, hash,
  validUntil: utc });
export type VersionReference = TbInfer<typeof versionReferenceSchema>;
export const caseStateSchema = tb.enum(['draft', 'pending_review', 'published', 'expired', 'withdrawn']);
export const relationStateSchema = tb.enum(['suggested', 'confirmed', 'expired', 'withdrawn', 'conflicted']);
export const baselineStateSchema = tb.enum(['not_qualified', 'qualified', 'invalidated']);
export const planStateSchema = tb.enum(['draft', 'pending_approval', 'approved', 'rejected', 'expired', 'superseded']);
export const executionStateSchema = tb.enum(['queued', 'prechecking', 'dispatching', 'succeeded', 'failed', 'outcome_unknown', 'cancelled']);
export const verificationStateSchema = tb.enum(['pending', 'observing', 'passed', 'failed', 'inconclusive']);

export interface VersionedRecord { id: string; version: number; schemaVersion: 1; contentHash: string }
export interface TrustedCaseVersion extends VersionedRecord {
  source: { investigationId: string; resultVersion: number; evidence: readonly VersionReference[] };
  resources: readonly ResourceRef[];
  state: TbInfer<typeof caseStateSchema>;
  author: OperationsPrincipal;
  redactionPolicyVersion: string;
  applicability: Readonly<Record<string, string>>;
  validUntil: string;
}
export interface RelationRevision extends VersionedRecord {
  relationId: string; source: ResourceRef; target: ResourceRef;
  relationType: 'runs_on' | 'replicates_to' | 'depends_on' | 'connected_to' | 'serves';
  state: TbInfer<typeof relationStateSchema>;
  evidence: readonly VersionReference[]; observedAt: string; validFrom: string; validUntil: string | null;
  /** Old provenance is retained as unverified; hosts remains a reverse view. */
  legacyProvenance: string | null;
}
export interface BaselineSeriesIdentity {
  resource: ResourceRef; metric: string; unit: string; dimensions: Readonly<Record<string, string>>;
  source: { id: string; bindingId: string; version: string }; configurationVersion: string;
  transformVersion: string; counterEpoch: string | null;
}
export interface BaselineVersion extends VersionedRecord {
  series: BaselineSeriesIdentity; seriesHash: string; methodVersion: string;
  state: TbInfer<typeof baselineStateSchema>; reason: string | null;
  training: { from: string; until: string }; validation: { from: string; until: string };
  quality: { validDays: number; coverage: number; samples: number; missing: number };
}
export interface CorrelationSnapshot extends VersionedRecord {
  eventIds: readonly string[]; investigationIds: readonly string[]; ruleVersion: string;
  relations: readonly VersionReference[]; baselines: readonly VersionReference[];
  partial: boolean; severity: string;
  score: { lower: number; upper: number; coverage: number; components: Readonly<Record<string, number | null>> };
  overrideOf: VersionReference | null;
}

/** First pilot only. No arbitrary tool, shell, target URL, unit or verifier code.
 * Target eligibility, tool/config hashes and freshness are checked live by P06/07. */
export const actionPlanContentSchema = tb.strictObject({
  schemaVersion: tb.literal(1), investigationId: key, resultVersion: positive,
  target: tb.strictObject({ type: tb.literal('server'), id: positive }),
  tool: tb.strictObject({ name: tb.literal('restart_demo_service'), version: key, hash }),
  parameters: tb.strictObject({ unit: tb.literal('slide-action-demo.service') }),
  evidence: tb.array(versionReferenceSchema).min(1).max(100),
  relations: tb.array(versionReferenceSchema).max(100), baselines: tb.array(versionReferenceSchema).max(100),
  preconditions: tb.array(tb.strictObject({ kind: key, expected: tb.string().min(1).max(1000) })).max(100),
  risk: tb.enum(['low', 'medium', 'high', 'critical']), impact: tb.string().min(1).max(2000),
  policyVersion: key, validFrom: utc, validUntil: utc,
  verifier: tb.strictObject({ id: key, version: key, definitionHash: hash,
    beforeSeconds: tb.literal(120), readinessSeconds: tb.literal(60), observationSeconds: tb.literal(300),
    intervalSeconds: tb.literal(10), maxExtraRestarts: tb.literal(0), requireAllHealthy: tb.literal(true) }),
  rollback: tb.strictObject({ capability: tb.literal('none'), description: tb.string().min(1).max(2000) }),
  author: principalSchema, requester: principalSchema,
}).refine(value => {
  const lifetime = Date.parse(value.validUntil) - Date.parse(value.validFrom);
  return lifetime > 0 && lifetime <= 30 * 60_000;
}, { message: 'Plan validity must be positive and at most 30 minutes' });
export type ActionPlanContent = TbInfer<typeof actionPlanContentSchema>;
export interface ActionPlanVersion extends VersionedRecord {
  state: TbInfer<typeof planStateSchema>; content: Readonly<ActionPlanContent>;
}
export interface ActionExecution extends VersionedRecord {
  planId: string; planVersion: number; approvalId: string; operationId: string;
  state: TbInfer<typeof executionStateSchema>; requestKey: string; payloadHash: string;
  leaseOwner: string | null; fence: number; sentAt: string | null; receiptHash: string | null;
  cancelRequestedAt: string | null;
}
export interface ActionVerificationReport extends VersionedRecord {
  executionId: string; planId: string; planVersion: number; investigationId: string; resultVersion: number;
  state: TbInfer<typeof verificationStateSchema>; verifierHash: string;
  evidence: readonly VersionReference[]; missingSamples: number; reason: string | null;
}
export interface OperationsEvent {
  schemaVersion: 1; eventId: string; objectType: 'case' | 'relation' | 'baseline' | 'attention' | 'plan' | 'execution' | 'verification';
  objectId: string; version: number; occurredAt: string;
}
const statusCodes = {
  OPERATIONS_INPUT_INVALID: 422, OPERATIONS_FORBIDDEN: 403, OPERATIONS_NOT_FOUND: 404,
  OPERATIONS_VERSION_CONFLICT: 409, OPERATIONS_IDEMPOTENCY_CONFLICT: 409, OPERATIONS_EXPIRED: 410,
  OPERATIONS_PRECONDITION_FAILED: 422, OPERATIONS_FEATURE_DISABLED: 422, OPERATIONS_DEPENDENCY_UNAVAILABLE: 503,
} as const;
export class OperationsError extends Error {
  readonly statusCode: number;
  constructor(readonly code: keyof typeof statusCodes) { super(code); this.name = 'OperationsError'; this.statusCode = statusCodes[code]; }
}
export function assertExpectedVersion(expected: number, actual: number): void {
  if (!positive.safeParse(expected).success || !positive.safeParse(actual).success) throw new OperationsError('OPERATIONS_INPUT_INVALID');
  if (expected !== actual) throw new OperationsError('OPERATIONS_VERSION_CONFLICT');
}
/** Exact JSON only; never silently drop undefined/nonfinite values from a binding.
 * Services hash the server-validated content, not client-provided hashes. */
export function operationsContentHash(value: unknown): string {
  const encode = (item: unknown): string => {
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return JSON.stringify(item);
    if (typeof item === 'number' && Number.isFinite(item)) return JSON.stringify(item);
    if (Array.isArray(item)) return `[${Array.from(item, encode).join(',')}]`;
    if (typeof item === 'object' && Object.getPrototypeOf(item) === Object.prototype) {
      const record = item as Record<string, unknown>;
      return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${encode(record[key])}`).join(',')}}`;
    }
    throw new OperationsError('OPERATIONS_INPUT_INVALID');
  };
  return createHash('sha256').update(encode(value)).digest('hex');
}
