import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'mysql2/promise';
import {
  acknowledgeSummary, AgentRunner, checkpointFacts, NoopHook, parseSummaryJson,
  responseHash as canonicalReceiptHash, summaryRejection, ToolRegistry,
  type LLMProvider, type LLMResponse, type Message, type SessionEntry,
} from '@slide/agent-core';
import { hertzBeatAnalysisSnapshot, readHertzBeatInvestigationSource } from '../monitoring/hertzbeat/events-investigations.js';
import { projectMetricSeries } from '../monitoring/hertzbeat/metric-projection.js';
import { hertzBeatRuntime } from '../monitoring/hertzbeat/runtime.js';
import { databaseService } from '../database-service.js';
import { ActorAuthenticationError, type ActorContext } from '../auth/actor-context.js';
import { CanonicalStore, type InvestigationConnection, type InvestigationExecutionBinding } from '../adapter/canonical-store.js';
import { persistedMessageParts } from '../adapter/message-parts.js';
import { AgentRunService, type AgentRun, type AgentRunState } from '../adapter/agent-run-service.js';
import type { ClaimedJob, JobExecutionContext } from '../workflows/worker-runtime.js';
import { executeToolWithPolicy } from '../tools/policy.js';
import { getToolSecurityDefinition } from '../tools/security-catalog.js';
import { resolveToolResourceFromArgs } from '../tools/resource-resolver.js';
import { redactSensitiveText } from '../security/log-redaction.js';
import { redactSensitiveData } from '../security/sensitive-data.js';
import { analysisProviderIdentity } from '../analysis/analysis-execution.js';
import { allocationHash, readExecutionAllocation, taskExecutionConfiguration, type FrozenExecutionAllocation, type TaskExecutionConfiguration } from './execution-allocation.js';
import { analyzeModelOutput, buildAnalysisRepairPrompt, MONITORING_ANALYSIS_POLICY, shouldAttemptAnalysisRepair } from './model-analysis.js';
import { loadEligiblePriorEvidence } from './result-schema.js';
import { InvestigationAuthorization, type InvestigationAuthoritySnapshot } from './authorization.js';
import { InvestigationSessionBridge } from './session-bridge.js';
import { investigationPrompt, resolveInvestigationProfile } from './profiles.js';
import type { InvestigationProfile } from './contracts.js';
import { InvestigationEffectiveBudgetService, resolveAdmissionConfiguration, type InvestigationAdmissionConfiguration } from './effective-budget.js';
import { resolveInvestigationRuntime } from './runtime-configuration.js';
import { InvestigationCaseReferences } from './case-references.js';
import { MysqlInvestigationBudgetLedger, budgetUsage, type BudgetPolicy, type BudgetUsage, type BudgetReservation } from './budget-ledger.js';
import { createReadPostgresActivityTool, readPostgresActivityTool } from './postgres-activity-tool.js';
import { createReadMysqlActivityTool } from './mysql-activity-tool.js';
import { createReadOracleActivityTool } from './oracle-activity-tool.js';
import { createReadDamengActivityTool } from './dameng-activity-tool.js';
import { createReadLinuxDiagnosticsTool } from './linux-diagnostics-tool.js';
import { createReadNetworkDeviceStatusTool } from './network-device-status-tool.js';
import { investigationToolContract, investigationToolPolicy } from './tool-contract.js';
import { systemInvestigationHistory } from './system-tools.js';
import { investigationStop, type InvestigationStop } from './execution-summary.js';
import { watchExecutionAuthority } from './execution-wake.js';

export const profileSupportsCaseReferences = (p: Pick<InvestigationProfile, 'id' | 'version'>) => p.id === 'ops' && (p.version === 2 || p.version >= 5);

const decode = (v: any) => typeof v === 'string' ? JSON.parse(v) : v;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const RESOURCE_TYPES = ['instance', 'server', 'network_device'] as const;
const VALID_METRIC_ID = /^[a-z][a-z0-9_.]{0,127}$/;

function selectedObservationPage(result: any, args?: Record<string, any>): boolean {
  const ids = args?.metricIds, rows = result.data?.observations, ref = result.data?.resource, lim = args?.limit ?? 100;
  return Array.isArray(ids) && ids.length > 0 && ids.length <= 32
    && ids.every(id => typeof id === 'string' && VALID_METRIC_ID.test(id)) && new Set(ids).size === ids.length
    && RESOURCE_TYPES.includes(args?.resourceType) && Number.isSafeInteger(args?.resourceId) && args!.resourceId > 0
    && ref?.type === args?.resourceType && ref?.id === args?.resourceId
    && Number.isSafeInteger(lim) && lim >= 1 && lim <= 100 && Array.isArray(rows) && rows.length <= lim
    && rows.every(r => r && typeof r === 'object' && ids.includes(r.metricId) && r.resource?.type === ref.type && r.resource?.id === ref.id);
}

function metricReadGuidance(result: any, toolName?: string, args?: Record<string, any>) {
  if (!['query_metrics', 'get_resource_observations', 'get_server_metrics'].includes(toolName ?? '')) return undefined;
  const ref = result.data?.resource, type = ref?.type ?? args?.resourceType ?? (toolName === 'get_server_metrics' ? 'server' : undefined);
  const id = ref?.id ?? args?.resourceId ?? args?.serverId ?? result.details?.server_id;
  if (!RESOURCE_TYPES.includes(type) || !Number.isSafeInteger(id) || id <= 0
    || (args?.resourceType !== undefined && args.resourceType !== type)
    || (args?.resourceId !== undefined && args.resourceId !== id)
    || (args?.serverId !== undefined && args.serverId !== id)) return undefined;
  const selected = toolName === 'get_resource_observations' && selectedObservationPage(result, args);
  const returnedMetricIds = selected ? [...new Set<string>(result.data.observations.map((r: any) => r.metricId))]
    : toolName === 'query_metrics' && Array.isArray(result.data?.metrics) ? result.data.metrics.map((m: any) => m.definition?.id).filter((x: unknown) => typeof x === 'string') : [];
  const resource = { resourceType: type, resourceId: id }, fsIds = ['host.filesystem.used_bytes', 'host.filesystem.size_bytes'];
  const other = returnedMetricIds.length === 1 && fsIds.includes(returnedMetricIds[0]) ? fsIds.find(x => x !== returnedMetricIds[0]) : undefined;
  const w = result.data?.window;
  const pairedRead = other && result.data?.profile?.columns?.some((c: any) => c.metric?.id === other) && Date.parse(w?.to) > Date.parse(w?.from) && Date.parse(w.to) - Date.parse(w.from) <= 3600000
    ? { tool: 'query_metrics', arguments: { ...resource, mode: 'history', metric_ids: [other], from: w.from, to: w.to, interval: '1m' } } : undefined;
  return {
    discover: { tool: 'query_metrics', arguments: { ...resource, mode: 'discover', discovery_limit: 8 } },
    ...(pairedRead ? { pairedRead, ...(result.data?.selection ? { completeRead: { tool: 'query_metrics', arguments: { ...pairedRead.arguments, metric_ids: returnedMetricIds } } } : {}), pairing: 'Read completeRead (if selected) and pairedRead before conclusions. Match unique full mount/device/fs_type, window, observed_at and unit, never array index. Missing/duplicate peers, null, failures or zero capacity are gaps, not a healthy percentage. This route does not assert capability.' } : {}),
    ...(returnedMetricIds.length ? { returnedMetricIds, history: { tool: 'query_metrics', arguments: { ...resource, mode: 'history', interval: '1m', series_index: 0 } } } : {}),
    instructions: returnedMetricIds.length
      ? 'Choose one returnedMetricIds (not proof of capability); discover+metric_ids:[id] gives its definition without catalog rediscovery. history: metric_ids:[id], UTC from/to(exclusive), interval:1m, <=1h/60 buckets. Follow query_metrics history time contract. Start series_index:0 for unknown dimensions; returned dimensions/selection.total_series guide remaining series/windows. Pair filesystem metrics by full dimensions, not series_index. Legacy snapshots lack full semantics; failure is not zero.'
      : 'Read one discovered metric_ids; UTC from/to, interval:1m, <=1h/60 buckets. Follow query_metrics history time contract. Start series_index:0; inspect dimensions/selection.total_series to cover all series/windows. Legacy scalars lack full semantics.',
  };
}

function metricSeriesSelection(data: any, args?: Record<string, any>) {
  if (data?.contract_version !== '1.0.0' || data.metrics?.length !== 1) return undefined;
  const m = data.metrics[0], ref = data.resource, w = data.window;
  if (!Array.isArray(m?.series) || !m.series.length || !RESOURCE_TYPES.includes(ref?.type) || !Number.isSafeInteger(ref?.id) || ref.id <= 0
    || typeof m.definition?.id !== 'string' || !VALID_METRIC_ID.test(m.definition.id)
    || (args?.resourceType !== undefined && args.resourceType !== ref.type) || (args?.resourceId !== undefined && args.resourceId !== ref.id)
    || !(Date.parse(w?.to) > Date.parse(w?.from)) || Date.parse(w.to) - Date.parse(w.from) > 3600000) return undefined;
  const start = data.selection?.series_index ?? 0, total = data.selection?.total_series ?? m.series.length;
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(total) || total < start + m.series.length || total > 100) return undefined;
  const entries = m.series.slice(0, 16).map((s: any, i: number) => ({ series_index: start + i, dimensions: s.dimensions }));
  if (Buffer.byteLength(JSON.stringify(entries)) > 8192) return undefined;
  return {
    total_series: total, entries, directoryComplete: start === 0 && entries.length === total,
    read: { tool: 'query_metrics', arguments: { resourceType: ref.type, resourceId: ref.id, mode: 'history', metric_ids: [m.definition.id], from: w.from, to: w.to, interval: '1m', series_index: start } },
    instructions: 'Directory contains no values. Read each required index for this metric/window; indices may change across metrics/windows. Pair by full dimensions and observation time/unit. A missing or duplicate peer remains unresolved.',
  };
}

function compactSeriesPage(metric: any): any {
  const series = Array.isArray(metric?.series) ? metric.series : [], buckets = series.flatMap((s: any) => Array.isArray(s?.buckets) ? s.buckets : []);
  if (!buckets.length) return metric;
  const identical = (vals: unknown[]) => vals.length > 0 && vals.every(v => v !== undefined) && new Set(vals.map(canonicalReceiptHash)).size === 1;
  const defaults: Record<string, unknown> = {}, sourceDefaults: Record<string, unknown> = {};
  for (const k of ['contract_version', 'metric', 'unit', 'window', 'accuracy', 'freshness', 'coverage', 'sample_count']) {
    const vals = buckets.map((b: any) => b?.[k]);
    if (identical(vals)) defaults[k] = vals[0];
  }
  const sources = buckets.flatMap((b: any) => Array.isArray(b?.sources) ? b.sources : []);
  const sShape = new Set(['id', 'source', 'versions']), iShape = new Set(['attempt_id', 'binding_id', 'collector_id', 'metric_binding_id']);
  const canCompactSrc = sources.length > 0 && sources.every((e: any) => e && typeof e === 'object' && Object.keys(e).every(k => sShape.has(k)) && (!e.source || (typeof e.source === 'object' && Object.keys(e.source).every(k => iShape.has(k)))));
  if (canCompactSrc) {
    for (const k of ['attempt_id', 'binding_id', 'collector_id']) { const vals = sources.map((e: any) => e.source?.[k]); if (identical(vals)) sourceDefaults[k] = vals[0]; }
    const vers = sources.map((e: any) => e.versions); if (identical(vers)) sourceDefaults.versions = vers[0];
  }
  const compactSrc = (e: any) => {
    if (!canCompactSrc) return e;
    const c: Record<string, unknown> = { id: e.id };
    if (e.source?.metric_binding_id !== undefined) c.metric_binding_id = e.source.metric_binding_id;
    for (const k of ['attempt_id', 'binding_id', 'collector_id']) if (e.source?.[k] !== undefined && !Object.hasOwn(sourceDefaults, k)) c[k] = e.source[k];
    if (e.versions !== undefined && !Object.hasOwn(sourceDefaults, 'versions')) c.versions = e.versions;
    return c;
  };
  const compactBucket = (b: any, dims: unknown) => Object.fromEntries(Object.entries(b ?? {}).flatMap(([k, v]) =>
    Object.hasOwn(defaults, k) || (k === 'dimensions' && canonicalReceiptHash(v) === canonicalReceiptHash(dims)) ? []
      : [[k, k === 'sources' && Array.isArray(v) ? v.map(compactSrc) : v]]));
  const attempt = metric.attempt && typeof metric.attempt === 'object' ? (({ observation_ids: _ids, ...rest }: Record<string, unknown>) => rest)(metric.attempt) : metric.attempt;
  return {
    ...metric, attempt, ...(Object.keys(defaults).length ? { bucketDefaults: defaults } : {}),
    ...(Object.keys(sourceDefaults).length ? { sourceDefaults } : {}),
    series: series.map((s: any) => ({ ...s, buckets: (Array.isArray(s?.buckets) ? s.buckets : []).map((b: any) => compactBucket(b, s.dimensions)) })),
  };
}

function projectHertzBeatMonitoring(observation: Record<string, unknown>, data: Record<string, any>, reference: Record<string, unknown>): string | undefined {
  const projected: Record<string, unknown> = { ...data, contextProjection: 'hertzbeat_monitoring_v1', contextReference: reference };
  if (Array.isArray(data.metrics)) {
    projected.metrics = data.metrics.map(m => ({
      ...m,
      ...(Array.isArray(m.series) ? {
        series: m.series.map((s: { points: Array<{ time: number; value: number | null }>; projectionSummary?: Record<string, unknown> }) => {
          if (!Array.isArray(s?.points) || s.points.length <= 8) return s;
          const prev = projectMetricSeries([s], { maxTotalPoints: 8, focus: 'balanced' }).series[0];
          const ex = s.projectionSummary && typeof s.projectionSummary === 'object' ? s.projectionSummary : null;
          return { ...s, points: prev.points, receiptPointCount: s.points.length, ...(ex ? { projectionSummary: ex, previewPointCount: prev.points.length } : { projectionSummary: prev.projectionSummary }) };
        }),
      } : {}),
    }));
  }
  if (Buffer.byteLength(JSON.stringify(projected)) <= 16384) return JSON.stringify({ ...observation, data: projected });
  if (!Array.isArray(data.metrics)) return undefined;

  const pickPeak = (s: any) => {
    const sp = s?.projectionSummary?.peak;
    if (sp && Number.isFinite(sp.time) && typeof sp.value === 'number' && Number.isFinite(sp.value)) return { time: sp.time, value: sp.value };
    const pts: Array<{ time: number; value: number | null }> = Array.isArray(s?.points) ? s.points : [];
    let best: { time: number; value: number } | null = null;
    for (const p of pts) if (p && Number.isFinite(p.time) && typeof p.value === 'number' && Number.isFinite(p.value) && (!best || p.value > best.value)) best = { time: p.time, value: p.value };
    return best ?? pts[pts.length - 1] ?? null;
  };
  for (const includeSummary of [true, false]) {
    const compact: Record<string, unknown> = {
      ...data, contextProjection: 'hertzbeat_monitoring_compact_v1', contextReference: reference,
      metrics: data.metrics.map((m: any) => ({
        id: m.id, ...(m.unit !== undefined ? { unit: m.unit } : {}), status: m.status,
        ...(m.coverage !== undefined ? { coverage: m.coverage } : {}), ...(m.reason !== undefined ? { reason: m.reason } : {}),
        ...(m.omittedSeriesCount !== undefined ? { omittedSeriesCount: m.omittedSeriesCount } : {}),
        ...(Array.isArray(m.series) ? {
          series: m.series.map((s: any) => {
            const peak = pickPeak(s), latest = s?.projectionSummary?.latest ?? (Array.isArray(s?.points) ? s.points[s.points.length - 1] : null);
            const points = [...(peak ? [peak] : []), ...(includeSummary && latest && (!peak || latest.time !== peak.time) ? [latest] : [])];
            return {
              ...(s.dimension !== undefined ? { dimension: s.dimension } : {}), points,
              ...(includeSummary && s?.projectionSummary ? {
                projectionSummary: {
                  ...(typeof s.projectionSummary.inputPoints === 'number' ? { inputPoints: s.projectionSummary.inputPoints } : {}),
                  ...(peak ? { peak } : {}), ...(latest ? { latest } : {}),
                  ...(typeof s.projectionSummary.maxGapMs === 'number' ? { maxGapMs: s.projectionSummary.maxGapMs } : {}),
                  ...(s.projectionSummary.truncated === true ? { truncated: true } : {}),
                },
              } : {}),
            };
          }),
        } : {}),
      })),
    };
    if (Buffer.byteLength(JSON.stringify(compact)) <= 16384) return JSON.stringify({ ...observation, data: compact });
  }
  return undefined;
}

const KNOWN_PROJECTIONS = new Set(['single_metric_v1', 'metric_window_v1', 'metric_series_v1', 'metric_discovery_v1', 'bounded_observations_v1', 'bounded_server_metrics_v1', 'hertzbeat_monitoring_v1']);
const HB_TOOLS = new Set(['query_metrics', 'get_resource_observations', 'get_server_metrics', 'get_server_alerts', 'list_active_alerts']);

export function investigationToolContextResult(result: unknown, toolCallId: string, profile: string, toolName?: string, args?: Record<string, any>): unknown {
  if (!result || typeof result !== 'object' || (result as any).success !== true || (result as any).status === 'error') return result;
  const json = JSON.stringify(result);
  if (profile !== 'ops') return json;
  if ((result as any).policyDecision?.allow === false) return result;
  if ((result as any).data?.contextReference && ((result as any).data?.evidenceOmitted === true || KNOWN_PROJECTIONS.has((result as any).data?.contextProjection))) return json;
  const { policyDecision: _audit, ...observation } = result as Record<string, unknown>;
  const reference = { toolCallId, sha256: canonicalReceiptHash(result), bytes: Buffer.byteLength(json) };
  const data = observation.data as Record<string, any> | undefined, metricRead = metricReadGuidance(result, toolName, args);

  if (toolName === 'get_resource_observations' && data?.hertzBeatSnapshot && Buffer.byteLength(JSON.stringify(data)) <= 16384) {
    return JSON.stringify({ ...observation, data: { ...data, contextReference: reference } });
  }
  if (data?.source === 'hertzbeat' && HB_TOOLS.has(toolName ?? '')) {
    const hbView = projectHertzBeatMonitoring(observation, data, reference);
    if (hbView) return hbView;
  }
  if (toolName === 'query_metrics' && Array.isArray(data?.definitions)) {
    const { columns: _cols, ...prof } = data.profile ?? {};
    const defs = data.definitions as Array<Record<string, unknown>>;
    const page = data.discovery ? { definitions: defs, metric_ids: data.metric_ids, discovery: data.discovery }
      : {
        definitions: defs.slice(0, 64).map(d => ({ id: d.id, semantic_version: d.semantic_version, meaning: d.meaning, category: d.category, scope: d.scope, unit: d.unit, kind: d.kind, temporality: d.temporality, dimensions: d.dimensions })),
        metric_ids: defs.slice(0, 64).map(d => d.id),
        discovery: { detail: 'index', total: defs.length, offset: 0, limit: 64, next_offset: defs.length > 64 ? 64 : null },
      };
    return JSON.stringify({ ...observation, data: { resource: data.resource, profile: prof, configuration_revision: data.configuration_revision ?? data.effective?.published_revision ?? null, ...page, contextProjection: 'metric_discovery_v1', contextReference: reference } });
  }
  if (toolName === 'query_metrics' && data?.contract_version === '1.0.0' && Array.isArray(data.metrics) && data.metrics.length === 1 && Array.isArray(data.metrics[0]?.series)) {
    const series = data.metrics[0].series, dur = Date.parse(data.window?.to) - Date.parse(data.window?.from);
    const { columns: _cols, ...prof } = data.profile ?? {};
    const validBucket = (b: any) => Date.parse(b.window?.to) > Date.parse(b.window?.from) && Date.parse(b.window.to) - Date.parse(b.window.from) <= 60000;
    if (series.length <= 1 && series.every((s: any) => Array.isArray(s.buckets) && s.buckets.length <= 1)) {
      return JSON.stringify({ ...observation, data: { ...data, profile: prof, contextProjection: 'single_metric_v1', contextReference: reference, ...(metricRead?.pairedRead ? { metricRead, seriesSelection: metricSeriesSelection(data, args) } : {}) } });
    }
    if (series.length > 1 && series.length <= 16 && dur > 0 && dur <= 3600000 && series.every((s: any) => Array.isArray(s.buckets) && s.buckets.length <= 60 && s.buckets.every(validBucket)) && series.reduce((n: number, s: any) => n + s.buckets.length, 0) <= 60) {
      const view = JSON.stringify({ ...observation, data: { ...data, profile: prof, metrics: [compactSeriesPage(data.metrics[0])], contextProjection: 'metric_series_v1', contextReference: reference, ...(metricRead ? { metricRead } : {}) } });
      if (Buffer.byteLength(view) <= 16384) return view;
    }
    if (series.length === 1 && dur > 0 && dur <= 3600000 && Array.isArray(series[0].buckets) && series[0].buckets.length > 1 && series[0].buckets.length <= 60 && series[0].buckets.every(validBucket)) {
      const b0 = series[0].buckets[0], defaults: Record<string, unknown> = {};
      for (const k of ['contract_version', 'metric', 'unit', 'dimensions']) {
        if (Object.hasOwn(b0, k) && series[0].buckets.every((b: any) => Object.hasOwn(b, k) && canonicalReceiptHash(b[k]) === canonicalReceiptHash(b0[k]))) defaults[k] = b0[k];
      }
      return JSON.stringify({
        ...observation,
        data: {
          ...data, profile: prof,
          metrics: [{ ...data.metrics[0], series: [{ ...series[0], bucketDefaults: defaults, buckets: series[0].buckets.map((b: any) => Object.fromEntries(Object.entries(b).filter(([k]) => !Object.hasOwn(defaults, k)))) }] }],
          contextProjection: 'metric_window_v1', contextReference: reference, ...(metricRead?.pairedRead ? { metricRead, seriesSelection: metricSeriesSelection(data, args) } : {}),
        },
      });
    }
  }
  if (observation.data && typeof observation.data === 'object' && Object.keys(observation.data).length) {
    const s = observation.summary, d = observation.data as Record<string, unknown>;
    if (typeof s === 'string' && (/^(?:get_instance_summary|get_resource_observations|get_resource_relations) 执行完成$/.test(s)
      || (Number.isSafeInteger(d.total) && (s === `找到 ${d.total} 条活跃告警` || s === `服务器 #${(observation.details as any)?.server_id} 告警 ${d.total} 条`)))) delete observation.summary;
    if (Array.isArray(observation.next_actions) && !observation.next_actions.length) delete observation.next_actions;
    if (observation.artifacts && typeof observation.artifacts === 'object' && !Object.keys(observation.artifacts).length) delete observation.artifacts;
  }
  const compact = JSON.stringify(observation);
  const selectedObs = toolName === 'get_resource_observations' && args?.metricIds !== undefined;
  const boundedObs = toolName === 'get_resource_observations' && (selectedObs ? selectedObservationPage(result, args) : Array.isArray(data?.observations) && data.observations.length <= 4);
  const boundedSrv = toolName === 'get_server_metrics' && Array.isArray(data?.latest) && data.latest.length <= 1 && Array.isArray(data?.history) && data.history.length <= 1;
  const directLimit = toolName === 'read_mysql_activity' || toolName === 'read_oracle_activity' || toolName === 'read_dameng_activity' ? 25 : toolName === 'read_postgres_activity' ? 50 : 0;
  if (Buffer.byteLength(compact) <= 16384 && ((directLimit && data?.source === 'database_direct' && Array.isArray(data.rows) && data.rows.length <= directLimit)
    || (toolName === 'read_linux_diagnostics' && data?.source === 'ssh_direct')
    || (toolName === 'read_network_device_status' && data?.source === 'snmp_direct'))) {
    return JSON.stringify({ ...observation, data: { ...data, contextReference: reference } });
  }
  if ((boundedObs || boundedSrv) && Buffer.byteLength(compact) <= 16384) {
    return JSON.stringify({ ...observation, data: { ...data, contextProjection: boundedObs ? 'bounded_observations_v1' : 'bounded_server_metrics_v1', contextReference: reference, ...(metricRead ? { metricRead } : {}) } });
  }
  if (!selectedObs && Buffer.byteLength(compact) <= 512) return compact;

  const { data: _data, ...metadata } = observation;
  if (Array.isArray(metadata.rows)) delete metadata.rows;
  return JSON.stringify({
    ...metadata, status: 'warning',
    data: {
      contextReference: reference, evidenceOmitted: true, ...(selectedObs ? { valuesProvided: false } : {}), requiresNarrowerRead: true,
      ...(toolName === 'query_metrics' && Array.isArray(data?.metrics) ? { metric_ids: data.metrics.map((m: any) => m.definition?.id) } : {}),
      ...(toolName === 'query_metrics' && metricSeriesSelection(data, args) ? { seriesSelection: metricSeriesSelection(data, args) } : {}),
      ...(metricRead ? { metricRead } : {}),
    },
  });
}

export function investigationContextMessages(messages: Message[], profile: string): Message[] {
  if (profile !== 'ops') return messages;
  const calls = new Map<string, { name: string; args?: Record<string, any> }>();
  return messages.map(m => {
    if (m.role !== 'tool') {
      calls.clear();
      for (const c of m.tool_calls ?? []) {
        let args: Record<string, any> | undefined;
        try { args = JSON.parse(c.function.arguments); } catch { /* ignore */ }
        calls.set(c.id, { name: c.function.name, args });
      }
      return m;
    }
    if (m.name === 'search_case_references' || !m.tool_call_id || typeof m.content !== 'string') return m;
    let res: unknown;
    try { res = JSON.parse(m.content); } catch { return m; }
    const call = calls.get(m.tool_call_id), name = m.name ?? call?.name;
    if ((res as any)?.success === false && (res as any)?.policyDecision?.allow === true) {
      const { policyDecision: _audit, ...failure } = res as Record<string, unknown>;
      const mr = ['METRIC_NAME_INVALID', 'GET_METRICS_FAILED'].includes(String(failure.errorCode)) ? metricReadGuidance(res, name, call?.args) : undefined;
      return { ...m, content: JSON.stringify({ ...failure, ...(mr ? { metricRead: mr } : {}) }), messageParts: undefined };
    }
    const content = investigationToolContextResult(res, m.tool_call_id, profile, name, call?.args);
    return typeof content === 'string' && content !== m.content ? { ...m, content, messageParts: undefined } : m;
  });
}

const BACKGROUND_SAFE = new Set([
  'get_instance_summary', 'query_metrics', 'read_postgres_activity', 'read_mysql_activity', 'read_oracle_activity',
  'read_dameng_activity', 'read_linux_diagnostics', 'read_network_device_status', 'list_active_alerts',
  'get_server_metrics', 'get_server_alerts', 'get_resource_observations', 'get_resource_relations',
  'get_platform_observations', 'search_case_references',
]);

export interface InvestigationExecuteCommand { investigationId: string; requestId: string; job: ClaimedJob; context: JobExecutionContext; }
export interface InvestigationRuntimeDependencies { providerForPurpose: (purpose: string) => Promise<LLMProvider>; toolsForActor: (actor: ActorContext) => ToolRegistry | Promise<ToolRegistry>; }
export interface InvestigationExecutorOptions extends InvestigationRuntimeDependencies {
  pool: () => Pool | null; caseReferences?: InvestigationCaseReferences; contextInputLimit?: number;
  runtimeContext?: import('./runtime-configuration.js').InvestigationRuntimeConfiguration;
  effectiveBudget?: Pick<InvestigationEffectiveBudgetService, 'readStored'>; authorization?: InvestigationAuthorization;
  systemToolsForInvestigation?: (actor: ActorContext, snapshot: Readonly<Record<string, any>>) => ToolRegistry;
  budget: { policy: BudgetPolicy; domain: string; maxExecutionTokens?: number; taskExecution?: TaskExecutionConfiguration };
}

export function investigationContextLimits(providerWindow: number | undefined, inputLimit?: number) {
  if (inputLimit !== undefined && (!Number.isSafeInteger(inputLimit) || inputLimit < 1 || inputLimit > 100_000)) throw new Error('INVESTIGATION_CONTEXT_INPUT_LIMIT');
  return { contextWindowTokens: Math.min(providerWindow ?? 16_000, inputLimit === undefined ? 16_000 : inputLimit + 4096 + 1024), ...(inputLimit === undefined ? {} : { contextBlockLimit: inputLimit }) };
}

interface ExecutionState {
  schemaVersion: 1; requestId: string; jobId: string; fencingToken: number; deadlineAt: number;
  reservationId: string; reservedTokens: number; executionAllocation?: FrozenExecutionAllocation; allocationRunId?: string;
  usage: BudgetUsage; usageUnknown: boolean; providerAttempts?: number;
  provider: { id: string; inputHash: string; messageId: string | null; sourceRequestId?: string; status: 'sent' | 'received'; purpose?: 'summary'; sourceHash?: string; response?: LLMResponse } | null;
  lastSummaryReceipt?: unknown; lastProviderReceipt?: unknown;
  provenance?: { modelVersion: string; promptVersion: string; toolVersions?: Record<string, string>; providerId?: number; routeVersion?: string; inputHash?: string };
  runtimeContext?: import('./runtime-configuration.js').InvestigationRuntimeContext;
  profileBudget?: Readonly<InvestigationProfile['budget']>; terminal?: InvestigationStop;
  consecutiveArgLimitErrors?: number;
  tools: Record<string, { name: string; inputHash: string; status: 'running' | 'returned'; result?: unknown }>;
}

export function investigationExecutionEvidence(source: readonly Message[], state: ExecutionState,
  binding: Pick<InvestigationExecutionBinding, 'runId' | 'requestId' | 'jobId' | 'fencingToken'>, historyLength = 0, summary?: { sourceHash: string; summary?: unknown }) {
  const result = { runId: binding.runId, requestId: binding.requestId, receipts: [] as Array<{ toolCallId: string; receiptHash: string; content: string }>, omitted: [] as any[] };
  if (state?.schemaVersion !== 1 || state.requestId !== binding.requestId || state.jobId !== binding.jobId || state.fencingToken !== binding.fencingToken) return result;
  if (summary) {
    const rec = state.lastSummaryReceipt as any;
    const srcHash = createHash('sha256').update(JSON.stringify(source.map(({ messageParts: _p, ...f }) => f))).digest('hex');
    if (state.usageUnknown || rec?.status !== 'accepted' || rec.purpose !== 'summary' || rec.sourceHash !== srcHash || summary.sourceHash !== srcHash
      || !rec.response || rec.responseHash !== canonicalReceiptHash(rec.response) || summaryRejection(rec.response)
      || canonicalReceiptHash(summary.summary) !== canonicalReceiptHash(parseSummaryJson(rec.response.content))) return result;
  }
  for (let i = 0; i < source.length; i++) {
    const asst = source[i];
    if (asst.role !== 'assistant' || (asst.source && asst.source !== 'fact') || (asst.runId && asst.runId !== binding.runId) || (i < historyLength && asst.runId !== binding.runId)) continue;
    const returned = new Map<string, Message>();
    for (let j = i + 1; source[j]?.role === 'tool'; j++) if (source[j].tool_call_id) returned.set(source[j].tool_call_id!, source[j]);
    for (const call of asst.tool_calls ?? []) {
      const durable = state.tools[call.id], tool = returned.get(call.id);
      if (!durable || durable.status !== 'returned' || durable.name !== call.function.name || !tool || (tool.source && tool.source !== 'fact')
        || (tool.runId && tool.runId !== binding.runId) || (tool.name && tool.name !== durable.name) || typeof tool.content !== 'string') continue;
      try {
        const args = JSON.parse(call.function.arguments), raw = JSON.parse(tool.content);
        if (hash(args) !== durable.inputHash || canonicalReceiptHash(raw) !== canonicalReceiptHash(durable.result)) continue;
        let content = investigationToolContextResult(raw, call.id, 'ops', durable.name, args);
        if (typeof content === 'string') {
          const proj = JSON.parse(content);
          if (proj.data?.contextProjection === 'metric_window_v1') {
            for (const m of proj.data.metrics) for (const s of m.series) {
              for (const k of Object.keys(s.buckets[0])) {
                if (!['value', 'window', 'observed_at'].includes(k) && s.buckets.every((b: any) => Object.hasOwn(b, k) && canonicalReceiptHash(b[k]) === canonicalReceiptHash(s.buckets[0][k]))) {
                  s.bucketDefaults[k] = s.buckets[0][k];
                  s.buckets = s.buckets.map((b: any) => Object.fromEntries(Object.entries(b).filter(([bk]) => bk !== k)));
                }
              }
              const cols = [...new Set<string>(s.buckets.flatMap((b: object) => Object.keys(b)))];
              s.bucketColumns = cols;
              s.buckets = s.buckets.map((b: Record<string, unknown>) => [cols.map(k => Object.hasOwn(b, k)), cols.map(k => b[k] ?? null)]);
            }
            proj.data.contextProjection = 'metric_window_receipt_v1';
            content = JSON.stringify(proj);
          }
        }
        result.receipts.push({ toolCallId: call.id, receiptHash: canonicalReceiptHash(raw), content: typeof content === 'string' ? content : JSON.stringify(raw) });
      } catch { /* ignore */ }
    }
  }
  return result;
}

const usageOf = (r: LLMResponse): BudgetUsage | null => {
  try { return budgetUsage({ inputTokens: r.usage.prompt_tokens, outputTokens: r.usage.completion_tokens, cachedInputTokens: r.usage.cached_tokens ?? 0 }); }
  catch { return null; }
};
const callerFrom = (s: InvestigationAuthoritySnapshot): ActorContext => ({
  userId: s.actor.id, username: `investigation-actor-${s.actor.id}`, roles: [], requestId: `investigation:${s.investigationId}`,
  principalKind: s.actor.kind, sessionVersion: s.sessionVersion,
  permissions: s.globalInstanceAccess ? [...s.permissions, 'instance:*'] : s.permissions,
  instanceScopes: s.instanceScopes, resourceBoundary: s.globalInstanceAccess ? undefined : s.resourceBoundary,
});

export function boundedInvestigationArguments(
  name: string, value: Record<string, unknown>, budget: { maxBytes: number; maxRows: number; maxWindowMs: number }, now: number,
): { args: Record<string, unknown>; targets: { type: 'instance' | 'server' | 'network_device'; id: number }[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Buffer.byteLength(JSON.stringify(value)) > budget.maxBytes) throw new Error('INVESTIGATION_TOOL_INPUT_LIMIT');
  const args = structuredClone(value);
  for (const [a, b] of [['instance_id', 'instanceId'], ['server_id', 'serverId'], ['network_device_id', 'networkDeviceId']]) {
    if (args[a] !== undefined && args[b] !== undefined && args[a] !== args[b]) throw new Error('INVESTIGATION_TARGET_AMBIGUOUS');
  }
  if (args.instance_name !== undefined || args.host !== undefined || args.command !== undefined || args.sql !== undefined
    || (args.resourceType !== undefined && ['instance_id', 'instanceId', 'serverId', 'server_id', 'networkDeviceId', 'network_device_id'].some(k => args[k] !== undefined))) {
    throw new Error('INVESTIGATION_TARGET_AMBIGUOUS');
  }
  const resource = resolveToolResourceFromArgs(name, args);
  if (resource.error) throw new Error('INVESTIGATION_TARGET_INVALID');
  const targets: { type: 'instance' | 'server' | 'network_device'; id: number }[] = [];
  if (resource.instanceId !== undefined) targets.push({ type: 'instance', id: resource.instanceId });
  if (resource.serverId !== undefined) targets.push({ type: 'server', id: resource.serverId });
  if (resource.networkDeviceId !== undefined) targets.push({ type: 'network_device', id: resource.networkDeviceId });
  for (const k of ['limit', 'maxRows', 'rows']) if (args[k] !== undefined && (!Number.isSafeInteger(args[k]) || Number(args[k]) < 1 || Number(args[k]) > budget.maxRows)) throw new Error('INVESTIGATION_TOOL_ROW_LIMIT');
  const from = args.from ?? args.since, to = args.to ?? new Date(now).toISOString();
  if ((args.to !== undefined && from === undefined) || (args.from !== undefined && args.since !== undefined) || (args.range !== undefined && args.range !== '1h')
    || (from !== undefined && (typeof from !== 'string' || typeof to !== 'string' || !Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to)) || Date.parse(to) > now || Date.parse(to) < Date.parse(from) || Date.parse(to) - Date.parse(from) > budget.maxWindowMs))
    || (args.period !== undefined && args.period !== '1h')) throw new Error('INVESTIGATION_TOOL_WINDOW_LIMIT');
  if (name === 'query_metrics' && args.mode === 'history' && args.from === undefined) { args.from = new Date(now - budget.maxWindowMs).toISOString(); args.to = new Date(now).toISOString(); }
  if (name === 'list_active_alerts') { args.limit ??= Math.min(100, budget.maxRows); args.since ??= new Date(now - budget.maxWindowMs).toISOString(); }
  return { args, targets };
}

function boundedResult(value: unknown, maxRows: number, maxBytes: number): unknown {
  const copy = (v: any, depth = 0): any => depth > 20 ? '[depth limit]' : typeof v === 'string' ? redactSensitiveText(v)
    : Array.isArray(v) ? v.slice(0, maxRows).map(x => copy(x, depth + 1))
      : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copy(x, depth + 1)])) : v;
  const result = copy(redactSensitiveData(value)), json = JSON.stringify(result);
  return json === undefined || Buffer.byteLength(json) > maxBytes
    ? { success: false, errorCode: 'INVESTIGATION_TOOL_OUTPUT_LIMIT', error: '工具结果超过调查输出限额' } : result;
}

export class InvestigationExecutor {
  private readonly inFlight = new Map<string, Promise<AgentRun>>();
  private readonly canonical: CanonicalStore;
  private readonly runs: AgentRunService;
  private readonly authorization: InvestigationAuthorization;
  private readonly bridge: InvestigationSessionBridge;
  private readonly ledger: MysqlInvestigationBudgetLedger;
  private readonly cases: InvestigationCaseReferences;
  private readonly effectiveBudget: Pick<InvestigationEffectiveBudgetService, 'readStored'>;

  constructor(private readonly options: InvestigationExecutorOptions) {
    this.authorization = options.authorization ?? new InvestigationAuthorization();
    this.canonical = new CanonicalStore(options.pool as never, this.authorization);
    this.runs = new AgentRunService(options.pool as never, this.authorization);
    this.bridge = new InvestigationSessionBridge(options.pool, this.authorization);
    this.effectiveBudget = options.effectiveBudget ?? new InvestigationEffectiveBudgetService(options.pool);
    if (options.budget.taskExecution) taskExecutionConfiguration(options.budget.taskExecution, options.budget.domain, options.budget.policy);
    this.options = { ...options, budget: structuredClone(options.budget) };
    this.ledger = new MysqlInvestigationBudgetLedger(options.pool, options.budget.policy, options.budget.maxExecutionTokens, this.options.budget.taskExecution);
    this.cases = options.caseReferences ?? InvestigationCaseReferences.create(options.pool);
  }

  private admissionLedger(admission: InvestigationAdmissionConfiguration): MysqlInvestigationBudgetLedger {
    return this.options.budget.taskExecution ? this.ledger : new MysqlInvestigationBudgetLedger(this.options.pool, admission.policy, this.options.budget.maxExecutionTokens);
  }

  private async transaction<T>(work: (c: InvestigationConnection) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const pool = this.options.pool();
      if (!pool) throw new Error('INVESTIGATION_STORE_UNAVAILABLE');
      const c = await pool.getConnection();
      try {
        await c.beginTransaction();
        const val = await work(c as unknown as InvestigationConnection);
        await c.commit();
        return val;
      } catch (err) {
        try { await c.rollback(); } catch { /* retain original */ }
        if ((err as { code?: string }).code === 'ER_LOCK_DEADLOCK' && attempt < 3) continue;
        throw err;
      } finally { c.release(); }
    }
  }

  execute(command: InvestigationExecuteCommand, runtime: InvestigationRuntimeDependencies = this.options): Promise<AgentRun> {
    const key = `${command.requestId}:${command.job.id}:${command.context.workerId}:${command.context.fencingToken}`;
    const prev = this.inFlight.get(key);
    if (prev) return prev;
    const p = this.executeOwned(command, runtime);
    this.inFlight.set(key, p);
    void p.finally(() => { if (this.inFlight.get(key) === p) this.inFlight.delete(key); }).catch(() => {});
    return p;
  }

  private async executeOwned(command: InvestigationExecuteCommand, runtime: InvestigationRuntimeDependencies): Promise<AgentRun> {
    const { investigationId, requestId, job, context } = command;
    if (!uuid.test(investigationId) || !uuid.test(requestId) || job.type !== 'investigation.execute'
      || job.payload.investigationId !== investigationId || job.payload.requestId !== requestId || job.fencingToken !== context.fencingToken) throw new Error('INVESTIGATION_JOB_INVALID');
    context.signal.throwIfAborted();
    const pool = this.options.pool();
    if (!pool) throw new Error('INVESTIGATION_STORE_UNAVAILABLE');
    const [requests] = await pool.query<any[]>('SELECT request_snapshot, actor_id, actor_kind, message_id, job_id FROM investigation_requests WHERE id = ? AND investigation_id = ?', [requestId, investigationId]);
    const request = requests[0], snapshot = request && decode(request.request_snapshot), frozen = snapshot?.authority as InvestigationAuthoritySnapshot;
    if (!request || request.job_id !== job.id || !frozen || frozen.actor.id !== Number(request.actor_id) || frozen.actor.kind !== request.actor_kind) throw new Error('INVESTIGATION_REQUEST_INVALID');
    const actor = callerFrom(frozen), profile = resolveInvestigationProfile(snapshot.profileId, snapshot.profileVersion);
    const base = { investigationId, requestId, jobId: job.id, workerId: context.workerId, fencingToken: context.fencingToken };

    const prior = await this.runs.findByIdempotencyKey(actor.userId, `investigation:${requestId}`);
    if (prior && prior.state !== 'running') {
      await this.transaction(c => this.canonical.assertInvestigationLease(c, base));
      await this.settle(prior, base);
      return prior;
    }
    let run: AgentRun;
    try {
      await this.bridge.requestAuthority(actor, investigationId, requestId);
      run = await this.transaction(c => this.runs.claimInvestigation(c, this.canonical, actor, base));
    } catch (error) {
      if (!prior) {
        const reason = this.reason(error);
        if (!['INVESTIGATION_NOT_FOUND', 'INVESTIGATION_OPERATION_FORBIDDEN', 'INVESTIGATION_CANCELLED'].includes(reason)) throw error;
        const rejected = await this.transaction(c => this.runs.rejectInvestigationRequest(c, actor, base, reason));
        await this.settle(rejected, base); return rejected;
      }
      const terminal = await this.transaction(c => this.runs.terminateInvestigation(c, actor, { ...base, runId: prior.id }, 'failed', this.reason(error)));
      await this.settle(terminal, base); return terminal;
    }
    if ((run.result as { investigationExecution?: ExecutionState } | undefined)?.investigationExecution?.fencingToken === context.fencingToken) throw new Error('INVESTIGATION_EXECUTION_ALREADY_RUNNING');

    const binding = { ...base, runId: run.id }, control = new AbortController();
    const abort = () => control.abort(context.signal.reason);
    context.signal.addEventListener('abort', abort, { once: true });
    if (context.signal.aborted) abort();
    const watcher = watchExecutionAuthority({
      requestId, signal: control.signal,
      check: () => this.transaction(c => this.canonical.lockInvestigationExecution(c, actor, binding)),
      onFailure: err => control.abort(err),
    });
    const operations = new Set<Promise<unknown>>();
    const observe = (p: Promise<unknown>) => { operations.add(p); void p.catch(() => {}).finally(() => operations.delete(p)); };

    try {
      let access = await this.transaction(c => this.canonical.lockInvestigationExecution(c, actor, binding));
      let state: ExecutionState = decode(access.run.result_json)?.investigationExecution;
      if (decode(access.run.result_json)?.completionPending) {
        const completed = await this.transaction(c => this.runs.recoverInvestigationCompletion(c, this.canonical, actor, binding));
        await this.settle(completed, base); return completed;
      }
      const storedBudget = state ? undefined : await this.effectiveBudget.readStored();
      const executionTokenLimit = storedBudget?.runtime.maxExecutionTokens ?? this.options.budget.maxExecutionTokens;
      const effectiveProfileBudget: Readonly<InvestigationProfile['budget']> = storedBudget ? { ...profile.budget, ...storedBudget.profileLimits } : profile.budget;
      const activeAdmission = state ? undefined : resolveAdmissionConfiguration(storedBudget, this.options.budget);
      const mode = actor.principalKind === 'service' ? 'automatic' as const : 'manual' as const;
      const domainOf = (req: { execution_domain?: unknown; request_snapshot: unknown }) => {
        const snap = decode(req.request_snapshot);
        return req.execution_domain?.toString() ?? (typeof snap?.budgetReceipt?.domain === 'string' ? snap.budgetReceipt.domain : undefined) ?? activeAdmission?.domain ?? this.options.budget.domain;
      };
      const loadAllocation = async (_c: InvestigationConnection, req: { execution_domain?: unknown; request_snapshot: unknown }) => {
        const snap = decode(req.request_snapshot), dom = domainOf(req);
        return readExecutionAllocation(snap?.executionAllocation, { requestId, investigationId, profile, domain: dom, executionDomain: req.execution_domain?.toString() ?? null, mode }, this.options.budget.policy, this.options.budget.taskExecution);
      };

      if (!state) {
        state = await this.transaction(async c => {
          const cur = await this.canonical.lockInvestigationExecution(c, actor, binding);
          const persisted = decode(cur.run.result_json)?.investigationExecution as ExecutionState | undefined;
          if (persisted) { if (persisted.fencingToken === context.fencingToken) throw new Error('INVESTIGATION_EXECUTION_ALREADY_RUNNING'); return persisted; }
          const reqSnap = decode(cur.request.request_snapshot), rec = reqSnap?.budgetReceipt, dom = domainOf(cur.request);
          const allocation = await loadAllocation(c, cur.request), runProfileBudget = allocation ? profile.budget : effectiveProfileBudget;
          let reservation: BudgetReservation;
          if (mode === 'automatic' || rec) reservation = await this.ledger.reuseExecutionInTransaction(c, requestId, { domain: dom, mode, profile }, executionTokenLimit);
          else {
            const adm = await this.admissionLedger(activeAdmission!).reserveExecutionInTransaction(c, { requestId, domain: dom, mode, profile, reserveTokens: allocation?.configuration.maxTotalTokens ?? executionTokenLimit ?? profile.budget.maxTokens, ...(allocation ? { executionAllocation: allocation } : {}) }, executionTokenLimit);
            if (adm.accepted === false) throw new Error(`INVESTIGATION_BUDGET_${adm.reason}`);
            reservation = adm.reservation;
          }
          if (reservation.state !== 'reserved') throw new Error('INVESTIGATION_PROVIDER_UNKNOWN');
          const initial: ExecutionState = {
            schemaVersion: 1, requestId, jobId: job.id, fencingToken: context.fencingToken, deadlineAt: Date.now() + runProfileBudget.deadlineMs,
            reservationId: reservation.id, reservedTokens: reservation.reservedTokens, ...(allocation ? { executionAllocation: allocation, allocationRunId: run.id } : {}),
            profileBudget: runProfileBudget, usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, usageUnknown: false, provider: null, tools: {},
          };
          await c.query('UPDATE agent_runs SET result_json = ? WHERE id = ?', [JSON.stringify({ investigationExecution: initial }), run.id]);
          await this.canonical.assertInvestigationLease(c, binding);
          return initial;
        });
      }

      const frozenAllocation = await this.transaction(c => loadAllocation(c, access.request));
      if (allocationHash(frozenAllocation ?? null) !== allocationHash(state.executionAllocation ?? null)
        || (frozenAllocation && (state.allocationRunId !== run.id || state.reservedTokens !== frozenAllocation.configuration.maxTotalTokens))) throw new Error('INVESTIGATION_ALLOCATION_INVALID');
      const executionBudget = frozenAllocation ? { ...(state.profileBudget ?? profile.budget), maxToolCalls: frozenAllocation.configuration.maxToolCalls, maxProviderAttempts: frozenAllocation.configuration.maxProviderAttempts, deadlineMs: frozenAllocation.configuration.deadlineMs } : state.profileBudget ?? effectiveProfileBudget;
      if (state.schemaVersion !== 1 || state.requestId !== requestId || state.jobId !== job.id) throw new Error('INVESTIGATION_CHECKPOINT_INVALID');

      const update = async (work: (s: ExecutionState, c: InvestigationConnection) => void | Promise<void>) => this.transaction(async c => {
        const cur = await this.canonical.lockInvestigationExecution(c, actor, binding), res = decode(cur.run.result_json), next: ExecutionState = res.investigationExecution;
        await work(next, c);
        await c.query('UPDATE agent_runs SET result_json = ? WHERE id = ?', [JSON.stringify({ ...res, investigationExecution: next }), run.id]);
        await this.canonical.assertInvestigationLease(c, binding);
        state = next;
      });
      await update(s => { s.fencingToken = context.fencingToken; });

      const readReceipt = async (c: InvestigationConnection) => {
        const cur = await this.canonical.lockInvestigationExecution(c, actor, binding);
        const curAlloc = await loadAllocation(c, cur.request), curState = decode(cur.run.result_json)?.investigationExecution;
        if (allocationHash(curAlloc ?? null) !== allocationHash(frozenAllocation ?? null)
          || allocationHash(curState?.executionAllocation ?? null) !== allocationHash(frozenAllocation ?? null)
          || (frozenAllocation && curState?.allocationRunId !== run.id)) throw new Error('INVESTIGATION_ALLOCATION_INVALID');
        const res = await this.ledger.reuseExecutionInTransaction(c, requestId, { domain: domainOf(cur.request), mode, profile }, executionTokenLimit);
        if (res.id !== state.reservationId || res.reservedTokens !== state.reservedTokens) throw new Error('BUDGET_CONFLICT');
        await this.canonical.assertInvestigationLease(c, binding);
        return res;
      };
      let receipt = await this.transaction(async c => { await this.canonical.lockInvestigationExecution(c, actor, binding); return readReceipt(c); });
      if (state.provider) throw new Error('INVESTIGATION_PROVIDER_UNKNOWN');

      let checkpoint = access.checkpoint?.canonical_run_id === run.id ? access.checkpoint : undefined;
      if (checkpoint && checkpoint.canonical_turn_id !== access.messageId) throw new Error('INVESTIGATION_CHECKPOINT_INVALID');
      if (checkpoint?.terminal_resolution || checkpoint?.phase === 'final_response' || state.terminal?.source === 'tool_receipt') {
        const resolution = (checkpoint?.terminal_resolution ?? (state.terminal?.source === 'tool_receipt' ? { kind: 'partial', reasonCode: state.terminal.reasonCode } : undefined)) as { kind?: string; reasonCode?: string } | undefined;
        const cand = checkpoint?.assistantMessage as Message | undefined;
        if (resolution?.kind === 'response_ready' && checkpoint?.phase === 'final_response' && cand?.role === 'assistant' && typeof cand.content === 'string' && !cand.tool_calls?.length) {
          await this.transaction(c => this.runs.stageInvestigationCompletion(c, this.canonical, actor, binding, { type: 'complete', stopReason: 'completed', finalContent: redactSensitiveText(cand.content as string), resolution: { kind: 'response_ready', reasonCode: 'RUNTIME_RESPONSE_READY', retryable: false } }));
          const completed = await this.transaction(c => this.runs.recoverInvestigationCompletion(c, this.canonical, actor, binding));
          await this.settle(completed, base); return completed;
        }
        if (!resolution) { await update(s => { s.usageUnknown = true; }); throw new Error('INVESTIGATION_FINAL_RESPONSE_UNKNOWN'); }
        await update(s => { const t = investigationStop(checkpoint ?? {}); if (!s.terminal || t.reasonCode !== 'INVESTIGATION_RUNTIME_PARTIAL') s.terminal = t; });
        const tState = resolution.kind === 'cancelled' ? 'cancelled' : resolution.kind === 'timed_out' ? 'timed_out' : 'partial';
        const terminal = await this.transaction(c => this.runs.terminateInvestigation(c, actor, binding, tState, state.terminal?.reasonCode ?? investigationStop(checkpoint ?? {}).reasonCode));
        await this.settle(terminal, base); return terminal;
      }

      const pending = (checkpoint?.pendingToolCalls ?? checkpoint?.pending_tool_calls) as any[] | undefined;
      if (pending?.length) {
        if (pending.some(c => state.tools[c.id]?.status !== 'returned')) throw new Error('INVESTIGATION_TOOL_UNKNOWN');
        checkpoint = { ...checkpoint, phase: 'tools_completed', pendingToolCalls: [], completedToolResults: pending.map(c => ({ role: 'tool', tool_call_id: c.id, name: c.function.name, content: profile.id === 'system' ? JSON.stringify(state.tools[c.id].result) : JSON.stringify(state.tools[c.id].result, null, 2) })) };
        await this.persistCheckpoint(actor, binding, checkpoint);
      }
      if ((checkpoint?.context_request_v1 as any)?.status === 'rejected') throw new Error('SUMMARY_INVALID');
      if (Date.now() >= state.deadlineAt) throw new Error('INVESTIGATION_DEADLINE');

      const actual = await runtime.providerForPurpose(profile.modelScene), model = actual.getDefaultModel(), caps = actual.getModelCapabilities?.();
      const legacyCtx = this.options.contextInputLimit === undefined ? undefined : { ...investigationContextLimits(caps?.contextWindowTokens, this.options.contextInputLimit), maxTokens: Math.min(4096, caps?.preferredOutputTokens ?? 4096, caps?.maxOutputTokens ?? 4096) };
      const baseCfg = storedBudget ? { contextWindowTokens: storedBudget.runtime.contextWindowTokens, maxTokens: storedBudget.runtime.outputTokens, summaryMaxTokens: storedBudget.runtime.summaryOutputTokens } : this.options.runtimeContext;
      const unconfigured = !storedBudget && !frozenAllocation && !state.runtimeContext && !legacyCtx && caps && caps.source !== 'conservative-fallback';
      const defWin = unconfigured && baseCfg?.contextWindowTokens === undefined && caps!.contextWindowTokens > 16_000 ? Math.min(65_536, caps!.contextWindowTokens) : undefined;
      const defOut = unconfigured && baseCfg?.maxTokens === undefined && defWin !== undefined && caps!.maxOutputTokens !== undefined && caps!.maxOutputTokens >= 8_192 ? Math.min(8_192, caps!.maxOutputTokens) : undefined;
      const runtimeContext = resolveInvestigationRuntime(caps, defWin !== undefined || defOut !== undefined ? { ...(defWin !== undefined ? { contextWindowTokens: defWin } : {}), ...(defOut !== undefined ? { maxTokens: defOut } : {}), ...baseCfg } : baseCfg,
        frozenAllocation ? { contextWindowTokens: frozenAllocation.configuration.contextWindowTokens, maxTokens: frozenAllocation.configuration.maxTokens, summaryMaxTokens: frozenAllocation.configuration.summaryMaxTokens } : state.runtimeContext ?? legacyCtx);

      const modelPrompt = investigationPrompt(profile) + (profile.id === 'ops' ? investigationToolPolicy(snapshot.resources, executionBudget) + MONITORING_ANALYSIS_POLICY : '');
      await update(s => {
        s.runtimeContext = runtimeContext;
        const iden = analysisProviderIdentity(actual);
        s.provenance = {
          modelVersion: model, promptVersion: `${profile.id}@${profile.version}/prompt:${profile.prompt.version}/sha256:${createHash('sha256').update(modelPrompt).digest('hex')}`,
          ...(iden.providerId === undefined ? {} : { providerId: iden.providerId }), ...(iden.routeVersion === 'unavailable' ? {} : { routeVersion: iden.routeVersion }),
        };
      });

      let modelMessageId: string | undefined, modelSourceRequestId: string | undefined;
      const dispatch = async (send: () => Promise<LLMResponse>, input: unknown, identity?: any): Promise<LLMResponse> => {
        control.signal.throwIfAborted();
        if (state.provider || (identity && (identity.purpose !== 'summary' || !uuid.test(identity.id) || !/^[a-f0-9]{64}$/.test(identity.sourceHash)))) throw new Error('INVESTIGATION_PROVIDER_UNKNOWN');
        const id = identity?.id ?? randomUUID();
        await update(async (s, c) => {
          receipt = await readReceipt(c);
          if (s.provider) throw new Error('INVESTIGATION_PROVIDER_UNKNOWN');
          if (s.provenance && !s.provenance.inputHash) s.provenance.inputHash = hash(input);
          s.providerAttempts = (s.providerAttempts ?? 0) + 1;
          s.provider = { ...(identity ? { purpose: 'summary' as const, sourceHash: identity.sourceHash } : { sourceRequestId: modelSourceRequestId }), id, inputHash: hash(input), messageId: identity ? null : modelMessageId ?? null, status: 'sent' };
        });
        if (receipt.state === 'reserved') {
          const sent = await this.ledger.markSent(state.reservationId);
          if (!sent.dispatchAllowed) throw new Error('INVESTIGATION_PROVIDER_UNKNOWN');
          receipt.state = 'sent';
        } else if (receipt.state !== 'sent') throw new Error('INVESTIGATION_PROVIDER_UNKNOWN');
        let started = false;
        const beginSend = () => { control.signal.throwIfAborted(); started = true; return send(); };
        let response: LLMResponse;
        try {
          const egress = await this.transaction(async c => {
            await this.canonical.lockInvestigationExecution(c, actor, binding);
            if (!profileSupportsCaseReferences(profile)) return { actor, refs: [] };
            const live = await this.authorization.authorize(c, actor, await this.authorization.load(c, investigationId), 'continue', [], frozen);
            return { actor: live.actor, refs: await this.cases.load(c, investigationId) };
          });
          response = await this.cases.send(egress.actor, egress.refs, beginSend, async c => { await this.canonical.lockInvestigationExecution(c as unknown as InvestigationConnection, actor, binding); });
        } catch (err) {
          if (!started) await this.transaction(async c => {
            await c.query('SELECT session_id FROM chat_sessions WHERE session_id=? FOR UPDATE', [run.sessionId]);
            await c.query('SELECT id FROM investigations WHERE id=? FOR UPDATE', [investigationId]);
            const [req] = await c.query<any[]>('SELECT message_id,job_id FROM investigation_requests WHERE id=? AND investigation_id=? FOR UPDATE', [requestId, investigationId]);
            await this.canonical.assertInvestigationLease(c, binding);
            const [rows] = await c.query<any[]>('SELECT result_json FROM agent_runs WHERE id=? AND actor_id=? AND session_id=? AND message_id=? AND idempotency_key=? AND state=\'running\' FOR UPDATE', [run.id, actor.userId, run.sessionId, req[0]?.message_id, `investigation:${requestId}`]);
            if (req[0]?.job_id !== job.id || !rows.length) throw new Error('INVESTIGATION_RUN_INVALID');
            const res = decode(rows[0].result_json), next: ExecutionState = res.investigationExecution;
            if (next.provider?.id !== id || next.fencingToken !== context.fencingToken) throw new Error('INVESTIGATION_PROVIDER_UNKNOWN');
            next.provider = null; next.providerAttempts = Math.max(0, (next.providerAttempts ?? 1) - 1);
            await c.query('UPDATE agent_runs SET result_json=? WHERE id=?', [JSON.stringify(res), run.id]);
            state = next;
          });
          throw err;
        }
        control.signal.throwIfAborted();
        const usage = usageOf(response);
        await update(s => {
          if (s.provider?.id !== id) throw new Error('INVESTIGATION_PROVIDER_UNKNOWN');
          s.provider.status = 'received';
          if (identity || response.finishReason === 'length') s.provider.response = structuredClone(response);
          if (!usage) s.usageUnknown = true;
          else { s.usage.inputTokens += usage.inputTokens; s.usage.cachedInputTokens += usage.cachedInputTokens; s.usage.outputTokens += usage.outputTokens; }
        });
        return response;
      };

      const provider: LLMProvider = {
        getDefaultModel: () => model, getModelCapabilities: actual.getModelCapabilities?.bind(actual), countPromptTokens: actual.countPromptTokens?.bind(actual),
        projectMessages: (msgs, m) => investigationContextMessages(actual.projectMessages?.(msgs, m) ?? msgs, profile.id),
        chat: (msgs, t, opt) => dispatch(() => actual.chat(msgs, t, opt), [msgs, t], (opt as any)?.requestIdentity),
        chatStream: (msgs, t, cb, opt) => dispatch(() => actual.chatStream(msgs, t, cb, opt), [msgs, t], (opt as any)?.requestIdentity),
      };
      const contextToolResult = (r: unknown) => r && typeof r === 'object' && (r as any).success === true && (r as any).status !== 'error' ? JSON.stringify(r) : r;
      let fallbackToolId: string | undefined, fatalToolFailure: { toolCallId: string; stop: InvestigationStop } | undefined;
      const effective = await this.transaction(async c => this.authorization.authorize(c, actor, await this.authorization.load(c, investigationId), 'continue', [], frozen));
      const hbDbEnabled = profile.id === 'ops' && (hertzBeatRuntime.isCachedDbEnabled() || await hertzBeatRuntime.resolve().then(r => r?.mode === 'db', () => false));

      const scopedRegistry = async (a: ActorContext) => {
        if (profile.id === 'system') return this.options.systemToolsForInvestigation?.(a, snapshot) ?? new ToolRegistry();
        const baseReg = await runtime.toolsForActor(a), reg = new ToolRegistry();
        for (const n of baseReg.toolNames) reg.register(baseReg.get(n)!);
        if (profileSupportsCaseReferences(profile)) this.cases.register(reg, a);
        const regDirect = (tool: Pick<typeof readPostgresActivityTool, 'name' | 'description' | 'parameters' | 'handler' | 'readOnly'>) => reg.register({
          name: tool.name, description: tool.description, parameters: tool.parameters, readOnly: true, concurrencySafe: false, exclusive: true,
          execute: async (v, ctx) => {
            const { decision, result } = await executeToolWithPolicy(a, tool as typeof readPostgresActivityTool, v as Record<string, unknown>, undefined, undefined, undefined, undefined, { investigationId, sessionKey: access.sessionId, signal: ctx?.signal ?? control.signal });
            return { ...result, policyDecision: decision };
          },
        });
        if (profile.id === 'ops') {
          if (profile.version === 3 && hbDbEnabled) regDirect(createReadPostgresActivityTool({ profileVersion: 3 }));
          if (profile.version >= 5 && (hbDbEnabled || databaseService.isOnDemandMode())) {
            regDirect(createReadPostgresActivityTool({ profileVersion: 5 })); regDirect(createReadMysqlActivityTool({ profileVersion: 5 }));
          }
          if (profile.version >= 6 && (hbDbEnabled || databaseService.isOnDemandMode())) {
            regDirect(createReadOracleActivityTool()); regDirect(createReadDamengActivityTool());
          }
          if (profile.version >= 6) { regDirect(createReadLinuxDiagnosticsTool()); regDirect(createReadNetworkDeviceStatusTool()); }
        }
        return reg;
      };

      const source = await scopedRegistry(effective.actor), tools = new ToolRegistry();
      const RECOVERABLE_ARG_LIMIT_ERRORS = new Set(['INVESTIGATION_TOOL_WINDOW_LIMIT', 'INVESTIGATION_TOOL_ROW_LIMIT']);
      for (const name of effective.tools) {
        const tool = source.get(name), sec = getToolSecurityDefinition(name);
        if (!tool || !(profile.id === 'system' ? !!this.options.systemToolsForInvestigation && profile.toolAllowlist.includes(name) : BACKGROUND_SAFE.has(name))
          || !tool.readOnly || tool.requiresApproval || tool.ownerOnly || sec?.effect !== 'read') continue;
        const contract = profile.id === 'system' ? tool : investigationToolContract(tool, snapshot.resources, executionBudget);
        if (!contract) continue;
        const hbSnapTool = name === 'get_resource_observations' && snapshot.context?.externalSource === 'hertzbeat';
        const extParams = hbSnapTool ? {
          description: `${contract.description} hertzBeatSnapshot=true: read frozen external alert and exact-window historical evidence for this resource. Select occurrenceId for one alert, or omit to list authorized occurrences.`,
          parameters: { ...contract.parameters, properties: { ...contract.parameters.properties, hertzBeatSnapshot: { type: 'boolean' as const }, occurrenceId: { type: 'number' as const, minimum: 1 } } },
        } : {};
        tools.register({
          ...tool, ...contract, ...extParams, concurrencySafe: false, exclusive: true, timeoutMs: Math.min(tool.timeoutMs ?? 10_000, 10_000),
          execute: async (value, toolCtx) => {
            const toolId = toolCtx?.toolCallId ?? fallbackToolId;
            if (!toolId) throw new Error('INVESTIGATION_TOOL_BINDING_INVALID');
            let wrote = false, started = false;
            try {
              toolCtx?.signal?.throwIfAborted(); control.signal.throwIfAborted();
              const nowMs = Date.now();
              let args: Record<string, unknown>, targets: { type: 'instance' | 'server' | 'network_device'; id: number }[];
              try {
                ({ args, targets } = boundedInvestigationArguments(name, value, executionBudget, nowMs));
              } catch (argErr) {
                const errCode = argErr instanceof Error ? argErr.message : '';
                if (!RECOVERABLE_ARG_LIMIT_ERRORS.has(errCode)) throw argErr;
                const resolved = resolveToolResourceFromArgs(name, value);
                if (resolved.error) throw new Error('INVESTIGATION_TARGET_INVALID');
                const errTargets: { type: 'instance' | 'server' | 'network_device'; id: number }[] = [];
                if (resolved.instanceId !== undefined) errTargets.push({ type: 'instance', id: resolved.instanceId });
                if (resolved.serverId !== undefined) errTargets.push({ type: 'server', id: resolved.serverId });
                if (resolved.networkDeviceId !== undefined) errTargets.push({ type: 'network_device', id: resolved.networkDeviceId });
                const errAuthTargets = errTargets.length ? errTargets : sec.resource === 'instance' ? snapshot.resources.filter((r: any) => r.type === 'instance') : [];
                const liveErr = await this.transaction(async c => {
                  await this.canonical.lockInvestigationExecution(c, actor, binding); await readReceipt(c);
                  return this.authorization.authorizeTool(c, actor, await this.authorization.load(c, investigationId), frozen, name, errAuthTargets);
                });
                const liveErrTool = (await scopedRegistry(liveErr.actor)).get(name);
                if (!liveErrTool?.readOnly || liveErrTool.requiresApproval || liveErrTool.ownerOnly) throw new Error('INVESTIGATION_TOOL_FORBIDDEN');
                if ((state.consecutiveArgLimitErrors ?? 0) >= 2) throw argErr;
                const existingErr = state.tools[toolId];
                if (existingErr) {
                  if (existingErr.inputHash !== hash(value) || existingErr.name !== name || existingErr.status !== 'returned') throw new Error('INVESTIGATION_TOOL_UNKNOWN');
                  await update(s => { s.consecutiveArgLimitErrors = (s.consecutiveArgLimitErrors ?? 0) + 1; });
                  return contextToolResult(existingErr.result);
                }
                const recoverable = {
                  success: false,
                  status: 'error',
                  errorCode: errCode,
                  error: errCode === 'INVESTIGATION_TOOL_WINDOW_LIMIT'
                    ? `查询时间范围超出调查限制（单次窗口上限 ${Math.round(executionBudget.maxWindowMs / 60_000)} 分钟，且结束时间不能晚于当前 UTC 时间 ${new Date(nowMs).toISOString()}）。请按当前时间调整 from/to 后重试，或基于已有证据完成总结。`
                    : `查询行数上限超出调查限制（单次上限 ${executionBudget.maxRows} 行）。请调小 limit/maxRows 后重试。`,
                  guidance: { currentTimeUtc: new Date(nowMs).toISOString(), maxWindowMs: executionBudget.maxWindowMs, maxRows: executionBudget.maxRows },
                };
                await update(s => {
                  s.consecutiveArgLimitErrors = (s.consecutiveArgLimitErrors ?? 0) + 1;
                  s.tools[toolId] = { name, inputHash: hash(value), status: 'returned', result: recoverable };
                });
                return recoverable;
              }
              const authTargets = targets.length ? targets : sec.resource === 'instance' ? snapshot.resources.filter((r: any) => r.type === 'instance') : [];
              const live = await this.transaction(async c => {
                await this.canonical.lockInvestigationExecution(c, actor, binding); await readReceipt(c);
                return this.authorization.authorizeTool(c, actor, await this.authorization.load(c, investigationId), frozen, name, authTargets);
              });
              const existing = state.tools[toolId];
              if (existing) {
                if (existing.inputHash !== hash(args) || existing.name !== name || existing.status !== 'returned') throw new Error('INVESTIGATION_TOOL_UNKNOWN');
                return contextToolResult(existing.result);
              }
              await update(s => { s.consecutiveArgLimitErrors = 0; s.tools[toolId] = { name, inputHash: hash(args), status: 'running' }; });
              wrote = true; toolCtx?.signal?.throwIfAborted(); control.signal.throwIfAborted();
              const liveTool = (await scopedRegistry(live.actor)).get(name);
              if (!liveTool?.readOnly || liveTool.requiresApproval || liveTool.ownerOnly) throw new Error('INVESTIGATION_TOOL_FORBIDDEN');
              started = true;
              let output: unknown;
              if (hbSnapTool && args.hertzBeatSnapshot === true) {
                const p = this.options.pool(), target = targets[0];
                if (!p || !target) throw new Error('HERTZBEAT_SNAPSHOT_UNAVAILABLE');
                const src = await readHertzBeatInvestigationSource(p, actor, investigationId, target);
                const members = src?.members.filter(m => args.occurrenceId === undefined || args.occurrenceId === m.eventId);
                if (src && members?.length) {
                  const complete = members.every(m => m.historical.status === 'available' && !m.historical.samplesExpired && !m.historical.samplesOmitted);
                  output = {
                    success: true, status: complete ? 'success' : 'warning',
                    ...(members.length === 1 ? { observedFrom: new Date(members[0].historical.startMs).toISOString(), observedTo: new Date(members[0].historical.endMs).toISOString() } : {}),
                    data: { hertzBeatSnapshot: hertzBeatAnalysisSnapshot({ ...src, members }) },
                  };
                } else output = { success: false, errorCode: 'HERTZBEAT_SNAPSHOT_UNAVAILABLE' };
              } else {
                const { hertzBeatSnapshot: _s, occurrenceId: _o, ...nativeArgs } = args;
                output = await liveTool.execute(hbSnapTool ? nativeArgs : args, { ...toolCtx, signal: toolCtx?.signal ?? control.signal });
              }
              const res = boundedResult(output, executionBudget.maxRows, executionBudget.maxBytes);
              toolCtx?.signal?.throwIfAborted(); control.signal.throwIfAborted();
              await this.transaction(async c => {
                await this.canonical.lockInvestigationExecution(c, actor, binding);
                await this.authorization.authorizeTool(c, actor, await this.authorization.load(c, investigationId), frozen, name, authTargets);
              });
              await update(async (s, c) => {
                if (name === 'search_case_references') await this.cases.retain(c, investigationId, res);
                s.tools[toolId] = { name, inputHash: hash(args), status: 'returned', result: res };
                if (s.provenance) { s.provenance.toolVersions ??= {}; s.provenance.toolVersions[name] = 'builtin:1.0.0'; }
              });
              return contextToolResult(res);
            } catch (err) {
              if (wrote && !started) await update(s => { if (s.tools[toolId]?.status === 'running') delete s.tools[toolId]; }).catch(() => undefined);
              fatalToolFailure ??= { toolCallId: toolId, stop: { ...investigationStop({ stopReason: 'tool_error', error: `Error: ${err instanceof Error ? err.message : String(err)}` }), source: 'tool_receipt' } };
              throw err;
            }
          },
        });
      }

      const messages: SessionEntry[] = [];
      let before: string | undefined;
      do {
        const page = await this.transaction(c => this.canonical.getInvestigationPage(c, actor, binding, 1000, before));
        messages.unshift(...page.messages); before = page.nextBefore ?? undefined;
        if (messages.length > 10_000) throw new Error('INVESTIGATION_HISTORY_LIMIT');
      } while (before);
      const initialMessages: Message[] = [{ role: 'system', source: 'runtime', contextAuthority: 'policy', content: modelPrompt }, ...(profile.id === 'system' ? systemInvestigationHistory(messages) : messages)];
      const hook = new NoopHook();
      hook.beforeIteration = async ctx => { modelMessageId = ctx.messageId; modelSourceRequestId = ctx.sourceRequestId; };

      const crossRunResumeCheckpoint = (() => {
        if (checkpoint) return checkpoint;
        const ps = access.checkpoint?.context_summary_v1 as any;
        if (!ps || typeof ps !== 'object') return undefined;
        try {
          const end = Number(ps.sourceEnd);
          if (!Number.isSafeInteger(end) || end <= 0 || typeof ps.sourceHash !== 'string') return undefined;
          const prefix = initialMessages.slice(0, end);
          if (prefix.length !== end) return undefined;
          if (Array.isArray(ps.originalSourceIds) && JSON.stringify(prefix.flatMap(m => m.id ? [m.id] : [])) !== JSON.stringify(ps.originalSourceIds)) return undefined;
          return createHash('sha256').update(JSON.stringify(prefix.map(({ messageParts: _p, ...f }) => f))).digest('hex') === ps.sourceHash ? { context_summary_v1: ps } : undefined;
        } catch { return undefined; }
      })();

      const result = await new AgentRunner(provider).run({
        runtimeRunId: run.id, initialMessages, tools, model, ...runtimeContext,
        maxIterations: executionBudget.maxProviderAttempts, maxTokens: Math.min(runtimeContext.maxTokens, state.reservedTokens),
        maxToolResultChars: executionBudget.maxBytes,
        budgetLimits: { maxToolCalls: executionBudget.maxToolCalls, maxProviderAttempts: executionBudget.maxProviderAttempts, maxTotalTokens: state.reservedTokens, maxNoProgressSteps: executionBudget.maxProviderAttempts },
        runTimeoutMs: Math.max(1, state.deadlineAt - Date.now()), toolTimeoutMs: 10_000, llmTimeoutS: Math.max(1, (state.deadlineAt - Date.now()) / 1000),
        concurrentTools: false, failOnToolError: true, hook, signal: control.signal, sessionKey: access.sessionId, idempotencyKey: `investigation:${requestId}`,
        resumeCheckpoint: crossRunResumeCheckpoint, recoveryLimits: { total: 0, empty: 0, continuation: 0, stream: 0, repetition: 0, context: 0 },
        contextPolicy: { summaryMaxTokens: runtimeContext.summaryMaxTokens, ...(profile.id === 'system' ? { watermark: 1, target: 0.5 } : profile.id === 'ops' ? { recentToolBatches: 1 as const, evidenceReferences: 'canonical' as const } : {}) },
        ...(profile.id === 'ops' ? {
          contextEvidence: (src: readonly Message[], sum) => investigationExecutionEvidence(src, state, binding, initialMessages.length, sum),
          validateFinalResponse: async (content: string) => {
            if (control.signal.aborted) return { ok: true as const };
            try {
              const { curEvidence, prior } = await this.transaction(async c => {
                const cur = await this.canonical.lockInvestigationExecution(c, actor, binding);
                const inv = await this.authorization.load(c as never, investigationId);
                const [curRows] = await c.query<any[]>(
                  `SELECT id, metadata_json, CAST(raw_json AS CHAR CHARACTER SET utf8mb4) AS raw_document, expires_at, expired_at
                   FROM investigation_evidence
                   WHERE investigation_id = ? AND request_id = ? AND run_id = ? AND expired_at IS NULL AND expires_at > NOW(3)
                   ORDER BY id LIMIT 100`,
                  [investigationId, requestId, run.id]);
                const acceptedVer = Number(cur.request.accepted_version);
                const priorRows = await loadEligiblePriorEvidence(c as any, actor, inv, acceptedVer, this.authorization);
                return { curEvidence: curRows, prior: priorRows };
              });
              if (!curEvidence.length && !prior.length) return { ok: true as const };
              const checked = analyzeModelOutput(content, curEvidence, prior);
              if (checked.ok === false && shouldAttemptAnalysisRepair(content, checked)) {
                return { ok: false as const, repairPrompt: buildAnalysisRepairPrompt(checked), disableTools: true };
              }
              return { ok: true as const };
            } catch {
              // Best-effort pre-check: defer authoritative ACL/lease/persistence validation to stageInvestigationCompletion -> persistExecutionSummary
              // so state.provider (already received with known usage) is never falsely stranded as outcome_unknown.
              return { ok: true as const };
            }
          },
        } : {}),
        onProviderRequest: observe, onToolExecution: observe,
        onToolEvent: async e => { if (e.phase === 'running' && !e.progress) fallbackToolId = e.toolCallId; },
        checkpointCallback: async payload => {
          const fatalStop = payload.phase === 'tools_completed' && fatalToolFailure && (payload.completedToolResults as Message[] | undefined)?.some(t => t.tool_call_id === fatalToolFailure!.toolCallId) ? fatalToolFailure.stop : undefined;
          await this.persistCheckpoint(actor, binding, payload, fatalStop);
          state = decode((await this.transaction(c => this.canonical.lockInvestigationExecution(c, actor, binding))).run.result_json).investigationExecution;
          if (!state.provider) modelMessageId = undefined;
        },
      });

      await Promise.allSettled(operations);
      access = await this.transaction(c => this.canonical.lockInvestigationExecution(c, actor, binding));
      state = decode(access.run.result_json).investigationExecution;
      if (state.provider) throw new Error('INVESTIGATION_PROVIDER_UNKNOWN');
      if (Object.values(state.tools).some(t => t.status === 'running')) throw new Error('INVESTIGATION_TOOL_UNKNOWN');
      await update(s => { s.terminal = investigationStop(result); });

      let terminal: AgentRun;
      if (result.stopReason === 'completed' && (!result.resolution || result.resolution.kind === 'response_ready')) {
        await this.transaction(c => this.runs.stageInvestigationCompletion(c, this.canonical, actor, binding, { type: 'complete', stopReason: 'completed', finalContent: redactSensitiveText(result.finalContent ?? ''), resolution: result.resolution ?? { kind: 'response_ready', reasonCode: 'RUNTIME_RESPONSE_READY', retryable: false } }));
        terminal = await this.transaction(c => this.runs.recoverInvestigationCompletion(c, this.canonical, actor, binding));
      } else {
        const tState: Exclude<AgentRunState, 'running' | 'completed'> = result.resolution?.kind === 'timed_out' ? 'timed_out' : result.resolution?.kind === 'cancelled' ? 'cancelled' : 'partial';
        terminal = await this.transaction(c => this.runs.terminateInvestigation(c, actor, binding, tState, state.terminal!.reasonCode));
      }
      await this.settle(terminal, base);
      return terminal;
    } catch (error) {
      await Promise.allSettled(operations);
      let code = this.reason(control.signal.aborted ? control.signal.reason : error);
      const persisted = await this.runs.getForActor(binding.runId, actor.userId, run.sessionId);
      if (persisted?.state === 'running' && (persisted.result as { completionPending?: boolean })?.completionPending && !control.signal.aborted) {
        let live = false;
        try { await this.transaction(c => this.canonical.lockInvestigationExecution(c, actor, binding)); live = true; }
        catch (authErr) { code = this.reason(authErr); }
        if (live) throw error;
      }
      if (code === 'INVESTIGATION_FENCE_LOST' || code === 'INVESTIGATION_EXECUTION_ALREADY_RUNNING' || context.signal.aborted) throw error;
      const tState = code === 'INVESTIGATION_CANCELLED' ? 'cancelled' : code === 'INVESTIGATION_DEADLINE' ? 'timed_out' : /UNKNOWN/.test(code) ? 'partial' : 'failed';
      const terminal = await this.transaction(c => this.runs.terminateInvestigation(c, actor, binding, tState, code));
      await this.settle(terminal, base);
      return terminal;
    } finally {
      context.signal.removeEventListener('abort', abort);
      await watcher.stop();
      await Promise.allSettled(operations);
    }
  }

  private async persistCheckpoint(actor: ActorContext, binding: InvestigationExecutionBinding, payload: Record<string, unknown>, fatalToolStop?: InvestigationStop): Promise<void> {
    await this.transaction(async c => {
      const access = await this.canonical.lockInvestigationExecution(c, actor, binding);
      const checkpoint = { ...payload, canonical_run_id: binding.runId, canonical_turn_id: access.messageId };
      const facts = checkpointFacts(checkpoint, binding.runId).filter(m => m.role === 'tool' || m.tool_calls?.length).map(m => {
        const doc = m.messageParts && structuredClone(m.messageParts);
        if (doc) { doc.runId = binding.runId; doc.turnId = access.messageId; }
        return { ...m, runId: binding.runId, turnId: access.messageId, ...(doc ? { messageParts: doc } : {}) };
      });
      const ack = facts.map(m => persistedMessageParts(m, 'checkpoint', m.tool_calls?.some(call => !facts.some(r => r.tool_call_id === call.id)) ? 'partial' : 'completed'));
      if (payload.assistantMessage && facts.some(m => m.role === 'assistant')) payload.assistantMessage = ack.find(m => m.role === 'assistant');
      if (Array.isArray(payload.completedToolResults)) payload.completedToolResults = ack.filter(m => m.role === 'tool');
      Object.assign(checkpoint, payload, { canonical_run_id: binding.runId, canonical_turn_id: access.messageId });
      await this.canonical.appendInvestigationToolFacts(c, actor, binding, facts, Number(payload.iteration ?? 0), checkpoint);

      const res = decode(access.run.result_json), st: ExecutionState = res?.investigationExecution;
      let dirty = false;
      if (acknowledgeSummary(st?.provider, payload)) {
        st.lastSummaryReceipt = { ...(payload.context_request_v1 as object), response: st.provider!.response }; st.provider = null; dirty = true;
      }
      if (payload.phase === 'rejected_final_response' && st?.provider) {
        const p = st.provider, rec = payload.model_response_v1 as any, cand = payload.assistantMessage as Message | undefined;
        if (st.schemaVersion !== 1 || st.requestId !== binding.requestId || st.jobId !== binding.jobId || st.fencingToken !== binding.fencingToken
          || !uuid.test(p.id) || !/^[a-f0-9]{64}$/.test(p.inputHash) || rec?.inputHash !== p.inputHash || !p.sourceRequestId
          || rec.sourceRequestId !== p.sourceRequestId || (payload.stream_state_v1 as any)?.sourceRequestId !== p.sourceRequestId
          || p.purpose || p.status !== 'received' || !p.response || !usageOf(p.response) || st.usageUnknown || !p.messageId || rec?.messageId !== p.messageId
          || cand?.id !== p.messageId || cand.role !== 'assistant' || cand.content !== p.response.content || cand.tool_calls?.length || p.response.toolCalls.length
          || p.response.error || p.response.errorKind || p.response.finishReason !== 'length' || rec.status !== 'rejected' || rec.reasonCode !== 'OUTPUT_LIMIT'
          || (payload.terminal_resolution as any)?.kind !== 'partial' || (payload.terminal_resolution as any)?.reasonCode !== 'OUTPUT_LIMIT'
          || canonicalReceiptHash(p.response) !== rec.responseHash) throw new Error('INVESTIGATION_PROVIDER_UNKNOWN');
        st.lastProviderReceipt = { ...p, ...rec, response: p.response }; st.provider = null; dirty = true;
      }
      if (['awaiting_tools', 'tools_completed', 'final_response', 'rejected_tool_batch', 'repair_final_response'].includes(String(payload.phase))
        && st?.provider?.purpose !== 'summary' && st?.provider?.status === 'received' && st.provider.messageId
        && (payload.assistantMessage as { id?: string } | undefined)?.id === st.provider.messageId) {
        st.provider = null; dirty = true;
      }
      if (dirty) await c.query('UPDATE agent_runs SET result_json = ? WHERE id = ?', [JSON.stringify(res), binding.runId]);
      if (payload.terminal_resolution || fatalToolStop) {
        const cur = await this.canonical.lockInvestigationExecution(c, actor, binding), r2 = decode(cur.run.result_json), s2: ExecutionState = r2?.investigationExecution;
        if (s2) {
          const term = payload.terminal_resolution ? investigationStop(payload) : fatalToolStop!;
          if (!s2.terminal || term.reasonCode !== 'INVESTIGATION_RUNTIME_PARTIAL') s2.terminal = term;
          await c.query('UPDATE agent_runs SET result_json = ? WHERE id = ?', [JSON.stringify(r2), binding.runId]);
        }
      }
      await this.canonical.assertInvestigationLease(c, binding);
    });
  }

  private async settle(run: AgentRun, binding: Omit<InvestigationExecutionBinding, 'runId'>): Promise<void> {
    const state = (run.result as { investigationExecution?: ExecutionState } | undefined)?.investigationExecution;
    if (!state) {
      const reservation = await this.transaction(async c => {
        await c.query('SELECT session_id FROM chat_sessions WHERE session_id=? FOR UPDATE', [run.sessionId]);
        const [invs] = await c.query<any[]>('SELECT session_id FROM investigations WHERE id=? FOR UPDATE', [binding.investigationId]);
        const [reqs] = await c.query<any[]>('SELECT * FROM investigation_requests WHERE id=? FOR UPDATE', [binding.requestId]);
        await this.canonical.assertInvestigationLease(c, binding);
        const [runs] = await c.query<any[]>('SELECT * FROM agent_runs WHERE id=? FOR UPDATE', [run.id]);
        const req = reqs[0], term = runs[0], snap = req && decode(req.request_snapshot);
        if (!term || term.state === 'running' || term.session_id !== run.sessionId || invs[0]?.session_id !== run.sessionId
          || req?.investigation_id !== binding.investigationId || req.job_id !== binding.jobId || req.message_id !== term.message_id
          || Number(req.actor_id) !== Number(term.actor_id) || term.idempotency_key !== `investigation:${binding.requestId}`
          || snap?.authority?.actor?.id !== Number(req.actor_id) || snap?.authority?.actor?.kind !== req.actor_kind) throw new Error('INVESTIGATION_EXECUTION_INVALID');
        if (!snap.budgetReceipt) return null;
        if (typeof snap.budgetReceipt.domain !== 'string' || !snap.budgetReceipt.domain) throw new Error('INVESTIGATION_EXECUTION_INVALID');
        return this.ledger.reuseExecutionInTransaction(c, binding.requestId, { domain: snap.budgetReceipt.domain, mode: req.actor_kind === 'service' ? 'automatic' : 'manual', profile: resolveInvestigationProfile(snap.profileId, snap.profileVersion) });
      });
      if (reservation?.state === 'reserved') await this.ledger.cancelUnsent(reservation.id);
      else if (reservation && ['sent', 'unknown'].includes(reservation.state)) await this.ledger.settle(reservation.id, null);
      return;
    }
    const reservation = await this.ledger.read(state.reservationId);
    if (reservation.state === 'reserved') {
      if (state.provider) { await this.ledger.markSent(reservation.id); await this.ledger.settle(reservation.id, null); }
      else await this.ledger.cancelUnsent(reservation.id);
      return;
    }
    const unknown = state.usageUnknown || !!state.provider || Object.values(state.tools).some(t => t.status === 'running');
    await this.ledger.settle(reservation.id, unknown ? null : state.usage);
  }

  private reason(error: unknown): string {
    if (error instanceof ActorAuthenticationError) return 'INVESTIGATION_NOT_FOUND';
    const msg = error instanceof Error ? error.message : String(error);
    return /^[A-Z][A-Z0-9_]{0,127}$/.test(msg) ? msg : 'INVESTIGATION_EXECUTION_FAILED';
  }
}
