import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { ActorContextService, ActorAuthenticationError, type ActorContext } from '../auth/actor-context.js';
import { isValidInvestigationServiceIdentity } from '../auth/investigation-service-identity.js';
import { hasPermission } from '../auth/require-permission.js';
import { freezeInvestigationCaller } from './authorization.js';
import { MysqlInvestigationBudgetLedger, AUTOMATIC_ALERT_RESERVE_TOKENS, domainPolicyMatches, parseStoredDomainPolicy, type BudgetPolicy } from './budget-ledger.js';
import { investigationBudgetConfiguration } from './session-bridge.js';
import type { InvestigationPoliciesResponse, InvestigationBudgetResponse, InvestigationUsageResponse } from './governance-contracts.js';
import { databaseAlertPilotConfiguration, investigationBridgeFlags } from './bridge-flags.js';
import { deriveAutomaticAnalysisFacts, type ScopeStatus } from './automatic-analysis-status.js';
import { InvestigationEffectiveBudgetError, InvestigationEffectiveBudgetService, resolveAdmissionConfiguration, type EffectiveBudgetAuditContext } from './effective-budget.js';

const DEFAULT_CONFIG = { enabled: true, severityLevels: ['critical', 'error', 'warning'] as string[], timeWindowStart: '00:00', timeWindowEnd: '23:59', instanceWhitelist: [] as number[] };
export class GovernanceReadError extends Error {
  constructor(readonly code: 'GOVERNANCE_FORBIDDEN' | 'GOVERNANCE_UNAVAILABLE') { super(code); }
}
const unavailable = () => new GovernanceReadError('GOVERNANCE_UNAVAILABLE');
const number = (v: unknown): number => { const r = Number(v); if (!Number.isSafeInteger(r) || r < 0) throw unavailable(); return r; };
const bigint = (v: unknown): bigint => { try { const r = BigInt(typeof v === 'bigint' ? v : String(v ?? 0)); if (r < 0n) throw 0; return r; } catch { throw unavailable(); } };
const json = (v: any) => typeof v === 'string' ? JSON.parse(v) : v;
const policy = (v: unknown): BudgetPolicy => { const p = parseStoredDomainPolicy(v); if (!p) throw unavailable(); return p.policy; };
const rows = async (c: PoolConnection, sql: string, values: unknown[] = []) => (await c.execute<RowDataPacket[]>(sql, values as never))[0];

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/, ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/, REASON_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const SEVERITIES = ['info', 'warning', 'error', 'critical'] as const, PILOT_MAX_RESOURCES = 20;
const RESOURCE_PERMISSION = { database: 'instance:view', server: 'servers:view', network_device: 'network_devices:view' } as const;
const RESOURCE_TABLE = { database: 'database_instances', server: 'servers', network_device: 'network_devices' } as const;
const ALERT_COLUMN = { database: 'instance_id', server: 'server_id', network_device: 'network_device_id' } as const;
const RESOURCE_KEY_PREFIX = { database: 'instance', server: 'server', network_device: 'network_device' } as const;
type ResourceType = keyof typeof RESOURCE_PERMISSION;
type ResourceIds = Record<ResourceType, number[]>;
const RESOURCE_TYPES = Object.keys(RESOURCE_PERMISSION) as ResourceType[];
const QUOTA_REASONS = ['AUTOMATIC_FREQUENCY', 'AUTOMATIC_DAILY_TOKENS', 'TOTAL_DAILY_TOKENS'] as const;
const CAPACITY_REASONS = ['GLOBAL_CONCURRENCY', 'MANUAL_CAPACITY_RESERVED', 'RESOURCE_CONCURRENCY'] as const;
const RUN_STATES = ['running', 'completed', 'failed', 'partial', 'timed_out', 'cancelled'] as const;
const EXEC_COUNT_KEYS = ['observed', 'suppressed', 'accepted', 'running', 'completed', 'failed', 'partial', 'timed_out', 'cancelled'] as const;
type ExecutionOutcome = NonNullable<InvestigationPoliciesResponse['execution']['lastStatus']>;

function buildScopeSql(ids: ResourceIds, mode: 'alert' | 'inv' | 'case') {
  const parts: string[] = [], values: unknown[] = [];
  for (const type of RESOURCE_TYPES) {
    if (!ids[type].length) continue;
    const ph = ids[type].map(() => '?').join(',');
    if (mode === 'inv') { parts.push(`(res.resource_type = ? AND res.resource_id IN (${ph}))`); values.push(RESOURCE_KEY_PREFIX[type], ...ids[type]); }
    else if (mode === 'case') { parts.push(`WHEN a.${ALERT_COLUMN[type]} IN (${ph}) THEN '${type}'`); values.push(...ids[type]); }
    else { parts.push(`a.${ALERT_COLUMN[type]} IN (${ph})`); values.push(...ids[type]); }
  }
  if (mode === 'case') return { sql: `CASE ${parts.join(' ')} ELSE NULL END`, values };
  return parts.length ? { sql: `(${parts.join(' OR ')})`, values } : null;
}

function executionStatus(invId: unknown, reqId: unknown, jobState: unknown, runState: unknown): ExecutionOutcome {
  if (invId == null) return 'suppressed';
  if (reqId == null) return 'unknown';
  if (typeof runState === 'string') return (RUN_STATES as readonly string[]).includes(runState) ? runState as ExecutionOutcome : 'unknown';
  return jobState === 'queued' || jobState === 'retry' ? 'accepted' : jobState === 'running' ? 'running' : jobState === 'dead_letter' ? 'failed' : jobState === 'cancelled' ? 'cancelled' : 'unknown';
}

const masterSwitchBase = (source: 'defaults' | 'system_config', status: 'defaulted' | 'invalid'): InvestigationPoliciesResponse['masterSwitch'] => ({
  source, status, enabled: status === 'defaulted' ? DEFAULT_CONFIG.enabled : false,
  severityLevels: status === 'defaulted' ? [...DEFAULT_CONFIG.severityLevels] as InvestigationPoliciesResponse['masterSwitch']['severityLevels'] : [],
  timeWindowStart: DEFAULT_CONFIG.timeWindowStart, timeWindowEnd: DEFAULT_CONFIG.timeWindowEnd, instanceWhitelistCount: 0,
});

async function masterSwitchFacts(c: PoolConnection): Promise<InvestigationPoliciesResponse['masterSwitch']> {
  const [row] = await rows(c, "SELECT config_value FROM system_config WHERE config_key = 'auto_analysis_config'");
  if (!row || row.config_value == null) return masterSwitchBase('defaults', 'defaulted');
  let val: any;
  try { val = json(row.config_value); } catch { return masterSwitchBase('system_config', 'invalid'); }
  if (val == null) return masterSwitchBase('defaults', 'defaulted');
  if (typeof val !== 'object' || Array.isArray(val)) return masterSwitchBase('system_config', 'invalid');
  const m: Record<string, any> = { ...DEFAULT_CONFIG, ...val };
  const valid = typeof m.enabled === 'boolean' && Array.isArray(m.severityLevels) && m.severityLevels.length > 0
    && m.severityLevels.every((l: unknown) => typeof l === 'string' && (SEVERITIES as readonly string[]).includes(l))
    && Array.isArray(m.instanceWhitelist) && m.instanceWhitelist.every((id: unknown) => Number.isSafeInteger(id) && Number(id) > 0)
    && typeof m.timeWindowStart === 'string' && HHMM.test(m.timeWindowStart) && typeof m.timeWindowEnd === 'string' && HHMM.test(m.timeWindowEnd);
  return valid ? { source: 'system_config', status: 'persisted', enabled: m.enabled, severityLevels: [...m.severityLevels] as InvestigationPoliciesResponse['masterSwitch']['severityLevels'], timeWindowStart: m.timeWindowStart, timeWindowEnd: m.timeWindowEnd, instanceWhitelistCount: m.instanceWhitelist.length }
    : masterSwitchBase('system_config', 'invalid');
}

interface PilotEnvironment { serviceUserId: number; identityConfigured: boolean; ids: ResourceIds; configuredCount: number; scopeStatus: ScopeStatus; }
function pilotEnvironment(): PilotEnvironment {
  const pilot = databaseAlertPilotConfiguration(), raw: ResourceIds = { database: pilot.instanceIds, server: pilot.serverIds ?? [], network_device: pilot.networkDeviceIds ?? [] };
  const ids = {} as ResourceIds;
  let malformed = false;
  for (const t of RESOURCE_TYPES) {
    ids[t] = raw[t].filter(id => Number.isSafeInteger(id) && id > 0 && id <= 4_294_967_295);
    if (ids[t].length !== raw[t].length || new Set(raw[t]).size !== raw[t].length) malformed = true;
  }
  const configuredCount = Object.values(raw).reduce((s, v) => s + v.length, 0);
  return {
    serviceUserId: pilot.serviceUserId, identityConfigured: Number.isSafeInteger(pilot.serviceUserId) && pilot.serviceUserId > 0, ids, configuredCount,
    scopeStatus: configuredCount === 0 ? 'not_configured' : malformed || configuredCount > PILOT_MAX_RESOURCES ? 'invalid' : 'configured',
  };
}

interface IdentityFacts {
  status: InvestigationPoliciesResponse['serviceIdentity']['status']; permissionsSufficient: boolean; missingPermissions: string[];
  instanceScopeSufficient: boolean; permissions: readonly string[]; instanceScopes: Readonly<Record<number, unknown>>;
}
const identityUnready = (status: IdentityFacts['status']): IdentityFacts => ({ status, permissionsSufficient: false, missingPermissions: [], instanceScopeSufficient: true, permissions: [], instanceScopes: {} });

async function serviceIdentityFacts(c: PoolConnection, contexts: ActorContextService, env: PilotEnvironment, required: string[]): Promise<IdentityFacts> {
  if (!env.identityConfigured) return identityUnready('not_configured');
  const [user] = await rows(c, 'SELECT username, status, password_hash FROM users WHERE id = ?', [env.serviceUserId]);
  if (!user) return identityUnready('not_found');
  if (!isValidInvestigationServiceIdentity(String(user.username), String(user.password_hash ?? ''))) return identityUnready('invalid');
  if (String(user.status) !== 'active') return identityUnready('disabled');
  let actor: ActorContext;
  try { actor = await contexts.loadInvestigationActorFrom(c as never, env.serviceUserId, 'service'); }
  catch (e) { if (e instanceof ActorAuthenticationError) return identityUnready('invalid'); throw e; }
  const perms = new Set(actor.permissions), missing = required.filter(code => !hasPermission(perms, code));
  return { status: 'ready', permissionsSufficient: !missing.length, missingPermissions: missing, instanceScopeSufficient: true, permissions: actor.permissions, instanceScopes: actor.instanceScopes };
}

async function resourceCoverageFacts(c: PoolConnection, ids: ResourceIds, identity: IdentityFacts): Promise<InvestigationPoliciesResponse['resourceCoverage']> {
  const result: InvestigationPoliciesResponse['resourceCoverage'] = [];
  let instanceScopeSufficient = true;
  for (const type of RESOURCE_TYPES) {
    const configured = ids[type], existing = new Set<number>();
    if (configured.length) {
      for (const r of await rows(c, `SELECT id FROM ${RESOURCE_TABLE[type]} WHERE id IN (${configured.map(() => '?').join(',')}) AND lifecycle_state = 'available'`, configured)) existing.add(Number(r.id));
    }
    const typePermission = identity.status === 'ready' && hasPermission(new Set(identity.permissions), RESOURCE_PERMISSION[type]);
    let permitted = 0;
    for (const id of existing) {
      if (!typePermission) continue;
      if (type === 'database' && identity.instanceScopes[id] === undefined) { instanceScopeSufficient = false; continue; }
      permitted++;
    }
    result.push({ type, status: !configured.length ? 'not_configured' : !existing.size ? 'unavailable' : permitted === configured.length ? 'covered' : 'partial', configuredCount: configured.length, existingCount: existing.size, permittedCount: permitted, typePermission });
  }
  identity.instanceScopeSufficient = instanceScopeSufficient;
  return result;
}

const EXEC_AGG_COLUMNS = `COUNT(*) AS observed,
  SUM(r.id IS NOT NULL AND (run.state = 'running' OR run.id IS NULL AND j.state = 'running')) AS running,
  SUM(run.state = 'completed') AS completed,
  SUM(run.state = 'failed' OR run.id IS NULL AND j.state = 'dead_letter') AS failed,
  SUM(run.state = 'partial') AS partial,
  SUM(run.state = 'timed_out') AS timed_out,
  SUM(run.state = 'cancelled' OR run.id IS NULL AND j.state = 'cancelled') AS cancelled,
  SUM(r.id IS NOT NULL AND run.id IS NULL AND j.state IN ('queued','retry')) AS accepted,
  SUM(r.id IS NOT NULL AND run.id IS NULL AND (j.id IS NULL OR j.state IS NULL OR j.state NOT IN ('queued','retry','running','cancelled','dead_letter'))) AS indeterminate`;

export class InvestigationGovernanceStore {
  private readonly effectiveBudget: InvestigationEffectiveBudgetService;
  constructor(private readonly poolProvider: () => Pool | null, private readonly configuration = investigationBudgetConfiguration,
    private readonly contexts = new ActorContextService(), effectiveBudget?: InvestigationEffectiveBudgetService) {
    this.effectiveBudget = effectiveBudget ?? new InvestigationEffectiveBudgetService(poolProvider, undefined, undefined, () => this.configuration());
  }

  private async read<T>(caller: ActorContext, management: boolean, work: (c: PoolConnection, current: ActorContext) => Promise<T>): Promise<T> {
    const ceiling = freezeInvestigationCaller(caller);
    if (ceiling.principalKind === 'service' || ceiling.resourceBoundary) throw new GovernanceReadError('GOVERNANCE_FORBIDDEN');
    const pool = this.poolProvider();
    if (!pool) throw unavailable();
    const c = await pool.getConnection();
    try {
      await c.beginTransaction();
      const current = await this.contexts.loadInvestigationActorFrom(c as never, ceiling.userId, 'user', ceiling.sessionVersion, ceiling.requestId);
      const required = ['ai:view', ...(management ? ['config:manage'] : [])];
      if (required.some(code => !hasPermission(new Set(current.permissions), code) || !hasPermission(new Set(ceiling.permissions), code))) throw new GovernanceReadError('GOVERNANCE_FORBIDDEN');
      const result = await work(c, current);
      await c.commit();
      return result;
    } catch (e) {
      await c.rollback();
      if (e instanceof ActorAuthenticationError || e instanceof GovernanceReadError || e instanceof InvestigationEffectiveBudgetError) throw e;
      throw unavailable();
    } finally { c.release(); }
  }

  policies(caller: ActorContext): Promise<InvestigationPoliciesResponse> {
    return this.read(caller, false, async c => {
      const masterSwitch = await masterSwitchFacts(c), flags = investigationBridgeFlags();
      const investigationSwitch: InvestigationPoliciesResponse['investigationSwitch'] = { enabled: flags.opsAuto, manualEnabled: flags.manual, legacyEnabled: flags.legacy, source: 'environment' };
      const env = pilotEnvironment();
      const required = ['chat:view', ...RESOURCE_TYPES.filter(t => env.ids[t].length > 0).map(t => RESOURCE_PERMISSION[t])];
      const serviceIdentity = await serviceIdentityFacts(c, this.contexts, env, required);
      const resourceCoverage = await resourceCoverageFacts(c, env.ids, serviceIdentity);
      const budget = await this.budgetFacts(c, env.ids), observed = await this.entryFacts(c, masterSwitch, investigationSwitch.enabled, env.ids);
      const { configurationStatus, automaticAnalysisStatus, blockers } = deriveAutomaticAnalysisFacts({ masterSwitch, investigationSwitch, scopeStatus: env.scopeStatus, serviceIdentity, resourceCoverage, budget, entry: observed.entry });
      return {
        schemaVersion: 3 as const, source: 'production_composition' as const, originBoundary: 'investigation_engine_persist_only' as const,
        policy: { id: 'database-alert-pilot' as const, version: 1 as const, profileId: 'ops' as const, source: 'database-alert-engine' as const, readonly: true as const },
        configurationStatus, masterSwitch, investigationSwitch,
        serviceIdentity: { status: serviceIdentity.status, permissionsSufficient: serviceIdentity.permissionsSufficient, missingPermissions: serviceIdentity.missingPermissions, instanceScopeSufficient: serviceIdentity.instanceScopeSufficient },
        resourceCoverage, entry: observed.entry, receipts: observed.receipts, execution: observed.execution, budget, automaticAnalysisStatus, blockers,
      };
    });
  }

  private async entryFacts(c: PoolConnection, masterSwitch: InvestigationPoliciesResponse['masterSwitch'], automaticEnabled: boolean, ids: ResourceIds) {
    const receipts = await this.receiptFacts(c), scoped = await this.scopedReceiptFacts(c, ids), execution = await this.executionFacts(c, ids);
    const wiringPossible = masterSwitch.status !== 'invalid' && masterSwitch.enabled && automaticEnabled;
    return {
      entry: { status: (!wiringPossible ? 'not_connected' : execution.facts.observed > 0 ? 'connected' : 'unverified') as InvestigationPoliciesResponse['entry']['status'], observedReceiptCount: scoped.count, lastObservedAt: scoped.lastAttemptAt, witnessTypes: execution.witnessTypes },
      receipts, execution: execution.facts,
    };
  }

  private async receiptFacts(c: PoolConnection): Promise<InvestigationPoliciesResponse['receipts']> {
    const result: InvestigationPoliciesResponse['receipts'] = { total: 0, accepted: 0, suppressed: 0, pending: 0, unknown: 0, lastStatus: null, lastReason: null, lastAttemptAt: null };
    for (const g of await rows(c, `SELECT JSON_UNQUOTE(JSON_EXTRACT(a.tags, '$.auto_analysis.status')) AS status, COUNT(*) AS n FROM alerts a WHERE JSON_TYPE(JSON_EXTRACT(a.tags, '$.auto_analysis')) = 'OBJECT' GROUP BY JSON_UNQUOTE(JSON_EXTRACT(a.tags, '$.auto_analysis.status'))`)) {
      const n = number(g.n), st = String(g.status ?? '').toLowerCase();
      result.total = number(result.total + n);
      if (st === 'accepted' || st === 'suppressed' || st === 'pending') result[st] = number(result[st] + n);
      else result.unknown = number(result.unknown + n);
    }
    const [last] = await rows(c, `SELECT JSON_UNQUOTE(JSON_EXTRACT(a.tags, '$.auto_analysis.status')) AS status, JSON_UNQUOTE(JSON_EXTRACT(a.tags, '$.auto_analysis.reason')) AS reason, JSON_UNQUOTE(JSON_EXTRACT(a.tags, '$.auto_analysis.attemptedAt')) AS attempted_at FROM alerts a WHERE JSON_TYPE(JSON_EXTRACT(a.tags, '$.auto_analysis')) = 'OBJECT' ORDER BY a.id DESC LIMIT 1`);
    const st = String(last?.status ?? '').toLowerCase();
    result.lastStatus = (['accepted', 'suppressed', 'pending', 'unknown'] as const).includes(st as any) ? st as InvestigationPoliciesResponse['receipts']['lastStatus'] : null;
    result.lastReason = typeof last?.reason === 'string' && REASON_CODE.test(last.reason) ? last.reason : null;
    result.lastAttemptAt = typeof last?.attempted_at === 'string' && ISO_INSTANT.test(last.attempted_at) ? last.attempted_at : null;
    const [hbRow] = await rows(c, `SELECT COUNT(*) AS n, DATE_FORMAT(MAX(i.created_at), '%Y-%m-%dT%H:%i:%s.000Z') AS latest_at FROM hertzbeat_alert_investigations h JOIN investigations i ON i.id = h.investigation_id AND i.owner_kind = 'service'`);
    const hbCount = number(hbRow?.n ?? 0);
    if (hbCount > 0) {
      result.total = number(result.total + hbCount); result.accepted = number(result.accepted + hbCount);
      const hbAt = typeof hbRow?.latest_at === 'string' && ISO_INSTANT.test(hbRow.latest_at) ? hbRow.latest_at : null;
      if (hbAt && (!result.lastAttemptAt || hbAt > result.lastAttemptAt)) { result.lastStatus = 'accepted'; result.lastReason = null; result.lastAttemptAt = hbAt; }
    }
    return result;
  }

  private async scopedReceiptFacts(c: PoolConnection, ids: ResourceIds): Promise<{ count: number; lastAttemptAt: string | null }> {
    const scope = buildScopeSql(ids, 'alert'), invScope = buildScopeSql(ids, 'inv');
    if (!scope || !invScope) return { count: 0, lastAttemptAt: null };
    const [row] = await rows(c, `SELECT COUNT(*) AS n, MAX(JSON_UNQUOTE(JSON_EXTRACT(a.tags, '$.auto_analysis.attemptedAt'))) AS attempted_at FROM alerts a WHERE JSON_TYPE(JSON_EXTRACT(a.tags, '$.auto_analysis')) = 'OBJECT' AND ${scope.sql}`, scope.values);
    const [hbRow] = await rows(c, `SELECT COUNT(DISTINCT h.investigation_id) AS n, DATE_FORMAT(MAX(i.created_at), '%Y-%m-%dT%H:%i:%s.000Z') AS attempted_at FROM hertzbeat_alert_investigations h JOIN investigations i ON i.id = h.investigation_id AND i.owner_kind = 'service' JOIN investigation_resources res ON res.investigation_id = i.id AND res.role = 'primary' WHERE ${invScope.sql}`, invScope.values);
    const legacyAt = typeof row?.attempted_at === 'string' && ISO_INSTANT.test(row.attempted_at) ? row.attempted_at : null;
    const hbAt = typeof hbRow?.attempted_at === 'string' && ISO_INSTANT.test(hbRow.attempted_at) ? hbRow.attempted_at : null;
    return { count: number(number(row?.n) + number(hbRow?.n ?? 0)), lastAttemptAt: legacyAt && hbAt ? (hbAt > legacyAt ? hbAt : legacyAt) : (hbAt ?? legacyAt) };
  }

  private async executionFacts(c: PoolConnection, ids: ResourceIds): Promise<{ facts: InvestigationPoliciesResponse['execution']; witnessTypes: ResourceType[] }> {
    const result: InvestigationPoliciesResponse['execution'] = { observed: 0, accepted: 0, running: 0, completed: 0, failed: 0, partial: 0, timed_out: 0, cancelled: 0, suppressed: 0, unknown: 0, lastStatus: null, lastAt: null };
    const scope = buildScopeSql(ids, 'alert');
    if (!scope) return { facts: result, witnessTypes: [] };
    const typeCase = buildScopeSql(ids, 'case')!, witness = new Set<ResourceType>();
    const accumulate = (groups: RowDataPacket[]) => {
      for (const g of groups) {
        const t = String(g.resource_type ?? '') as ResourceType;
        if (t in ALERT_COLUMN) witness.add(t);
        result.unknown = number(result.unknown + number(g.no_request) + number(g.indeterminate));
        for (const k of EXEC_COUNT_KEYS) result[k] = number(result[k] + number(g[k]));
      }
    };
    const joins = `FROM investigation_alert_owners o JOIN alerts a ON a.id = o.alert_id
      LEFT JOIN investigation_requests r ON r.id = (SELECT q.id FROM investigation_requests q WHERE q.investigation_id = o.investigation_id ORDER BY q.accepted_version DESC, q.created_at DESC, q.id DESC LIMIT 1)
      LEFT JOIN workflow_jobs j ON j.id COLLATE utf8mb4_unicode_ci = r.job_id LEFT JOIN investigations i ON i.id = o.investigation_id
      LEFT JOIN agent_runs run ON run.idempotency_key = CONCAT('investigation:', r.id) AND run.actor_id = r.actor_id AND run.session_id = i.session_id
      WHERE o.lane = 'investigation' AND JSON_UNQUOTE(JSON_EXTRACT(o.command_snapshot, '$.trigger')) = 'auto' AND ${scope.sql}`;
    accumulate(await rows(c, `SELECT ${typeCase.sql} AS resource_type, SUM(o.investigation_id IS NULL) AS suppressed, SUM(o.investigation_id IS NOT NULL AND r.id IS NULL) AS no_request, ${EXEC_AGG_COLUMNS} ${joins} GROUP BY resource_type`, [...typeCase.values, ...scope.values]));
    const [last] = await rows(c, `SELECT o.investigation_id, r.id AS request_id, j.state AS job_state, run.state AS run_state, DATE_FORMAT(COALESCE(run.finished_at, run.created_at, r.created_at, o.created_at), '%Y-%m-%dT%H:%i:%s.000Z') AS observed_at ${joins} ORDER BY COALESCE(r.created_at, o.created_at) DESC, o.created_at DESC, o.alert_id DESC LIMIT 1`, scope.values);
    if (last) {
      result.lastStatus = executionStatus(last.investigation_id, last.request_id, last.job_state, last.run_state);
      result.lastAt = typeof last.observed_at === 'string' && ISO_INSTANT.test(last.observed_at) ? last.observed_at : null;
    }
    const invScope = buildScopeSql(ids, 'inv');
    if (invScope) {
      const hbJoins = `FROM hertzbeat_alert_investigations h JOIN investigations i ON i.id = h.investigation_id AND i.owner_kind = 'service'
        JOIN investigation_resources res ON res.investigation_id = i.id AND res.role = 'primary'
        LEFT JOIN investigation_requests r ON r.id = (SELECT q.id FROM investigation_requests q WHERE q.investigation_id = h.investigation_id ORDER BY q.accepted_version DESC, q.created_at DESC, q.id DESC LIMIT 1)
        LEFT JOIN workflow_jobs j ON j.id COLLATE utf8mb4_unicode_ci = r.job_id
        LEFT JOIN agent_runs run ON run.idempotency_key = CONCAT('investigation:', r.id) AND run.actor_id = r.actor_id AND run.session_id = i.session_id WHERE ${invScope.sql}`;
      accumulate(await rows(c, `SELECT CASE res.resource_type WHEN 'instance' THEN 'database' WHEN 'server' THEN 'server' WHEN 'network_device' THEN 'network_device' ELSE NULL END AS resource_type, 0 AS suppressed, SUM(r.id IS NULL) AS no_request, ${EXEC_AGG_COLUMNS} ${hbJoins} GROUP BY resource_type`, invScope.values));
      const [hbLast] = await rows(c, `SELECT h.investigation_id, r.id AS request_id, j.state AS job_state, run.state AS run_state, DATE_FORMAT(COALESCE(run.finished_at, run.created_at, r.created_at, i.created_at), '%Y-%m-%dT%H:%i:%s.000Z') AS observed_at ${hbJoins} ORDER BY COALESCE(r.created_at, i.created_at) DESC, i.created_at DESC LIMIT 1`, invScope.values);
      if (hbLast) {
        const hbAt = typeof hbLast.observed_at === 'string' && ISO_INSTANT.test(hbLast.observed_at) ? hbLast.observed_at : null;
        if (!result.lastAt || (hbAt && hbAt > result.lastAt)) { result.lastStatus = executionStatus(hbLast.investigation_id, hbLast.request_id, hbLast.job_state, hbLast.run_state); result.lastAt = hbAt; }
      }
    }
    return { facts: result, witnessTypes: [...witness] };
  }

  private async budgetFacts(c: PoolConnection, ids: ResourceIds): Promise<InvestigationPoliciesResponse['budget']> {
    const base = { quotaReached: false, capacityReached: false, reserveTokens: AUTOMATIC_ALERT_RESERVE_TOKENS, admissionReasons: [] as InvestigationPoliciesResponse['budget']['admissionReasons'] };
    try {
      const config = this.configuration();
      new MysqlInvestigationBudgetLedger(this.poolProvider, config.policy);
      const admission = resolveAdmissionConfiguration(await this.effectiveBudget.readStoredFrom(c), config);
      const [domain] = await rows(c, 'SELECT policy_snapshot, policy_hash FROM investigation_budget_domains WHERE domain_key = ?', [admission.domain]);
      if (!domain) return { status: 'uninitialized', ...base };
      policy(json(domain.policy_snapshot));
      if (!domainPolicyMatches(domain as { policy_hash: string; policy_snapshot: unknown }, admission.policy)) return { status: 'conflict', ...base };
      const reasons = await this.admissionReasons(c, admission.domain, admission.policy, ids);
      return { status: 'matching', reserveTokens: base.reserveTokens, quotaReached: reasons.some(r => (QUOTA_REASONS as readonly string[]).includes(r)), capacityReached: reasons.some(r => (CAPACITY_REASONS as readonly string[]).includes(r)), admissionReasons: reasons };
    } catch (e) { if (e instanceof InvestigationEffectiveBudgetError) return { status: 'unavailable', ...base }; throw e; }
  }

  private async admissionReasons(c: PoolConnection, domain: string, admission: BudgetPolicy, ids: ResourceIds): Promise<InvestigationPoliciesResponse['budget']['admissionReasons']> {
    const [usage] = await rows(c, `SELECT
      COUNT(DISTINCT CASE WHEN mode = 'automatic' AND budget_hour = DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%d %H:00:00') THEN request_id END) AS auto_hour,
      COUNT(DISTINCT CASE WHEN state IN ('reserved','sent','unknown') THEN id END) AS running,
      COUNT(DISTINCT CASE WHEN state IN ('reserved','sent','unknown') AND mode = 'automatic' THEN id END) AS running_auto,
      COALESCE(SUM(CASE WHEN mode = 'automatic' AND (budget_day = UTC_DATE() OR state IN ('reserved','sent','unknown')) THEN charged_tokens ELSE 0 END), 0) AS auto_tokens,
      COALESCE(SUM(CASE WHEN budget_day = UTC_DATE() OR state IN ('reserved','sent','unknown') THEN charged_tokens ELSE 0 END), 0) AS total_tokens
      FROM investigation_budget_ledger WHERE domain_key = ?`, [domain]);
    const reserve = BigInt(AUTOMATIC_ALERT_RESERVE_TOKENS), reasons: InvestigationPoliciesResponse['budget']['admissionReasons'] = [];
    const push = (r: InvestigationPoliciesResponse['budget']['admissionReasons'][number]) => { if (!reasons.includes(r)) reasons.push(r); };
    if (bigint(usage?.auto_hour) >= BigInt(admission.maxAutomaticRequestsPerHour)) push('AUTOMATIC_FREQUENCY');
    if (bigint(usage?.auto_tokens) + reserve > BigInt(admission.maxAutomaticTokensPerDay)) push('AUTOMATIC_DAILY_TOKENS');
    if (bigint(usage?.total_tokens) + reserve > BigInt(admission.maxTotalTokensPerDay)) push('TOTAL_DAILY_TOKENS');
    if (bigint(usage?.running) >= BigInt(admission.maxConcurrent)) push('GLOBAL_CONCURRENCY');
    if (bigint(usage?.running_auto) >= BigInt(Math.max(0, admission.maxConcurrent - admission.manualReserved))) push('MANUAL_CAPACITY_RESERVED');
    const keys: string[] = [];
    for (const t of RESOURCE_TYPES) {
      if (!ids[t].length) continue;
      for (const r of await rows(c, `SELECT id FROM ${RESOURCE_TABLE[t]} WHERE id IN (${ids[t].map(() => '?').join(',')}) AND lifecycle_state = 'available'`, ids[t])) keys.push(`${RESOURCE_KEY_PREFIX[t]}:${Number(r.id)}`);
    }
    if (keys.length) {
      const counts = new Map((await rows(c, `SELECT r.resource_key AS resource_key, COUNT(*) AS n FROM investigation_budget_resources r JOIN investigation_budget_ledger l ON l.id = r.reservation_id WHERE l.domain_key = ? AND l.state IN ('reserved','sent','unknown') GROUP BY r.resource_key`, [domain])).map(r => [String(r.resource_key), number(r.n)]));
      if (keys.every(k => (counts.get(k) ?? 0) >= admission.maxPerResourceConcurrent)) push('RESOURCE_CONCURRENCY');
    }
    return reasons;
  }

  budget(caller: ActorContext): Promise<InvestigationBudgetResponse> {
    return this.read(caller, true, async c => {
      const config = this.configuration();
      new MysqlInvestigationBudgetLedger(this.poolProvider, config.policy);
      const admission = resolveAdmissionConfiguration(await this.effectiveBudget.readStoredFrom(c), config), configured = policy(admission.policy);
      const [domain] = await rows(c, 'SELECT policy_snapshot, policy_hash FROM investigation_budget_domains WHERE domain_key = ?', [admission.domain]);
      const persisted = domain ? policy(json(domain.policy_snapshot)) : null;
      const entry = await this.entryFacts(c, await masterSwitchFacts(c), investigationBridgeFlags().opsAuto, pilotEnvironment().ids);
      return {
        schemaVersion: 1, source: 'investigationBudgetConfiguration', policy: configured, persistedPolicy: persisted,
        admissionStatus: persisted === null ? 'uninitialized' : domainPolicyMatches(domain as { policy_hash: string; policy_snapshot: unknown }, configured) ? 'matching' : 'conflict',
        automaticTriggerStatus: entry.entry.status === 'connected' ? 'connected' as const : 'not_connected' as const,
        window: 'UTC_admission_day_and_hour', profileLimitsSource: '/api/investigation-profiles',
        domain: admission.domain, admissionRevision: admission.revision, policySource: admission.source === 'settings' ? 'settings' : 'configuration',
      };
    });
  }

  effectiveBudgetFacts(caller: ActorContext) { return this.read(caller, true, async () => this.effectiveBudget.view()); }
  saveEffectiveBudget(caller: ActorContext, input: unknown, context: EffectiveBudgetAuditContext = {}) {
    return this.read(caller, true, async (c, current) => this.effectiveBudget.saveInTransaction(c, current, input, context));
  }

  usage(caller: ActorContext, limit = 20, offset = 0, requestId?: string): Promise<InvestigationUsageResponse> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isInteger(offset) || offset < 0 || offset > 200_000) throw new GovernanceReadError('GOVERNANCE_FORBIDDEN');
    return this.read(caller, true, async c => {
      const groups = await rows(c, `SELECT l.state, l.mode, COUNT(*) AS n, SUM(l.usage_snapshot IS NOT NULL) AS known_usage,
        SUM(l.usage_snapshot IS NULL AND l.state IN ('unknown','settled')) AS unknown_usage, SUM(l.usage_snapshot IS NULL AND l.state = 'sent') AS pending_usage,
        SUM(COALESCE(JSON_EXTRACT(l.usage_snapshot, '$.inputTokens'), 0)) AS known_input,
        SUM(COALESCE(JSON_EXTRACT(l.usage_snapshot, '$.cachedInputTokens'), 0)) AS known_cached_input,
        SUM(COALESCE(JSON_EXTRACT(l.usage_snapshot, '$.outputTokens'), 0)) AS known_output,
        SUM(l.reserved_tokens) AS reserved_tokens, SUM(IF(l.state IN ('reserved','sent','unknown'), l.charged_tokens, 0)) AS outstanding_tokens,
        SUM(IF(l.state = 'settled', l.charged_tokens, 0)) AS settled_tokens FROM investigation_budget_ledger l GROUP BY l.state, l.mode ORDER BY l.state, l.mode`);
      const result: InvestigationUsageResponse = {
        schemaVersion: 1, accessScope: 'global_config_management', window: 'all_history', tokenSemantics: 'input_includes_cached_input',
        total: 0, counts: { reserved: 0, sent: 0, settled: 0, unknown: 0, cancelled: 0 },
        knownUsageCount: 0, unknownUsageCount: 0, pendingUsageCount: 0, reservedTokens: 0, outstandingTokens: 0, settledTokens: 0,
        items: [], groupCount: groups.length, nextOffset: null,
      };
      for (const g of groups) {
        if (!Object.hasOwn(result.counts, g.state)) throw unavailable();
        const n = number(g.n); result.total = number(result.total + n);
        result.counts[g.state as keyof typeof result.counts] = number(result.counts[g.state as keyof typeof result.counts] + n);
        for (const [prop, col] of [['knownUsageCount', 'known_usage'], ['unknownUsageCount', 'unknown_usage'], ['pendingUsageCount', 'pending_usage'], ['reservedTokens', 'reserved_tokens'], ['outstandingTokens', 'outstanding_tokens'], ['settledTokens', 'settled_tokens']] as const) {
          result[prop] = number(result[prop] + number(g[col]));
        }
      }
      result.items = groups.slice(offset, offset + limit).map(g => ({
        state: g.state, mode: g.mode, count: number(g.n), knownUsageCount: number(g.known_usage), unknownUsageCount: number(g.unknown_usage),
        pendingUsageCount: number(g.pending_usage), knownInputTokens: number(g.known_input), knownCachedInputTokens: number(g.known_cached_input),
        knownOutputTokens: number(g.known_output), reservedTokens: number(g.reserved_tokens), outstandingTokens: number(g.outstanding_tokens), settledTokens: number(g.settled_tokens),
      }));
      result.nextOffset = offset + result.items.length < groups.length ? offset + result.items.length : null;
      if (requestId) {
        const [reqRows, runRows] = await Promise.all([
          rows(c, `SELECT l.request_id, l.operation_id, l.state, l.mode, l.reserved_tokens, l.charged_tokens, l.usage_snapshot, l.settled_at, l.created_at FROM investigation_budget_ledger l WHERE l.request_id = ? ORDER BY l.created_at DESC LIMIT 1`, [requestId]),
          rows(c, `SELECT result_json FROM agent_runs WHERE CAST(idempotency_key AS BINARY) = CAST(? AS BINARY) LIMIT 1`, [`investigation:${requestId}`]),
        ]);
        const r = reqRows[0];
        if (!r) result.reconciliation = null;
        else {
          const exec = runRows[0]?.result_json ? json(runRows[0].result_json)?.investigationExecution : undefined;
          const snap = r.usage_snapshot ? json(r.usage_snapshot) : exec?.usage ?? null;
          const totalSnap = snap ? Number(snap.inputTokens ?? 0) + Number(snap.outputTokens ?? 0) : 0;
          const providerPending = Boolean(exec?.provider) || r.state === 'sent';
          const pendingOpId = exec?.provider?.sourceRequestId ?? exec?.provider?.id ?? null;
          result.reconciliation = {
            requestId: String(r.request_id), operationId: Buffer.isBuffer(r.operation_id) ? r.operation_id.toString('utf8') : String(r.operation_id),
            state: r.state, mode: r.mode, reservedTokens: number(r.reserved_tokens), chargedTokens: number(r.charged_tokens ?? 0),
            usageStatus: snap && totalSnap >= 0 && r.usage_snapshot !== null && !exec?.usageUnknown && !providerPending ? 'available' : snap && totalSnap > 0 ? 'partial' : 'unavailable',
            knownUsage: snap ? { inputTokens: number(snap.inputTokens ?? 0), cachedInputTokens: number(snap.cachedInputTokens ?? 0), outputTokens: number(snap.outputTokens ?? 0) } : null,
            providerPending, pendingOperationId: typeof pendingOpId === 'string' && pendingOpId.trim() ? pendingOpId.slice(0, 256) : null,
            settledAt: r.settled_at ? new Date(r.settled_at).toISOString() : null, createdAt: new Date(r.created_at).toISOString(),
          };
        }
      }
      return result;
    });
  }
}
