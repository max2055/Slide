import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import type { ActorContext } from '../auth/actor-context.js';
import { dbConnection } from '../db-connection.js';
import { evidenceHash, redactEvidence } from '../analysis/analysis-evidence.js';
import { extractActionCheckPath, extractActionCheckPathAndQuery, isQualifiedActionCheckEndpoint, normalizeActionCheckEndpoint } from './check-endpoint-utils.js';
import { InvestigationAuthorization } from './authorization.js';
import { currentRecoveryTimeline } from './recovery-timeline.js';
import { InvestigationStoreError, type AdmissionInvestigation } from './store.js';
import {
  decodeRawDocument, extractOperationIdentity, extractRawEndpointPaths, hasFailureSignal,
  isFailedEvidenceReceipt, normalizeStoredFaultIdentity, reconcileEvidenceCheckEndpoint, type OperationIdentity,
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
const CONNECTIVITY_TOOLS = new Set(['sql_probe', 'connectivity_check', 'ping', 'health_check', 'healthcheck']);
const NON_HEALTH_ERROR_CODE = /\b(?:ENOENT|EACCES|EPERM|ENOSPC|EROFS|EISDIR|ENOTDIR|EIO|ER_[A-Z0-9_]+|SQLSTATE)\b/i;
const HEALTH_ENDPOINT = /^\/?(?:(?:api|v\d+|actuator)\/)*(?:_?healthz?|readyz?|livez?|readiness|liveness|status|ping)(?:\/[a-z0-9._-]+)*(?:\/|\?|$)/i;
const SERVICE_HEALTH_OPERATION = /^(?:(?:get|check|http|service|unit|app|demo|server|api|worker|web|process|endpoint)\s+){0,2}(?:\/?(?:api\/)?(?:healthz?|readyz?|livez?)(?:\/[a-z0-9._-]+)*|health(?:\s*check|\s*probe)?|readiness(?:\s*check|\s*probe)?|liveness(?:\s*check|\s*probe)?|availability(?:\s*check)?|status(?:\s*check)?|ping|probe|healthcheck)$|^(?:restart|start|reload|recover)\s+(?:service\s+|unit\s+)?[a-z0-9._-]+(?:\s+[a-z0-9._-]+){0,3}$|(?:服务|实例|进程)?(?:健康检查|健康探测|健康状态|就绪检查|就绪探测|存活检查|可用性检查|重启服务|服务重启|服务恢复)/i;
const NON_HEALTH_OPERATION = /\b(?:export|archive|backup|restore|import|migrate|migration|settle|order|payment|billing|invoice|sync|replication|query|select|insert|update|delete|ddl|dml|write|upload|download|report|batch|job|cron)\b|(?:归档|导出|备份|恢复文件|导入|迁移|结算|下单|支付|同步|写入|查询)/i;
const isRetestObservationSource = (s: unknown) => s === 'retest:formal-observations' || s === 'retest:hertzbeat-observations';
const isHealthCheckTarget = (t: string | null): t is string => t !== null && (t.startsWith('/') || isQualifiedActionCheckEndpoint(t)) && HEALTH_ENDPOINT.test(extractActionCheckPath(t));

function hasPositiveOperationOutcome(value: unknown, depth = 0): boolean {
  if (depth > 4 || !value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  if ((typeof o.outcome === 'string' && POSITIVE_OUTCOME_CODE.test(o.outcome.trim()))
    || (typeof o.status === 'string' && POSITIVE_OUTCOME_CODE.test(o.status.trim()))) return true;
  if (typeof o.httpStatus === 'number' && o.httpStatus >= 200 && o.httpStatus < 300 && !hasFailureSignal(o, depth)
    && (o.operation !== undefined || o.endpoint !== undefined || o.path !== undefined || o.url !== undefined || o.ok === true || o.success === true)) return true;
  return ['data', 'result', 'output', 'receipt'].some(k => k in o && hasPositiveOperationOutcome(o[k], depth + 1));
}

function isConnectivityProbe(meta: any, raw: any): boolean {
  const name = typeof meta?.toolName === 'string' ? meta.toolName.trim().toLowerCase() : '';
  if (name && CONNECTIVITY_TOOLS.has(name)) return true;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    if ((typeof o.sql === 'string' && /^\s*SELECT\s+1(?:\s+AS\s+\w+)?\s*;?\s*$/i.test(o.sql))
      || (typeof o.operation === 'string' && /\b(?:SELECT\s+1|connectivity|health\s*check|ping|liveness|readiness)\b/i.test(o.operation))) return true;
  }
  return false;
}

function collectRawSignalStrings(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || value == null) return out;
  if (typeof value === 'string') { if (value.trim()) out.push(value.trim()); return out; }
  if (typeof value !== 'object') return out;
  if (Array.isArray(value)) { for (const i of value) collectRawSignalStrings(i, depth + 1, out); return out; }
  const o = value as Record<string, unknown>;
  for (const k of ['code', 'errorCode', 'error', 'message', 'reason', 'operation', 'action', 'check', 'summary', 'endpoint', 'path', 'route', 'url']) {
    if (typeof o[k] === 'string' && (o[k] as string).trim()) out.push((o[k] as string).trim());
  }
  for (const nk of ['target', 'data', 'result', 'output', 'receipt', 'detail', 'check', 'error']) {
    if (nk in o && typeof o[nk] === 'object') collectRawSignalStrings(o[nk], depth + 1, out);
  }
  return out;
}

function hasServiceHealthSignal(raw: unknown, meta: any, depth = 0): boolean {
  if (depth === 0 && typeof raw === 'string') return false;
  if (typeof meta?.summary === 'string' && SERVICE_HEALTH_OPERATION.test(meta.summary.replace(/[_-]+/g, ' ').trim())) return true;
  if (depth > 4 || !raw || typeof raw !== 'object') return false;
  if (Array.isArray(raw)) return raw.some(i => hasServiceHealthSignal(i, undefined, depth + 1));
  const o = raw as Record<string, unknown>;
  if ((typeof o.httpStatus === 'number' && o.httpStatus >= 400) || o.active === false || o.running === false) return true;
  if (['check', 'summary', 'operation'].some(k => typeof o[k] === 'string' && SERVICE_HEALTH_OPERATION.test((o[k] as string).replace(/[_-]+/g, ' ').trim()))) return true;
  return ['data', 'result', 'output', 'receipt', 'detail', 'check'].some(k => k in o && hasServiceHealthSignal(o[k], undefined, depth + 1));
}

function evidenceResourceKeys(meta: any): Set<string> {
  const keys = new Set<string>();
  if (Array.isArray(meta?.resources)) for (const r of meta.resources) if (r && typeof r.type === 'string' && r.id != null) keys.add(`${r.type}:${r.id}`);
  return keys;
}

function isPassiveMetricEvidence(meta: any, raw: any): boolean {
  if (isRetestObservationSource(meta?.source) || isConnectivityProbe(meta, raw)) return true;
  if (typeof meta?.source !== 'string' || !meta.source.startsWith('tool:')) return false;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    if (!(typeof o.operation === 'string' && o.operation.trim()) && typeof o.sql === 'string'
      && /^\s*SELECT\b/i.test(o.sql) && !/\bFOR\s+(?:UPDATE|SHARE)\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/i.test(o.sql)) return true;
  }
  const toolName = typeof meta?.toolName === 'string' ? meta.toolName.trim() : '';
  if (toolName && PASSIVE_METRIC_TOOLS.has(toolName)) return true;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    if (hasPositiveOperationOutcome(o)) return false;
    if (typeof o.metric === 'string' || Array.isArray((o.data as any)?.metrics) || Array.isArray((o.data as any)?.observations)) return true;
  }
  return !hasPositiveOperationOutcome(raw);
}

type FaultRecord = {
  evidenceId: string; originalCollection: string | null; structured: boolean; identity: OperationIdentity;
  resources: Set<string>; structuredKey: string | null; meta: any; raw: unknown;
};

const makeStructuredKey = (id: OperationIdentity, resources: ReadonlySet<string>) =>
  `${id.resourceId ?? ''}|${id.operation ?? ''}|${id.schema ?? ''}|${id.table ?? ''}|${id.rowId ?? ''}|${id.endpoint ?? ''}|${id.targetKey ?? ''}|${[...resources].sort().join(',')}`;

const describeFault = (f: FaultRecord) => {
  const scope = [f.identity.operation, f.identity.targetKey, f.identity.endpoint].filter(Boolean).join(' / ');
  return scope ? `${f.evidenceId}（${scope}）` : f.evidenceId;
};

function originalCollectionKey(row: any, meta: any): string | null {
  const sk = Buffer.isBuffer(row.source_key) ? row.source_key.toString('utf8') : row.source_key;
  const cid = typeof meta?.collectionId === 'string' ? meta.collectionId : typeof sk === 'string' && sk.startsWith('canonical-tool:') ? sk.slice('canonical-tool:'.length) : null;
  return cid && typeof row.run_id === 'string' && typeof meta?.toolName === 'string' ? JSON.stringify([row.run_id, cid, meta.toolName, [...evidenceResourceKeys(meta)].sort()]) : null;
}

function extractFaultRecords(rows: readonly any[]): FaultRecord[] {
  const faults: FaultRecord[] = [];
  for (const row of rows) {
    const meta = decode(row.metadata_json), raw = decodeRawDocument(row.raw_document ?? row.raw_json);
    if (!isFailedEvidenceReceipt(meta, raw)) continue;
    const identity = raw != null ? extractOperationIdentity(raw) : normalizeStoredFaultIdentity(meta?.faultIdentity);
    const structured = identity.resourceId !== null || identity.operation !== null || identity.schema !== null || identity.targetKey !== null || identity.endpoint !== null || identity.checkEndpointConflict === true;
    if (identity.endpoint === null && typeof meta?.endpoint === 'string' && meta.endpoint.trim()) identity.endpoint = normalizeActionCheckEndpoint(meta.endpoint);
    const resources = evidenceResourceKeys(meta);
    faults.push({ evidenceId: String(row.id), originalCollection: originalCollectionKey(row, meta), structured, identity, resources, structuredKey: structured ? makeStructuredKey(identity, resources) : null, meta, raw });
  }
  return faults;
}

const IDENTITY_FIELDS = ['resourceId', 'operation', 'schema', 'table', 'rowId'] as const;

export class InvestigationFeedbackStore extends InvestigationObservationDatabase {
  private readonly results: InvestigationResultStore;
  constructor(poolProvider: () => Pool | null = () => dbConnection.getPool(), authorization = new InvestigationAuthorization()) {
    super(poolProvider, authorization);
    this.results = new InvestigationResultStore(poolProvider, authorization);
  }
  private async result(c: PoolConnection, inv: Readonly<AdmissionInvestigation>, id: string, version: number): Promise<VersionedInvestigationResult> {
    const [row] = await observationRows(c, 'SELECT * FROM investigation_results WHERE id = ? AND investigation_id = ? AND version = ? FOR SHARE', [id, inv.id, version]);
    if (!row) throw absentObservation();
    return { id: row.id, version: Number(row.version), investigationId: inv.id, requestId: row.request_id, runId: row.run_id, result: decode(row.result_json) };
  }
  private async references(c: PoolConnection, actor: ActorContext, inv: Readonly<AdmissionInvestigation>, result: VersionedInvestigationResult, command: InvestigationFeedbackRequest, available: boolean) {
    const ids = feedbackEvidenceIds(command);
    if ('verification' in command && command.verification?.actionReport) throw invalidObservation();
    await this.results.authorizedBindings(c, actor, inv, result, [...new Set([...resultEvidenceIds(result.result), ...ids])]);
    await this.results.authorizedBindings(c, actor, inv, result, ids, available);
    const references: InvestigationFeedbackRecord['references'] = [], metadata = [], raws: unknown[] = [];
    for (const id of ids) {
      const [row] = await observationRows(c, `SELECT content_hash, metadata_json, CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document, expires_at, expired_at FROM investigation_evidence WHERE id = ? FOR SHARE`, [id]);
      references.push({ id, contentHash: row.content_hash, status: row.expired_at || new Date(row.expires_at).getTime() <= Date.now() ? 'expired' : 'available' });
      metadata.push(decode(row.metadata_json)); raws.push(decodeRawDocument(row.raw_document ?? row.raw_json));
    }
    return { references, metadata, raws };
  }
  private record(row: any, references: InvestigationFeedbackRecord['references'], latest: number): InvestigationFeedbackRecord {
    return {
      id: row.id, investigationId: row.investigation_id, actorId: Number(row.actor_id), version: Number(row.accepted_version),
      command: decode(row.command_json), createdAt: new Date(row.created_at).toISOString(), staleResult: Number(row.result_version) !== latest,
      references, ...(row.verification_json ? { verification: decode(row.verification_json) } : {}),
    };
  }

  private async verifyFaultResolution(
    c: PoolConnection, investigationId: string, result: VersionedInvestigationResult, command: InvestigationFeedbackRequest,
    metadata: any[], raws: unknown[], reopenCutoffMs: number, reopenCutoffVersion: number,
  ): Promise<void> {
    const submittedVerification = command.kind === 'recovery' ? command.verification : (command as any).verification!;
    const submittedProofById = new Map<string, { meta: any; raw: unknown }>(submittedVerification.evidenceIds.map((id: string, i: number) => [id, { meta: metadata[i], raw: raws[i] }]));
    const invalidFault = (detail: string) => new InvestigationStoreError('INVESTIGATION_INPUT_INVALID', undefined, detail);

    const endpointsByCollection = new Map<string, string[]>(), conflictingCollections = new Set<string>(), qualifiedPathsByResource = new Map<string, Set<string>>();
    const evidenceCheck = (f: FaultRecord) => f.originalCollection && conflictingCollections.has(f.originalCollection)
      ? { conflict: true, endpoint: undefined }
      : reconcileEvidenceCheckEndpoint(f.identity, f.raw, f.meta?.endpoint, f.originalCollection ? endpointsByCollection.get(f.originalCollection) : undefined);
    const hasQualifiedPath = (f: FaultRecord, ep?: string) => {
      const p = ep === undefined ? undefined : extractActionCheckPathAndQuery(ep);
      return [...f.resources, ...(f.identity.resourceId ? [f.identity.resourceId] : [])].some(r => p === undefined ? Boolean(qualifiedPathsByResource.get(r)?.size) : qualifiedPathsByResource.get(r)?.has(p));
    };
    const isUnlocatedHealthFault = (f: FaultRecord) => f.identity.schema === null && f.identity.table === null && f.identity.rowId === null
      && (f.identity.resourceId?.startsWith('server:') || [...f.resources].some(r => r.startsWith('server:')))
      && (f.identity.operation ? SERVICE_HEALTH_OPERATION.test(f.identity.operation.replace(/[_-]+/g, ' ')) : hasServiceHealthSignal(f.raw, f.meta));
    const matchesIndependentCheck = (meta: any, raw: unknown, f: FaultRecord, cand: OperationIdentity) => {
      const orig = evidenceCheck(f), retest = reconcileEvidenceCheckEndpoint(cand, raw, meta?.endpoint);
      if (orig.conflict || retest.conflict || (orig.endpoint && orig.endpoint !== retest.endpoint)) return false;
      const ep = orig.endpoint ?? retest.endpoint;
      return ep ? Boolean(orig.endpoint && isQualifiedActionCheckEndpoint(orig.endpoint)) || !hasQualifiedPath(f, ep) : !isUnlocatedHealthFault(f) || !hasQualifiedPath(f);
    };
    const hasAllResources = (meta: any, f: FaultRecord) => { if (!f.resources.size) return true; const cr = evidenceResourceKeys(meta); return [...f.resources].every(k => cr.has(k)); };
    const matchesStructuredFault = (meta: any, raw: unknown, f: FaultRecord) => {
      const cand = extractOperationIdentity(raw);
      if (IDENTITY_FIELDS.some(k => f.identity[k] !== null && cand[k] !== f.identity[k])) return false;
      if (!matchesIndependentCheck(meta, raw, f, cand)) return false;
      if (f.identity.table === null && f.identity.rowId === null && f.identity.targetKey !== null && cand.targetKey !== f.identity.targetKey
        && !(evidenceCheck(f).endpoint && isHealthCheckTarget(f.identity.targetKey) && isHealthCheckTarget(cand.targetKey))) return false;
      return hasAllResources(meta, f);
    };
    const matchesUnidentifiedScope = (meta: any, raw: unknown, f: FaultRecord) => {
      const cand = extractOperationIdentity(raw);
      return matchesIndependentCheck(meta, raw, f, cand) && hasAllResources(meta, f) && !(f.resources.size && cand.resourceId !== null && !f.resources.has(cand.resourceId));
    };
    const structuredFaultsConflict = (a: FaultRecord, b: FaultRecord) => {
      if (!a.structured || !b.structured) return false;
      if (IDENTITY_FIELDS.some(k => a.identity[k] !== null && b.identity[k] !== null && a.identity[k] !== b.identity[k])) return true;
      const ea = evidenceCheck(a).endpoint, eb = evidenceCheck(b).endpoint;
      if (ea && eb && ea !== eb) return true;
      return a.identity.table === null && a.identity.rowId === null && b.identity.table === null && b.identity.rowId === null
        && a.identity.targetKey !== null && b.identity.targetKey !== null && a.identity.targetKey !== b.identity.targetKey;
    };

    const resultRefIds = resultEvidenceIds(result.result);
    const resultRows = resultRefIds.length ? await observationRows(c, `SELECT id, run_id, source_key, metadata_json, CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document FROM investigation_evidence WHERE investigation_id = ? AND id IN (${resultRefIds.map(() => '?').join(', ')}) FOR SHARE`, [investigationId, ...resultRefIds]) : [];
    const resultFaults = extractFaultRecords(resultRows), resultFaultById = new Map(resultFaults.map(f => [f.evidenceId, f]));
    const fallbackStructured = !resultFaults.length && command.kind === 'close'
      ? extractFaultRecords(await observationRows(c, `SELECT id, run_id, source_key, metadata_json, CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document FROM investigation_evidence WHERE investigation_id = ? ORDER BY id ASC LIMIT 200 FOR SHARE`, [investigationId])).filter(f => f.structured)
      : [];
    const closureFaults = resultFaults.length ? resultFaults : fallbackStructured;
    const legacyCollections = new Set(closureFaults.flatMap(f => {
      if (!f.originalCollection) return [];
      const chk = evidenceCheck(f);
      return chk.legacyEndpointUnresolved || chk.endpoint?.startsWith('/') ? [f.originalCollection] : [];
    }));
    const useCheckCatalog = closureFaults.some(f => { const ep = evidenceCheck(f).endpoint; return ep === undefined ? isUnlocatedHealthFault(f) : ep.startsWith('/') && isHealthCheckTarget(ep); });
    if (useCheckCatalog || legacyCollections.size) {
      for (const row of await observationRows(c, `SELECT run_id, source_key, metadata_json, CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document FROM investigation_evidence WHERE investigation_id = ? FOR SHARE`, [investigationId])) {
        const meta = decode(row.metadata_json), raw = decodeRawDocument(row.raw_document);
        const identity = raw == null ? normalizeStoredFaultIdentity(meta?.faultIdentity) : extractOperationIdentity(raw);
        const chk = reconcileEvidenceCheckEndpoint(identity, raw, meta?.endpoint);
        if (useCheckCatalog) {
          const scope = identity.resourceId ? [identity.resourceId] : evidenceResourceKeys(meta);
          for (const ep of [chk.endpoint, identity.endpoint, meta?.endpoint, ...extractRawEndpointPaths(raw)]) {
            if (typeof ep !== 'string' || !isQualifiedActionCheckEndpoint(ep)) continue;
            const path = extractActionCheckPathAndQuery(ep);
            for (const r of scope) { const s = qualifiedPathsByResource.get(r) ?? new Set<string>(); s.add(path); qualifiedPathsByResource.set(r, s); }
          }
        }
        const col = originalCollectionKey(row, meta);
        if (!col || !legacyCollections.has(col) || !isFailedEvidenceReceipt(meta, raw)) continue;
        if (chk.conflict && !chk.legacyEndpointUnresolved) conflictingCollections.add(col);
        else if (chk.endpoint && isQualifiedActionCheckEndpoint(chk.endpoint)) { const arr = endpointsByCollection.get(col) ?? []; arr.push(chk.endpoint); endpointsByCollection.set(col, arr); }
      }
    }

    const isDirectStructuredHealthRetest = (meta: any, raw: any) => {
      if (isRetestObservationSource(meta?.source) || (typeof meta?.toolName === 'string' && PASSIVE_METRIC_TOOLS.has(meta.toolName.trim()))
        || (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as any).sql === 'string') || !hasPositiveOperationOutcome(raw)) return false;
      return resultFaults.some(f => {
        if (!f.structured) return false;
        const eps = [...(f.identity.endpoint ? [f.identity.endpoint] : []), ...extractRawEndpointPaths(f.raw)];
        if (eps.some(p => !HEALTH_ENDPOINT.test(extractActionCheckPath(p)))) return false;
        const sigs = [...collectRawSignalStrings(f.raw), ...(typeof f.meta?.summary === 'string' ? [f.meta.summary] : [])];
        if (sigs.some(s => NON_HEALTH_ERROR_CODE.test(s) || NON_HEALTH_OPERATION.test(s.replace(/[_-]+/g, ' ').trim()))) return false;
        const hasHint = (eps.length > 0 && eps.every(p => HEALTH_ENDPOINT.test(extractActionCheckPath(p))))
          || (f.identity.operation !== null && SERVICE_HEALTH_OPERATION.test(f.identity.operation.replace(/[_-]+/g, ' ').trim()));
        return hasHint && matchesStructuredFault(meta, raw, f);
      });
    };
    const isOperationalProof = (meta: any, raw: any) => !isPassiveMetricEvidence(meta, raw) || isDirectStructuredHealthRetest(meta, raw);
    const operationalProofById = new Map([...submittedProofById].filter(([, e]) => isOperationalProof(e.meta, e.raw)));
    if (command.kind === 'close' && !operationalProofById.size) throw invalidFault('仅被动指标、连通性探针或只读查询不能证明故障恢复，请提供匹配的成功复测或核验回执。');

    const validateFaultLink = (link: FeedbackFaultVerification) => {
      if (!link.faultEvidenceIds.length || (link.faultEvidenceIds.length > 1 && !link.basis?.trim()) || !(link.proofEvidenceIds ?? []).length) return false;
      const linked: FaultRecord[] = [];
      for (const fid of link.faultEvidenceIds) { const f = resultFaultById.get(fid); if (!f) return false; linked.push(f); }
      for (let i = 0; i < linked.length; i++) for (let j = i + 1; j < linked.length; j++) if (structuredFaultsConflict(linked[i], linked[j])) return false;
      return (link.proofEvidenceIds ?? []).every(pid => {
        const e = submittedProofById.get(pid);
        return Boolean(e && isOperationalProof(e.meta, e.raw) && linked.every(f => f.structured ? matchesStructuredFault(e.meta, e.raw, f) : matchesUnidentifiedScope(e.meta, e.raw, f)));
      });
    };

    for (const link of submittedVerification.faultVerifications ?? []) if (!validateFaultLink(link)) throw invalidFault(`故障关联无效或证据不匹配：${link.faultEvidenceIds.join('、')}。`);
    if (command.kind !== 'close' || command.problemStatus !== 'resolved') return;

    const [counter] = await observationRows(c, `SELECT accepted_version, created_at FROM investigation_feedback WHERE investigation_id = ? AND result_id = ? AND result_version = ? AND JSON_UNQUOTE(JSON_EXTRACT(command_json, '$.kind')) = 'rating' AND JSON_UNQUOTE(JSON_EXTRACT(command_json, '$.rating')) = 'incorrect' ORDER BY accepted_version DESC LIMIT 1 FOR SHARE`, [investigationId, result.id, result.version]);
    const counterAt = counter ? new Date(counter.created_at).getTime() : 0, counterVer = counter ? Number(counter.accepted_version) : 0;

    if (resultFaults.length) {
      const activeLinks: FeedbackFaultVerification[] = [...(submittedVerification.faultVerifications ?? [])];
      for (const row of await observationRows(c, `SELECT accepted_version, command_json, created_at FROM investigation_feedback WHERE investigation_id = ? AND result_id = ? AND result_version = ? AND JSON_UNQUOTE(JSON_EXTRACT(command_json, '$.kind')) = 'recovery' ORDER BY accepted_version DESC FOR SHARE`, [investigationId, result.id, result.version])) {
        const ms = new Date(row.created_at).getTime(), ver = Number(row.accepted_version);
        if ((reopenCutoffMs > 0 && ms <= reopenCutoffMs) || (reopenCutoffVersion > 0 && ver <= reopenCutoffVersion) || (counter && (ms < counterAt || ver < counterVer))) continue;
        const links: FeedbackFaultVerification[] = Array.isArray(decode(row.command_json)?.verification?.faultVerifications) ? decode(row.command_json).verification.faultVerifications : [];
        for (const l of links) if ((l.proofEvidenceIds ?? []).length && validateFaultLink(l)) activeLinks.push(l);
      }
      const tokensOf = (l: FeedbackFaultVerification) => (l.proofEvidenceIds ?? []).map(p => `ev:${p}`);
      const directByFault = new Map<string, string[]>(), linksByFault = new Map<string, FeedbackFaultVerification[]>(), allByFault = new Map<string, Set<string>>();
      for (const f of resultFaults) {
        const direct = f.structured ? [...operationalProofById].filter(([, e]) => matchesStructuredFault(e.meta, e.raw, f)).map(([pid]) => `ev:${pid}`) : [];
        const links = activeLinks.filter(l => l.faultEvidenceIds.includes(f.evidenceId));
        directByFault.set(f.evidenceId, direct); linksByFault.set(f.evidenceId, links);
        allByFault.set(f.evidenceId, new Set([...direct, ...links.flatMap(tokensOf)]));
      }
      const missingCoverage: FaultRecord[] = [], missingCorr: FaultRecord[] = [];
      for (const f of resultFaults) {
        const direct = directByFault.get(f.evidenceId)!, links = linksByFault.get(f.evidenceId)!;
        if (!direct.length && !links.length) { missingCoverage.push(f); continue; }
        if (!f.structured && !direct.length) {
          const ok = links.some(link => {
            const toks = new Set(tokensOf(link)); if (!toks.size) return false;
            const fidSet = new Set(link.faultEvidenceIds), skSet = new Set(link.faultEvidenceIds.map(fid => resultFaultById.get(fid)?.structuredKey).filter((x): x is string => Boolean(x)));
            return resultFaults.every(other => {
              if (other.evidenceId === f.evidenceId) return true;
              const oToks = allByFault.get(other.evidenceId)!;
              if (![...toks].some(t => oToks.has(t)) || [...oToks].some(t => !toks.has(t))) return true;
              return (fidSet.has(other.evidenceId) || (other.structuredKey !== null && skSet.has(other.structuredKey))) && Boolean(link.basis?.trim());
            });
          });
          if (!ok) missingCorr.push(f);
        }
      }
      if (missingCoverage.length) throw invalidFault(`以下故障缺少匹配的成功复测、行动报告或明确核验关联：${missingCoverage.map(describeFault).join('、')}。`);
      if (missingCorr.length) throw invalidFault(`以下旧失败回执与共享复测的其他故障缺少同故障关联及依据：${missingCorr.map(describeFault).join('、')}。`);
    } else {
      const seen = new Set<string>();
      const baselines = fallbackStructured.filter(f => {
        const chk = evidenceCheck(f), unq = chk.endpoint === undefined ? isUnlocatedHealthFault(f) : !isQualifiedActionCheckEndpoint(chk.endpoint);
        const k = chk.conflict || unq ? f.evidenceId : makeStructuredKey({ ...f.identity, endpoint: chk.endpoint ?? null }, f.resources);
        if (seen.has(k)) return false; seen.add(k); return true;
      });
      const uncovered = baselines.filter(f => ![...operationalProofById.values()].some(e => matchesStructuredFault(e.meta, e.raw, f)));
      if (uncovered.length) throw invalidFault(`以下历史故障基线缺少匹配的恢复验证：${uncovered.map(describeFault).join('、')}。`);
    }
    if (counter && !metadata.some((m, i) => isOperationalProof(m, raws[i]) && typeof m.collectedAt === 'string' && Date.parse(m.collectedAt) >= counterAt)) {
      throw new InvestigationStoreError('VERSION_CONFLICT');
    }
  }

  async add(caller: ActorContext, investigationId: string, key: string, value: unknown): Promise<InvestigationFeedbackRecord> {
    const command = structuredClone(validateFeedback(value));
    if (typeof key !== 'string' || !key.trim() || Buffer.byteLength(key) > 255) throw invalidObservation();
    return this.transaction(caller, investigationId, async (c, inv, actor) => {
      if ((actor.principalKind ?? 'user') !== 'user') throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');
      await this.authorization.authorize(c as never, actor, inv, 'patch');
      const result = await this.result(c, inv, command.resultId, command.resultVersion);
      const { references, metadata, raws } = await this.references(c, actor, inv, result, command, true);
      const hash = evidenceHash(command);
      const [latestRow] = await observationRows(c, 'SELECT COALESCE(MAX(version), 0) AS version FROM investigation_results WHERE investigation_id = ?', [investigationId]);
      const latest = Number(latestRow.version);
      const [existing] = await observationRows(c, 'SELECT * FROM investigation_feedback WHERE investigation_id = ? AND actor_id = ? AND idempotency_key = ? FOR UPDATE', [investigationId, actor.userId, Buffer.from(key)]);
      if (existing) { if (existing.payload_hash !== hash) throw new InvestigationStoreError('IDEMPOTENCY_PAYLOAD_MISMATCH'); return this.record(existing, references, latest); }
      if (latest !== result.version || inv.version !== command.expectedVersion || !Number.isSafeInteger(inv.version + 1)) throw new InvestigationStoreError('VERSION_CONFLICT');
      if (inv.lifecycle === 'archived') throw new InvestigationStoreError('INVESTIGATION_OPERATION_FORBIDDEN');

      const [reopenBoundary] = await observationRows(c, `SELECT occurred_at, CAST(JSON_EXTRACT(event_json, '$.payload.version') AS UNSIGNED) AS reopened_version FROM investigation_stream_events WHERE investigation_id = ? AND source_key LIKE 'reopen:%' ORDER BY sequence DESC LIMIT 1 FOR SHARE`, [investigationId]);
      const [priorClose] = ['open', 'waiting'].includes(inv.lifecycle) ? await observationRows(c, `SELECT accepted_version, created_at FROM investigation_feedback WHERE investigation_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(command_json, '$.kind')) = 'close' ORDER BY accepted_version DESC LIMIT 1 FOR SHARE`, [investigationId]) : [undefined];
      const reopenedAtMs = reopenBoundary ? new Date(reopenBoundary.occurred_at).getTime() : 0, priorCloseMs = priorClose ? new Date(priorClose.created_at).getTime() : 0;
      const reopenCutoffMs = Math.max(reopenedAtMs, priorCloseMs);
      const reopenCutoffVersion = Math.max(reopenBoundary ? Number(reopenBoundary.reopened_version) : 0, priorClose ? Number(priorClose.accepted_version) : 0);

      if ('verification' in command && command.verification) {
        if (command.verification.actionReport) throw invalidObservation();
        const [source] = await observationRows(c, 'SELECT request_snapshot FROM investigation_requests WHERE id=? AND investigation_id=? FOR SHARE', [result.requestId, investigationId]);
        if (decode(source?.request_snapshot)?.scopeVersion !== inv.scopeVersion) throw new InvestigationStoreError('VERSION_CONFLICT');
        if (command.kind === 'recovery' || command.kind === 'close') {
          if (reopenCutoffMs > 0 && (Date.parse(command.verification.to) <= reopenCutoffMs || metadata.some(m => {
            const colMs = typeof m.collectedAt === 'string' ? Date.parse(m.collectedAt) : NaN;
            const obsTo = typeof m.observedTo === 'string' ? Date.parse(m.observedTo) : NaN;
            return !Number.isFinite(colMs) || (reopenedAtMs > 0 && colMs < reopenedAtMs) || (priorCloseMs > 0 && colMs <= priorCloseMs) || obsTo <= reopenCutoffMs;
          }))) throw new InvestigationStoreError('VERSION_CONFLICT');
          const retestIds = references.filter((_, i) => isRetestObservationSource(metadata[i]?.source)).map(r => r.id);
          if (!await currentRecoveryTimeline(c, investigationId, inv.scopeVersion, command.verification, retestIds)) throw new InvestigationStoreError('VERSION_CONFLICT');
        }
      }
      if (command.kind === 'close') {
        const [row] = await observationRows(c, 'SELECT active_request_id FROM investigations WHERE id = ?', [investigationId]);
        if (row.active_request_id) throw new InvestigationStoreError('INVESTIGATION_ACTIVE_REQUEST');
      }
      if ((command.kind === 'recovery' || (command.kind === 'close' && command.problemStatus === 'resolved')) && metadata.some((m, i) => isFailedEvidenceReceipt(m, raws[i]))) throw invalidObservation();
      if ((command.kind === 'close' && command.problemStatus === 'resolved') || (command.kind === 'recovery' && Boolean(command.verification.faultVerifications?.length))) {
        await this.verifyFaultResolution(c, investigationId, result, command, metadata, raws, reopenCutoffMs, reopenCutoffVersion);
      }
      if ((command.kind === 'recovery' || command.kind === 'close') && 'verification' in command && command.verification
        && (!coversRecoveryWindow(command.verification, metadata) || inv.resources.some(r => !coversRecoveryWindow(command.verification, metadata.filter(row => row.resources.some((ref: { type: string; id: number }) => ref.type === r.type && ref.id === r.id)))))) throw invalidObservation();

      const [clock] = await observationRows(c, 'SELECT CURRENT_TIMESTAMP(3) AS now');
      const createdAt = new Date(clock.now).toISOString(), safe = redactEvidence(command) as InvestigationFeedbackRequest;
      const verification = 'verification' in safe && safe.verification ? { ...safe.verification, verifiedAt: createdAt, verifiedBy: actor.userId, status: 'human_confirmed' as const } : undefined;
      const id = randomUUID(), version = inv.version + 1;
      await c.execute(`INSERT INTO investigation_feedback (id, investigation_id, result_id, result_version, actor_id, idempotency_key, payload_hash, accepted_version, command_json, verification_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, investigationId, result.id, result.version, actor.userId, Buffer.from(key), hash, version, JSON.stringify(safe), verification ? JSON.stringify(verification) : null, new Date(createdAt)]);
      if (command.kind === 'close') await c.execute('UPDATE investigations SET lifecycle = ?, problem_status = ?, version = ? WHERE id = ?', [command.lifecycle, command.problemStatus, version, investigationId]);
      else await c.execute('UPDATE investigations SET version = ? WHERE id = ?', [version, investigationId]);
      const [state] = await observationRows(c, 'SELECT lifecycle, problem_status FROM investigations WHERE id = ?', [investigationId]);
      await appendObservation(c, investigationId, `feedback:${id}`, { type: 'investigation.changed', occurredAt: createdAt, payload: { version, lifecycle: state.lifecycle, problemStatus: state.problem_status } });
      return { id, investigationId, actorId: actor.userId, version, command: safe, createdAt, staleResult: false, references, ...(verification ? { verification } : {}) };
    });
  }

  async list(caller: ActorContext, investigationId: string, before?: number, limit = 20) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || (before !== undefined && (!Number.isSafeInteger(before) || before < 1))) throw invalidObservation();
    return this.transaction(caller, investigationId, async (c, inv, actor) => {
      const [latest] = await observationRows(c, 'SELECT COALESCE(MAX(version), 0) AS version FROM investigation_results WHERE investigation_id = ?', [investigationId]);
      const [reopenBoundary] = await observationRows(c, `SELECT CAST(JSON_EXTRACT(event_json, '$.payload.version') AS UNSIGNED) AS reopened_version FROM investigation_stream_events WHERE investigation_id = ? AND source_key LIKE 'reopen:%' ORDER BY sequence DESC LIMIT 1 FOR SHARE`, [investigationId]);
      const reopenedVer = reopenBoundary ? Number(reopenBoundary.reopened_version) : 0;
      const closeRows = await observationRows(c, `SELECT accepted_version FROM investigation_feedback WHERE investigation_id = ? AND JSON_UNQUOTE(JSON_EXTRACT(command_json, '$.kind')) = 'close' ORDER BY accepted_version DESC LIMIT 2 FOR SHARE`, [investigationId]);
      const priorCloseVer = ['open', 'waiting'].includes(inv.lifecycle) ? (closeRows[0] ? Number(closeRows[0].accepted_version) : 0) : (closeRows[1] ? Number(closeRows[1].accepted_version) : 0);
      const rows = await observationRows(c, `SELECT * FROM investigation_feedback WHERE investigation_id = ? ${before === undefined ? '' : 'AND accepted_version < ?'} ORDER BY accepted_version DESC LIMIT ?`, [investigationId, ...(before === undefined ? [] : [before]), limit + 1]);
      const items: InvestigationFeedbackRecord[] = [];
      for (const row of rows.slice(0, limit)) {
        const res = await this.result(c, inv, row.result_id, Number(row.result_version));
        const { references, metadata } = await this.references(c, actor, inv, res, decode(row.command_json), false);
        const rec = this.record(row, references, Number(latest.version));
        if (rec.verification && ['recovery', 'close'].includes(rec.command.kind)) {
          const [source] = await observationRows(c, 'SELECT request_snapshot FROM investigation_requests WHERE id=? AND investigation_id=? FOR SHARE', [res.requestId, investigationId]);
          rec.staleVerification = rec.staleResult || (reopenedVer > 0 && Number(row.accepted_version) < reopenedVer)
            || (priorCloseVer > 0 && Number(row.accepted_version) <= priorCloseVer)
            || references.some(r => r.status === 'expired') || decode(source?.request_snapshot)?.scopeVersion !== inv.scopeVersion
            || !await currentRecoveryTimeline(c, investigationId, inv.scopeVersion, rec.verification, references.filter((_, i) => isRetestObservationSource(metadata[i]?.source)).map(r => r.id));
        }
        if (rec.verification?.actionReport) rec.staleVerification = true;
        items.push(rec);
      }
      return { items, nextBefore: rows.length > limit ? items.at(-1)!.version : null };
    });
  }
}
