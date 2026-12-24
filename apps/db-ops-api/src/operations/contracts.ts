/** Internal operations contracts for retained knowledge base & relation read helpers.
 * These facts do not grant execution authority and do not alter V1 Operation. */
import { createHash } from 'node:crypto';
import { tb, type TbInfer } from '../validation/typebox-schema.js';
import type { ResourceRef } from '../resources/types.js';

export const OPERATIONS_SCHEMA_VERSION = 1 as const;
const positive = tb.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const key = tb.string().min(1).max(128);
const hash = tb.string().regex(/^[a-f0-9]{64}$/);
const utc = tb.iso.datetime({ precision: 3 });
export const resourceRefSchema = tb.strictObject({ type: tb.enum(['instance', 'server', 'network_device']), id: positive });
export const principalSchema = tb.strictObject({ kind: tb.enum(['user', 'service']), id: positive });
export type OperationsPrincipal = TbInfer<typeof principalSchema>;
export const versionReferenceSchema = tb.strictObject({ id: key, version: positive, hash, validUntil: utc });
export type VersionReference = TbInfer<typeof versionReferenceSchema>;
export const caseStateSchema = tb.enum(['draft', 'pending_review', 'published', 'expired', 'withdrawn']);
export const relationStateSchema = tb.enum(['suggested', 'confirmed', 'expired', 'withdrawn', 'conflicted']);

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
  legacyProvenance: string | null;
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

/** Exact JSON only; never silently drop undefined/nonfinite values from a binding. */
export function operationsContentHash(value: unknown): string {
  const encode = (item: unknown): string => {
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return JSON.stringify(item);
    if (typeof item === 'number' && Number.isFinite(item)) return JSON.stringify(item);
    if (Array.isArray(item)) return `[${Array.from(item, encode).join(',')}]`;
    if (typeof item === 'object' && Object.getPrototypeOf(item) === Object.prototype) {
      const record = item as Record<string, unknown>;
      return `{${Object.keys(record).sort().map(k => `${JSON.stringify(k)}:${encode(record[k])}`).join(',')}}`;
    }
    throw new OperationsError('OPERATIONS_INPUT_INVALID');
  };
  return createHash('sha256').update(encode(value)).digest('hex');
}
