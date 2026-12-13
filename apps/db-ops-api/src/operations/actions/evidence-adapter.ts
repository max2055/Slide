/** Independent action observation provenance; never masquerades as run tool evidence. */
import { tb, type TbInfer } from '../../validation/typebox-schema.js';
import { createHash } from 'node:crypto';
import { OperationsError, operationsContentHash, type ActionPlanVersion } from '../contracts.js';
import { actionConfigHash } from './executor.js';

const hash = tb.string().regex(/^[a-f0-9]{64}$/);
export function normalizeActionCheckEndpoint(value: string): string {
  const trimmed = value.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return `${parsed.origin.toLowerCase()}${parsed.pathname}${parsed.search}`;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}
export function isQualifiedActionCheckEndpoint(value: string): boolean {
  const normalized = normalizeActionCheckEndpoint(value);
  return /^https?:\/\//i.test(normalized) || /^:\d+\//.test(normalized);
}
export function extractActionCheckPathAndQuery(value: string): string {
  const normalized = normalizeActionCheckEndpoint(value);
  if (/^https?:\/\//i.test(normalized)) {
    try {
      const parsed = new URL(normalized);
      return `${parsed.pathname}${parsed.search}`;
    } catch {
      // fall through
    }
  }
  return /^:\d+(\/.*)$/.exec(normalized)?.[1] ?? normalized;
}
export function reconcileActionCheckEndpoints(
  values: Iterable<string>,
): { endpoint?: string; conflict: boolean } {
  const normalized = [...values].map(v => normalizeActionCheckEndpoint(v)).filter(Boolean);
  const uniqueQualified = new Set(normalized.filter(isQualifiedActionCheckEndpoint));
  const uniqueRelative = new Set(normalized.filter(v => !isQualifiedActionCheckEndpoint(v)));
  if (uniqueQualified.size > 1) return { conflict: true };
  if (uniqueQualified.size === 1) {
    const [onlyQualified] = [...uniqueQualified];
    const expectedPathAndQuery = extractActionCheckPathAndQuery(onlyQualified);
    for (const rel of uniqueRelative) {
      if (rel !== expectedPathAndQuery) return { conflict: true };
    }
    return { endpoint: onlyQualified, conflict: false };
  }
  if (uniqueRelative.size > 1) return { conflict: true };
  return { endpoint: uniqueRelative.size === 1 ? [...uniqueRelative][0] : undefined, conflict: false };
}
export function extractActionCheckPath(value: string): string {
  return extractActionCheckPathAndQuery(value).split('?', 1)[0];
}
export function normalizeActionCheckOperation(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}
export interface ActionVerifiedCheck {
  endpoint?: string;
  operation?: string;
}
export const healthSampleSchema = tb.strictObject({
  at: tb.iso.datetime({ precision: 3 }),
  serverId: tb.number().int().positive(),
  configHash: hash,
  helperHash: hash,
  unitHash: hash,
  hostFingerprint: tb.string().min(1),
  invocationId: tb.string().regex(/^[a-f0-9]{32}$/),
  active: tb.boolean(),
  running: tb.boolean(),
  mainPid: tb.number().int().nonnegative(),
  httpStatus: tb.number().int(),
  restarts: tb.number().int().nonnegative(),
  endpoint: tb.string().min(1).max(256).optional(),
  operation: tb.string().min(1).max(128).optional(),
});
export type HealthSample = TbInfer<typeof healthSampleSchema>;
export interface VerificationDefinition {
  id: string;
  version: string;
  serverId: number;
  configHash: string;
  helperHash: string;
  unitHash: string;
  hostFingerprint: string;
  beforeSeconds: 120;
  readinessSeconds: 60;
  observationSeconds: 300;
  intervalSeconds: 10;
  maxExtraRestarts: 0;
  requireAllHealthy: true;
  endpoint?: string;
  operation?: string;
}
export interface ActionHealthSource {
  /** Fixed trusted target only. History is collected independently before dispatch. */
  readonly endpoint?: string;
  readonly operation?: string;
  history(from: string, until: string): Promise<readonly unknown[]>;
  sample(): Promise<unknown>;
}
export interface SampleSlot {
  at: string;
  sample: HealthSample | null;
}
export function deriveUniformCheck(slots: readonly SampleSlot[]): ActionVerifiedCheck | null {
  const present = slots.map((slot) => slot.sample).filter((s): s is HealthSample => s !== null);
  if (present.length === 0) return null;
  let endpoint: string | undefined;
  if (present.every((s) => typeof s.endpoint === 'string' && s.endpoint.trim().length > 0)) {
    const unique = new Set(present.map((s) => normalizeActionCheckEndpoint(s.endpoint!)));
    if (unique.size === 1) endpoint = [...unique][0];
  }
  let operation: string | undefined;
  if (present.every((s) => typeof s.operation === 'string' && s.operation.trim().length > 0)) {
    const unique = new Set(present.map((s) => normalizeActionCheckOperation(s.operation!)));
    if (unique.size === 1) operation = [...unique][0];
  }
  if (!endpoint && !operation) return null;
  return { ...(endpoint ? { endpoint } : {}), ...(operation ? { operation } : {}) };
}
export interface ActionReportReference {
  id: string;
  version: number;
  hash: string;
}
export class ActionEvidenceAdapter {
  readonly definition: Readonly<VerificationDefinition>;
  readonly definitionHash: string;
  readonly verifiedCheck: Readonly<ActionVerifiedCheck> | null;
  constructor(
    definition: VerificationDefinition,
    private readonly source: ActionHealthSource,
    definitionBytes?: Uint8Array,
  ) {
    this.definition = Object.freeze(structuredClone(definition));
    this.definitionHash = operationsContentHash(this.definition);
    let registeredEndpoint: string | undefined;
    let registeredOperation: string | undefined;
    // Existing P10 packages pin the exact verifier file bytes. Preserve that identity.
    if (definitionBytes) {
      let registered: Record<string, unknown>;
      try {
        registered = JSON.parse(Buffer.from(definitionBytes).toString('utf8'));
      } catch {
        throw new OperationsError('OPERATIONS_PRECONDITION_FAILED');
      }
      if (
        !registered ||
        [
          'id',
          'version',
          'beforeSeconds',
          'readinessSeconds',
          'observationSeconds',
          'intervalSeconds',
          'maxExtraRestarts',
          'requireAllHealthy',
        ].some(
          (key) => registered[key] !== (definition as unknown as Record<string, unknown>)[key],
        ) ||
        registered.target !== `server:${definition.serverId}/slide-action-demo.service`
      )
        throw new OperationsError('OPERATIONS_PRECONDITION_FAILED');
      this.definitionHash = createHash('sha256').update(definitionBytes).digest('hex');
      if (typeof registered.endpoint === 'string' && registered.endpoint.trim()) {
        registeredEndpoint = registered.endpoint;
      }
      if (typeof registered.operation === 'string' && registered.operation.trim()) {
        registeredOperation = registered.operation;
      }
    }
    const configuredEndpoints = [definition.endpoint, registeredEndpoint, source.endpoint]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
    const reconciledEndpoints = reconcileActionCheckEndpoints(configuredEndpoints);
    if (reconciledEndpoints.conflict) throw new OperationsError('OPERATIONS_PRECONDITION_FAILED');
    const checkEndpoint = reconciledEndpoints.endpoint;
    const configuredOperations = [definition.operation, registeredOperation, source.operation]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .map(value => normalizeActionCheckOperation(value));
    const uniqueOperations = new Set(configuredOperations);
    if (uniqueOperations.size > 1) throw new OperationsError('OPERATIONS_PRECONDITION_FAILED');
    const checkOperation = uniqueOperations.size === 1 ? [...uniqueOperations][0] : undefined;
    this.verifiedCheck =
      checkEndpoint || checkOperation
        ? Object.freeze({
            ...(checkEndpoint ? { endpoint: checkEndpoint } : {}),
            ...(checkOperation ? { operation: checkOperation } : {}),
          })
        : null;
  }
  assertPlan(plan: ActionPlanVersion): void {
    const v = plan.content.verifier,
      d = this.definition;
    if (
      v.id !== d.id ||
      v.version !== d.version ||
      v.definitionHash !== this.definitionHash ||
      plan.content.target.id !== d.serverId ||
      actionConfigHash(plan) !== d.configHash ||
      plan.content.tool.hash !== d.helperHash ||
      v.beforeSeconds !== 120 ||
      v.readinessSeconds !== 60 ||
      v.observationSeconds !== 300 ||
      v.intervalSeconds !== 10 ||
      v.maxExtraRestarts !== 0 ||
      v.requireAllHealthy !== true ||
      d.beforeSeconds !== 120 ||
      d.readinessSeconds !== 60 ||
      d.observationSeconds !== 300 ||
      d.intervalSeconds !== 10 ||
      d.maxExtraRestarts !== 0 ||
      d.requireAllHealthy !== true
    )
      throw new OperationsError('OPERATIONS_PRECONDITION_FAILED');
  }
  checked(
    value: unknown,
    at: string,
    expectedCheck?: Readonly<ActionVerifiedCheck> | null,
  ): HealthSample | null {
    const p = healthSampleSchema.safeParse(value),
      d = this.definition;
    if (!p.success) return null;
    const s = p.data;
    // Respect the pending report's binding even if deployment-side sampler
    // configuration changes. A missing sample field needs the same binding
    // from the current configuration.
    const configuredEndpoint = this.verifiedCheck?.endpoint;
    const endpoint = expectedCheck?.endpoint ?? configuredEndpoint;
    if (endpoint && configuredEndpoint && endpoint !== configuredEndpoint) return null;
    if (endpoint && (s.endpoint ? normalizeActionCheckEndpoint(s.endpoint) !== endpoint : !configuredEndpoint)) return null;

    const configuredOperation = this.verifiedCheck?.operation;
    const operation = expectedCheck?.operation ?? configuredOperation;
    if (operation && configuredOperation && operation !== configuredOperation) return null;
    if (operation && (s.operation ? normalizeActionCheckOperation(s.operation) !== operation : !configuredOperation)) return null;
    // Slots never accept stale/future observations or another target/configuration.
    if (
      Math.abs(Date.parse(s.at) - Date.parse(at)) > 1000 ||
      s.serverId !== d.serverId ||
      s.configHash !== d.configHash ||
      s.helperHash !== d.helperHash ||
      s.unitHash !== d.unitHash ||
      s.hostFingerprint !== d.hostFingerprint
    )
      return null;
    return s;
  }
  async before(until: string): Promise<SampleSlot[]> {
    const end = Date.parse(until),
      start = end - 120_000;
    const history = await this.source.history(new Date(start).toISOString(), until);
    return Array.from({ length: 13 }, (_, i) => {
      const at = new Date(start + i * 10_000).toISOString();
      const found = history.map((s) => this.checked(s, at)).filter((s) => s !== null);
      return { at, sample: found.length === 1 ? found[0] : null };
    });
  }
  async sample(at: string, expectedCheck?: Readonly<ActionVerifiedCheck> | null): Promise<SampleSlot> {
    // A failed read is missing evidence, never permission to execute/retry an action.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const started = performance.now();
    try {
      const value = await Promise.race([
        this.source.sample(),
        new Promise<null>((resolve) => {
          timeout = setTimeout(() => resolve(null), 1000);
        }),
      ]);
      return {
        at,
        sample:
          performance.now() - started > 1000
            ? null
            : this.checked(value, at, expectedCheck),
      };
    } catch {
      return { at, sample: null };
    } finally {
      clearTimeout(timeout);
    }
  }
}
export function healthy(s: HealthSample): boolean {
  return s.active && s.running && s.mainPid > 0 && s.httpStatus === 200;
}
/** Deterministic B13 conclusion, independent of an exit code. Missing data wins. */
export function evaluateActionEffect(
  before: readonly SampleSlot[],
  readiness: readonly SampleSlot[],
  observation: readonly SampleSlot[],
  receipt: { before: string; after: string },
) {
  const all = [...before, ...readiness, ...observation];
  const missingSamples =
    all.filter((slot) => slot.sample === null).length +
    Math.max(0, 13 - before.length) +
    Math.max(0, 30 - observation.length);
  if (missingSamples)
    return { state: 'inconclusive' as const, reason: 'MISSING_SAMPLES', missingSamples };
  const last = before.at(-1)?.sample;
  if (
    !last ||
    before.some((s) => s.sample!.invocationId !== receipt.before) ||
    receipt.before === receipt.after
  )
    return { state: 'failed' as const, reason: 'INVOCATION_MISMATCH', missingSamples: 0 };
  if (!readiness.some((s) => healthy(s.sample!) && s.sample!.invocationId === receipt.after))
    return { state: 'failed' as const, reason: 'READINESS_TIMEOUT', missingSamples: 0 };
  if (
    readiness.some(
      (s) =>
        s.sample!.restarts !== last.restarts ||
        ![receipt.before, receipt.after].includes(s.sample!.invocationId),
    ) ||
    observation.some(
      (s) =>
        !healthy(s.sample!) ||
        s.sample!.invocationId !== receipt.after ||
        s.sample!.restarts !== last.restarts,
    )
  )
    return { state: 'failed' as const, reason: 'UNHEALTHY_OR_EXTRA_RESTART', missingSamples: 0 };
  return { state: 'passed' as const, reason: null, missingSamples: 0 };
}
