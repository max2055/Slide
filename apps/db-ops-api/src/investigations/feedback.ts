import { ActionVerificationStore } from '../operations/actions/verification-store.js';
import { PlanStore } from '../operations/actions/plan-store.js';
import {
  extractActionCheckPath,
  extractActionCheckPathAndQuery,
  isQualifiedActionCheckEndpoint,
  normalizeActionCheckEndpoint,
  reconcileActionCheckEndpoints,
} from '../operations/actions/evidence-adapter.js';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import type { ActorContext } from '../auth/actor-context.js';
import { dbConnection } from '../db-connection.js';
import { evidenceHash, redactEvidence } from '../analysis/analysis-evidence.js';
import { InvestigationAuthorization } from './authorization.js';
import { currentRecoveryTimeline } from './recovery-timeline.js';
import { InvestigationStoreError, type AdmissionInvestigation } from './store.js';
import {
  decodeRawDocument,
  extractOperationIdentity,
  hasFailureSignal,
  isFailedEvidenceReceipt,
  normalizeExact,
  normalizeLower,
  normalizeStoredFaultIdentity,
  type OperationIdentity,
} from './evidence-classification.js';
import { InvestigationObservationDatabase, observationRows, appendObservation, decode, invalidObservation, absentObservation } from './observation-db.js';
import { InvestigationResultStore, resultEvidenceIds, type VersionedInvestigationResult } from './result-schema.js';
import { validateFeedback, feedbackEvidenceIds, coversRecoveryWindow, type InvestigationFeedbackRequest, type InvestigationFeedbackRecord, type FeedbackFaultVerification } from './feedback-contracts.js';

const POSITIVE_OUTCOME_CODE = /^(?:committed|succeeded|success|passed|ok|completed|settled|applied|verified|resolved|recovered)$/i;
const PASSIVE_METRIC_TOOLS = new Set([
  'query_metrics', 'get_server_metrics', 'get_resource_observations', 'get_instance_summary',
  'list_active_alerts', 'get_server_alerts', 'get_resource_relations', 'list_resources',
  'list_server_instances', 'discover_database_endpoints', 'analyze_server_health', 'get_server_diagnostics',
]);
const NON_HEALTH_ERROR_CODE = /\b(?:ENOENT|EACCES|EPERM|ENOSPC|EROFS|EISDIR|ENOTDIR|EIO|ER_[A-Z0-9_]+|SQLSTATE)\b/i;
const HEALTH_ENDPOINT = /^\/?(?:(?:api|v\d+|actuator)\/)*(?:_?healthz?|readyz?|livez?|readiness|liveness|status|ping)(?:\/[a-z0-9._-]+)*(?:\/|\?|$)/i;
const SERVICE_HEALTH_OPERATION = /^(?:(?:get|check|http|service|unit|app|demo|server|api|worker|web|process|endpoint)\s+){0,2}(?:\/?(?:api\/)?(?:healthz?|readyz?|livez?)(?:\/[a-z0-9._-]+)*|health(?:\s*check|\s*probe)?|readiness(?:\s*check|\s*probe)?|liveness(?:\s*check|\s*probe)?|availability(?:\s*check)?|status(?:\s*check)?|ping|probe|healthcheck)$|^(?:restart|start|reload|recover)\s+(?:service\s+|unit\s+)?[a-z0-9._-]+(?:\s+[a-z0-9._-]+){0,3}$|(?:服务|实例|进程)?(?:健康检查|健康探测|健康状态|就绪检查|就绪探测|存活检查|可用性检查|重启服务|服务重启|服务恢复)/i;
const NON_HEALTH_OPERATION = /\b(?:export|archive|backup|restore|import|migrate|migration|settle|order|payment|billing|invoice|sync|replication|query|select|insert|update|delete|ddl|dml|write|upload|download|report|batch|job|cron)\b|(?:归档|导出|备份|恢复文件|导入|迁移|结算|下单|支付|同步|写入|查询)/i;

function hasPositiveOperationOutcome(value: unknown, depth = 0): boolean {
  if (depth > 4 || !value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.outcome === 'string' && POSITIVE_OUTCOME_CODE.test(obj.outcome.trim())) return true;
  if (typeof obj.status === 'string' && POSITIVE_OUTCOME_CODE.test(obj.status.trim())) return true;
  if (typeof obj.httpStatus === 'number' && obj.httpStatus >= 200 && obj.httpStatus < 300
    && !hasFailureSignal(obj, depth)
    && (obj.operation !== undefined || obj.endpoint !== undefined || obj.path !== undefined || obj.url !== undefined || obj.ok === true || obj.success === true)) {
    return true;
  }
  for (const key of ['data', 'result', 'output', 'receipt']) {
    if (key in obj && hasPositiveOperationOutcome(obj[key], depth + 1)) return true;
  }
  return false;
}
const CONNECTIVITY_TOOLS = new Set(['sql_probe', 'connectivity_check', 'ping', 'health_check', 'healthcheck']);

function isConnectivityProbe(meta: any, raw: any): boolean {
  const toolName = typeof meta?.toolName === 'string' ? meta.toolName.trim().toLowerCase() : '';
  if (toolName && CONNECTIVITY_TOOLS.has(toolName)) return true;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.sql === 'string' && /^\s*SELECT\s+1(?:\s+AS\s+\w+)?\s*;?\s*$/i.test(obj.sql)) return true;
    if (typeof obj.operation === 'string' && /\b(?:SELECT\s+1|connectivity|health\s*check|ping|liveness|readiness)\b/i.test(obj.operation)) return true;
  }
  return false;
}
function extractEndpointContext(obj: Record<string, unknown>): { portNum: number; host: string | null; scheme: string } | null {
  const rawPort = obj.port;
  const portNum = typeof rawPort === 'number'
    ? rawPort
    : typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim())
      ? Number(rawPort.trim())
      : NaN;
  if (!Number.isSafeInteger(portNum) || portNum <= 0 || portNum > 65535) return null;
  const host = normalizeLower(obj.host);
  const scheme = normalizeLower(obj.scheme ?? obj.protocol) ?? 'http';
  return { portNum, host, scheme };
}
function extractRawEndpointPaths(
  value: unknown,
  depth = 0,
  out: string[] = [],
  inheritedCtx: { portNum: number; host: string | null; scheme: string } | null = null,
): string[] {
  if (depth > 4 || !value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) extractRawEndpointPaths(item, depth + 1, out, inheritedCtx);
    return out;
  }
  const obj = value as Record<string, unknown>;
  const targetObj = obj.target && typeof obj.target === 'object' && !Array.isArray(obj.target)
    ? obj.target as Record<string, unknown>
    : null;
  const effectiveCtx = extractEndpointContext(obj)
    ?? (targetObj ? extractEndpointContext(targetObj) : null)
    ?? inheritedCtx;
  for (const key of ['endpoint', 'path', 'route', 'url', 'probeUrl', 'checkUrl', 'healthUrl']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      let norm = normalizeActionCheckEndpoint(val);
      if (norm.startsWith('/') && effectiveCtx) {
        norm = effectiveCtx.host
          ? normalizeActionCheckEndpoint(`${effectiveCtx.scheme}://${effectiveCtx.host}:${effectiveCtx.portNum}${norm}`)
          : `:${effectiveCtx.portNum}${norm}`;
      }
      out.push(norm);
    }
  }
  for (const nestedKey of ['target', 'data', 'result', 'output', 'receipt', 'detail', 'check']) {
    if (nestedKey in obj) extractRawEndpointPaths(obj[nestedKey], depth + 1, out, effectiveCtx);
  }
  return out;
}
function collectEmbeddedQualifiedUrls(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || value === null || value === undefined) return out;
  if (typeof value === 'string') {
    const matches = value.match(/https?:\/\/[^\s"'<>),;\]}]+/gi);
    if (matches) {
      for (const m of matches) {
        const norm = normalizeActionCheckEndpoint(m);
        if (isQualifiedActionCheckEndpoint(norm)) out.push(norm);
      }
    }
    return out;
  }
  if (typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectEmbeddedQualifiedUrls(item, depth + 1, out);
    return out;
  }
  for (const val of Object.values(value as Record<string, unknown>)) {
    collectEmbeddedQualifiedUrls(val, depth + 1, out);
  }
  return out;
}
function collectRawSignalStrings(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || value === null || value === undefined) return out;
  if (typeof value === 'string') {
    if (value.trim()) out.push(value.trim());
    return out;
  }
  if (typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectRawSignalStrings(item, depth + 1, out);
    return out;
  }
  const obj = value as Record<string, unknown>;
  for (const key of ['code', 'errorCode', 'error', 'message', 'reason', 'operation', 'action', 'check', 'summary', 'endpoint', 'path', 'route', 'url']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) out.push(val.trim());
  }
  for (const nestedKey of ['target', 'data', 'result', 'output', 'receipt', 'detail', 'check', 'error']) {
    if (nestedKey in obj && typeof obj[nestedKey] === 'object') collectRawSignalStrings(obj[nestedKey], depth + 1, out);
  }
  return out;
}

function hasServiceHealthSignal(raw: unknown, meta: any, depth = 0): boolean {
  if (depth === 0 && typeof raw === 'string') return false;
  if (typeof meta?.summary === 'string' && SERVICE_HEALTH_OPERATION.test(meta.summary.replace(/[_-]+/g, ' ').trim())) {
    return true;
  }
  if (depth > 4 || !raw || typeof raw !== 'object') return false;
  if (Array.isArray(raw)) return raw.some(item => hasServiceHealthSignal(item, undefined, depth + 1));
  const obj = raw as Record<string, unknown>;
  if (typeof obj.httpStatus === 'number' && obj.httpStatus >= 400) return true;
  if (obj.active === false || obj.running === false) return true;
  for (const key of ['check', 'summary', 'operation']) {
    const val = obj[key];
    if (typeof val === 'string' && SERVICE_HEALTH_OPERATION.test(val.replace(/[_-]+/g, ' ').trim())) return true;
  }
  for (const nestedKey of ['data', 'result', 'output', 'receipt', 'detail', 'check']) {
    if (nestedKey in obj && hasServiceHealthSignal(obj[nestedKey], undefined, depth + 1)) return true;
  }
  return false;
}

function evidenceResourceKeys(meta: any): Set<string> {
  const keys = new Set<string>();
  if (Array.isArray(meta?.resources)) {
    for (const resource of meta.resources) {
      if (resource && typeof resource.type === 'string' && resource.id !== undefined && resource.id !== null) {
        keys.add(`${resource.type}:${resource.id}`);
      }
    }
  }
  return keys;
}

function isPlainReadOnlySql(raw: any): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.operation === 'string' && obj.operation.trim()) return false;
  return typeof obj.sql === 'string'
    && /^\s*SELECT\b/i.test(obj.sql)
    && !/\bFOR\s+(?:UPDATE|SHARE)\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/i.test(obj.sql);
}

function isPassiveMetricEvidence(meta: any, raw: any): boolean {
  if (meta?.source === 'retest:formal-observations') return true;
  if (isConnectivityProbe(meta, raw)) return true;
  if (typeof meta?.source !== 'string' || !meta.source.startsWith('tool:')) return false;
  if (isPlainReadOnlySql(raw)) return true;
  const toolName = typeof meta?.toolName === 'string' ? meta.toolName.trim() : '';
  if (toolName && PASSIVE_METRIC_TOOLS.has(toolName)) return true;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (hasPositiveOperationOutcome(obj)) return false;
    if (typeof obj.metric === 'string' || Array.isArray((obj.data as any)?.metrics) || Array.isArray((obj.data as any)?.observations)) {
      return true;
    }
  }
  return !hasPositiveOperationOutcome(raw);
}
export class InvestigationFeedbackStore extends InvestigationObservationDatabase {
  private readonly results: InvestigationResultStore;
  private readonly actionReports: ActionVerificationStore;
  constructor(poolProvider: () => Pool | null = () => dbConnection.getPool(), authorization = new InvestigationAuthorization()) {
    super(poolProvider, authorization);
    this.results = new InvestigationResultStore(poolProvider, authorization);
    this.actionReports = new ActionVerificationStore(new PlanStore(poolProvider() as never));
  }
  private async result(c: PoolConnection, investigation: Readonly<AdmissionInvestigation>, id: string, version: number): Promise<VersionedInvestigationResult> {
    const [row] = await observationRows(c, 'SELECT * FROM investigation_results WHERE id = ? AND investigation_id = ? AND version = ? FOR SHARE', [id, investigation.id, version]);
    if (!row) throw absentObservation();
    return { id: row.id, version: Number(row.version), investigationId: investigation.id,
      requestId: row.request_id, runId: row.run_id, result: decode(row.result_json) };
  }
  private async references(c: PoolConnection, actor: ActorContext, investigation: Readonly<AdmissionInvestigation>,
    result: VersionedInvestigationResult, command: InvestigationFeedbackRequest, available: boolean) {
    const ids = feedbackEvidenceIds(command);
    if ('verification' in command && command.verification?.actionReport) {
      try { await this.actionReports.reference(c as never, actor, investigation.id, command.verification.actionReport); }
      catch (error) {
        if (error instanceof Error && ['OPERATIONS_NOT_FOUND', 'OPERATIONS_FORBIDDEN'].includes(error.message)) throw absentObservation();
        if (error instanceof Error && error.message === 'OPERATIONS_PRECONDITION_FAILED') throw invalidObservation();
        throw error;
      }
    }
    // Reading feedback also rechecks every scope of the result it refers to.
    await this.results.authorizedBindings(c, actor, investigation, result, [...new Set([...resultEvidenceIds(result.result), ...ids])]);
    await this.results.authorizedBindings(c, actor, investigation, result, ids, available);
    const references: InvestigationFeedbackRecord['references'] = [], metadata = [], raws: unknown[] = [];
    for (const id of ids) {
      const [row] = await observationRows(c, `SELECT content_hash, metadata_json,
        CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document, expires_at, expired_at
        FROM investigation_evidence WHERE id = ? FOR SHARE`, [id]);
      references.push({ id, contentHash: row.content_hash,
        status: row.expired_at || new Date(row.expires_at).getTime() <= Date.now() ? 'expired' : 'available' });
      metadata.push(decode(row.metadata_json));
      raws.push(decodeRawDocument(row.raw_document ?? row.raw_json));
    }
    return { references, metadata, raws };
  }
  private record(row: any, references: InvestigationFeedbackRecord['references'], latest: number): InvestigationFeedbackRecord {
    return { id: row.id, investigationId: row.investigation_id, actorId: Number(row.actor_id),
      version: Number(row.accepted_version), command: decode(row.command_json), createdAt: new Date(row.created_at).toISOString(),
      staleResult: Number(row.result_version) !== latest, references,
      ...(row.verification_json ? { verification: decode(row.verification_json) } : {}) };
  }
  async add(caller: ActorContext, investigationId: string, key: string, value: unknown): Promise<InvestigationFeedbackRecord> {
    const command = structuredClone(validateFeedback(value));
    if (typeof key !== 'string' || !key.trim() || Buffer.byteLength(key) > 255) throw invalidObservation();
    return this.transaction(caller, investigationId, async (c, investigation, actor) => {
      if ((actor.principalKind ?? 'user') !== 'user') throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
      await this.authorization.authorize(c as never, actor, investigation, 'patch');
      const result = await this.result(c, investigation, command.resultId, command.resultVersion);
      const { references, metadata, raws } = await this.references(c, actor, investigation, result, command, true);
      const hash = evidenceHash(command);
      const [latestRow] = await observationRows(c, 'SELECT COALESCE(MAX(version), 0) AS version FROM investigation_results WHERE investigation_id = ?', [investigationId]);
      const latest = Number(latestRow.version);
      const [existing] = await observationRows(c, 'SELECT * FROM investigation_feedback WHERE investigation_id = ? AND actor_id = ? AND idempotency_key = ? FOR UPDATE', [investigationId, actor.userId, Buffer.from(key)]);
      if (existing) {
        if (existing.payload_hash !== hash) throw new InvestigationStoreError('IDEMPOTENCY_PAYLOAD_MISMATCH');
        return this.record(existing, references, latest);
      }
      if (latest !== result.version || investigation.version !== command.expectedVersion || !Number.isSafeInteger(investigation.version + 1)) throw new InvestigationStoreError('VERSION_CONFLICT');
      if (investigation.lifecycle === 'archived') throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
      const [reopenBoundary] = await observationRows(c,
        `SELECT occurred_at, CAST(JSON_EXTRACT(event_json, '$.payload.version') AS UNSIGNED) AS reopened_version
         FROM investigation_stream_events
         WHERE investigation_id = ? AND source_key LIKE 'reopen:%'
         ORDER BY sequence DESC LIMIT 1 FOR SHARE`, [investigationId]);
      const [priorClose] = ['open', 'waiting'].includes(investigation.lifecycle)
        ? await observationRows(c,
          `SELECT accepted_version, created_at FROM investigation_feedback
           WHERE investigation_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(command_json, '$.kind')) = 'close'
           ORDER BY accepted_version DESC LIMIT 1 FOR SHARE`, [investigationId])
        : [undefined];
      const reopenedAtMs = reopenBoundary ? new Date(reopenBoundary.occurred_at).getTime() : 0;
      const priorCloseMs = priorClose ? new Date(priorClose.created_at).getTime() : 0;
      const reopenCutoffMs = Math.max(reopenedAtMs, priorCloseMs);
      const reopenedVersion = reopenBoundary ? Number(reopenBoundary.reopened_version) : 0;
      const priorCloseVersion = priorClose ? Number(priorClose.accepted_version) : 0;
      const reopenCutoffVersion = Math.max(reopenedVersion, priorCloseVersion);
      if('verification' in command&&command.verification){
        const [source]=await observationRows(c,'SELECT request_snapshot FROM investigation_requests WHERE id=? AND investigation_id=? FOR SHARE',[result.requestId,investigationId]);
        if(decode(source?.request_snapshot)?.scopeVersion!==investigation.scopeVersion)throw new InvestigationStoreError('VERSION_CONFLICT');
        if (command.kind === 'recovery' || command.kind === 'close') {
          if (reopenCutoffMs > 0) {
            const preReopenWindow = Date.parse(command.verification.to) <= reopenCutoffMs;
            const preReopenEvidence = !command.verification.actionReport && metadata.some(m => {
              const collectedMs = typeof m.collectedAt === 'string' ? Date.parse(m.collectedAt) : NaN;
              if (!Number.isFinite(collectedMs)) return true;
              return (reopenedAtMs > 0 && collectedMs < reopenedAtMs) || (priorCloseMs > 0 && collectedMs <= priorCloseMs);
            });
            if (preReopenWindow || preReopenEvidence) throw new InvestigationStoreError('VERSION_CONFLICT');
          }
          const retestIds=references.filter((_,index)=>metadata[index]?.source==='retest:formal-observations').map(r=>r.id);
          if (!await currentRecoveryTimeline(c, investigationId, investigation.scopeVersion, command.verification, retestIds))
            throw new InvestigationStoreError('VERSION_CONFLICT');
        }
      }
      if (command.kind === 'close') {
        const [row] = await observationRows(c, 'SELECT active_request_id FROM investigations WHERE id = ?', [investigationId]);
        if (row.active_request_id) throw new InvestigationStoreError('INVESTIGATION_ACTIVE_REQUEST');
      }
      const actionProof = 'verification' in command && command.verification?.actionReport
        ? await this.actionReports.forFeedback(c as never, actor, investigationId, result.id, result.version,
          investigation.version, command.verification.actionReport, command.verification.from, command.verification.to).catch(error => {
            if (error instanceof Error && error.message === 'OPERATIONS_NOT_FOUND') throw absentObservation();
            if (error instanceof Error && error.message === 'OPERATIONS_FORBIDDEN') throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
            if (error instanceof Error && ['OPERATIONS_PRECONDITION_FAILED', 'OPERATIONS_VERSION_CONFLICT', 'OPERATIONS_EXPIRED'].includes(error.message)) throw invalidObservation();
            throw error;
          }) : null;
      if (actionProof && reopenCutoffMs > 0 && Date.parse(actionProof.report.createdAt) <= reopenCutoffMs) {
        throw new InvestigationStoreError('VERSION_CONFLICT');
      }
      if ((command.kind === 'recovery' || (command.kind === 'close' && command.problemStatus === 'resolved'))
        && metadata.some((m, index) => isFailedEvidenceReceipt(m, raws[index]))) {
        throw invalidObservation();
      }
      const needsFaultCheck = (command.kind === 'close' && command.problemStatus === 'resolved')
        || (command.kind === 'recovery' && Boolean(command.verification.faultVerifications?.length));
      if (needsFaultCheck) {
        const submittedVerification = command.kind === 'recovery' ? command.verification : command.verification!;
        const submittedIds = submittedVerification.evidenceIds;
        const submittedProofById = new Map<string, { meta: any; raw: unknown }>();
        for (let index = 0; index < submittedIds.length; index++) {
          submittedProofById.set(submittedIds[index], { meta: metadata[index], raw: raws[index] });
        }
        const invalidFault = (detail: string) => new InvestigationStoreError('INVESTIGATION_INPUT_INVALID', undefined, detail);
        type FaultRecord = {
          evidenceId: string;
          structured: boolean;
          identity: OperationIdentity;
          resources: Set<string>;
          structuredKey: string | null;
          meta: any;
          raw: unknown;
        };
        const makeStructuredKey = (identity: OperationIdentity, resources: ReadonlySet<string>): string =>
          `${identity.resourceId ?? ''}|${identity.operation ?? ''}|${identity.schema ?? ''}|${identity.table ?? ''}|${identity.rowId ?? ''}|${identity.endpoint ?? ''}|${identity.targetKey ?? ''}|${[...resources].sort().join(',')}`;
        const describeFault = (fault: FaultRecord): string => {
          const scope = [fault.identity.operation, fault.identity.targetKey, fault.identity.endpoint].filter(Boolean).join(' / ');
          return scope ? `${fault.evidenceId}（${scope}）` : fault.evidenceId;
        };
        const extractFaultRecords = (rows: readonly any[]): FaultRecord[] => {
          const faults: FaultRecord[] = [];
          for (const row of rows) {
            const existingMeta = decode(row.metadata_json);
            const existingRaw = decodeRawDocument(row.raw_document ?? row.raw_json);
            if (!isFailedEvidenceReceipt(existingMeta, existingRaw)) continue;
            const identity = existingRaw !== null && existingRaw !== undefined
              ? extractOperationIdentity(existingRaw)
              : normalizeStoredFaultIdentity(existingMeta?.faultIdentity);
            const structured = identity.resourceId !== null
              || identity.operation !== null
              || identity.schema !== null
              || identity.targetKey !== null
              || identity.endpoint !== null;
            if (identity.endpoint === null && typeof existingMeta?.endpoint === 'string' && existingMeta.endpoint.trim()) {
              identity.endpoint = normalizeActionCheckEndpoint(existingMeta.endpoint);
            }
            const resources = evidenceResourceKeys(existingMeta);
            faults.push({
              evidenceId: String(row.id),
              structured,
              identity,
              resources,
              structuredKey: structured ? makeStructuredKey(identity, resources) : null,
              meta: existingMeta,
              raw: existingRaw,
            });
          }
          return faults;
        };
        const matchesStructuredFault = (meta: any, raw: unknown, fault: FaultRecord): boolean => {
          const candidate = extractOperationIdentity(raw);
          if (fault.identity.resourceId !== null && candidate.resourceId !== fault.identity.resourceId) return false;
          if (fault.identity.operation !== null && candidate.operation !== fault.identity.operation) return false;
          if (fault.identity.schema !== null && candidate.schema !== fault.identity.schema) return false;
          if (fault.identity.table !== null && candidate.table !== fault.identity.table) return false;
          if (fault.identity.rowId !== null && candidate.rowId !== fault.identity.rowId) return false;
          if (fault.identity.endpoint !== null && candidate.endpoint !== fault.identity.endpoint) return false;
          if (fault.identity.table === null && fault.identity.rowId === null
            && fault.identity.targetKey !== null && candidate.targetKey !== fault.identity.targetKey) return false;
          if (fault.resources.size > 0) {
            const candResources = evidenceResourceKeys(meta);
            for (const resourceKey of fault.resources) {
              if (!candResources.has(resourceKey)) return false;
            }
          }
          return true;
        };
        const matchesUnidentifiedResourceScope = (meta: any, raw: unknown, fault: FaultRecord): boolean => {
          if (fault.resources.size > 0) {
            const candResources = evidenceResourceKeys(meta);
            for (const resourceKey of fault.resources) {
              if (!candResources.has(resourceKey)) return false;
            }
            const candidate = extractOperationIdentity(raw);
            if (candidate.resourceId !== null && !fault.resources.has(candidate.resourceId)) return false;
          }
          return true;
        };
        const structuredFaultsConflict = (a: FaultRecord, b: FaultRecord): boolean => {
          if (!a.structured || !b.structured) return false;
          if (a.identity.resourceId !== null && b.identity.resourceId !== null && a.identity.resourceId !== b.identity.resourceId) return true;
          if (a.identity.operation !== null && b.identity.operation !== null && a.identity.operation !== b.identity.operation) return true;
          if (a.identity.schema !== null && b.identity.schema !== null && a.identity.schema !== b.identity.schema) return true;
          if (a.identity.table !== null && b.identity.table !== null && a.identity.table !== b.identity.table) return true;
          if (a.identity.rowId !== null && b.identity.rowId !== null && a.identity.rowId !== b.identity.rowId) return true;
          if (a.identity.endpoint !== null && b.identity.endpoint !== null && a.identity.endpoint !== b.identity.endpoint) return true;
          if (a.identity.table === null && a.identity.rowId === null && b.identity.table === null && b.identity.rowId === null
            && a.identity.targetKey !== null && b.identity.targetKey !== null && a.identity.targetKey !== b.identity.targetKey) return true;
          return false;
        };
        // Anchor fault identity directly to the failed operational evidence referenced by the current result version
        // (direct PK/ID lookup avoids any LIMIT truncation on long investigations).
        const resultRefIds = resultEvidenceIds(result.result);
        const resultRows = resultRefIds.length > 0
          ? await observationRows(
              c,
              `SELECT id, metadata_json, CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document
               FROM investigation_evidence
               WHERE investigation_id = ? AND id IN (${resultRefIds.map(() => '?').join(', ')}) FOR SHARE`,
              [investigationId, ...resultRefIds],
            )
          : [];
        const resultFaults = extractFaultRecords(resultRows);
        const resultFaultById = new Map(resultFaults.map(fault => [fault.evidenceId, fault]));
        const hasBasicHealthShape = (fault: FaultRecord): { valid: boolean; endpointPaths: string[] } => {
          const endpointPaths = [
            ...(fault.identity.endpoint ? [fault.identity.endpoint] : []),
            ...extractRawEndpointPaths(fault.raw),
          ];
          if (endpointPaths.some(path => !HEALTH_ENDPOINT.test(extractActionCheckPath(path)))) {
            return { valid: false, endpointPaths };
          }
          const signalStrings = [
            ...collectRawSignalStrings(fault.raw),
            ...(typeof fault.meta?.summary === 'string' ? [fault.meta.summary] : []),
          ];
          for (const rawStr of signalStrings) {
            const norm = rawStr.replace(/[_-]+/g, ' ').trim();
            if (NON_HEALTH_ERROR_CODE.test(rawStr) || NON_HEALTH_OPERATION.test(norm)) {
              return { valid: false, endpointPaths };
            }
          }
          return { valid: true, endpointPaths };
        };
        const extractEvidenceTrustedEndpoint = (fault: FaultRecord): string | null => {
          const candidates: string[] = [];
          if (fault.identity.endpoint) candidates.push(fault.identity.endpoint);
          candidates.push(...extractRawEndpointPaths(fault.raw));
          if (typeof fault.meta?.endpoint === 'string' && fault.meta.endpoint.trim()) {
            candidates.push(normalizeActionCheckEndpoint(fault.meta.endpoint));
          }
          if (candidates.length === 0) return null;
          const reconciled = reconcileActionCheckEndpoints(candidates);
          return reconciled.conflict ? null : (reconciled.endpoint ?? null);
        };
        const isHealthObjectFault = (fault: FaultRecord): boolean => {
          if (typeof fault.raw === 'string') return false;
          const shape = hasBasicHealthShape(fault);
          if (!shape.valid) return false;
          if (fault.identity.operation !== null) {
            const normOp = fault.identity.operation.replace(/[_-]+/g, ' ').trim();
            return SERVICE_HEALTH_OPERATION.test(normOp);
          }
          if (shape.endpointPaths.length > 0) return true;
          return hasServiceHealthSignal(fault.raw, fault.meta);
        };
        const isDirectStructuredHealthRetest = (meta: any, raw: any): boolean => {
          if (meta?.source === 'retest:formal-observations') return false;
          const toolName = typeof meta?.toolName === 'string' ? meta.toolName.trim() : '';
          if (toolName && PASSIVE_METRIC_TOOLS.has(toolName)) return false;
          if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as Record<string, unknown>).sql === 'string') return false;
          if (!hasPositiveOperationOutcome(raw)) return false;
          return resultFaults.some(fault => {
            if (!fault.structured) return false;
            const shape = hasBasicHealthShape(fault);
            if (!shape.valid) return false;
            const hasHealthHint = (shape.endpointPaths.length > 0 && shape.endpointPaths.every(path => HEALTH_ENDPOINT.test(extractActionCheckPath(path))))
              || (fault.identity.operation !== null && SERVICE_HEALTH_OPERATION.test(fault.identity.operation.replace(/[_-]+/g, ' ').trim()));
            return hasHealthHint && matchesStructuredFault(meta, raw, fault);
          });
        };
        const isOperationalProof = (meta: any, raw: any): boolean =>
          !isPassiveMetricEvidence(meta, raw) || isDirectStructuredHealthRetest(meta, raw);
        const operationalProofById = new Map<string, { meta: any; raw: unknown }>();
        for (const [pid, entry] of submittedProofById) {
          if (isOperationalProof(entry.meta, entry.raw)) {
            operationalProofById.set(pid, entry);
          }
        }
        // Metric recovery, connectivity probes, and passive read-only tool captures alone never prove fault-operation resolution.
        if (command.kind === 'close' && !actionProof && operationalProofById.size === 0) {
          throw invalidFault('仅被动指标、连通性探针或只读查询不能证明故障恢复，请提供匹配的成功复测或行动效果报告。');
        }
        const boundFaultIds = new Set<string>(
          actionProof
            ? [...actionProof.verifiedPlanEvidenceIds, ...actionProof.report.evidence.map(e => e.id)]
            : [],
        );
        const boundFaults = [...boundFaultIds]
          .map(fid => resultFaultById.get(fid))
          .filter((fault): fault is FaultRecord => Boolean(fault));
        const verifiedCheckEndpoint = actionProof?.verifiedCheck.endpoint ?? null;
        const verifiedCheckOperation = actionProof?.verifiedCheck.operation ?? null;
        const qualifiedEndpointsByPath = new Map<string, Set<string>>();
        const registerQualifiedEndpoint = (candidate: string | null | undefined, scopeResource?: string | null): void => {
          if (!candidate || typeof candidate !== 'string' || !candidate.trim()) return;
          const norm = normalizeActionCheckEndpoint(candidate);
          if (!isQualifiedActionCheckEndpoint(norm)) return;
          if (scopeResource && actionProof && scopeResource !== `${actionProof.resource.type}:${actionProof.resource.id}`) return;
          const pathAndQuery = extractActionCheckPathAndQuery(norm);
          let set = qualifiedEndpointsByPath.get(pathAndQuery);
          if (!set) {
            set = new Set<string>();
            qualifiedEndpointsByPath.set(pathAndQuery, set);
          }
          set.add(norm);
        };
        if (actionProof && verifiedCheckEndpoint !== null && isQualifiedActionCheckEndpoint(verifiedCheckEndpoint)) {
          const actionResourceKey = `${actionProof.resource.type}:${actionProof.resource.id}`;
          registerQualifiedEndpoint(verifiedCheckEndpoint);
          const invEvidenceRows = await observationRows(
            c,
            `SELECT metadata_json, CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document
             FROM investigation_evidence WHERE investigation_id = ? FOR SHARE`,
            [investigationId],
          );
          for (const evRow of invEvidenceRows) {
            const evMeta = decode(evRow.metadata_json);
            const evRaw = decodeRawDocument(evRow.raw_document ?? evRow.raw_json);
            const evResources = evidenceResourceKeys(evMeta);
            const evIdentity = evRaw !== null && evRaw !== undefined
              ? extractOperationIdentity(evRaw)
              : normalizeStoredFaultIdentity(evMeta?.faultIdentity);
            if (evResources.size > 0 && !evResources.has(actionResourceKey)) continue;
            if (evIdentity.resourceId !== null && evIdentity.resourceId !== actionResourceKey) continue;
            registerQualifiedEndpoint(evIdentity.endpoint);
            registerQualifiedEndpoint(normalizeStoredFaultIdentity(evMeta?.faultIdentity).endpoint);
            if (typeof evMeta?.endpoint === 'string' && evMeta.endpoint.trim()) {
              registerQualifiedEndpoint(evMeta.endpoint);
            }
            for (const rawEp of extractRawEndpointPaths(evRaw)) registerQualifiedEndpoint(rawEp);
            for (const urlStr of collectEmbeddedQualifiedUrls(evRaw)) registerQualifiedEndpoint(urlStr);
            if (typeof evMeta?.summary === 'string') {
              for (const urlStr of collectEmbeddedQualifiedUrls(evMeta.summary)) registerQualifiedEndpoint(urlStr);
            }
          }
          const invReportRows = await observationRows(
            c,
            'SELECT conclusion FROM action_verification_reports WHERE investigation_id = ? FOR SHARE',
            [investigationId],
          );
          for (const repRow of invReportRows) {
            const rep = decode(repRow.conclusion);
            if (!rep || typeof rep !== 'object') continue;
            const slots = [
              ...(Array.isArray(rep.before) ? rep.before : []),
              ...(Array.isArray(rep.readiness) ? rep.readiness : []),
              ...(Array.isArray(rep.observation) ? rep.observation : []),
            ];
            const firstServerId = slots.find((s: any) => typeof s?.sample?.serverId === 'number')?.sample?.serverId;
            if (typeof firstServerId === 'number' && `server:${firstServerId}` !== actionResourceKey) continue;
            if (typeof rep.verifiedCheck?.endpoint === 'string') registerQualifiedEndpoint(rep.verifiedCheck.endpoint);
            for (const slot of slots) {
              if (typeof slot?.sample?.endpoint === 'string') {
                const sampleScope = typeof slot.sample.serverId === 'number' ? `server:${slot.sample.serverId}` : null;
                registerQualifiedEndpoint(slot.sample.endpoint, sampleScope);
              }
            }
          }
        }
        const verifiedMatchingStructuredKeys = new Set<string>();
        if (actionProof && verifiedCheckEndpoint !== null) {
          for (const bf of boundFaults) {
            if (!isHealthObjectFault(bf)) continue;
            const bfEndpoint = extractEvidenceTrustedEndpoint(bf);
            if (bfEndpoint === verifiedCheckEndpoint && bf.structuredKey) {
              verifiedMatchingStructuredKeys.add(bf.structuredKey);
            }
          }
        }
        const matchesVerifiedActionEndpoint = (fault: FaultRecord, faultEndpoint: string, targetVerifiedEndpoint: string): boolean => {
          if (faultEndpoint === targetVerifiedEndpoint) return true;
          if (
            faultEndpoint.startsWith('/')
            && isQualifiedActionCheckEndpoint(targetVerifiedEndpoint)
            && extractActionCheckPathAndQuery(targetVerifiedEndpoint) === faultEndpoint
            && boundFaultIds.has(fault.evidenceId)
          ) {
            const known = qualifiedEndpointsByPath.get(faultEndpoint);
            const hasCompetingBoundHealthFault = boundFaults.some(
              other => other.evidenceId !== fault.evidenceId
                && isHealthObjectFault(other)
                && structuredFaultsConflict(fault, other),
            );
            return Boolean(
              known
              && known.size === 1
              && known.has(targetVerifiedEndpoint)
              && !hasCompetingBoundHealthFault,
            );
          }
          return false;
        };
        const hasPassedFullHealthObservation = (proof: typeof actionProof): boolean =>
          Boolean(proof
            && proof.report.state === 'passed'
            && proof.report.observation.length === 30
            && proof.report.observation.every(slot => slot.sample !== null && slot.sample.httpStatus === 200));
        const matchesActionProof = (proof: typeof actionProof, fault: FaultRecord, explicitlyLinked: boolean): boolean => {
          if (!proof) return false;
          const actionResourceKey = `${proof.resource.type}:${proof.resource.id}`;
          const actionUnit = normalizeExact(proof.plan.parameters?.unit);
          if (fault.identity.resourceId !== null && fault.identity.resourceId !== actionResourceKey) return false;
          if (fault.resources.size > 0 && !fault.resources.has(actionResourceKey)) return false;
          if (proof.resource.type === 'server'
            && (fault.identity.schema !== null || fault.identity.table !== null || fault.identity.rowId !== null)) {
            return false;
          }
          const targetIsHealthEndpoint = fault.identity.targetKey !== null
            && (fault.identity.targetKey.startsWith('/') || /^https?:\/\//i.test(fault.identity.targetKey))
            && HEALTH_ENDPOINT.test(extractActionCheckPath(fault.identity.targetKey));
          if (fault.identity.targetKey !== null && actionUnit !== null
            && !targetIsHealthEndpoint
            && fault.identity.targetKey !== actionUnit && fault.identity.targetKey !== actionResourceKey) {
            return false;
          }
          if (!hasBasicHealthShape(fault).valid) return false;
          const faultEndpoint = extractEvidenceTrustedEndpoint(fault);
          if (targetIsHealthEndpoint && (verifiedCheckEndpoint === null
            || !matchesVerifiedActionEndpoint(fault, normalizeActionCheckEndpoint(fault.identity.targetKey!), verifiedCheckEndpoint))) {
            return false;
          }
          if (isHealthObjectFault(fault)) {
            const boundOrMatched = boundFaultIds.has(fault.evidenceId)
              || (fault.structuredKey !== null && verifiedMatchingStructuredKeys.has(fault.structuredKey));
            if (!boundOrMatched) return false;
            if (verifiedCheckEndpoint === null || faultEndpoint === null) return false;
            if (verifiedCheckOperation !== null && fault.identity.operation !== null
              && fault.identity.operation !== verifiedCheckOperation) {
              return false;
            }
            return matchesVerifiedActionEndpoint(fault, faultEndpoint, verifiedCheckEndpoint);
          }
          // Unstructured legacy plaintext fault: require explicit linkage, direct binding, full 30x200
          // observation, and verified endpoint parity with the action verifier.
          if (!explicitlyLinked || fault.structured) return false;
          if (!boundFaultIds.has(fault.evidenceId)) return false;
          if (!hasPassedFullHealthObservation(proof)) return false;
          if (verifiedCheckEndpoint === null || faultEndpoint === null) return false;
          return matchesVerifiedActionEndpoint(fault, faultEndpoint, verifiedCheckEndpoint);
        };
        const validateFaultLink = (
          link: FeedbackFaultVerification,
          proofMap: ReadonlyMap<string, { meta: any; raw: unknown }>,
          currentActionProof: typeof actionProof,
        ): boolean => {
          if (link.faultEvidenceIds.length === 0) return false;
          if (link.faultEvidenceIds.length > 1 && !link.basis?.trim()) return false;
          const linkedFaults: FaultRecord[] = [];
          for (const fid of link.faultEvidenceIds) {
            const fault = resultFaultById.get(fid);
            if (!fault) return false;
            linkedFaults.push(fault);
          }
          for (let i = 0; i < linkedFaults.length; i++) {
            for (let j = i + 1; j < linkedFaults.length; j++) {
              if (structuredFaultsConflict(linkedFaults[i], linkedFaults[j])) return false;
            }
          }
          const proofIds = link.proofEvidenceIds ?? [];
          if (proofIds.length > 0) {
            for (const pid of proofIds) {
              const entry = proofMap.get(pid);
              if (!entry || !isOperationalProof(entry.meta, entry.raw)) return false;
              for (const fault of linkedFaults) {
                if (fault.structured) {
                  if (!matchesStructuredFault(entry.meta, entry.raw, fault)) return false;
                } else if (!matchesUnidentifiedResourceScope(entry.meta, entry.raw, fault)) {
                  return false;
                }
              }
            }
            return true;
          }
          if (!currentActionProof) return false;
          return linkedFaults.every(fault => matchesActionProof(currentActionProof, fault, true));
        };
        // Validate any explicit fault-to-proof associations declared on this recovery or close command immediately.
        for (const link of submittedVerification.faultVerifications ?? []) {
          if (!validateFaultLink(link, submittedProofById, actionProof)) {
            throw invalidFault(`故障关联无效或证据不匹配：${link.faultEvidenceIds.join('、')}。`);
          }
        }
        if (command.kind === 'close' && command.problemStatus === 'resolved') {
          const [counter] = await observationRows(c, `SELECT accepted_version, created_at FROM investigation_feedback
            WHERE investigation_id = ? AND result_id = ? AND result_version = ?
              AND JSON_UNQUOTE(JSON_EXTRACT(command_json, '$.kind')) = 'rating'
              AND JSON_UNQUOTE(JSON_EXTRACT(command_json, '$.rating')) = 'incorrect'
            ORDER BY accepted_version DESC LIMIT 1 FOR SHARE`, [investigationId, result.id, result.version]);
          const counterAt = counter ? new Date(counter.created_at).getTime() : 0;
          const counterVersion = counter ? Number(counter.accepted_version) : 0;
          if (resultFaults.length > 0) {
            const activeLinks: FeedbackFaultVerification[] = [...(submittedVerification.faultVerifications ?? [])];
            const recoveryRows = await observationRows(c, `SELECT accepted_version, command_json, created_at FROM investigation_feedback
              WHERE investigation_id = ? AND result_id = ? AND result_version = ?
                AND JSON_UNQUOTE(JSON_EXTRACT(command_json, '$.kind')) = 'recovery'
              ORDER BY accepted_version DESC FOR SHARE`, [investigationId, result.id, result.version]);
            for (const row of recoveryRows) {
              const createdMs = new Date(row.created_at).getTime();
              const acceptedVer = Number(row.accepted_version);
              if (reopenCutoffMs > 0 && createdMs <= reopenCutoffMs) continue;
              if (reopenCutoffVersion > 0 && acceptedVer <= reopenCutoffVersion) continue;
              if (counter && (createdMs < counterAt || acceptedVer < counterVersion)) continue;
              const recCmd = decode(row.command_json);
              const recLinks: FeedbackFaultVerification[] = Array.isArray(recCmd?.verification?.faultVerifications)
                ? recCmd.verification.faultVerifications : [];
              for (const link of recLinks) {
                const usesActionReport = (link.proofEvidenceIds ?? []).length === 0;
                if (usesActionReport) {
                  const recAction = recCmd?.verification?.actionReport;
                  const curAction = submittedVerification.actionReport;
                  if (!actionProof || !recAction || !curAction
                    || recAction.id !== curAction.id || recAction.version !== curAction.version || recAction.hash !== curAction.hash) {
                    continue;
                  }
                }
                if (validateFaultLink(link, submittedProofById, actionProof)) {
                  activeLinks.push(link);
                }
              }
            }
            const actionToken = actionProof ? `action:${actionProof.report.id}:${actionProof.report.version}` : null;
            const tokensOfLink = (link: FeedbackFaultVerification): string[] => {
              const proofIds = link.proofEvidenceIds ?? [];
              return proofIds.length > 0
                ? proofIds.map(pid => `ev:${pid}`)
                : actionToken ? [actionToken] : [];
            };
            const directTokensByFault = new Map<string, string[]>();
            const linksByFault = new Map<string, FeedbackFaultVerification[]>();
            const allTokensByFault = new Map<string, Set<string>>();
            for (const fault of resultFaults) {
              const direct: string[] = [];
              if (fault.structured) {
                for (const [pid, { meta, raw }] of operationalProofById) {
                  if (matchesStructuredFault(meta, raw, fault)) direct.push(`ev:${pid}`);
                }
                if (actionToken && matchesActionProof(actionProof, fault, false)) direct.push(actionToken);
              } else if (actionToken && matchesActionProof(actionProof, fault, false)) {
                direct.push(actionToken);
              }
              const links = activeLinks.filter(link => link.faultEvidenceIds.includes(fault.evidenceId));
              const all = new Set<string>(direct);
              for (const link of links) {
                for (const tok of tokensOfLink(link)) all.add(tok);
              }
              directTokensByFault.set(fault.evidenceId, direct);
              linksByFault.set(fault.evidenceId, links);
              allTokensByFault.set(fault.evidenceId, all);
            }
            const missingCoverage: FaultRecord[] = [];
            const missingCorrelation: FaultRecord[] = [];
            for (const fault of resultFaults) {
              const direct = directTokensByFault.get(fault.evidenceId)!;
              const links = linksByFault.get(fault.evidenceId)!;
              if (direct.length === 0 && links.length === 0) {
                missingCoverage.push(fault);
                continue;
              }
              // Unidentified legacy failure receipts not directly bound to an approved action report require
              // an explicit authorized fault link; if that link's proof is simultaneously depended on by another
              // fault receipt in this result, both receipts must be explicitly correlated together with a basis.
              if (!fault.structured && direct.length === 0) {
                const hasValidCoverage = links.some(link => {
                  const linkTokens = new Set(tokensOfLink(link));
                  if (linkTokens.size === 0) return false;
                  const linkFaultSet = new Set(link.faultEvidenceIds);
                  const linkStructuredKeys = new Set<string>();
                  for (const fid of link.faultEvidenceIds) {
                    const sk = resultFaultById.get(fid)?.structuredKey;
                    if (sk) linkStructuredKeys.add(sk);
                  }
                  for (const other of resultFaults) {
                    if (other.evidenceId === fault.evidenceId) continue;
                    const otherTokens = allTokensByFault.get(other.evidenceId)!;
                    const overlaps = [...linkTokens].some(tok => otherTokens.has(tok));
                    if (!overlaps) continue;
                    const otherHasIndependentProof = [...otherTokens].some(tok => !linkTokens.has(tok));
                    if (!otherHasIndependentProof) {
                      const explicitlyCorrelated = (linkFaultSet.has(other.evidenceId)
                        || (other.structuredKey !== null && linkStructuredKeys.has(other.structuredKey)))
                        && Boolean(link.basis?.trim());
                      if (!explicitlyCorrelated) return false;
                    }
                  }
                  return true;
                });
                if (!hasValidCoverage) missingCorrelation.push(fault);
              }
            }
            if (missingCoverage.length > 0) {
              throw invalidFault(`以下故障缺少匹配的成功复测、行动报告或明确核验关联：${missingCoverage.map(describeFault).join('、')}。`);
            }
            if (missingCorrelation.length > 0) {
              throw invalidFault(`以下旧失败回执与共享复测的其他故障缺少同故障关联及依据：${missingCorrelation.map(describeFault).join('、')}。`);
            }
          } else {
            // Fallback for legacy results that do not directly cite failed evidence: enforce structured baselines
            // captured on this investigation if any exist.
            const fallbackStructured = extractFaultRecords(await observationRows(c, `SELECT id, metadata_json,
                CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document
                FROM investigation_evidence WHERE investigation_id = ? ORDER BY id ASC LIMIT 200 FOR SHARE`, [investigationId]))
              .filter(fault => fault.structured);
            const seenKeys = new Set<string>();
            const baselineFaults: FaultRecord[] = [];
            for (const baseline of fallbackStructured) {
              if (!baseline.structuredKey || seenKeys.has(baseline.structuredKey)) continue;
              seenKeys.add(baseline.structuredKey);
              baselineFaults.push(baseline);
            }
            if (baselineFaults.length > 0) {
              const uncovered = baselineFaults.filter(fault =>
                !matchesActionProof(actionProof, fault, false)
                && ![...operationalProofById.values()].some(({ meta, raw }) => matchesStructuredFault(meta, raw, fault)));
              if (uncovered.length > 0) {
                throw invalidFault(`以下历史故障基线缺少匹配的恢复验证：${uncovered.map(describeFault).join('、')}。`);
              }
            }
          }
          if (counter) {
            const hasPostCounterAction = Boolean(actionProof) && (
              Date.parse(actionProof!.report.createdAt) >= counterAt
              || (actionProof!.report.observedUntil !== null && Date.parse(actionProof!.report.observedUntil) >= counterAt)
            );
            const hasPostCounterOperational = metadata.some((m, index) =>
              isOperationalProof(m, raws[index])
              && typeof m.collectedAt === 'string'
              && Date.parse(m.collectedAt) >= counterAt);
            if (!hasPostCounterAction && !hasPostCounterOperational) throw new InvestigationStoreError('VERSION_CONFLICT');
          }
        }
      }
      if ((command.kind === 'recovery' || command.kind === 'close') && 'verification' in command && command.verification
        && (!actionProof && !coversRecoveryWindow(command.verification, metadata) || investigation.resources.some(resource =>
          !(actionProof && actionProof.resource.type === resource.type && actionProof.resource.id === resource.id) && !coversRecoveryWindow(command.verification, metadata.filter(row => row.resources.some((ref: { type: string; id: number }) =>
            ref.type === resource.type && ref.id === resource.id)))))) throw invalidObservation();
      const [clock] = await observationRows(c, 'SELECT CURRENT_TIMESTAMP(3) AS now');
      const createdAt = new Date(clock.now).toISOString();
      const safe = redactEvidence(command) as InvestigationFeedbackRequest;
      const verification = 'verification' in safe && safe.verification
        ? { ...safe.verification, verifiedAt: createdAt, verifiedBy: actor.userId, status: 'human_confirmed' as const } : undefined;
      const id = randomUUID(), version = investigation.version + 1;
      await c.execute(`INSERT INTO investigation_feedback
        (id, investigation_id, result_id, result_version, actor_id, idempotency_key, payload_hash, accepted_version, command_json, verification_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, investigationId, result.id, result.version, actor.userId,
        Buffer.from(key), hash, version, JSON.stringify(safe), verification ? JSON.stringify(verification) : null, new Date(createdAt)]);
      if (command.kind === 'close') {
        await c.execute('UPDATE investigations SET lifecycle = ?, problem_status = ?, version = ? WHERE id = ?', [command.lifecycle, command.problemStatus, version, investigationId]);
      } else await c.execute('UPDATE investigations SET version = ? WHERE id = ?', [version, investigationId]);
      const [state] = await observationRows(c, 'SELECT lifecycle, problem_status FROM investigations WHERE id = ?', [investigationId]);
      await appendObservation(c, investigationId, `feedback:${id}`, { type: 'investigation.changed', occurredAt: createdAt,
        payload: { version, lifecycle: state.lifecycle, problemStatus: state.problem_status } });
      return { id, investigationId, actorId: actor.userId, version, command: safe, createdAt, staleResult: false, references, ...(verification ? { verification } : {}) };
    });
  }
  async list(caller: ActorContext, investigationId: string, before?: number, limit = 20) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw invalidObservation();
    return this.transaction(caller, investigationId, async (c, investigation, actor) => {
      const [latest] = await observationRows(c, 'SELECT COALESCE(MAX(version), 0) AS version FROM investigation_results WHERE investigation_id = ?', [investigationId]);
      const [reopenBoundary] = await observationRows(c,
        `SELECT CAST(JSON_EXTRACT(event_json, '$.payload.version') AS UNSIGNED) AS reopened_version
         FROM investigation_stream_events
         WHERE investigation_id = ? AND source_key LIKE 'reopen:%'
         ORDER BY sequence DESC LIMIT 1 FOR SHARE`, [investigationId]);
      const reopenedVersion = reopenBoundary ? Number(reopenBoundary.reopened_version) : 0;
      const closeRows = await observationRows(c,
        `SELECT accepted_version FROM investigation_feedback
         WHERE investigation_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(command_json, '$.kind')) = 'close'
         ORDER BY accepted_version DESC LIMIT 2 FOR SHARE`, [investigationId]);
      const priorCycleCloseVersion = ['open', 'waiting'].includes(investigation.lifecycle)
        ? (closeRows[0] ? Number(closeRows[0].accepted_version) : 0)
        : (closeRows[1] ? Number(closeRows[1].accepted_version) : 0);
      const rows = await observationRows(c, `SELECT * FROM investigation_feedback WHERE investigation_id = ? ${before === undefined ? '' : 'AND accepted_version < ?'} ORDER BY accepted_version DESC LIMIT ?`, [investigationId, ...(before === undefined ? [] : [before]), limit + 1]);
      const items: InvestigationFeedbackRecord[] = [];
      for (const row of rows.slice(0, limit)) {
        const result = await this.result(c, investigation, row.result_id, Number(row.result_version));
        const { references, metadata } = await this.references(c, actor, investigation, result, decode(row.command_json), false);
        const record = this.record(row, references, Number(latest.version));
        if (record.verification && ['recovery', 'close'].includes(record.command.kind)) {
          const [source] = await observationRows(c, 'SELECT request_snapshot FROM investigation_requests WHERE id=? AND investigation_id=? FOR SHARE', [result.requestId, investigationId]);
          record.staleVerification = record.staleResult
            || (reopenedVersion > 0 && Number(row.accepted_version) < reopenedVersion)
            || (priorCycleCloseVersion > 0 && Number(row.accepted_version) <= priorCycleCloseVersion)
            || references.some(ref => ref.status === 'expired')
            || decode(source?.request_snapshot)?.scopeVersion !== investigation.scopeVersion
            || !await currentRecoveryTimeline(c, investigationId, investigation.scopeVersion, record.verification,
              references.filter((_, index) => metadata[index]?.source === 'retest:formal-observations').map(ref => ref.id));
        }
        if (record.verification?.actionReport) {
          record.staleVerification = record.staleVerification || record.staleResult || investigation.version !== record.version;
          if (!record.staleVerification) {
            try {
              await this.actionReports.forFeedback(c as never, actor, investigationId, result.id, result.version,
                Number(row.accepted_version) - 1, record.verification.actionReport, record.verification.from, record.verification.to);
            } catch (error) {
              // Revoked callers must still fail the entire content read; expired/old proof is retained as stale history.
              if (error instanceof Error && ['OPERATIONS_PRECONDITION_FAILED', 'OPERATIONS_VERSION_CONFLICT', 'OPERATIONS_EXPIRED'].includes(error.message)) record.staleVerification = true;
              else if (error instanceof Error && ['OPERATIONS_NOT_FOUND', 'OPERATIONS_FORBIDDEN'].includes(error.message)) throw absentObservation();
              else throw error;
            }
          }
        }
        items.push(record);
      }
      return { items, nextBefore: rows.length > limit ? items.at(-1)!.version : null };
    });
  }
}
