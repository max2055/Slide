import { readArchivedTemplateBinding, readConfigurationHistory } from '../policy/configuration-history.js';
import { discoveryBudget } from './discovery-store.js';
/**
 * MAX-238 / COLLECTION-DISPLAY-E2E-R1 — production entry for a fixed-pin
 * template binding.
 *
 * This is the seam between the accepted internal packages (B1 preflight, B2A
 * candidate compile, B2C resolution/plan, B2D transaction adapter, B2E MySQL
 * host, B2G receipt issuer) and the running product:
 *
 * - pinned template versions are read from the persistent `metric_template_*`
 *   tables through the accepted `MySqlTemplateRepository`;
 * - `preview` re-walks preflight → compile → resolve → plan and reports every
 *   item's decision, exact release and applicability to the live target version;
 * - `trial` executes that plan against the real target (read-only, through the
 *   same `CollectorAccess` the scheduler uses), turns per-item evidence into a
 *   v2 receipt and writes the receipt — it never writes formal observations;
 * - `apply` hands the raw candidate plus the receipt to the accepted host, which
 *   takes the policy lock, re-derives all three identities and stages one
 *   `template-pending` payload with its audit.
 *
 * The service never resolves a credential itself, never writes a binding outside
 * the host transaction, and never turns a storage/driver message into a
 * response: every rejection is one stable code.
 */
import { createHash } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { ActorContext } from '../../auth/actor-context.js';
import type { Resource } from '../../contracts/metrics/index.js';
import {
  ResourceBindingCandidateInputSchema,
  type HashId, type ResourceBindingCandidate, type TemplatePin,
} from '../../contracts/metrics/templates.js';
import type { Capability } from '../../contracts/metrics/index.js';
import { MetricRefSchema } from '../../contracts/metrics/definitions.js';
import { checkApplicability, type ApplicabilityCheck } from '../packages/applicability.js';
import { type PackageRegistry, stable } from '../packages/model.js';
import {
  canManageResource, canReadResource, MysqlResourceRelationStore, type ResourceRelationStore,
} from '../../resources/resource-service.js';
import { configurationInventory, getDamengTarget } from '../config/inventory.js';
import type { CollectorAccess } from '../scheduler/service.js';
import { MysqlScheduleStore } from '../scheduler/store.js';
import { OverridesSchema, PolicyError, RefSchema, metricKey, refKey, rule, type Ref, type Resolved } from '../policy/model.js';
import { SETTINGS_KEYS, type SettingsKey } from '../policy/resolver.js';
import {
  CAPABILITY_EVIDENCE_TTL_MS, CapabilityEvidenceError, probeIntentDigest,
  readCapabilityEvidence, writeCapabilityEvidence, type CapabilityEvidenceExecutor,
  type CapabilityEvidenceIdentity,
} from '../bindings/capability-evidence.js';
import { trustedTargetIdentity, type TargetIdentityExecutor } from '../bindings/target-identity.js';
import { MysqlPolicyStore } from '../policy/store.js';
import type { TemplateVersionReadPort } from '../bindings/preflight.js';
import {
  resolveTemplateBinding, templateResolutionIdentity, type ResolvedTemplateBinding, type ResolvedTemplateItem,
} from '../bindings/resolve.js';
import { buildTemplateCollectionPlan, itemIntervals, type TemplateCollectionPlan } from '../bindings/plan.js';
import { issueTrialReceipt, type TrialReceiptItem } from '../bindings/trial-receipt-issuer.js';
import { writeTrialReceipt } from '../bindings/trial-receipt-writer.js';
import { decodeBindingPayload, type DecodedTemplateBindingPayload } from '../bindings/persistence-codec.js';
import { BindingTransactionError, REQUIRED_GOOD_TRIAL_SAMPLE_POLICY } from '../bindings/transaction-guard.js';
import type { BindingApplicationOutcome } from '../bindings/transaction-adapter.js';
import type { BindingSqlConnection, TrustedBindingInputs } from '../bindings/mysql-host.js';
import { MySqlTemplateRepository, type TemplateSqlConnection, type TemplateSqlPool } from './mysql-repository.js';
import type { TemplateRepository } from './repository.js';
import { repinTemplateVersion, type RepinResult } from './repin.js';
import { runPackage, type PackageResult } from '../packages/runner.js';
import { TemplateUnbindPreviewRequestSchema, type TemplateEffectiveConfiguration } from '../../contracts/metrics/template-bindings.js';
import { analyzeUnbindImpact } from '../bindings/unbind-impact.js';
import { resolveTriggerRules } from '../triggers/resolve.js';
import { compileTriggerSnapshot } from '../triggers/compile.js';
import { mysqlTriggerCatalog, stageTriggerSnapshot } from '../triggers/persistence.js';

export type TemplateBindingErrorCode =
  | 'TEMPLATE_BINDING_INPUT_INVALID'
  | 'TEMPLATE_BINDING_FORBIDDEN'
  | 'TEMPLATE_BINDING_RESOURCE_NOT_FOUND'
  | 'TEMPLATE_BINDING_LEGACY_CANDIDATE'
  | 'TEMPLATE_BINDING_NOT_EXECUTABLE'
  | 'TEMPLATE_BINDING_TRIAL_FAILED'
  | 'TEMPLATE_BINDING_BUSY'
  | 'TEMPLATE_BINDING_RECEIPT_INVALID'
  | 'TEMPLATE_BINDING_ALREADY_BOUND'
  | 'TEMPLATE_BINDING_PROBE_FAILED'
  | 'TEMPLATE_BINDING_STORE_UNAVAILABLE';

export class TemplateBindingError extends Error {
  constructor(public readonly code: TemplateBindingErrorCode, public readonly status = 400) {
    super(code);
    this.name = 'TemplateBindingError';
  }
}

/** The receipt lifetime the issuer stamps; the guard rejects at/after expiry. */
export const TRIAL_RECEIPT_TTL_MS = 600_000;
const FILESYSTEM_SAMPLE_UNAVAILABLE = 'filesystem_sample_unavailable';
const filesystemDiscoveryImplementations = new Set(['builtin:linux.filesystem-discovery.v1', 'builtin:linux.filesystem-discovery.v2']);

const fail = (code: TemplateBindingErrorCode, status = 400): never => { throw new TemplateBindingError(code, status); };

export interface TemplateBindingItemView {
  interval_ms?: number;
  template_id: string;
  item_id: string;
  item_version: number;
  canonical_metric: ResolvedTemplateItem['canonical_metric'];
  unit: string;
  dimensions: Record<string, string>;
  release: ResolvedTemplateItem['release'];
  release_ref: string;
  collector_id: string;
  implementation_id: string;
  enabled: boolean;
  decision: ResolvedTemplateItem['decision'];
  capability: ResolvedTemplateItem['capability']['status'];
}

export interface TemplateBindingPreview {
  template: true;
  resource: Ref;
  revision: number;
  resolution_identity: HashId;
  executable: boolean;
  settings: ResolvedTemplateBinding['settings'];
  parameters: ResolvedTemplateBinding['templates'];
  releases: Array<{
    release: ResolvedTemplateItem['release'];
    release_ref: string;
    interval_ms: number;
    timeout_ms: number;
    collector_ids: string[];
    metric_keys: string[];
    requests_per_hour_estimate: number;
    applicability: ApplicabilityCheck[];
  }>;
  items: TemplateBindingItemView[];
  excluded: ResolvedTemplateBinding['excluded'];
  budget: TemplateCollectionPlan['budget'];
  plan: TemplateCollectionPlan;
}

/** One real read-only capability fact from the bootstrap probe. */
export type TemplateProbeCapability = Capability;

/**
 * The bootstrap probe answer. It is not a review, a trial, an application or a
 * binding: it is exactly the capability facts one bounded read-only probe
 * observed for this resource and exact candidate intent.
 */
export interface TemplateProbeResult {
  template: true;
  resource: Ref;
  revision: number;
  probed_at: string;
  expires_at: string;
  capabilities: TemplateProbeCapability[];
}

export interface TemplateTrialSample {
  template_id: string;
  item_id: string;
  item_version: number;
  metric: ResolvedTemplateItem['canonical_metric'];
  dimensions?: Record<string, string>;
  value: unknown;
  unit: string;
  observed_at: string;
  quality: unknown;
  read: { collector_id: string; attempt_ids: string[]; status: string };
  transform: { version: string };
  unit_check: { input_unit: string; output_unit: string };
}

export interface TemplateTrialResult {
  trial: true;
  persisted: false;
  decision: PackageResult['decision'] | 'unsupported';
  receipt_id: string;
  expires_at: string;
  resolution_identity: HashId;
  items: TrialReceiptItem[];
  optional_exclusions: Array<Pick<TrialReceiptItem, 'template_id' | 'item_id' | 'item_version'>>;
  samples: TemplateTrialSample[];
  attempts: PackageResult['attempts'];
  releases: Array<{ release_ref: string; decision: string }>;
}

export interface TemplateOperationState {
  state: 'committed' | 'pending' | 'absent';
  operation: {
    resource: Ref;
    target_revision: number;
    candidate_digest: HashId;
    resolution_identity: HashId;
    status: 'committed' | 'unknown' | 'pending';
  } | null;
}

export interface TemplateBindingStatus {
  source: 'template' | 'unbound';
  revision: number | null;
  application: { status: string; applied_revision: number | null; reported_at: string | null; error_code: string | null } | null;
  template_pins: TemplatePin[];
  pending: DecodedTemplateBindingPayload['pending'] | null;
  /**
   * The stored per-resource choice: the exact overrides and group the binding was
   * published with. An editor round-trips from this, never from a resolved plan,
   * so an unedited field cannot be silently reset.
   */
  configuration: { overrides: Record<string, unknown>; group_id: string | null } | null;
  effective: { revision: number; resolution_identity: string | null; source?: 'template' | 'package'; template_pins?: TemplatePin[];
    interval_ms?: number; configuration?: TemplateEffectiveConfiguration } | null;
  published_at: string | null;
}

const hash = (value: unknown): HashId => `sha256:${createHash('sha256').update(stable(value)).digest('hex')}`;
const decode = <T>(value: T | string): T => typeof value === 'string' ? JSON.parse(value) as T : value;

type EffectiveMetric = TemplateEffectiveConfiguration['metrics'][number];
type EffectiveSource = NonNullable<TemplateEffectiveConfiguration['setting_sources'][SettingsKey]>;

/** Origins provable from the exact resource overrides and persisted native plan. */
function effectiveTemplateConfiguration(plan: TemplateCollectionPlan, binding?: ResourceBindingCandidate): TemplateEffectiveConfiguration {
  const { template_parameters: _parameters, ...rawOverrides } = binding?.overrides ?? {};
  const parsedOverrides = OverridesSchema.safeParse(rawOverrides);
  const overrides = parsedOverrides.data ?? {};
  const groupId = binding?.group_id;
  const noGroup = groupId === null && parsedOverrides.success;
  const settingSources: TemplateEffectiveConfiguration['setting_sources'] = {};
  const cadences = plan.parameters.flatMap(({ parameters }) => parameters.filter(parameter => parameter.name === 'interval_ms'));
  const timeoutSources = new Set(plan.releases.flatMap(release => release.steps.flatMap(step =>
    step.timeout_ms === plan.settings.timeout_ms ? [step.timeout_source.layer] : [])));

  for (const key of SETTINGS_KEYS) {
    let source: EffectiveSource | undefined;
    const overridden = key === 'enabled'
      ? overrides.enabled === (plan.settings.enabled ? 'enable' : 'disable')
      : overrides[key]?.mode === 'set' && overrides[key].value === plan.settings[key];
    if (overridden) source = 'resource';
    else if (key === 'timeout_ms' && timeoutSources.size === 1) source = [...timeoutSources][0];
    else if (noGroup) {
      if (!plan.parameters.length || key === 'max_concurrency' || key === 'max_series_per_resource') source = 'platform';
      else if (key === 'interval_ms' && cadences.some(parameter => parameter.effective === plan.settings.interval_ms)) source = 'template';
      else source = 'package';
    }
    if (source) settingSources[key] = source;
  }

  const metrics = new Map<string, EffectiveMetric>();
  for (const item of plan.excluded) {
    metrics.set(metricKey(item.metric), { metric: item.metric, decision: item.decision, reason: item.reason });
  }
  for (const release of plan.releases) {
    for (const key of release.metric_keys) {
      const [id, semantic_version] = key.split('@');
      const metric = MetricRefSchema.safeParse({ id, semantic_version });
      if (metric.success && metricKey(metric.data) === key && metrics.get(key)?.decision !== 'collect') {
        metrics.set(key, { metric: metric.data, decision: 'derive' });
      }
    }
    for (const item of release.steps.flatMap(step => step.items)) {
      metrics.set(metricKey(item.canonical_metric), { metric: item.canonical_metric, decision: 'collect' });
    }
  }
  for (const [key, override] of Object.entries(overrides.metrics ?? {})) {
    if (override === 'inherit') continue;
    const item = metrics.get(key);
    const [id, semantic_version] = key.split('@');
    metrics.set(key, { ...(item ?? { metric: { id, semantic_version }, decision: null }), override, source: 'resource' });
  }
  for (const item of metrics.values()) {
    if (item.source) continue;
    if (noGroup) item.source = 'package';
    else if (groupId && parsedOverrides.success && item.reason === 'metric_disabled') item.source = 'group';
  }
  return { settings: plan.settings, setting_sources: settingSources,
    ...(groupId === undefined ? {} : { group_id: groupId }),
    metrics: [...metrics.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, metric]) => metric),
    parameters: plan.parameters,
  };
}

/** The legacy effective snapshot already stores every setting and item's origin. */
function effectivePackageConfiguration(resolved: Resolved, ref: Ref): TemplateEffectiveConfiguration {
  const settingSources = Object.fromEntries(SETTINGS_KEYS.map(key => [key, resolved.sources[key].layer]));
  return {
    settings: resolved.settings, setting_sources: settingSources,
    group_id: resolved.plan.binding.policy_id === `resource:${refKey(ref)}` ? null : resolved.plan.binding.policy_id,
    metrics: resolved.metric_templates.map(item => {
      const layer = resolved.metric_sources[metricKey(item.metric)]?.layer;
      return { metric: item.metric, decision: item.decision,
        ...(layer === 'resource' || layer === 'group' || layer === 'package' ? { source: layer } : {}),
        ...(layer === 'resource' ? { override: item.enabled ? 'enable' as const : 'disable' as const } : {}),
      };
    }),
    parameters: [],
  };
}

/** The accepted collector access derives exactly this non-secret reference from the resource. */
const credentialReference = (ref: Ref): string => `credential:asset-${ref.type}-${ref.id}`;

/**
 * Wrap one already-leased host connection as a read-only template pool. The
 * accepted repository leases through this port; begin/commit/release are no-ops
 * so a read can never end the host's transaction.
 */
export function connectionTemplatePool(connection: BindingSqlConnection): TemplateSqlPool {
  const view: TemplateSqlConnection = {
    execute: (sql, values) => connection.execute(sql, values) as Promise<[unknown, unknown]>,
    beginTransaction: async () => undefined,
    commit: async () => undefined,
    rollback: async () => undefined,
    release: () => undefined,
    destroy: () => undefined,
  };
  return { getConnection: async () => view };
}

/** A pool-backed read port for preview/trial, where no host transaction exists. */
export function poolTemplatePort(pool: Pool): MySqlTemplateRepository {
  return new MySqlTemplateRepository(pool as unknown as TemplateSqlPool);
}

/**
 * One transaction over the whole re-pin publication sequence. Every accepted
 * repository operation already runs on the connection it is given; sharing one
 * connection means a refusal at any boundary rolls back the item versions, the
 * draft, the version, the current pointer and their audit chain together.
 */
export interface TemplatePublication {
  transaction<T>(
    run: (repository: TemplateRepository) => Promise<T>,
    /** The last live-grant read, immediately before the commit that publishes. */
    beforeCommit?: (connection: TemplateSqlConnection) => Promise<void>,
  ): Promise<T>;
}

export function mysqlTemplatePublication(pool: Pool): TemplatePublication {
  return {
    async transaction<T>(
      run: (repository: TemplateRepository) => Promise<T>,
      beforeCommit?: (connection: TemplateSqlConnection) => Promise<void>,
    ): Promise<T> {
      const connection = await (pool as unknown as TemplateSqlPool).getConnection();
      // Only a confirmed commit or rollback makes the connection reusable.
      let reusable = false;
      try {
        // A plain current read for the pre-commit grant check; see
        // `ActorContextService.revalidateActorOn`.
        await connection.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
        await connection.beginTransaction();
        try {
          const result = await run(new MySqlTemplateRepository(connectionTemplatePool(connection)));
          // The repository writes above can wait on locks; the final grant is
          // read on this same connection, after them, so the commit itself is
          // the last persistence step rather than an unchecked one.
          await beforeCommit?.(connection);
          await connection.commit();
          reusable = true;
          return result;
        } catch (error) {
          try { await connection.rollback(); reusable = true; } catch { /* discard instead */ }
          throw error;
        }
      } finally {
        if (reusable) connection.release(); else connection.destroy();
      }
    },
  };
}

export interface TemplateBindingDeps {
  readonly pool: () => Pool | null;
  readonly registry: PackageRegistry;
  /** Same collector access the scheduler uses; credentials never leave it. */
  readonly access: CollectorAccess;
  readonly clock?: () => Date;
  readonly inventory?: (ref: Ref) => Promise<Resource | null>;
  /**
   * The live actor source (the accepted session re-read). A request actor is a
   * snapshot; every boundary that can wait for a lock re-reads it here instead
   * of re-checking the snapshot. Without it the service fails closed.
   */
  readonly reload?: (actor: ActorContext) => Promise<ActorContext>;
  /**
   * The same live actor re-read on a connection the caller already holds. Used
   * at persistence boundaries so the check does not take a second connection
   * from the pool while a transaction is open. Falls back to `reload`.
   */
  readonly reloadOn?: (actor: ActorContext, executor: Pick<BindingSqlConnection, 'execute'>) => Promise<ActorContext>;
  readonly reloadOnLocked?: (actor: ActorContext, executor: Pick<BindingSqlConnection, 'execute'>) => Promise<ActorContext>;
  /** The accepted resource relation store; tests inject a controlled boundary. */
  readonly relations?: ResourceRelationStore;
  /** Where a re-pin publishes; defaults to one MySQL transaction on `pool`. */
  readonly templatePublication?: TemplatePublication;
}

export type TemplateRepinResult = RepinResult | { unchanged: true; template_id: string; version: number };

interface TrustedContext {
  resource: Resource;
  group: unknown;
  capabilities: unknown;
  /** The exact target + credential version these facts belong to. */
  targetIdentity: string;
  damengTarget?: ReturnType<typeof getDamengTarget>;
  /** Verified evidence from a read of the exact candidate, independent of the binding's existing cache. */
  probedCandidate?: boolean;
  at: string;
}

type CapabilityContext = 'binding' | 'candidate' | 'probe';

export class TemplateBindingService {
  private readonly relations: ResourceRelationStore;

  constructor(private readonly deps: TemplateBindingDeps) {
    this.relations = deps.relations ?? new MysqlResourceRelationStore();
  }

  private pool(): Pool {
    const pool = this.deps.pool();
    if (!pool) return fail('TEMPLATE_BINDING_STORE_UNAVAILABLE', 503);
    return pool;
  }

  private now(): Date { return (this.deps.clock ?? (() => new Date()))(); }

  private inventory(ref: Ref, damengVersion: 'handshake' | 'configured' = 'handshake'): Promise<Resource | null> {
    return this.deps.inventory ? this.deps.inventory(ref) : configurationInventory(ref, undefined, damengVersion);
  }

  /** Read authorization uses the accepted resource relation; write needs manage. */
  async assertAccess(
    actor: ActorContext, ref: Ref, write: boolean,
    executor?: Pick<BindingSqlConnection, 'execute'>,
  ): Promise<void> {
    RefSchema.parse(ref);
    if (!(write ? canManageResource(actor, ref) : canReadResource(actor, ref))) fail('TEMPLATE_BINDING_FORBIDDEN', 403);
    const exists = executor && this.relations.existsOn
      ? await this.relations.existsOn(executor, ref)
      : await this.relations.exists(ref);
    if (!exists) fail('TEMPLATE_BINDING_RESOURCE_NOT_FOUND', 404);
  }

  /**
   * The live grant at a boundary that waited (lock, admission, remote IO). It is
   * never answered from the actor the request arrived with: session revocation,
   * a changed permission set and a narrowed resource boundary are all read again.
   */
  private async live(actor: ActorContext): Promise<ActorContext> {
    const reload = this.deps.reload;
    if (!reload) fail('TEMPLATE_BINDING_STORE_UNAVAILABLE', 503);
    return reload(actor);
  }

  /**
   * The live grant at a persistence boundary: when the caller already holds the
   * connection, both the session re-read and the relation check run on it, so no
   * second connection is taken from the pool while a transaction is open.
   */
  private async liveOn(
    actor: ActorContext, executor: Pick<BindingSqlConnection, 'execute'>,
  ): Promise<ActorContext> {
    const reloadOn = this.deps.reloadOn;
    return reloadOn ? reloadOn(actor, executor) : this.live(actor);
  }

  /** The exact candidate a request names; `revision` is the base, never the target. */
  private candidate(ref: Ref, body: unknown): ResourceBindingCandidate {
    const input = (body ?? {}) as { template_pins?: unknown; overrides?: unknown; group_id?: unknown; expected_revision?: unknown };
    if (typeof input !== 'object') fail('TEMPLATE_BINDING_INPUT_INVALID');
    // The request candidate may name base revision 0 (an unbound resource's
    // first binding); stored payloads stay strictly positive.
    const parsed = ResourceBindingCandidateInputSchema.safeParse({
      resource: ref,
      package: null,
      group_id: input.group_id ?? null,
      overrides: input.overrides ?? {},
      revision: input.expected_revision,
      template_pins: input.template_pins,
    });
    if (!parsed.success) fail('TEMPLATE_BINDING_INPUT_INVALID');
    return parsed.data;
  }

  /** Trusted B2C context read once per operation; nothing here comes from the request. */
  private async context(ref: Ref, candidate: ResourceBindingCandidate, actorId: number,
    capabilityContext: CapabilityContext): Promise<TrustedContext> {
    const pool = this.pool();
    return this.contextOn({ execute: (sql, values) => pool.execute(sql, values as any[]) as Promise<[unknown, unknown]> },
      ref, candidate, actorId, capabilityContext);
  }

  private async contextOn(
    connection: Pick<BindingSqlConnection, 'execute'>, ref: Ref, candidate: ResourceBindingCandidate,
    actorId: number, capabilityContext: CapabilityContext = 'binding',
  ): Promise<TrustedContext> {
    const disabled = candidate.overrides.enabled === 'disable';
    const resource = await this.inventory(ref, disabled ? 'configured' : 'handshake');
    if (!resource) fail('TEMPLATE_BINDING_RESOURCE_NOT_FOUND', 404);
    const isDameng = resource!.attributes['db.engine']?.value === 'dameng';
    const damengTarget = isDameng && !disabled ? getDamengTarget(resource!) : undefined;
    let group: unknown = null;
    if (candidate.group_id) {
      const [rows] = await connection.execute('SELECT payload FROM metric_policy_groups WHERE id = ?', [candidate.group_id]) as unknown as [RowDataPacket[], unknown];
      group = rows[0] ? decode(rows[0].payload) : null;
    }
    // The exact target/credential version these facts belong to; a rewritten
    // target or a rotated credential is a different identity, never the same facts.
    let targetIdentity: string | null;
    try { targetIdentity = await trustedTargetIdentity(connection, ref, damengTarget); }
    catch { throw new CapabilityEvidenceError('CAPABILITY_EVIDENCE_UNAVAILABLE'); }
    if (targetIdentity === null) fail('TEMPLATE_BINDING_RESOURCE_NOT_FOUND', 404);
    if (damengTarget) rule(targetIdentity === damengTarget.identity && damengTarget.isConnected(), 'TRANSACTION_DEPENDENCY_CHANGED', 409);

    // An explicit disable saves the configured target without depending on a live handshake or capability evidence.
    if (disabled) return { resource: resource!, group, capabilities: [], targetIdentity, at: this.now().toISOString() };
    const [caps] = await connection.execute('SELECT capabilities, payload FROM metric_policy_bindings WHERE resource_key = ?',
      [refKey(ref)]) as unknown as [RowDataPacket[], unknown];
    // An ordinary active edit may reuse the binding's facts when its exact
    // evidence row is absent. Dameng, reactivation and rollout use evidence
    // for the exact candidate only. A partial probe never inherits old facts.
    const rebind = candidate.template_pins.length > 0 && caps[0] && this.usesRebindEvidence(caps[0].payload, candidate.revision);
    const reuseBinding = capabilityContext === 'binding' && caps[0] && !rebind && !isDameng;
    const evidence = candidate.template_pins.length === 0 ? null : await this.candidateCapabilities(
      connection, ref, candidate, actorId, targetIdentity, capabilityContext === 'probe',
    );
    const capabilities = evidence ?? (reuseBinding ? decode(caps[0].capabilities) : []);
    return { resource: resource!, group, capabilities, targetIdentity, damengTarget,
      probedCandidate: evidence !== null, at: this.now().toISOString() };
  }

  private async assertDamengDecision(ref: Ref, context: TrustedContext, executor?: TargetIdentityExecutor): Promise<void> {
    const target = context.damengTarget;
    if (!target) return;
    rule(await target.isCurrent(), 'TRANSACTION_DEPENDENCY_CHANGED', 409);
    let identity: string | null;
    try {
      identity = await trustedTargetIdentity(executor ?? {
        execute: (sql, values) => this.pool().execute(sql, values as any[]),
      }, ref, target);
    } catch { throw new CapabilityEvidenceError('CAPABILITY_EVIDENCE_UNAVAILABLE'); }
    rule(identity === target.identity && target.isConnected(), 'TRANSACTION_DEPENDENCY_CHANGED', 409);
  }

  /** The exact evidence identity a bounded probe writes for this candidate. */
  private evidenceIdentity(
    ref: Ref, candidate: ResourceBindingCandidate, actorId: number, targetIdentity: string,
  ): CapabilityEvidenceIdentity {
    return {
      resource: ref, revision: candidate.revision,
      template_pins: candidate.template_pins,
      credential_ref: credentialReference(ref),
      target_identity: targetIdentity,
      actor_id: actorId,
      intent_digest: probeIntentDigest(candidate),
    };
  }

  /**
   * Read evidence for this exact candidate. A missing row is the only
   * "nothing was probed" answer; expired/corrupted evidence is a refusal, never
   * an implicit absence that would let a later step pretend it was verified.
   *
   * `recover` is used by the explicit probe only: it must be able to re-acquire
   * real facts when the stored row expired or is unparsable, so those two are
   * treated as "probe again" rather than a refusal. A storage error is not: an
   * unreadable store is still a failure, and an old row is never re-dated or
   * promoted to support.
   */
  private async candidateCapabilities(
    connection: Pick<BindingSqlConnection, 'execute'>, ref: Ref, candidate: ResourceBindingCandidate,
    actorId: number, targetIdentity: string, recover: boolean,
  ): Promise<Capability[] | null> {
    try {
      const record = await readCapabilityEvidence(
        connection as { execute: CapabilityEvidenceExecutor['execute'] },
        this.evidenceIdentity(ref, candidate, actorId, targetIdentity), this.now().getTime(),
      );
      return record?.capabilities ?? null;
    } catch (error) {
      if (recover && error instanceof CapabilityEvidenceError
        && (error.code === 'CAPABILITY_EVIDENCE_EXPIRED' || error.code === 'CAPABILITY_EVIDENCE_INVALID')) {
        return null;
      }
      throw error;
    }
  }

  private async resolve(ref: Ref, candidate: ResourceBindingCandidate, actorId: number, capabilityContext: CapabilityContext = 'binding') {
    const context = await this.context(ref, candidate, actorId, capabilityContext);
    const outcome = await resolveTemplateBinding(candidate, context, poolTemplatePort(this.pool()), this.deps.registry);
    if (outcome.kind !== 'template_resolution') fail('TEMPLATE_BINDING_LEGACY_CANDIDATE');
    const resolution = outcome as ResolvedTemplateBinding;
    const budget=discoveryBudget(resolution.templates);
    if(budget && budget.series_upper_bound>resolution.settings.max_series_per_resource)fail('TEMPLATE_BINDING_NOT_EXECUTABLE',422);
    return { context, resolution, plan: buildTemplateCollectionPlan(resolution) };
  }

  /** The dependency identity the receipt and the guard both compare. */
  dependencyDigest(context: TrustedContext, credentialRef: string): HashId {
    // Attribute observation timestamps are re-stamped on every inventory read;
    // hashing them would make two reads of unchanged state differ. Only the
    // values (with their source) are dependency identity.
    const attributes = Object.fromEntries(Object.entries(context.resource.attributes)
      .map(([name, attribute]) => [name, { value: attribute?.value ?? null, source: attribute?.source ?? null }]));
    return hash({
      resource: { type: context.resource.type, id: context.resource.id, attributes },
      group: context.group, capabilities: context.capabilities, credential_ref: credentialRef,
      // A target rewrite or credential rotation between trial and apply makes the
      // receipt's dependency identity differ, so the host refuses the stale trial.
      target_identity: context.targetIdentity,
    });
  }

  private items(resolution: ResolvedTemplateBinding): TemplateBindingItemView[] {
    return resolution.releases.flatMap(release => release.collectors.flatMap(collector => collector.items))
      .map(item => ({
        template_id: item.template_id, item_id: item.item_id, item_version: item.item_version,
        canonical_metric: item.canonical_metric, unit: item.unit, dimensions: item.dimensions,
        ...(item.interval_ms === undefined ? {} : { interval_ms: item.interval_ms }),
        release: item.release, release_ref: item.release_ref, collector_id: item.collector_id,
        implementation_id: item.implementation_id, enabled: item.enabled, decision: item.decision,
        capability: item.capability.status,
      }))
      .sort((left, right) => left.template_id.localeCompare(right.template_id)
        || left.item_id.localeCompare(right.item_id) || left.item_version - right.item_version);
  }

  async preview(actor: ActorContext, ref: Ref, body: unknown): Promise<TemplateBindingPreview> {
    await this.assertAccess(actor, ref, true);
    const candidate = this.candidate(ref, body);
    const { context, resolution, plan } = await this.resolve(ref, candidate, actor.userId);
    // The same trusted inventory the resolution saw; a fresh read would stamp
    // observed_at after `at` and make every applicability check look unknown.
    const at = context.at;
    const resource = context.resource;
    const releases = plan.releases.map(entry => {
      const release = this.deps.registry.get({ ...entry.release });
      return {
        release: entry.release, release_ref: entry.release_ref, interval_ms: entry.interval_ms,
        timeout_ms: entry.timeout_ms, collector_ids: entry.collector_ids, metric_keys: entry.metric_keys,
        requests_per_hour_estimate: entry.requests_per_hour_estimate,
        applicability: checkApplicability(release.package, resource as Resource, at),
      };
    });
    return {
      template: true, resource: ref, revision: candidate.revision,
      resolution_identity: plan.identity, executable: plan.executable, settings: resolution.settings,
      parameters: resolution.templates, releases, items: this.items(resolution), excluded: resolution.excluded,
      budget: plan.budget, plan,
    };
  }

  /** Exact historical settings; pending is never reported as effective without recorded evidence. */
  async readConfigurationAt(actor: ActorContext, ref: Ref, revision: number) {
    RefSchema.parse(ref);
    rule(Number.isSafeInteger(revision) && revision > 0, 'CONFIGURATION_HISTORY_REVISION', 400);
    if (!canReadResource(actor, ref)) fail('TEMPLATE_BINDING_FORBIDDEN', 403);
    const connection = await this.pool().getConnection();
    let reusable = true;
    try {
      await connection.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await connection.beginTransaction();
      const [lock] = await connection.query<RowDataPacket[]>('SELECT id FROM metric_policy_lock WHERE id = 1 FOR SHARE');
      rule(lock.length === 1, 'TEMPLATE_BINDING_STORE_UNAVAILABLE', 503);
      // Production requires the trusted current-read + actor row locks. No stale actor fallback.
      rule(this.deps.reloadOnLocked, 'TEMPLATE_BINDING_STORE_UNAVAILABLE', 503);
      await this.assertAccess(await this.deps.reloadOnLocked(actor, connection), ref, false, connection);
      const result = await readConfigurationHistory(connection, ref, revision);
      await this.assertAccess(await this.liveOn(actor, connection), ref, false, connection);
      await connection.commit();
      return result;
    } catch (error) {
      try { await connection.rollback(); } catch { reusable = false; connection.destroy(); }
      throw error;
    } finally { if (reusable) connection.release(); }
  }

  /** Read-only impact of removing exact published pins; never changes the binding. */
  async unbindPreview(actor: ActorContext, ref: Ref, body: unknown) {
    // The request actor is only an early denial. Do not query resource existence
    // until after the policy lock and a fresh authorization on that connection.
    RefSchema.parse(ref);
    if (!canManageResource(actor, ref)) fail('TEMPLATE_BINDING_FORBIDDEN', 403);
    const parsed = TemplateUnbindPreviewRequestSchema.safeParse(body);
    if (!parsed.success) throw new PolicyError('UNBIND_PREVIEW_INPUT_INVALID', 400);
    const connection = await this.pool().getConnection();
    let reusable = true;
    try {
      await connection.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await connection.beginTransaction();
      const [lock] = await connection.query<RowDataPacket[]>('SELECT id FROM metric_policy_lock WHERE id = 1 FOR SHARE');
      rule(lock.length === 1, 'TEMPLATE_BINDING_STORE_UNAVAILABLE', 503);
      const currentActor = this.deps.reloadOnLocked
        ? await this.deps.reloadOnLocked(actor, connection) : await this.liveOn(actor, connection);
      await this.assertAccess(currentActor, ref, true, connection);
      const [rows] = await connection.execute<RowDataPacket[]>('SELECT payload FROM metric_policy_bindings WHERE resource_key = ?', [refKey(ref)]);
      rule(rows.length === 1, 'UNBIND_PREVIEW_STALE', 409);
      const decoded = decodeBindingPayload(rows[0].payload);
      rule(decoded.kind === 'template_pending', 'UNBIND_PREVIEW_STALE', 409);
      if (decoded.kind !== 'template_pending') throw new PolicyError('UNBIND_PREVIEW_STALE', 409);
      rule(refKey(decoded.binding.resource) === refKey(ref)
        && decoded.binding.revision === parsed.data.expected_revision
        && decoded.pending.resolution_identity === parsed.data.expected_identity, 'UNBIND_PREVIEW_STALE', 409);
      // Pin rows may be retired concurrently outside the policy writer. Lock
      // each immutable snapshot through the analysis so the answer has one
      // coherent version view, or fail closed if a row has disappeared.
      for (const pin of decoded.binding.template_pins) {
        const [versions] = await connection.execute<RowDataPacket[]>(
          'SELECT template_id FROM metric_template_versions WHERE template_id = ? AND version = ? FOR SHARE',
          [pin.template_id, pin.version]);
        rule(versions.length === 1, 'UNBIND_PREVIEW_VERSION_MISSING', 409);
      }
      const result = await analyzeUnbindImpact(decoded.binding, parsed.data.remove_pins,
        new MySqlTemplateRepository(connectionTemplatePool(connection)));
      const decision = (entry: { pin: TemplatePin; item_id: string; item_version: number }) => {
        const matches = (item: { pin: TemplatePin; item_id: string; item_version: number }) =>
          stable(item.pin) === stable(entry.pin) && item.item_id === entry.item_id && item.item_version === entry.item_version;
        const excluded = decoded.pending.plan.excluded.find(matches);
        if (excluded) return excluded.decision;
        if (decoded.pending.plan.releases.some(release => release.steps.some(step => step.items.some(matches)))) return 'collect' as const;
        return 'unknown' as const;
      };
      const items = result.removed_items.map(item => ({ ...item, snapshot_decision: decision(item),
        remaining_providers: item.remaining_providers.map(provider => ({ ...provider, snapshot_decision: decision(provider) })) }));
      await this.assertAccess(await this.liveOn(actor, connection), ref, true, connection);
      await connection.commit();
      return { resource: ref, revision: decoded.binding.revision,
        resolution_identity: decoded.pending.resolution_identity, ...result, removed_items: items };
    } catch (error) {
      try { await connection.rollback(); } catch { reusable = false; connection.destroy(); }
      throw error;
    } finally { if (reusable) connection.release(); }
  }

  private usesRebindEvidence(payload: unknown, revision: number): boolean {
    const decoded = decodeBindingPayload(payload);
    if (this.isDisabledBinding(decoded, revision)) return true;
    // The host has staged this rebind on its own locked connection. Keep using
    // the same candidate evidence through trigger staging and final authorization.
    return decoded.kind === 'template_pending' && decoded.binding.revision === revision + 1
      && decoded.pending.base_revision === revision && decoded.application.status === 'pending'
      && decoded.effective?.source === 'template' && decoded.effective.revision === revision
      && !decoded.effective.plan.settings.enabled && decoded.effective.plan.releases.length === 0;
  }

  private isDisabledBinding(decoded: ReturnType<typeof decodeBindingPayload>, revision: number): boolean {
    return decoded.kind === 'template_pending' && decoded.binding.revision === revision
      && decoded.binding.overrides.enabled === 'disable' && !decoded.pending.plan.settings.enabled
      && (decoded.binding.template_pins.length > 0
        || (decoded.application.status === 'applied' && decoded.application.applied_revision === revision));
  }

  private async assertProbeRevision(executor: Pick<BindingSqlConnection, 'execute'>, candidate: ResourceBindingCandidate) {
    const [rows] = await executor.execute(
      'SELECT payload AS stopped_payload FROM metric_policy_bindings WHERE resource_key = ? LIMIT 1', [refKey(candidate.resource)],
    ) as unknown as [RowDataPacket[], unknown];
    if (!rows[0]) {
      rule(candidate.revision === 0, 'TRANSACTION_REVISION_CONFLICT', 409);
      return;
    }
    const active = decodeBindingPayload(rows[0].stopped_payload);
    rule(active.kind === 'template_pending' && active.binding.revision === candidate.revision
      && refKey(active.binding.resource) === refKey(candidate.resource),
      'TEMPLATE_BINDING_ALREADY_BOUND', 409);
  }

  /**
   * Capability acquisition for an exact first binding or native revision.
   *
   * This is deliberately not the formal trial: it only runs bounded read-only
   * requests through already registered implementations, pinned versions and a
   * trusted applicable target, and it persists the capability facts it actually
   * observed. It never writes a binding, revision, receipt, audit or applied
   * marker, and it never accepts a client-reported capability. The original
   * activation predicate still decides whether the resulting preview/trial may
   * enable anything.
   */
  async probe(actor: ActorContext, ref: Ref, body: unknown): Promise<TemplateProbeResult> {
    await this.assertAccess(actor, ref, true);
    const candidate = this.candidate(ref, body);
    const pool = this.pool();
    const reader: Pick<BindingSqlConnection, 'execute'> = {
      execute: (sql, values) => pool.execute(sql, values as any[]) as Promise<[unknown, unknown]>,
    };
    await this.assertProbeRevision(reader, candidate);

    // Parameters/settings come from the exact pins; capabilities still come only
    // from the real probe below. The request cannot report support. Stored
    // evidence is read for the storage-error distinction only: an expired or
    // corrupt row must never stop the explicit re-probe that replaces it.
    const { context, resolution } = await this.resolve(ref, candidate, actor.userId, 'probe');
    if (context.resource.attributes['db.engine']?.value === 'dameng' && !context.damengTarget) {
      fail('TEMPLATE_BINDING_PROBE_FAILED', 422);
    }
    const selection = this.probeSelection(resolution);
    if (selection.length === 0) fail('TEMPLATE_BINDING_NOT_EXECUTABLE', 422);

    const reservation = await new MysqlScheduleStore(this.pool(), this.deps.registry).reserve(ref);
    if (!reservation) fail('TEMPLATE_BINDING_BUSY', 409);
    const authorize = async () => { await this.assertAccess(await this.live(actor), ref, true); };
    const verifyCandidate = async (executor: Pick<BindingSqlConnection, 'execute'>) => {
      await this.assertProbeRevision(executor, candidate);
      if (context.damengTarget) {
        await this.assertDamengDecision(ref, context, executor);
        return;
      }
      let currentIdentity: string | null;
      try { currentIdentity = await trustedTargetIdentity(executor, ref); }
      catch { throw new CapabilityEvidenceError('CAPABILITY_EVIDENCE_UNAVAILABLE'); }
      rule(currentIdentity === context.targetIdentity, 'TRANSACTION_DEPENDENCY_CHANGED', 409);
    };
    // Evidence persistence runs on the writer's own connection; the live grant is
    // re-read there after every wait (admission, pool, row lock, commit).
    const authorizeOn = async (executor?: Pick<BindingSqlConnection, 'execute'>) => {
      const readActor = () => executor ? this.liveOn(actor, executor) : this.live(actor);
      await this.assertAccess(await readActor(), ref, true, executor);
      await verifyCandidate(executor ?? reader);
      // The candidate checks can wait on MySQL or target identity. Re-read the
      // grant after them, with no further candidate IO before returning.
      if (!canManageResource(await readActor(), ref)) fail('TEMPLATE_BINDING_FORBIDDEN', 403);
    };
    let executed: Array<{ release_ref: string; result: PackageResult }>;
    try {
      await authorize();
      await verifyCandidate(reader);
      executed = await this.probeExecute(ref, context, resolution, selection, authorize);
    } finally {
      await reservation.release();
    }
    await authorize();
    await this.assertDamengDecision(ref, context);

    const capabilities = this.probeCapabilities(ref, resolution, executed);
    // A successful filesystem read without a usable sample is evidence about
    // this candidate. Keep it so old support cannot fill that gap next time.
    // Unknown caused solely by a failed read still stores no evidence.
    if (!capabilities.some(capability => capability.status !== 'unknown'
      || capability.basis.some(entry => entry.evidence === FILESYSTEM_SAMPLE_UNAVAILABLE))) {
      fail('TEMPLATE_BINDING_PROBE_FAILED', 422);
    }
    const probedAt = this.now().toISOString();
    const expires = Math.min(
      Date.parse(probedAt) + CAPABILITY_EVIDENCE_TTL_MS,
      ...capabilities.map(capability => Date.parse(capability.valid_until)),
    );
    // An already-expired result enables nothing; it is never stored as evidence.
    if (!(expires > Date.parse(probedAt))) fail('TEMPLATE_BINDING_PROBE_FAILED', 422);

    const written = await writeCapabilityEvidence({
      ...this.evidenceIdentity(ref, candidate, actor.userId, context.targetIdentity),
      capabilities, probed_at: probedAt,
      expires_at: new Date(expires).toISOString(),
    }, { pool: this.deps.pool, authorize: authorizeOn });

    return {
      template: true, resource: ref, revision: candidate.revision,
      probed_at: written.record.probed_at, expires_at: written.record.expires_at,
      capabilities: written.record.capabilities,
    };
  }

  /** One bounded read per release; only items the resolution did not disable/reject. */
  private probeSelection(resolution: ResolvedTemplateBinding): Array<{
    release: ResolvedTemplateBinding['releases'][number]['release'];
    release_ref: string;
    collector_ids: string[];
    metric_keys: string[];
  }> {
    const selection: Array<{
      release: ResolvedTemplateBinding['releases'][number]['release'];
      release_ref: string;
      collector_ids: string[];
      metric_keys: string[];
    }> = [];
    for (const release of resolution.releases) {
      const items = release.collectors.flatMap(collector => collector.items)
        .filter(item => item.decision !== 'disabled' && item.decision !== 'unsupported');
      if (items.length === 0) continue;
      selection.push({
        release: { ...release.release }, release_ref: release.release_ref,
        collector_ids: [...new Set(items.map(item => item.collector_id))].sort(),
        metric_keys: [...new Set(items.map(item => metricKey(item.canonical_metric)))].sort(),
      });
    }
    return selection;
  }

  /**
   * The real read-only requests, one exact release at a time through the accepted
   * runner. The live grant is re-read before every actual request and after each
   * release returns, so a revocation cannot leave a read or its evidence behind.
   */
  private async probeExecute(
    ref: Ref,
    context: TrustedContext,
    resolution: ResolvedTemplateBinding,
    selection: ReturnType<TemplateBindingService['probeSelection']>,
    authorize: () => Promise<void>,
  ): Promise<Array<{ release_ref: string; result: PackageResult }>> {
    const access = await this.deps.access.resolve(ref, context.damengTarget ? context.resource : undefined);
    if (access.resource.type !== ref.type || access.resource.id !== String(ref.id)) {
      fail('TEMPLATE_BINDING_PROBE_FAILED', 422);
    }
    await authorize();
    await this.assertDamengDecision(ref, context);
    if (context.damengTarget) rule(getDamengTarget(access.resource) === context.damengTarget, 'TRANSACTION_DEPENDENCY_CHANGED', 409);
    const settings = resolution.settings;
    const results: Array<{ release_ref: string; result: PackageResult }> = [];
    for (const entry of selection) {
      const result = await runPackage(this.deps.registry, {
        package: { ...entry.release }, credential_ref: access.credential_ref,
        overrides: {
          enabled: settings.enabled, interval_ms: settings.interval_ms, timeout_ms: settings.timeout_ms,
          stale_after_ms: settings.stale_after_ms, max_counter_gap_ms: settings.max_counter_gap_ms,
          max_rows: settings.max_rows,
        },
      }, {
        ...access, binding_id: refKey(ref),
        attempt_id: `template-probe:${refKey(ref)}:${resolution.revision}:${entry.release_ref}`,
        config_revision: Math.max(resolution.revision, 1), observed_at: this.now().toISOString(),
        clock: () => this.now().toISOString(), collector_ids: entry.collector_ids, metric_keys: entry.metric_keys,
        before_request: async () => { await authorize(); await access.assertCurrent?.(); },
      });
      // After the IO, before another release can reach the target.
      await authorize();
      await this.assertDamengDecision(ref, context);
      results.push({ release_ref: entry.release_ref, result });
    }
    return results;
  }

  /** Exactly the probed item metrics/methods for this resource; nothing invented. */
  private probeCapabilities(
    ref: Ref,
    resolution: ResolvedTemplateBinding,
    executed: Array<{ release_ref: string; result: PackageResult }>,
  ): Capability[] {
    const wanted = new Map<string, ResolvedTemplateItem>();
    for (const release of resolution.releases) {
      for (const collector of release.collectors) {
        for (const item of collector.items) {
          if (item.decision === 'disabled' || item.decision === 'unsupported') continue;
          wanted.set(`${release.release_ref}|${metricKey(item.canonical_metric)}|${item.method}`, item);
        }
      }
    }
    const seen = new Map<string, Capability>();
    for (const { release_ref, result } of executed) {
      for (const capability of result.capabilities) {
        if (capability.resource_id !== String(ref.id)) continue;
        const key = `${metricKey(capability.metric)}|${capability.method}`;
        const item = wanted.get(`${release_ref}|${key}`);
        if (!item) continue;
        if (capability.status === 'supported' && filesystemDiscoveryImplementations.has(item.implementation_id)
          && !result.observations.some(({ observation }) => observation.resource_type === ref.type
            && observation.resource_id === String(ref.id) && observation.source.collector_id === item.collector_id
            && observation.versions.package_id === item.release.id && observation.versions.package_version === item.release.version
            && observation.versions.config_revision === Math.max(resolution.revision, 1)
            && metricKey(observation.metric) === metricKey(item.canonical_metric) && observation.unit === item.unit
            && observation.value != null && observation.quality.status === 'good')) {
          seen.set(key, { ...capability, status: 'unknown',
            basis: [...capability.basis, { kind: 'method', evidence: FILESYSTEM_SAMPLE_UNAVAILABLE }] });
        } else seen.set(key, capability);
      }
    }
    return [...seen.values()].sort((left, right) =>
      (metricKey(left.metric) < metricKey(right.metric) ? -1 : metricKey(left.metric) > metricKey(right.metric) ? 1 : 0)
      || (left.method < right.method ? -1 : left.method > right.method ? 1 : 0));
  }

  /** Unit pairs declared by the mapping that produced each item's metric. */
  private unitChecks(plan: TemplateCollectionPlan): Map<string, { input_unit: string; output_unit: string }> {
    const checks = new Map<string, { input_unit: string; output_unit: string }>();
    for (const entry of plan.releases) {
      const release = this.deps.registry.get({ ...entry.release });
      for (const collector of release.package.collectors) for (const mapping of collector.mappings) {
        checks.set(`${entry.release_ref}|${collector.id}|${metricKey(mapping.metric)}`,
          { input_unit: mapping.input_unit, output_unit: mapping.output_unit });
      }
    }
    return checks;
  }

  /**
   * Execute the template plan against the live target, read-only. One exact
   * release at a time through the existing runner, restricted to the plan's own
   * collector and metric selection; nothing is persisted.
   */
  private async execute(ref: Ref, context: TrustedContext, plan: TemplateCollectionPlan, revision: number,
    authorize: () => Promise<void>) {
    const access = await this.deps.access.resolve(ref, context.damengTarget ? context.resource : undefined);
    if (access.resource.type !== ref.type || access.resource.id !== String(ref.id)) fail('TEMPLATE_BINDING_TRIAL_FAILED', 422);
    // Resolving the credential may have waited; the grant that read it is not
    // necessarily the grant that issues the first request.
    await authorize();
    await this.assertDamengDecision(ref, context);
    if (context.damengTarget) rule(getDamengTarget(access.resource) === context.damengTarget, 'TRANSACTION_DEPENDENCY_CHANGED', 409);
    const settings = plan.settings;
    const results: Array<{ release_ref: string; result: PackageResult }> = [];
    for (const release of plan.releases) {
      if (release.steps.length === 0) continue;
      const result = await runPackage(this.deps.registry, {
        package: { ...release.release }, credential_ref: access.credential_ref,
        overrides: { enabled: settings.enabled, interval_ms: settings.interval_ms, timeout_ms: settings.timeout_ms,
          stale_after_ms: settings.stale_after_ms, max_counter_gap_ms: settings.max_counter_gap_ms, max_rows: settings.max_rows },
      }, {
        ...access, binding_id: refKey(ref), attempt_id: `template-trial:${refKey(ref)}:${revision}:${release.release_ref}`,
        // The candidate names base 0 for a first binding, but no observation is
        // ever recorded at revision 0: the trial belongs to target revision 1.
        config_revision: Math.max(revision, 1), observed_at: this.now().toISOString(),
        clock: () => this.now().toISOString(), collector_ids: release.collector_ids, metric_keys: release.metric_keys,
        item_intervals_ms: itemIntervals([release]),
        // Every actual read (including an adapter's additional reads and retries)
        // runs on a freshly re-read grant, never on the one that started the trial.
        before_request: async () => { await authorize(); await access.assertCurrent?.(); },
      });
      // After the IO, before any further release can reach the target.
      await authorize();
      await this.assertDamengDecision(ref, context);
      results.push({ release_ref: release.release_ref, result });
    }
    return results;
  }

  async trial(actor: ActorContext, ref: Ref, body: unknown, rollout = false): Promise<TemplateTrialResult> {
    await this.assertAccess(actor, ref, true);
    const candidate = this.candidate(ref, body);
    const receiptId = (body as { receipt_id?: unknown }).receipt_id;
    if (typeof receiptId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(receiptId)) fail('TEMPLATE_BINDING_INPUT_INVALID');
    const { context, resolution, plan } = await this.resolve(ref, candidate, actor.userId, rollout ? 'candidate' : 'binding');
    const disabled = candidate.overrides.enabled === 'disable' && !plan.settings.enabled;
    if (!disabled && (!plan.executable || (context.resource.attributes['db.engine']?.value === 'dameng' && !context.damengTarget))) {
      fail('TEMPLATE_BINDING_NOT_EXECUTABLE', 422);
    }

    const reservation = await new MysqlScheduleStore(this.pool(), this.deps.registry).reserve(ref);
    if (!reservation) fail('TEMPLATE_BINDING_BUSY', 409);
    // Taking a lock, waiting on a resolution or issuing a read can all span a
    // revocation; every one of them re-reads the trusted session and boundary.
    const authorize = async () => { await this.assertAccess(await this.live(actor), ref, true); };
    // The persistence boundary runs on the writer's own connection (no second
    // pool connection while its transaction is open).
    const authorizeOn = async (executor?: Pick<BindingSqlConnection, 'execute'>) => {
      const current = executor ? await this.liveOn(actor, executor) : await this.live(actor);
      await this.assertAccess(current, ref, true, executor);
      await this.assertDamengDecision(ref, context, executor);
    };
    let results: Awaited<ReturnType<TemplateBindingService['execute']>>;
    try {
      await authorize();
      results = disabled ? [] : await this.execute(ref, context, plan, candidate.revision, authorize);
    } finally {
      await reservation!.release();
    }
    // The receipt is the persisted result of those reads: never write it on a
    // grant that no longer holds.
    await authorize();
    await this.assertDamengDecision(ref, context);

    type Observation = PackageResult['observations'][number]['observation'];
    const observations = new Map<string, Observation[]>();
    const attemptIds = new Map<string, string[]>();
    for (const { release_ref, result } of results) {
      for (const { observation } of result.observations) {
        const key = `${release_ref}|${observation.source.collector_id}|${metricKey(observation.metric)}`;
        const series = observations.get(key) ?? [];
        series.push(observation);
        observations.set(key, series);
      }
      for (const attempt of result.attempts) {
        const key = `${release_ref}|${attempt.collector_id}`;
        attemptIds.set(key, [...(attemptIds.get(key) ?? []), attempt.id]);
      }
    }
    const units = this.unitChecks(plan);
    const samples: TemplateTrialSample[] = [];
    let requiredSampleMissing = false;
    const evidence = this.items(resolution).map(item => {
      const collectorKey = `${item.release_ref}|${item.collector_id}`;
      const key = `${collectorKey}|${metricKey(item.canonical_metric)}`;
      const unitCheck = units.get(key);
      const itemAttemptIds = attemptIds.get(collectorKey) ?? [];
      let firstPhases: TrialReceiptItem['phases'] | undefined;
      let qualifiedPhases: TrialReceiptItem['phases'] | undefined;
      for (const observation of observations.get(key) ?? []) {
        const phases = {
          read: itemAttemptIds.includes(observation.source.attempt_id),
          transform: Boolean(observation.versions.transform_version),
          unit: unitCheck !== undefined && unitCheck.output_unit === item.unit,
        };
        firstPhases ??= phases;
        // A required item needs one fully valid observation. Keep diagnostics
        // for the other dimensions without using them to qualify the receipt.
        if (phases.read && phases.transform && phases.unit && observation.value != null && observation.quality.status === 'good') {
          qualifiedPhases ??= phases;
        }
        samples.push({
          template_id: item.template_id, item_id: item.item_id, item_version: item.item_version,
          metric: item.canonical_metric, value: observation.value, unit: observation.unit,
          ...(Object.keys(observation.dimensions).length > 0 ? { dimensions: observation.dimensions } : {}),
          observed_at: observation.observed_at, quality: observation.quality,
          read: { collector_id: item.collector_id, attempt_ids: itemAttemptIds,
            status: observation.value === null ? 'no_value' : 'succeeded' },
          transform: { version: observation.versions.transform_version },
          unit_check: unitCheck ?? { input_unit: item.unit, output_unit: observation.unit },
        });
      }
      if (item.decision === 'collect' && !qualifiedPhases) requiredSampleMissing = true;
      return {
        template_id: item.template_id, item_id: item.item_id, item_version: item.item_version,
        status: 'qualified' as const,
        optional: item.decision === 'disabled',
        phases: qualifiedPhases ?? firstPhases ?? { read: false, transform: false, unit: false },
      };
    });

    const decisions = results.map(entry => entry.result.decision);
    const diagnostics = {
      trial: true as const, persisted: false as const,
      decision: disabled && candidate.template_pins.length > 0 ? 'disabled' as const
        : decisions.length === 0 ? 'unsupported' as const
        : decisions.every(value => value === 'attempted') ? 'attempted' as const : decisions[0],
      samples, attempts: results.flatMap(entry => entry.result.attempts),
      releases: results.map(entry => ({ release_ref: entry.release_ref, decision: entry.result.decision })),
    };
    // A diagnostic result still describes every attempted phase. Only a trial
    // with a valid sample for every required item can authorize publication.
    if (requiredSampleMissing) {
      const items = evidence.map(({ template_id, item_id, item_version, phases }) =>
        ({ template_id, item_id, item_version, phases }));
      return {
        ...diagnostics, receipt_id: '', expires_at: this.now().toISOString(),
        resolution_identity: templateResolutionIdentity(resolution), items,
        optional_exclusions: evidence.filter(item => item.optional)
          .map(({ template_id, item_id, item_version }) => ({ template_id, item_id, item_version })),
      };
    }

    const dependencyDigest = this.dependencyDigest(context, credentialReference(ref));
    const issued = await issueTrialReceipt({ resource: ref, candidate, receipt_id: receiptId }, {
      context, dependencyDigest, templates: poolTemplatePort(this.pool()), registry: this.deps.registry,
      evidence: { read: async () => evidence }, now: () => this.now().toISOString(), ttlMs: TRIAL_RECEIPT_TTL_MS,
    });
    const written = await writeTrialReceipt(
      { receipt_id: issued.receipt_id, payload: { ...issued.payload, sample_policy: REQUIRED_GOOD_TRIAL_SAMPLE_POLICY } },
      { pool: this.deps.pool, authorize: authorizeOn });
    if (written.kind === 'collision') fail('TEMPLATE_BINDING_RECEIPT_INVALID', 409);

    return {
      ...diagnostics,
      receipt_id: issued.receipt_id, expires_at: issued.payload.expires_at,
      resolution_identity: issued.payload.resolution_identity,
      items: issued.payload.items,
      optional_exclusions: issued.payload.optional_exclusions
        .map(({ template_id, item_id, item_version }) => ({ template_id, item_id, item_version })),
    };
  }

  /**
   * Hand the raw candidate and its receipt to the accepted host. The host owns
   * the lock, the three identities, the CAS and the audit; this method supplies
   * only trusted reads bound to the host's own connection.
   */
  async apply(actor: ActorContext, ref: Ref, body: unknown, rollout = false): Promise<BindingApplicationOutcome> {
    await this.assertAccess(actor, ref, true);
    const candidate = this.candidate(ref, body);
    const input = body as { receipt_id?: unknown; caller_key?: unknown };
    if (typeof input.receipt_id !== 'string' || typeof input.caller_key !== 'string') fail('TEMPLATE_BINDING_INPUT_INVALID');
    // A session revoked inside the locked boundary is re-authentication, not a
    // generic host failure; keep that error to surface it unchanged.
    let authError: unknown;
    const store = new MysqlPolicyStore(this.deps.pool, {
      trustedInputs: connection => this.trustedInputs(connection, actor, candidate, input.caller_key as string,
        rollout ? 'candidate' : 'binding', error => { authError = error; }),
      trustedNow: () => this.now().toISOString(),
      registry: this.deps.registry,
    });
    try {
      return await store.templateGateway().apply({
        resource: ref, candidate, receipt_id: input.receipt_id, caller_key: input.caller_key,
      });
    } catch (error) {
      if (authError !== undefined) throw authError;
      throw error;
    }
  }

  /**
   * The host's trusted reads. `mandatoryItems` is every item of the pinned
   * immutable versions: the converted templates never contain an item that was
   * not resolved to a collectable capability, so all of them are required.
   */
  private trustedInputs(connection: BindingSqlConnection, actor: ActorContext, candidate: ResourceBindingCandidate, callerKey: string,
    capabilityContext: CapabilityContext, onAuthError?: (error: unknown) => void): TrustedBindingInputs {
    const versions = new MySqlTemplateRepository(connectionTemplatePool(connection));
    let persistCandidateCapabilities = capabilityContext === 'candidate';
    return {
      requireGoodTrialSamples: true,
      get persistCandidateCapabilities() { return persistCandidateCapabilities; },
      stageTriggers: async (targetRevision, resolutionIdentity) => {
        const live = await this.contextOn(connection, candidate.resource, candidate, actor.userId, capabilityContext);
        const resolved = await resolveTemplateBinding(candidate, live, versions, this.deps.registry);
        if (resolved.kind !== 'template_resolution') throw new Error('TRIGGER_INPUT_INVALID');
        // No trigger table dependency for templates that declare no triggers.
        if (!resolved.triggers.some(entry => entry.refs.length)) return;
        const rules = await resolveTriggerRules(resolved, mysqlTriggerCatalog(connection), versions);
        if (rules.plan_identity !== resolutionIdentity) throw new Error('TRIGGER_RESOLUTION_MISMATCH');
        await stageTriggerSnapshot(connection, compileTriggerSnapshot({ ...rules, config_revision: targetRevision }));
        const auth = this.deps.reloadOnLocked
          ? await this.deps.reloadOnLocked(actor, connection) : await this.liveOn(actor, connection);
        await this.assertAccess(auth, candidate.resource, true, connection);
      },
      authorize: async resource => {
        const target = RefSchema.parse({ type: resource.type, id: Number(resource.id) });
        // The host calls this after its own row lock, and again after every
        // asynchronous read. Both answers come from a live grant, never from the
        // actor snapshot that opened the request.
        let current: ActorContext;
        try { current = this.deps.reloadOnLocked
          ? await this.deps.reloadOnLocked(actor, connection) : await this.liveOn(actor, connection); }
        catch (error) { onAuthError?.(error); throw error; }
        const live = await this.contextOn(connection, target, candidate, actor.userId, capabilityContext);
        const dep = this.dependencyDigest(live, credentialReference(target));
        return {
          allowed: canManageResource(current, target) && await this.ownsOperation(connection, actor, callerKey),
          cancelled: false,
          dependency_digest: dep,
        };
      },
      applicationContext: async resource => {
        const target = RefSchema.parse({ type: resource.type, id: Number(resource.id) });
        const context = await this.contextOn(connection, target, candidate, actor.userId, capabilityContext);
        persistCandidateCapabilities = capabilityContext === 'candidate' || context.probedCandidate === true;
        return { resource: context.resource, group: context.group, capabilities: context.capabilities, at: context.at,
          actor_id: actor.userId };
      },
      /**
       * Every item this exact configuration must prove. An explicitly disabled
       * setting or metric is not a required item: it never enters the plan, so
       * demanding trial evidence for it would make an honest disable impossible.
       * The set is derived from the trusted resolution (same pins, group and
       * capabilities as the enable decision), never from the request body.
       */
      mandatoryItems: async resource => {
        const target = RefSchema.parse({ type: resource.type, id: Number(resource.id) });
        const live = await this.contextOn(connection, target, candidate, actor.userId, capabilityContext);
        const outcome = await resolveTemplateBinding(candidate, live, versions, this.deps.registry);
        if (outcome.kind !== 'template_resolution') throw new Error('TEMPLATE_BINDING_LEGACY_CANDIDATE');
        const items: Array<{ template_id: string; item_id: string; item_version: number }> = [];
        for (const release of outcome.releases) for (const collector of release.collectors) {
          for (const item of collector.items) {
            if (item.decision === 'disabled') continue;
            items.push({ template_id: item.template_id, item_id: item.item_id, item_version: item.item_version });
          }
        }
        const disabled = candidate.overrides.enabled === 'disable' && !outcome.settings.enabled;
        if (items.length === 0 && !disabled) throw new Error('TEMPLATE_BINDING_NOT_EXECUTABLE');
        return items;
      },
      templateVersions: () => versions,
    };
  }

  /**
   * Publish a compatible version for this resource. The whole sequence is one
   * transaction, and the live grant is re-read after the read-only analysis and
   * before every write (item version, draft, version, current pointer), so a
   * revocation leaves no partial publication behind.
   */
  async repin(actor: ActorContext, ref: Ref, templateId: string): Promise<TemplateRepinResult> {
    await this.assertAccess(actor, ref, true);
    const authorize = async (executor?: Pick<BindingSqlConnection, 'execute'>): Promise<ActorContext> => {
      const current = executor ? await this.liveOn(actor, executor) : await this.live(actor);
      await this.assertAccess(current, ref, true, executor);
      return current;
    };
    const resource = await this.inventory(ref);
    if (!resource) fail('TEMPLATE_BINDING_RESOURCE_NOT_FOUND', 404);
    const publication = this.deps.templatePublication ?? mysqlTemplatePublication(this.pool());
    return publication.transaction(repository => repinTemplateVersion({
      repository, registry: this.deps.registry, templateId, resource,
      at: this.now().toISOString(), requestId: actor.requestId, actor, authorize,
    }), async connection => { await authorize(connection); });
  }

  /** Existing atomic audit is the operation's principal authority; no second journal. */
  private async ownsOperation(executor: Pick<BindingSqlConnection, 'execute'>, actor: ActorContext, key: string): Promise<boolean> {
    const [rows] = await executor.execute(`SELECT JSON_EXTRACT(a.payload,'$.actor_id') AS operation_actor
      FROM metric_policy_operations o LEFT JOIN metric_policy_audit a
      ON a.target=o.resource_key AND JSON_UNQUOTE(JSON_EXTRACT(a.payload,'$.request_id'))=CONVERT(o.caller_key USING utf8mb4)
      AND JSON_UNQUOTE(JSON_EXTRACT(a.payload,'$.action'))='template_binding.apply'
      WHERE o.caller_key=? LIMIT 2`, [key]) as unknown as [RowDataPacket[], unknown];
    return rows.length === 0 || (rows.length === 1 && Number(rows[0].operation_actor) === actor.userId);
  }

  /**
   * The native host's own operation record for one caller key. It is written in
   * the same transaction as the binding revision and its audit, so a committed
   * row is proof that intent was applied. A row for another resource is reported
   * absent (never disclosed), and the live grant is re-read after the read so a
   * revocation that lands during the query is still refused.
   */
  async operation(actor: ActorContext, ref: Ref, callerKey: string): Promise<TemplateOperationState> {
    await this.assertAccess(actor, ref, false);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(callerKey)) fail('TEMPLATE_BINDING_INPUT_INVALID');
    const [rows] = await this.pool().execute<RowDataPacket[]>(
      `SELECT o.resource_key, o.target_revision, o.candidate_digest, o.resolution_identity, o.status,
          JSON_EXTRACT(a.payload,'$.actor_id') AS operation_actor
         FROM metric_policy_operations o LEFT JOIN metric_policy_audit a
         ON a.target=o.resource_key AND JSON_UNQUOTE(JSON_EXTRACT(a.payload,'$.request_id'))=CONVERT(o.caller_key USING utf8mb4)
         AND JSON_UNQUOTE(JSON_EXTRACT(a.payload,'$.action'))='template_binding.apply'
         WHERE o.caller_key = ? LIMIT 2`, [callerKey]);
    // Authorize the very snapshot being returned, including missing/ambiguous audit ownership.
    // A separate ownership read permits absent → foreign commit between statements.
    if (rows.length > 0 && (rows.length !== 1 || rows[0].operation_actor == null || Number(rows[0].operation_actor) !== actor.userId)) {
      fail('TEMPLATE_BINDING_FORBIDDEN', 403);
    }
    // Decimal keys are binary in DDL; compare their UTF-8 text.
    const row = rows.find(candidate => String(candidate.resource_key) === refKey(ref));
    // A revoke that lands while the row is being read must not return its facts.
    await this.assertAccess(await this.live(actor), ref, false);
    if (!row) return { state: 'absent', operation: null };
    const rawStatus = String(row.status);
    const status = rawStatus === 'committed' ? 'committed' as const
      : rawStatus === 'unknown' ? 'unknown' as const : 'pending' as const;
    return { state: status === 'committed' ? 'committed' : 'pending', operation: {
      resource: ref, target_revision: Number(row.target_revision),
      candidate_digest: String(row.candidate_digest) as HashId,
      resolution_identity: String(row.resolution_identity) as HashId, status,
    } };
  }

  /** Read one binding row through the shared codec; a template row keeps its own shape. */
  async status(actor: ActorContext, ref: Ref): Promise<TemplateBindingStatus> {
    await this.assertAccess(actor, ref, false);
    const pool = this.pool();
    const [rows] = await pool.execute<RowDataPacket[]>(
      'SELECT payload FROM metric_policy_bindings WHERE resource_key = ?', [refKey(ref)]);
    if (!rows[0]) {
      return { source: 'unbound', revision: null, application: null, template_pins: [], pending: null,
        configuration: null, effective: null, published_at: null };
    }
    const decoded = decodeBindingPayload(rows[0].payload);
    const configuration = { overrides: decoded.binding.overrides, group_id: decoded.binding.group_id };
    if (decoded.kind !== 'template_pending') throw new PolicyError('POLICY_BINDING_INVALID', 409);
    const effective = decoded.effective;
    let effectiveStatus: TemplateBindingStatus['effective'] = null;
    if (effective?.source === 'template') {
      const pins = effective.plan.parameters.map(entry => entry.pin);
      const sameRevision = effective.revision === decoded.binding.revision
        && effective.resolution_identity === decoded.pending.resolution_identity;
      let appliedBinding: ResourceBindingCandidate | undefined;
      if (sameRevision) appliedBinding = decoded.binding;
      else {
        // Applied values remain available from the carried plan if a historical
        // row predates the audit, is unreadable, or does not match this identity.
        try {
          const archive = await readArchivedTemplateBinding(pool, ref, effective.revision, effective.resolution_identity);
          if (archive && stable(archive.settings) === stable(effective.plan.settings)
            && stable(archive.binding.template_pins) === stable(pins)) appliedBinding = archive.binding;
        } catch { /* No historical binding facts to project. */ }
        await this.assertAccess(await this.live(actor), ref, false);
      }
      effectiveStatus = { source: 'template', revision: effective.revision, resolution_identity: effective.resolution_identity,
        template_pins: pins, interval_ms: effective.plan.settings.interval_ms,
        configuration: effectiveTemplateConfiguration(effective.plan, appliedBinding),
      };
    } else if (effective) {
      // The shared codec validates `resolved` as the authoritative legacy shape.
      effectiveStatus = { source: 'package', revision: effective.revision, resolution_identity: null,
        configuration: effectivePackageConfiguration(effective.resolved as unknown as Resolved, ref),
      };
    }
    return {
      source: 'template', revision: decoded.pending.target_revision, application: decoded.application,
      template_pins: decoded.binding.template_pins, pending: decoded.pending, configuration,
      effective: effectiveStatus,
      published_at: decoded.published_at,
    };
  }
}

/** Stable mapping for the route layer; never a driver message. */
export const templateBindingErrorStatus = (error: unknown): { status: number; code: string } | null => {
  if (error instanceof TemplateBindingError) return { status: error.status, code: error.code };
  if (error instanceof CapabilityEvidenceError) {
    // Corrupt/expired evidence is a refusal, never a silent "absent": the caller
    // must re-probe or fix the store instead of enabling from stale facts.
    return { status: 503, code: error.code };
  }
  if (error instanceof PolicyError) return { status: error.status, code: error.code };
  // The accepted guard's refusals are business answers: a permission refusal,
  // a stale revision/operation key, a changed dependency or an expired/consumed
  // receipt. None of them may collapse into a 500 the client would retry blindly.
  if (error instanceof BindingTransactionError) {
    if (error.code === 'TRANSACTION_FORBIDDEN') return { status: 403, code: 'TEMPLATE_BINDING_FORBIDDEN' };
    if (error.code === 'TRANSACTION_INPUT_INVALID') return { status: 400, code: error.code };
    if (error.code === 'TRANSACTION_AUTH_UNAVAILABLE' || error.code === 'TRANSACTION_OPERATION_UNAVAILABLE') {
      return { status: 503, code: error.code };
    }
    if (error.code.startsWith('TRANSACTION_RECEIPT_')) return { status: 422, code: error.code };
    return { status: 409, code: error.code };
  }
  return null;
};
