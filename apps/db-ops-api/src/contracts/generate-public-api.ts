import {InvestigationWorkflowSchemas} from '../investigations/workflow-contracts.js';
import { operationsJsonSchemas, operationsPublicPaths } from '../operations/public-api.js';
import { InvestigationFeedbackSchemas } from '../investigations/feedback-contracts.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Kind, Type, type TSchema } from '@sinclair/typebox';
import { PublicApiSchemas } from './public-api.js';
import { InvestigationHttpSchemas } from '../investigations/http-contracts.js';
import { InvestigationSchemas } from '../investigations/contracts.js';
import { InvestigationObservationSchemas } from '../investigations/observation-contracts.js';
import { InvestigationProfileSchemas } from '../investigations/profile-contracts.js';
import { InvestigationGovernanceSchemas } from '../investigations/governance-contracts.js';
import { InvestigationBridgeSchemas } from '../investigations/bridge-contracts.js';
import { SystemHttpSchemas } from '../investigations/system-http-contracts.js';
import { EventInvestigationResponse, EventInvestigationsResponse, MAX_EVENT_INVESTIGATION_IDS } from './event-investigation.js';
import {
  HertzBeatCapabilities,
  HertzBeatMetricProfile,
  HertzBeatMetricQuery,
  HertzBeatMetricResult,
  HertzBeatMonitoringSummary,
  HertzBeatMonitoringSummaryQuery,
  HertzBeatResourceSummarySchema,
  HertzBeatTier2MetricQuerySchema,
  HertzBeatTier2MetricResultSchema,
  HertzBeatTier2MonitorListSchema,
  HertzBeatTier2MonitorMetricsSchema,
  HertzBeatTier2SummarySchema,
  Tier2MonitorItemSchema,
} from '../monitoring/hertzbeat/contract.js';
import {
  hertzBeatAlertListStatuses,
  hertzBeatIntegrationIncidentStatusFilters,
  HertzBeatEventSchemas,
} from '../monitoring/hertzbeat/events-contract.js';

const DatabaseLogAvailability = Type.Object({
  hasHistory: Type.Boolean(),
  source: Type.Union([Type.Literal('mysql_error'), Type.Literal('pg_log'), Type.Null()]),
  sourceStatus: Type.Union(['available', 'not-configured', 'connection-unavailable', 'source-forbidden', 'source-unavailable', 'unknown'].map(value => Type.Literal(value))),
}, { $id: 'DatabaseLogAvailability', additionalProperties: false });

const hertzBeatSchemas = {
  HertzBeatCapabilities, HertzBeatMetricProfile, HertzBeatMetricQuery, HertzBeatMetricResult, HertzBeatMonitoringSummary, HertzBeatMonitoringSummaryQuery,
  HertzBeatResourceSummary: HertzBeatResourceSummarySchema,
  HertzBeatTier2MonitorItem: Tier2MonitorItemSchema,
  HertzBeatTier2Summary: HertzBeatTier2SummarySchema,
  HertzBeatTier2MonitorList: HertzBeatTier2MonitorListSchema,
  HertzBeatTier2MonitorMetrics: HertzBeatTier2MonitorMetricsSchema,
  HertzBeatTier2MetricQuery: HertzBeatTier2MetricQuerySchema,
  HertzBeatTier2MetricResult: HertzBeatTier2MetricResultSchema,
  DatabaseLogAvailability, ...HertzBeatEventSchemas };

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const openApiPath = resolve(root, 'docs/slide/openapi.json');
const clientPath = resolve(root, 'frontend/src/api/generated/public-api.ts');

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => [key, stable(child)]));
  }
  return value;
}

function refSchema(schema: TSchema): Record<string, string> {
  return { $ref: `#/components/schemas/${schema.$id}` };
}

function investigationId() {
  return { name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^[a-f0-9-]{36}$' } };
}

function pathId(name: 'id' | 'serverId' | 'backupId' | 'monitorId') {
  return { name, in: 'path', required: true, schema: { type: 'integer', minimum: 1 } };
}

export function buildOpenApiDocument() {
  const hertzBeatAccessErrors = {
    '400': { description: 'Unsupported request' }, '401': { description: 'Authentication required' },
    '403': { description: 'Current role or resource permission required' },
    '404': { description: 'Resource has no matching binding or event is not visible' },
    '502': { description: 'The authorized monitor read failed' }, '503': { description: 'Integration unavailable' },
  };
  const hertzBeatMetricReadErrors = {
    ...hertzBeatAccessErrors, '409': { description: 'The bound monitor catalog changed. Fetch the current profile and retry.' },
  };
  const kind = (values: string[]) => ({ name: 'kind', in: 'path', required: true, schema: { type: 'string', enum: values } });
  const metricParams = [kind(['instance', 'server', 'network-device']), pathId('id')];
  const eventParams = [kind(['alert', 'group']), pathId('id')];
  const schemaContent = (schema: TSchema) => ({ 'application/json': { schema: refSchema(schema) } });
  return stable({
    openapi: '3.1.0',
    info: { title: 'Slide Public API', version: '0.10' },
    paths: {
      ...operationsPublicPaths,
      '/api/logs/availability': { get: {
        operationId: 'getDatabaseLogAvailability', security: [{ bearerAuth: [] }],
        parameters: [{ name: 'instanceId', in: 'query', required: true, schema: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }],
        responses: {
          '200': { description: 'Availability of the authorized source and historical database logs', content: schemaContent(DatabaseLogAvailability) },
          '400': { description: 'Invalid resource identifier' }, '401': { description: 'Authentication required' },
          '403': { description: 'Logs and instance access required' }, '503': { description: 'Availability could not be verified' },
        },
      } },
      '/api/resources/{kind}/hertzbeat/monitoring-summary': { post: {
        operationId: 'getHertzBeatMonitoringSummary', security: [{ bearerAuth: [] }],
        parameters: [kind(['instance', 'server', 'network-device'])],
        requestBody: { required: true, content: schemaContent(HertzBeatMonitoringSummaryQuery) },
        responses: { '200': { description: 'Authorized batch monitoring status and verified sample times', content: schemaContent(HertzBeatMonitoringSummary) }, ...hertzBeatAccessErrors },
      } },
      '/api/resources/{kind}/{id}/hertzbeat/metrics': { get: {
        operationId: 'getHertzBeatMetricProfile', security: [{ bearerAuth: [] }], parameters: metricParams,
        responses: { '200': { description: 'Bound resource metric catalog and native display groups', content: schemaContent(HertzBeatMetricProfile) }, ...hertzBeatMetricReadErrors },
      } },
      '/api/resources/{kind}/{id}/hertzbeat/metrics/query': { post: {
        operationId: 'queryHertzBeatMetric', security: [{ bearerAuth: [] }], parameters: metricParams,
        requestBody: { required: true, content: schemaContent(HertzBeatMetricQuery) },
        responses: { '200': { description: 'Projected current values or rows, or timestamped history and warehouse aggregates', content: schemaContent(HertzBeatMetricResult) }, ...hertzBeatMetricReadErrors },
      } },
      '/api/monitoring/hertzbeat/capabilities': { get: {
        operationId: 'getHertzBeatCapabilities', security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Current Slide monitoring workflow ownership', content: schemaContent(HertzBeatCapabilities) }, ...hertzBeatAccessErrors },
      } },
      '/api/monitoring/hertzbeat/events': { get: {
        operationId: 'listHertzBeatEvents', security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'kind', in: 'query', schema: { type: 'string', enum: ['alert', 'group', 'unmapped'] } },
          { name: 'status', in: 'query', description: 'Single alerts only. Open includes occurrences awaiting verification. Resolved requires an explicit recovery time. Omit to read both.', schema: { type: 'string', enum: hertzBeatAlertListStatuses } },
          { name: 'groupStatus', in: 'query', schema: { type: 'string', enum: hertzBeatAlertListStatuses } },
          { name: 'resource', in: 'query', schema: { type: 'string', pattern: '^(instance|server|network_device):[1-9]\\d*$' } },
          { name: 'from', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'to', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 100000 } },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50 } },
        ],
        responses: { '200': { description: 'Authorized alerts, groups, or administrator mapping queue', content: schemaContent(HertzBeatEventSchemas.HertzBeatEventList) }, ...hertzBeatAccessErrors },
      } },
      '/api/monitoring/hertzbeat/events/{kind}/{id}': { get: {
        operationId: 'getHertzBeatEvent', security: [{ bearerAuth: [] }], parameters: eventParams,
        responses: { '200': { description: 'Alert occurrence or group clipped to current resource grants', content: schemaContent(HertzBeatEventSchemas.HertzBeatEventItem) }, ...hertzBeatAccessErrors },
      } },
      '/api/monitoring/hertzbeat/events/{kind}/{id}/investigation': { post: {
        operationId: 'openHertzBeatInvestigation', security: [{ bearerAuth: [] }], parameters: eventParams,
        responses: { '202': { description: 'Accepted or already linked authorized investigation', content: schemaContent(HertzBeatEventSchemas.HertzBeatInvestigationLaunch) },
          '409': { description: 'The event evidence changed during admission' }, ...hertzBeatAccessErrors },
      } },
      '/api/monitoring/hertzbeat/events/sync-trigger': { post: {
        operationId: 'triggerHertzBeatEventSync', security: [{ hertzBeatSyncWebhookBearerAuth: [] }],
        description: 'Wake-up-only internal webhook trigger for HertzBeat alert synchronization. Disabled by default (fail-closed 404 unless SLIDE_HERTZBEAT_SYNC_WEBHOOK_TOKEN_FILE or SLIDE_HERTZBEAT_SYNC_WEBHOOK_TOKEN is configured with a 64-char lowercase hex 32-byte static token; _FILE takes strict precedence without fallback). Never parses or persists webhook payload fields into alert tables: enforces a 4096-byte body limit, discards request body bytes, and wakes the existing HertzBeatReader pull sync with single-flight coalescing, 3s cooldown debounce, and dedicated rate limiting while preserving the 30s periodic pull fallback. Responses carry Cache-Control: private, no-store.',
        responses: {
          '202': {
            description: 'Wake-up accepted (either triggered immediately or coalesced into a single follow-up rerun)',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['status'],
                  properties: { status: { type: 'string', enum: ['triggered', 'coalesced'] } },
                },
              },
            },
          },
          '400': { description: 'Unexpected query parameters' },
          '401': { description: 'Missing, malformed, or invalid static 32-byte lowercase hex Bearer token' },
          '404': { description: 'Webhook sync trigger is disabled (no token configured)' },
          '409': { description: 'HertzBeat integration is not enabled (HERTZBEAT_NOT_ENABLED)' },
          '413': { description: 'Request body exceeds 4096 bytes' },
          '429': { description: 'Webhook sync trigger rate limit exceeded' },
          '503': { description: 'Webhook token misconfigured, standby worker, database unavailable, or HertzBeat credentials unusable' },
        },
      } },
      '/api/monitoring/hertzbeat/integration-incidents': { get: {
        operationId: 'listHertzBeatIntegrationIncidents', security: [{ bearerAuth: [] }],
        description: 'Read-only deduplicated HertzBeat integration anomaly incidents (upstream unavailability, auth failure, sync lag/incomplete coverage, warehouse unavailability) and their automatic recovery lifecycle. Requires live config:view, alert:view, or admin:*; denies service and resource-bounded actors. Responses carry Cache-Control: private, no-store and contain only allowlisted sanitized reason codes and summaries.',
        parameters: [
          { name: 'status', in: 'query', schema: { type: 'string', enum: hertzBeatIntegrationIncidentStatusFilters, default: 'active' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 } },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 100000, default: 0 } },
        ],
        responses: {
          '200': { description: 'Deduplicated HertzBeat integration incidents with active/resolved counts and pagination', content: schemaContent(HertzBeatEventSchemas.HertzBeatIntegrationIncidentList) },
          '400': { description: 'Invalid query parameters' },
          '401': { description: 'Authentication required or session revoked' },
          '403': { description: 'Current human config:view, alert:view, or admin:* permission required' },
          '503': { description: 'Integration incident store unavailable' },
        },
      } },
      '/api/monitoring/hertzbeat/tier2/summary': { get: {
        operationId: 'getHertzBeatTier2Summary', security: [{ bearerAuth: [] }],
        description: 'Read-only category and app summary for non-Tier-1 HertzBeat monitors. Requires metric:view, config:view, or admin:*; denies service and resource-bounded actors.',
        responses: {
          '200': { description: 'Sanitized Tier 2 monitor counts by category and app', content: schemaContent(HertzBeatTier2SummarySchema) },
          ...hertzBeatAccessErrors,
        },
      } },
      '/api/monitoring/hertzbeat/tier2/monitors': { get: {
        operationId: 'listHertzBeatTier2Monitors', security: [{ bearerAuth: [] }],
        description: 'Read-only paginated list of non-Tier-1 HertzBeat monitors with full parameter/credential stripping and post-redaction keyword filtering.',
        parameters: [
          { name: 'category', in: 'query', schema: { type: 'string', pattern: '^[a-z0-9][a-z0-9_.-]{0,63}$' } },
          { name: 'app', in: 'query', schema: { type: 'string', pattern: '^[a-z0-9][a-z0-9_.-]{0,63}$' } },
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['up', 'down', 'paused'] } },
          { name: 'keyword', in: 'query', schema: { type: 'string', maxLength: 64 } },
          { name: 'page', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 1000, default: 0 } },
          { name: 'pageSize', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 } },
        ],
        responses: {
          '200': { description: 'Sanitized Tier 2 monitor list page', content: schemaContent(HertzBeatTier2MonitorListSchema) },
          ...hertzBeatAccessErrors,
        },
      } },
      '/api/monitoring/hertzbeat/tier2/monitors/{monitorId}/metrics': { get: {
        operationId: 'getHertzBeatTier2MonitorMetrics', security: [{ bearerAuth: [] }],
        parameters: [pathId('monitorId')],
        description: 'Read-only sanitized Tier 2 monitor metadata and visible metric group catalog.',
        responses: {
          '200': { description: 'Sanitized Tier 2 monitor metadata and visible display groups', content: schemaContent(HertzBeatTier2MonitorMetricsSchema) },
          ...hertzBeatMetricReadErrors,
        },
      } },
      '/api/monitoring/hertzbeat/tier2/monitors/{monitorId}/metrics/query': { post: {
        operationId: 'queryHertzBeatTier2Metric', security: [{ bearerAuth: [] }],
        parameters: [pathId('monitorId')],
        description: 'Read-only latest-group metric query for a visible Tier 2 metric group.',
        requestBody: { required: true, content: schemaContent(HertzBeatTier2MetricQuerySchema) },
        responses: {
          '200': { description: 'Projected latest-group metric rows (max 500 rows, sanitized text cells)', content: schemaContent(HertzBeatTier2MetricResultSchema) },
          ...hertzBeatMetricReadErrors,
        },
      } },
      ...Object.fromEntries(['scope','retest'].map(kind=>[`/api/investigations/{id}/${kind}`,{post:{operationId:kind==='scope'?'confirmInvestigationScope':'retestInvestigationWithoutAction',security:[{bearerAuth:[]}],parameters:[investigationId(),{name:'Idempotency-Key',in:'header',required:true,schema:{type:'string',minLength:1,maxLength:255}}],description:'Explicit human confirmation, current operator/all-scope authorization, immutable version and idempotent receipt. No model/action/collector/event-state writes.',requestBody:{required:true,content:{'application/json':{schema:refSchema(kind==='scope'?InvestigationWorkflowSchemas.InvestigationScopeCommand:InvestigationWorkflowSchemas.InvestigationRetestCommand)}}},responses:{'200':{description:'Immutable authorized receipt'},'400':{description:'Invalid input'},'404':{description:'Scope not visible'},'409':{description:'Version/active execution or changed source'},'503':{description:'Acceptance unknown; reconcile original key'}}}}])),
      '/api/investigations/{id}/workflow':{get:{operationId:'readInvestigationWorkflow',security:[{bearerAuth:[]}],parameters:[investigationId(),{name:'before',in:'query',schema:{type:'integer',minimum:1}}],responses:{'200':{description:'Authorized current relation suggestions and original scope/retest receipts; 20 per page'},'404':{description:'Scope withdrawn'}}}},
      '/api/alerts/{id}/investigation': { post: {
        operationId: 'openAlertInvestigation', security: [{ bearerAuth: [] }], parameters: [pathId('id')],
        description: 'Database pilot: source-scoped single execution owner, live ai:manage and resource authority. Empty body only. A new investigation survives flag rollback; existing legacy pending/running/unknown is not adopted. Server alerts retain legacy RCA. Source linking grants viewer only when the caller has the complete live scope. Private/no-store.',
        responses: { '202': { description: 'Accepted or linked investigation', content: { 'application/json': { schema: refSchema(InvestigationBridgeSchemas.AlertInvestigationResponse) } } },
          '200': { description: 'Legacy analysis response (numeric id)' }, '400': { description: 'Invalid input' }, '401': { description: 'JWT required' },
          '403': { description: 'AI management permission required' }, '404': { description: 'Source not visible' }, '409': { description: 'Legacy result unknown; no replay' },
          '422': { description: 'Source excluded or suppressed' }, '503': { description: 'Acceptance unavailable; never fallback to another owner' } },
      } },
      '/api/ai/analysis/{id}/investigation': { post: {
        operationId: 'linkLegacyAnalysis', security: [{ bearerAuth: [] }], parameters: [pathId('id')],
        description: 'Explicit lazy readonly legacy link (INVESTIGATION_LEGACY_BRIDGE_ENABLED). Requires live ai:view/chat/resource authority and original principal for manual results. Unique per Analysis; does not enqueue, replay or invent a Run/result version. Archived view cannot be reopened or appended. Unknown stays unknown. Empty body only; private/no-store.',
        responses: { '200': { description: 'Unique archived historical link', content: { 'application/json': { schema: refSchema(InvestigationBridgeSchemas.LegacyAnalysisLink) } } },
          '400': { description: 'Invalid input' }, '401': { description: 'JWT required' }, '404': { description: 'Source or original actor not visible' },
          '409': { description: 'Historical analysis is still active' }, '503': { description: 'Bridge disabled or store unavailable' } },
      } },
      ...Object.fromEntries(['policies', 'budget', 'usage'].map(kind => {
        const name = kind === 'policies' ? 'InvestigationPoliciesResponse' : kind === 'budget' ? 'InvestigationBudgetResponse' : 'InvestigationUsageResponse';
        return [`/api/investigation-${kind}`, { get: {
          operationId: `getInvestigation${kind[0].toUpperCase()}${kind.slice(1)}`, security: [{ bearerAuth: [] }],
          description: `Readonly governance facts. Requires live ai:view${kind === 'policies' ? '' : ' AND config:manage (global configuration management, not resource-scoped access)'}. Same-connection live identity reload before count/page; bounded delegated and service identities denied. All responses private, no-store. ${kind === 'policies' ? 'Separates persisted total switch, investigation lane switch, dedicated service identity, per-type resource coverage, durable entry wiring, historical alert receipts, durable execution outcomes and admission budget readiness. Configuration completeness never implies live authority, wiring or a successful model run; alert tags are observations only and durable owners/requests/jobs carry execution results. No principal or resource identifiers. investigation_engine persists only.' : kind === 'budget' ? 'Effective admission policy from the durable effective-budget setting (falling back to investigationBudgetConfiguration) plus persisted domain-policy matching/conflict for the domain revision new admissions target; reading does not initialize domains. Profile ceilings are at /api/investigation-profiles; automatic trigger status requires both enabled switches plus durable automatic ownership for the currently configured resources, never configuration or alert tags alone.' : 'All-history persisted ledger AGGREGATES ONLY, grouped by state/mode (with optional requestId reconciliation); default aggregates contain no individual ledger or resource identifiers. Offset pagination of groups after authorization, total counts reservations and groupCount counts groups; concurrent writes can shift pages. Counts cover every state. Token-only accounting without monetary conversion; input includes cached input, and unknown or pending usage retains token allowance rather than zero.'}`,
          ...(kind === 'usage' ? { parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 } },
            { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 200000, default: 0 } }] } : {}),
          responses: { '200': { description: 'Actual configuration or durable facts; no read-side writes', content: { 'application/json': { schema: refSchema(InvestigationGovernanceSchemas[name]) } } },
            '400': { description: 'Invalid or unsupported query' }, '401': { description: 'Invalid or revoked identity' },
            '403': { description: 'Missing live governance authorization' }, '503': { description: 'Facts unavailable; no fabricated zero usage' } },
        } }];
      })),
      '/api/investigation-profiles': { get: {
        operationId: 'listInvestigationProfiles', security: [{ bearerAuth: [] }],
        description: 'Repository-versioned System/Ops presets for AI settings. Requires live ai:view; private, no-store on success and rejection. Prompt version/hash only, no credentials or principal data. Allowlist is an authority ceiling, not tool availability or execution permission. No query parameters or editing. Output schema is InvestigationResult at the profile outputSchemaVersion.',
        responses: {
          '200': { description: 'Current preset facts; tool availability not evaluated', content: { 'application/json': { schema: refSchema(InvestigationProfileSchemas.InvestigationProfilesResponse) } } },
          '400': { description: 'Unsupported query parameters' },
          '401': { description: 'Missing, invalid, disabled or revoked identity' },
          '403': { description: 'Live AI settings read permission absent' },
        },
      } },
      ...Object.fromEntries(['drafts', 'entry-facts'].map(op => [`/api/investigations/${op}`, { post: {
        operationId: op === 'drafts' ? 'createInvestigationDraft' : 'previewInvestigationEntryFacts', security: [{ bearerAuth: [] }],
        description: op === 'drafts' ? 'Explicit idempotent Investigation draft only. Existing Session/store; no admission, Run, workflow or model. Exact immutable entry context; live resource and event authorization on every retry. Private/no-store.' : 'Read authorized facts at the exact resource/window/metric semantic version/dimensions. No persistence, queue or model; live authorization before and after reads. Private/no-store.',
        parameters: op === 'drafts' ? [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 1, maxLength: 255 } }] : [],
        requestBody: { required: true, content: { 'application/json': { schema: refSchema(PublicApiSchemas.InvestigationEntryContext) } } },
        responses: { '200': { description: op === 'drafts' ? 'Draft saved or original recovered' : 'Authorized facts, possibly empty or paginated', content: { 'application/json': { schema: refSchema(op === 'drafts' ? PublicApiSchemas.InvestigationDraftResponse : PublicApiSchemas.InvestigationEntryFacts) } } },
          '400': { description: 'Invalid context/window/metric/dimensions or source mismatch' }, '401': { description: 'JWT required' }, '403': { description: 'Metric/event grant denied' }, '404': { description: 'Resource/event not visible' }, '409': { description: 'Idempotency payload mismatch' }, '503': { description: 'Unavailable; recover original key before resubmitting' } },
      } }])),
      '/api/investigations/{id}/context-facts': { get: {
        operationId: 'getInvestigationContextFacts', security: [{ bearerAuth: [] }], parameters: [investigationId()],
        description: 'Reads the immutable creation entry context and current authorized formal facts; revalidates complete Investigation and source-event scope after storage waits. No model or writes. Private/no-store.',
        responses: { '200': { description: 'Exact context and facts', content: { 'application/json': { schema: refSchema(PublicApiSchemas.InvestigationEntryFacts) } } }, '400': { description: 'No entry context or invalid query' }, '401': { description: 'JWT required' }, '403': { description: 'Read denied' }, '404': { description: 'Investigation/resource/event no longer visible' }, '503': { description: 'Read unavailable' } },
      } },
      '/api/investigations': {
        post: { operationId: 'createInvestigation', security: [{ bearerAuth: [] }],
          description: 'Atomic creation plus first admission/message/job/outbox. Server-owned actor and Profile version; all scopes revalidated even on retry. Same actor/key/command recovers the original investigation and Session. No executor registered by this API.',
          parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 1, maxLength: 255 } }],
          requestBody: { required: true, content: { 'application/json': { schema: refSchema(PublicApiSchemas.InvestigationCreateRequest) } } },
          responses: { '202': { description: 'Durably accepted', content: { 'application/json': { schema: refSchema(PublicApiSchemas.InvestigationAccepted) } } },
            '400': { description: 'Invalid input or client authority field' }, '401': { description: 'Invalid JWT or service interactive token' },
            '404': { description: 'Not visible under all current scopes' }, '409': { description: 'Active Session or idempotency payload mismatch' },
            '422': { description: 'Profile subject unsupported' }, '503': { description: 'Rolled back; not accepted' } },
        },
        get: { operationId: 'listInvestigations', security: [{ bearerAuth: [] }],
          description: 'Items, nextCursor and authorizedCounts.total. Live authorization before count/limit. Cursor encodes an offset and filter hash; concurrent changes can shift pages. All responses private/no-store.',
          parameters: ['state','profile','resource','query','cursor','limit'].map(name => ({ name, in: 'query', schema: { type: 'string' }, description: name === 'resource' ? 'instance:id, server:id or network_device:id' : name === 'limit' ? '1 to 50; default 20' : undefined })),
          responses: { '200': { description: 'Authorized page' }, '400': { description: 'Invalid filters/cursor' }, '401': { description: 'JWT required' }, '503': { description: 'Store unavailable' } },
        },
      },
      '/api/investigations/{id}': {
        get: { operationId: 'getInvestigation', security: [{ bearerAuth: [] }], parameters: [investigationId()],
          description: 'Live all-scope metadata/context, persisted Run-derived state (queued/unknown distinct), latest V2 result and durable observation watermark. Automatic investigations can return optional sourceEventIds for currently authorized linked events. Admission is not a completed Run.',
          responses: { '200': { description: 'Authorized metadata' }, '404': { description: 'Absent or inaccessible' }, '401': { description: 'JWT required' }, '503': { description: 'Store unavailable' } } },
        patch: { operationId: 'patchInvestigation', security: [{ bearerAuth: [] }], parameters: [investigationId()],
          description: 'Operator, live all-scope authority and expectedVersion required. Active request prevents goal/lifecycle change. Immutable scopes/Profile/context; human recovery/verification fields belong to the feedback module.',
          requestBody: { required: true, content: { 'application/json': { schema: refSchema(PublicApiSchemas.InvestigationPatchRequest) } } },
          responses: { '200': { description: 'Persisted updated metadata/version' }, '400': { description: 'Invalid patch' }, '403': { description: 'Visible viewer cannot operate' }, '404': { description: 'Absent or inaccessible' }, '409': { description: 'Version/active request conflict' }, '503': { description: 'Rolled back' } } },
      },
      '/api/investigations/{id}/runs': { post: { operationId: 'admitInvestigationRequest', security: [{ bearerAuth: [] }], parameters: [investigationId(), { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 1, maxLength: 255 } }],
        requestBody: { required: true, content: { 'application/json': { schema: refSchema(PublicApiSchemas.InvestigationRequest) } } },
        responses: { '202': { description: 'Durable request; no fabricated Run', content: { 'application/json': { schema: refSchema(PublicApiSchemas.InvestigationAccepted) } } }, '403': { description: 'Viewer cannot append' }, '404': { description: 'Absent or inaccessible' }, '409': { description: 'Version, payload or active request conflict' }, '503': { description: 'Rolled back; no message/job/outbox orphan' } } } },
      '/api/investigations/{id}/messages': { get: { operationId: 'getInvestigationMessages', security: [{ bearerAuth: [] }], parameters: [investigationId(), { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200 } }],
        responses: { '200': { description: 'Authorized chronological messages from the existing Session' }, '404': { description: 'Absent or any required scope missing' } } } },
      '/api/investigations/{id}/events': { get: { operationId: 'replayInvestigationEvents', security: [{ bearerAuth: [] }], parameters: [investigationId(),
        { name: 'after', in: 'query', schema: { type: 'integer', minimum: 0 } }, { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200 } }],
        description: 'Durable per-investigation sequence, no-store and current all-scope authorization. Expired/future cursor returns replay_required; reconnect with investigation.watch receives a snapshot watermark plus its live suffix. Disconnect never cancels Run.',
        responses: { '200': { description: 'Authorized replay or replay_required', content: { 'application/json': { schema: refSchema(InvestigationObservationSchemas.InvestigationReplay) } } }, '400': { description: 'Invalid cursor/limit' }, '404': { description: 'Absent or inaccessible' } } } },
      '/api/investigations/{id}/facts': { get: { operationId: 'getInvestigationCanonicalFacts', security: [{ bearerAuth: [] }], parameters: [investigationId(),
        { name: 'before', in: 'query', schema: { type: 'string', pattern: '^\\d+:\\d+:\\d+$' } }, { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200 } }],
        description: 'Authorized canonical Parts page in original turn/ordinal order, including tool facts. documents/nextBefore reuse the existing CanonicalStore cursor. Display data excludes reasoning and exact legacy rollback payloads; text/tool previews are bounded. Watch snapshots may be truncated and refer to this paginated history for older details; evidence raw data uses its own authorized endpoint.',
        responses: { '200': { description: 'Authorized canonical Parts page' }, '400': { description: 'Invalid cursor/limit' }, '404': { description: 'Absent or inaccessible' } } } },
      '/api/investigations/{id}/evidence/{eid}': { get: { operationId: 'getInvestigationEvidence', security: [{ bearerAuth: [] }], parameters: [investigationId(),
        { name: 'eid', in: 'path', required: true, schema: { type: 'string' } }, { name: 'raw', in: 'query', schema: { const: 'true' } }],
        description: 'Investigation/original request/Run bound redacted evidence. Missing observation windows are null. Default response retains metadata/hash/tombstone; raw=true reauthorizes all resource scopes and returns redacted raw data only before seven-day retention. Expired raw returns 410 after authorization; invisible evidence always 404.',
        responses: { '200': { description: 'Evidence or tombstone', content: { 'application/json': { schema: refSchema(InvestigationObservationSchemas.InvestigationEvidence) } } }, '404': { description: 'Absent or inaccessible' }, '410': { description: 'Authorized raw snapshot expired' } } } },
      '/api/investigations/{id}/feedback': {
        get: { operationId: 'listInvestigationFeedback', security: [{ bearerAuth: [] }], parameters: [investigationId(),
          { name: 'before', in: 'query', schema: { type: 'integer', minimum: 1 } }, { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50 } }],
          responses: { '200': { description: 'Version-bound human feedback with expired reference tombstones', content: { 'application/json': { schema: refSchema(InvestigationFeedbackSchemas.InvestigationFeedbackPage) } } },
            '400': { description: 'Invalid query' }, '401': { description: 'JWT required' }, '404': { description: 'Absent or live authority withdrawn' }, '503': { description: 'Store unavailable' } } },
        post: { operationId: 'recordInvestigationFeedback', security: [{ bearerAuth: [] }], parameters: [investigationId(),
          { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 1, maxLength: 255 } }],
          description: 'Human operator only, live all-resource authorization and expected investigation/result versions. Root cause and business recovery are independent; resolved requires current bounded recovery evidence. Negative feedback never publishes trusted knowledge.',
          requestBody: { required: true, content: { 'application/json': { schema: refSchema(InvestigationFeedbackSchemas.InvestigationFeedbackRequest) } } },
          responses: { '200': { description: 'Atomic audit/state/stream record, or authorized idempotent replay', content: { 'application/json': { schema: refSchema(InvestigationFeedbackSchemas.InvestigationFeedbackRecord) } } },
            '400': { description: 'Invalid command or missing evidence' }, '401': { description: 'JWT required' }, '403': { description: 'Operator required' }, '404': { description: 'Absent or inaccessible' },
            '409': { description: 'Stale result/version, active request or idempotency conflict' }, '410': { description: 'Evidence expired' }, '503': { description: 'Transaction rolled back' } } },
      },
      '/api/investigations/{id}/results': { get: { operationId: 'listInvestigationResults', security: [{ bearerAuth: [] }], parameters: [investigationId(),
        { name: 'before', in: 'query', schema: { type: 'integer', minimum: 1 } }, { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50 } }],
        description: 'Immutable V2 result versions. Every supporting/contradicting reference is bound to the original investigation/request/Run and reauthorized. Expired references retain tombstones and never become new proof. Machine results cannot assert human/experimental verification or resolved. Execution summaries do not expose unbounded reasoning or confidence as accuracy.',
        responses: { '200': { description: 'Authorized version page', content: { 'application/json': { schema: refSchema(InvestigationObservationSchemas.InvestigationResultPage) } } }, '404': { description: 'Absent or evidence/derived conclusion inaccessible' } } } },
      '/api/investigations/{id}/requests/{requestId}/cancel': { post: { operationId: 'cancelInvestigationRequest', security: [{ bearerAuth: [] }], parameters: [investigationId(), { name: 'requestId', in: 'path', required: true, schema: { type: 'string' } }],
        description: 'Real-time operator/all-scope authorization. Atomically records cancellation intent. Unclaimed queued/retry job becomes cancelled and releases active admission. Running owner retains active admission; T04 consumes intent and owns Run termination.',
        responses: { '202': { description: 'Intent persisted, repeat safe' }, '403': { description: 'Viewer cannot cancel' }, '404': { description: 'Request or investigation inaccessible' }, '503': { description: 'Rolled back' } } } },
      '/api/platform/observations': { get: {
        operationId: 'getPlatformObservations', security: [{ bearerAuth: [] }],
        description: 'Requires config:view, config:* or *. Queue gauges are a current MySQL snapshot (not restricted by the log time window), capped at 100 job types. Logs are process-local, retained for one hour with at most 10000 events and 100 groups: queue lifecycle groups include jobType, count, durationMs (sum), durationSamples and maxDurationMs. job.wait is overdue time from max(created_at, available_at) at claim, including reclaimed jobs; job.executed is handler elapsed time and terminal events include settlement time. Retry scheduling delays are excluded. Missing logs, omitted groups and unavailable queue stores are explicit gaps, never zero backlog or a throughput SLA. Ready follows claim eligibility including ANALYSIS_DISPATCH_ENABLED; queued/retry include scheduled and disabled jobs. No payloads, handler error text or credentials.',
        parameters: [
          { name: 'from', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'to', in: 'query', schema: { type: 'string', format: 'date-time' } },
          { name: 'component', in: 'query', schema: { type: 'string', maxLength: 128 } },
        ],
        responses: {
          '200': { description: 'Observation evidence; inspect quality and gaps', content: { 'application/json': { schema: refSchema(PublicApiSchemas.PlatformObservations) } } },
          '400': { description: 'Invalid log time window or component filter' },
          '401': { description: 'Authentication required' }, '403': { description: 'Observation permission denied' },
        },
      } },
      '/api/platform/system-events/{id}/investigation': { post: { operationId: 'createSystemInvestigationDraft', security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: false, properties: {} } } } },
        description: 'Explicit original-event draft; live System authority and original Investigation ACL. One unique event link; no Run, model or automatic policy mutation.',
        responses: { '200': { description: 'Existing authorized or new read-only draft', content: { 'application/json': { schema: refSchema(SystemHttpSchemas.SystemDraft) } } }, '404': { description: 'Original event or linked investigation inaccessible' }, '409': { description: 'Concurrent association changed' }, '503': { description: 'Unavailable; retry original event' } } } },
      '/api/platform/system-events/{id}/verifications': { post: { operationId: 'verifySystemEvent', security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: refSchema(SystemHttpSchemas.SystemVerificationRequest) } } },
        description: 'Explicit no-action recheck: current operator/revision, exact event association; server post-failure same-callsite/deployment evidence only. Immutable receipt and original Investigation problem status/stream audit commit together. Missing/disabled/failed evidence stays unknown. No model or HTTP replay.',
        responses: { '200': { description: 'Audited recheck or idempotent original', content: { 'application/json': { schema: refSchema(SystemHttpSchemas.SystemVerification) } } }, '400': { description: 'Invalid request/key' }, '403': { description: 'Operator required' }, '404': { description: 'Not visible or wrong event/scope' }, '409': { description: 'Version conflict or active request' }, '503': { description: 'Unavailable; retry original key' } } } },
      '/api/investigations/{id}/platform-events': { get: { operationId: 'getSystemInvestigationFacts', security: [{ bearerAuth: [] }], parameters: [investigationId()],
        description: 'Authorized original platform events, immutable failure deployments and recent verification receipts; no model or writes.',
        responses: { '200': { description: 'Original event evidence and audit', content: { 'application/json': { schema: refSchema(SystemHttpSchemas.SystemInvestigationFacts) } } }, '404': { description: 'System investigation not visible' }, '503': { description: 'Evidence unavailable' } } } },
      '/api/platform/status': { get: { operationId: 'getPlatformStatus', security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Latest approved probes, local runtime, task queue and alert sync status', content: { 'application/json': { schema: refSchema(PublicApiSchemas.PlatformStatus) } } },
          '401': { description: 'Authentication required' }, '403': { description: 'Platform view required' } } } },
      '/api/platform/self-check': { get: { operationId: 'runPlatformSelfCheck', security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'On-demand internal consistency results', content: { 'application/json': { schema: refSchema(PublicApiSchemas.PlatformSelfCheck) } } },
          '401': { description: 'Authentication required' }, '403': { description: 'Platform view required' } } } },
      '/api/platform/system-events': { get: { operationId: 'listSystemEvents', security: [{ bearerAuth: [] }],
        description: 'Live chat:view and config:view required. At most 100 durable System events, including suppressed engine failures. Investigation links require the original ACL; no implicit service sharing.',
        responses: { '200': { description: 'Durable System event summaries', content: { 'application/json': { schema: refSchema(SystemHttpSchemas.SystemEventsPage) } } },
          '401': { description: 'Authentication required' }, '404': { description: 'No authorized System scope' }, '503': { description: 'Store unavailable' } } } },
      '/api/platform/system-events/{id}': { get: { operationId: 'getSystemEvent', security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        description: 'Live System scope required. Returns immutable body-free original fact and hash; never request/job/model payloads.',
        responses: { '200': { description: 'Original System event fact', content: { 'application/json': { schema: refSchema(SystemHttpSchemas.SystemEventDetail) } } },
          '401': { description: 'Authentication required' }, '404': { description: 'Absent or unauthorized' }, '503': { description: 'Store unavailable' } } } },
      '/api/database/instances/{id}': { delete: {
        operationId: 'removeDatabaseInstance', security: [{ bearerAuth: [] }], parameters: [pathId('id')],
        description: 'Requires instance:delete and instance admin access. Commits deletion intent before stopping tasks and closing connections. Retains an ID tombstone and historical data; never nulls task targets. Repeat DELETE retries incomplete cleanup. History endpoints retain their response shape and expose X-Instance-Lifecycle-State.',
        responses: {
          '200': { description: 'All cleanup settled; tombstone committed', content: { 'application/json': { schema: refSchema(PublicApiSchemas.InstanceRemovalResponse) } } },
          '400': { description: 'Invalid instance ID' }, '401': { description: 'Authentication required' },
          '403': { description: 'Permission or instance admin access denied' }, '404': { description: 'Instance absent' },
          '409': { description: 'Pre-check blocked (lifecycle_state unchanged) or access revoked with incomplete cleanup. Retry DELETE after resolving; never reconnect automatically.', content: { 'application/json': { schema: refSchema(PublicApiSchemas.InstanceRemovalResponse) } } },
          '503': { description: 'Cleanup runtime, durable intent store, or instance removal unavailable', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
        },
      } },
      '/api/ai/analysis/{id}/evidence': { get: { operationId: 'getAnalysisEvidenceSnapshot', security: [{ bearerAuth: [] }], parameters: [pathId('id')],
        description: 'Returns the frozen, redacted snapshot used by this analysis, never live metrics. Requires ai:view, the original actor, unchanged current permission scope and current subject access. Snapshot retention follows the analysis record; no automatic TTL purge or historical backfill.',
        responses: { '200': { description: 'Frozen evidence snapshot', content: { 'application/json': { schema: refSchema(PublicApiSchemas.AnalysisEvidenceSnapshot) } } }, '404': { description: 'Snapshot absent, legacy, or outside the current authorization scope' } },
      } },
      '/api/health/ready': { get: { operationId: 'getInfrastructureReadiness', security: [],
        description: 'D1 infrastructure probe. Ready only after this instance owns the worker lease, completes initialization, and can access the control database and dispatch schema. A standby never auto-promotes. Detailed /api/health/readiness still requires JWT and config:view.',
        responses: {
          '200': { description: 'Declared worker role ready', content: { 'application/json': { schema: refSchema(PublicApiSchemas.InfrastructureReadiness) } } },
          '503': { description: 'Starting, standby, dependency unavailable or lease lost', content: { 'application/json': { schema: refSchema(PublicApiSchemas.InfrastructureReadiness) } } },
        },
      } },
      '/api/cron/scripts/test': {
        post: { operationId: 'testCronDraftScript', deprecated: true, security: [{ bearerAuth: [] }],
          description: 'Retired outside AI investigations. Validates input, cron:manage permission, and target instance read access, then returns 409 DATABASE_INVESTIGATION_ONLY without executing SQL or creating a library script.',
          requestBody: { required: true, content: { 'application/json': { schema: refSchema(PublicApiSchemas.CronDraftTestRequest) } } },
          responses: {
            '400': { description: 'Invalid draft or target' },
            '401': { description: 'Unauthenticated' },
            '403': { description: 'Permission or target access denied' },
            '409': {
              description: 'Retired direct target-instance SQL execution (DATABASE_INVESTIGATION_ONLY)',
              content: { 'application/json': { schema: { type: 'object', additionalProperties: false, properties: { error: { type: 'string', const: 'DATABASE_INVESTIGATION_ONLY' } }, required: ['error'] } } },
            },
            '429': { description: 'Rate limit exceeded' },
          },
        },
      },
      '/api/cron/jobs/{id}': {
        get: { operationId: 'getCronJob', security: [{ bearerAuth: [] }], parameters: [pathId('id')], responses: {
          '200': { description: 'Job configuration including persisted identity and resource ceiling. Retired monitoring and target-instance SQL script jobs report retired=true, retired_reason, enabled=false and next_run_at=null.', content: { 'application/json': { schema: refSchema(PublicApiSchemas.CronJobIdentity) } } },
          '404': { description: 'Job absent or inaccessible' },
        } },
        put: { operationId: 'updateCronJob', security: [{ bearerAuth: [] }], parameters: [pathId('id')],
          description: 'Requires cron:manage and current target access. owner_user_id is admin-only; principal_type, handler_key, resource_scope and identity fields are server-owned. Maintenance handlers cannot be replaced by arbitrary descriptions or Agent tasks. Retired monitoring jobs (SLIDE_MONITORING_CUTOVER) and target-instance SQL script jobs (DATABASE_INVESTIGATION_ONLY) cannot be enabled or edited, except single-field disable ({ enabled: false }).',
          requestBody: { required: true, content: { 'application/json': { schema: refSchema(PublicApiSchemas.CronJobUpdateRequest) } } },
          responses: { '200': { description: 'Updated' }, '400': { description: 'Invalid name, binding or server-owned authority supplied' }, '403': { description: 'Current target or owner rebinding permission denied' }, '404': { description: 'Job absent or inaccessible' }, '409': { description: 'Job name conflict, retired monitoring job (SLIDE_MONITORING_CUTOVER), or retired target-instance SQL script (DATABASE_INVESTIGATION_ONLY)' } },
        },
        delete: { operationId: 'deleteCronJob', security: [{ bearerAuth: [] }], parameters: [pathId('id')],
          description: 'Requires cron:manage and current target read-write access. Retired monitoring jobs (SLIDE_MONITORING_CUTOVER) and target-instance SQL script jobs (DATABASE_INVESTIGATION_ONLY) cannot be deleted so historical execution records stay auditable.',
          responses: { '200': { description: 'Deleted' }, '403': { description: 'Permission denied' }, '404': { description: 'Job absent or inaccessible' }, '409': { description: 'Retired monitoring job (SLIDE_MONITORING_CUTOVER) or retired target-instance SQL script (DATABASE_INVESTIGATION_ONLY)' } },
        },
      },
      '/api/cron/jobs/{id}/run': {
        post: { operationId: 'runCronJob', security: [{ bearerAuth: [] }], parameters: [pathId('id'), { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', maxLength: 200 } }],
          description: 'Accepts a durable asynchronous run for active platform SQL scripts, maintenance handlers, or Agent jobs. Retired monitoring jobs return 409 SLIDE_MONITORING_CUTOVER and target-instance SQL script jobs return 409 DATABASE_INVESTIGATION_ONLY without enqueueing a run.',
          responses: { '202': { description: 'Run accepted; poll its runId for business outcome', content: { 'application/json': { schema: refSchema(PublicApiSchemas.CronRunAccepted) } } }, '409': { description: 'Idempotency key conflict, retired monitoring job (SLIDE_MONITORING_CUTOVER), or retired target-instance SQL script (DATABASE_INVESTIGATION_ONLY)' }, '400': { description: 'Task unbound, target changed/deleted, or invalid capability' }, '403': { description: 'Current owner or trigger authorization denied' }, '404': { description: 'Job absent or inaccessible' }, '500': { description: 'Execution or database failure' }, '503': { description: 'Execution authority, durable audit or workflow runtime unavailable' } },
        },
      },
      '/api/cron/jobs/{id}/runs/{runId}': {
        get: { operationId: 'getCronRun', security: [{ bearerAuth: [] }], parameters: [pathId('id'), { name: 'runId', in: 'path', required: true, schema: { type: 'string' } }],
          description: 'Requires current job and target access. runnerFinishedAt and completedAt are separate. unknown means no verified completion; never automatically retry.',
          responses: { '200': { description: 'Exact run business state', content: { 'application/json': { schema: refSchema(PublicApiSchemas.CronRun) } } }, '404': { description: 'Run/job absent or inaccessible' } },
        },
      },
      '/api/cron/jobs/{id}/runs': {
        get: { operationId: 'findCronRequest', security: [{ bearerAuth: [] }], parameters: [pathId('id'), { name: 'requestKey', in: 'query', required: true, schema: { type: 'string', maxLength: 200 } }],
          description: 'Recovers the authenticated actor own request after a dropped POST response; no execution is triggered.',
          responses: { '200': { description: 'Original run', content: { 'application/json': { schema: refSchema(PublicApiSchemas.CronRun) } } }, '404': { description: 'Request absent or job inaccessible' } },
        },
      },
      '/api/health': { get: { operationId: 'getHealth', responses: { '200': { description: 'Service health', content: { 'application/json': { schema: refSchema(PublicApiSchemas.HealthResponse) } } } } } },
      '/api/alerts/events/{id}/investigation': { get: {
        operationId: 'getEventInvestigation', security: [{ bearerAuth: [] }], parameters: [pathId('id')],
        description: 'Exact event lookup. Requires live alert:view and event scope. A linked investigation is included only with current chat, investigation, and result-evidence access. Private/no-store.',
        responses: { '200': { description: 'Newest readable linked investigation, or null', content: { 'application/json': { schema: refSchema(EventInvestigationResponse) } } },
          '400': { description: 'Invalid event ID' }, '401': { description: 'Authentication required' },
          '403': { description: 'Permission denied or withdrawn' }, '404': { description: 'Event absent or inaccessible' },
          '503': { description: 'Projection unavailable' } },
      } },
      '/api/alerts/events/investigations': { get: {
        operationId: 'listEventInvestigations', security: [{ bearerAuth: [] }], parameters: [{
          name: 'ids', in: 'query', required: true, style: 'form', explode: false,
          schema: { type: 'array', minItems: 1, maxItems: MAX_EVENT_INVESTIGATION_IDS, uniqueItems: true,
            items: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } },
        }],
        description: 'Comma-separated exact event IDs. Returns accessible events in request order, with the same per-event investigation projection as the single read. Private/no-store.',
        responses: { '200': { description: 'Authorized event projections', content: { 'application/json': { schema: refSchema(EventInvestigationsResponse) } } },
          '400': { description: 'Invalid event ID list' }, '401': { description: 'Authentication required' },
          '403': { description: 'Permission denied or withdrawn' }, '503': { description: 'Projection unavailable' } },
      } },
      ...Object.fromEntries([
        ['investigate', 'startEventInvestigation', undefined, 'Legacy Slide alert event investigation transition (retired).'],
        ['resolve', 'resolveEvent', PublicApiSchemas.EventResolveRequest, 'Legacy Slide alert event resolve transition (retired).'],
        ['verify-recovery', 'confirmEventRecovery', PublicApiSchemas.EventRecoveryConfirmationRequest, 'Legacy Slide manual recovery confirmation (retired).'],
        ['close', 'closeEvent', undefined, 'Legacy Slide alert event close confirmation (retired).'],
      ].map(([action, operationId, schema, description]) => [`/api/alerts/events/{id}/${action}`, { post: {
        operationId, deprecated: true, security: [{ bearerAuth: [] }], parameters: [pathId('id')],
        description: `${description} Archived Slide alert events are read-only after HertzBeat monitoring cutover. Checks alert:manage and current event read-write access, then returns 409 SLIDE_MONITORING_CUTOVER without mutating archived records. Private/no-store.`,
        ...(schema ? { requestBody: { required: false, content: { 'application/json': { schema: refSchema(schema as TSchema) } } } } : {}),
        responses: {
          '401': { description: 'Authentication required' },
          '403': { description: 'Permission denied' },
          '404': { description: 'Archived event absent or inaccessible' },
          '409': {
            description: 'Retired after HertzBeat monitoring cutover (SLIDE_MONITORING_CUTOVER); archived Slide events are read-only.',
            content: { 'application/json': { schema: { type: 'object', additionalProperties: false, properties: { error: { type: 'string', const: 'SLIDE_MONITORING_CUTOVER' } }, required: ['error'] } } },
          },
          '500': { description: 'Unexpected route failure' },
        },
      } }])),
      ...Object.fromEntries([
        ['/api/llm/test', 'testLLMConnection', PublicApiSchemas.LLMConnectionTestRequest],
        ['/api/llm/models', 'discoverLLMModels', PublicApiSchemas.LLMModelDiscoveryRequest],
      ].map(([path, operationId, schema]) => [path, { post: {
        operationId, security: [{ bearerAuth: [] }],
        description: 'Requires llm:manage. Saved credentials are bound to the configured origin and exact proxy base path. Update the saved provider configuration or supply an explicit draft key to change destinations. Redirects are rejected. Limit: 10 requests/minute; connection probes use at most 50 output tokens and no SDK retries.',
        requestBody: { required: true, content: { 'application/json': { schema: refSchema(schema as TSchema) } } },
        responses: {
          '200': { description: 'Connection result or discovered model list' },
          '400': { description: 'Invalid input, URL, or missing credential' },
          '401': { description: 'Authentication required' },
          '403': { description: 'llm:manage required or saved credential destination mismatch' },
          '404': { description: 'Saved provider not found (connection test)' },
          '409': { description: 'Saved configuration changed during credential resolution; retry with current configuration' },
          '413': { description: 'Request body exceeds 16384 bytes' },
          '429': { description: 'Expensive operation rate limit exceeded' },
          '502': { description: 'Model discovery upstream failure; no upstream body returned' },
          '503': { description: 'Configuration unavailable' },
        },
      } } ])),
      '/api/resources': {
        get: { operationId: 'listResources', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Permission-filtered infrastructure resources', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ResourceListResponse) } } } } },
      },
      '/api/resources/overview': {
        get: { operationId: 'getResourceOverview', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Cross-resource state, freshness, alerts and impact scope', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ResourceOverviewResponse) } } } } },
      },
      '/api/resources/{type}/{id}/overview': {
        get: { operationId: 'getSingleResourceOverview', security: [{ bearerAuth: [] }], parameters: [pathId('id'), { name: 'type', in: 'path', required: true, schema: { type: 'string', enum: ['instance', 'server', 'network_device'] } }], responses: { '200': { description: 'Single-resource state, freshness, alerts and impact scope', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ResourceSingleOverviewResponse) } } } } },
      },
      '/api/resources/metrics/summary': {
        get: { operationId: 'getResourceMetricsSummary', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Permission-filtered latest metric aggregates by resource type', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ResourceMetricsSummaryResponse) } } } } },
      },
      '/api/resources/{type}/{id}/observations': {
        get: { operationId: 'getResourceObservations', security: [{ bearerAuth: [] }], parameters: [pathId('id'), { name: 'type', in: 'path', required: true, schema: { type: 'string', enum: ['instance', 'server', 'network_device'] } }, { name: 'metricIds', in: 'query', required: false, schema: { type: 'string' } }, { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200 } }], responses: { '200': { description: 'Latest resource observations', content: { 'application/json': { schema: { type: 'object' } } } } } },
      },
      '/api/resources/{type}/{id}/diagnose': {
        post: { operationId: 'diagnoseResource', security: [{ bearerAuth: [] }], parameters: [pathId('id'), { name: 'type', in: 'path', required: true, schema: { type: 'string', enum: ['instance', 'server', 'network_device'] } }], responses: { '200': { description: 'Bounded cross-resource evidence pack', content: { 'application/json': { schema: { type: 'object' } } } } } },
      },
      '/api/resources/{type}/{id}/diagnose-agent': {
        post: { operationId: 'diagnoseResourceWithAgent', deprecated: true, security: [{ bearerAuth: [] }], parameters: [pathId('id'), { name: 'type', in: 'path', required: true, schema: { type: 'string', enum: ['instance', 'server', 'network_device'] } }], responses: { '410': { description: 'Legacy ai_analysis write entrypoint retired; start formal read-only investigations via /api/investigations', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } }, '403': { description: 'AI diagnosis or resource permission required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } } } },
      },
      '/api/adapters/capabilities': { get: { operationId: 'getAdapterCapabilities', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Database adapter capabilities', content: { 'application/json': { schema: refSchema(PublicApiSchemas.AdapterCapabilitiesResponse) } } } } } },
      '/api/database/instances': { get: { operationId: 'listDatabaseInstances', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Redacted managed database instances', content: { 'application/json': { schema: refSchema(PublicApiSchemas.DatabaseInstancesResponse) } } } } } },
      '/api/network-devices': {
        get: { operationId: 'listNetworkDevices', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Redacted managed network devices', content: { 'application/json': { schema: refSchema(PublicApiSchemas.NetworkDevicesResponse) } } } } },
        post: { operationId: 'createNetworkDevice', security: [{ bearerAuth: [] }], responses: { '201': { description: 'Network device created with HertzBeat sync receipt when applicable', content: { 'application/json': { schema: refSchema(PublicApiSchemas.NetworkDeviceMutationResponse) } } } } },
      },
      '/api/network-devices/test-connection': {
        post: {
          operationId: 'testNetworkDeviceConnection', security: [{ bearerAuth: [] }],
          requestBody: { required: true, content: { 'application/json': { schema: refSchema(PublicApiSchemas.NetworkDeviceTestConnectionRequest) } } },
          responses: {
            '200': { description: 'Validated read-only SNMP probe or command-free SSH handshake result', content: { 'application/json': { schema: refSchema(PublicApiSchemas.NetworkDeviceTestConnectionResponse) } } },
            '400': { description: 'Invalid probe input or rejected probe. Request validation can return only error. An SSH fingerprint mismatch returns SSH_HOST_KEY_MISMATCH with success set to false.', content: { 'application/json': { schema: refSchema(PublicApiSchemas.NetworkDeviceTestConnectionBadRequest) } } },
            '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '403': { description: 'Network-device manage permission required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '502': { description: 'Probe failed or target was denied', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
          },
        },
      },
      '/api/network-devices/{id}': {
        get: { operationId: 'getNetworkDevice', security: [{ bearerAuth: [] }], parameters: [pathId('id')], responses: { '200': { description: 'Redacted network device', content: { 'application/json': { schema: refSchema(PublicApiSchemas.NetworkDevice) } } } } },
        put: { operationId: 'updateNetworkDevice', security: [{ bearerAuth: [] }], parameters: [pathId('id')], responses: { '200': { description: 'Network device updated with HertzBeat sync receipt when applicable', content: { 'application/json': { schema: refSchema(PublicApiSchemas.NetworkDeviceMutationResponse) } } } } },
        delete: { operationId: 'deleteNetworkDevice', security: [{ bearerAuth: [] }], parameters: [pathId('id')], responses: { '200': { description: 'Network device deleted', content: { 'application/json': { schema: refSchema(PublicApiSchemas.OkResponse) } } } } },
      },
      '/api/network-devices/{id}/backup-schedule': {
        get: { operationId: 'getConfigBackupSchedule', security: [{ bearerAuth: [] }], parameters: [pathId('id')], responses: {
          '200': { description: 'Daily backup schedule in Beijing time; requires network_devices:view', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ConfigBackupSchedule) } } },
        } },
        put: { operationId: 'updateConfigBackupSchedule', security: [{ bearerAuth: [] }], parameters: [pathId('id')], requestBody: { required: true, content: { 'application/json': { schema: refSchema(PublicApiSchemas.ConfigBackupScheduleInput) } } }, responses: {
          '200': { description: 'Saved schedule; requires network_devices:backup', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ConfigBackupSchedule) } } },
          '400': { description: 'Invalid schedule', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
          '403': { description: 'Backup permission required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
        } },
      },
      '/api/network-devices/{id}/probe': {
        post: {
          operationId: 'probeNetworkDevice', security: [{ bearerAuth: [] }], parameters: [pathId('id')],
          responses: {
            '200': { description: 'Collected read-only device observations', content: { 'application/json': { schema: refSchema(PublicApiSchemas.NetworkDeviceProbeResponse) } } },
            '400': { description: 'Invalid resource identifier or collection request', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '403': { description: 'Network-device view permission required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '404': { description: 'Network device unavailable', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '502': { description: 'Collection failed', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
          },
        },
      },
      '/api/network-devices/{id}/capabilities': {
        get: {
          operationId: 'getNetworkDeviceCapabilities', security: [{ bearerAuth: [] }], parameters: [pathId('id'), { name: 'key', in: 'query', required: false, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Capability state and bounded evidence', content: { 'application/json': { schema: refSchema(PublicApiSchemas.NetworkDeviceCapabilitiesResponse) } } },
            '400': { description: 'Invalid resource identifier', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '403': { description: 'Network-device view permission required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '500': { description: 'Capability lookup failed', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
          },
        },
      },
      '/api/network-devices/{id}/metrics': { get: { operationId: 'getNetworkDeviceMetrics', security: [{ bearerAuth: [] }], parameters: [pathId('id')], responses: { '200': { description: 'Network device observations', content: { 'application/json': { schema: refSchema(PublicApiSchemas.NetworkDeviceMetricsResponse) } } } } } },
      '/api/network-devices/{id}/interfaces': { get: { operationId: 'listNetworkDeviceInterfaces', security: [{ bearerAuth: [] }], parameters: [pathId('id')], responses: { '200': { description: 'Network device interfaces', content: { 'application/json': { schema: refSchema(PublicApiSchemas.NetworkDeviceInterfacesResponse) } } } } } },
      '/api/network-devices/{id}/config-backups': {
        get: { operationId: 'listNetworkDeviceConfigBackups', security: [{ bearerAuth: [] }], parameters: [pathId('id')], responses: { '200': { description: 'Configuration backup summaries without raw content', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ConfigBackupSummariesResponse) } } } } },
        post: { operationId: 'captureNetworkDeviceConfigBackup', security: [{ bearerAuth: [] }], parameters: [pathId('id')], responses: { '201': { description: 'New immutable configuration backup summary and redacted preview', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ConfigBackupDetail) } } }, '400': { description: 'Invalid backup request', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } }, '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } }, '403': { description: 'Network-device backup permission required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } }, '502': { description: 'Backup collection failed', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } } } },
      },
      '/api/network-devices/{id}/config-backups/{backupId}': {
        get: { operationId: 'getNetworkDeviceConfigBackup', security: [{ bearerAuth: [] }], parameters: [pathId('id'), pathId('backupId'), { name: 'raw', in: 'query', required: false, schema: { type: 'boolean', default: false } }], responses: { '200': { description: 'Redacted backup detail by default; raw content only with backup permission', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ConfigBackupResponse) } } }, '400': { description: 'Invalid backup identifier', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } }, '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } }, '403': { description: 'Raw backup permission required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } }, '404': { description: 'Backup unavailable', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } } } },
      },
      '/api/network-devices/{id}/config-backups/{backupId}/diff': {
        get: { operationId: 'diffNetworkDeviceConfigBackups', security: [{ bearerAuth: [] }], parameters: [pathId('id'), pathId('backupId'), { name: 'from', in: 'query', required: true, schema: { type: 'integer', minimum: 1 } }], responses: { '200': { description: 'Bounded redacted configuration diff', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ConfigBackupDiffResponse) } } }, '400': { description: 'Invalid diff identifiers', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } }, '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } }, '403': { description: 'Network-device view permission required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } }, '404': { description: 'Backup unavailable', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } } } },
      },
      '/api/network-devices/{id}/relations': {
        get: { operationId: 'listNetworkDeviceRelations', security: [{ bearerAuth: [] }], parameters: [pathId('id')], responses: { '200': { description: 'Visible active resource relations', content: { 'application/json': { schema: refSchema(PublicApiSchemas.NetworkDeviceRelationsResponse) } } }, '400': { description: 'Invalid resource identifier', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } }, '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } }, '403': { description: 'Network-device view permission required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } } } },
        put: { operationId: 'replaceNetworkDeviceRelations', security: [{ bearerAuth: [] }], parameters: [pathId('id')], requestBody: { required: true, content: { 'application/json': { schema: refSchema(PublicApiSchemas.NetworkDeviceRelationsRequest) } } }, responses: { '200': { description: 'Created active network-device relations', content: { 'application/json': { schema: refSchema(PublicApiSchemas.NetworkDeviceRelationsResponse) } } }, '400': { description: 'Invalid relation payload', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } }, '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } }, '403': { description: 'Network-device manage permission required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } } } },
      },
      '/api/database/instances/{id}/host-evidence': {
        get: {
          operationId: 'getInstanceHostEvidence', security: [{ bearerAuth: [] }], parameters: [pathId('id')],
          responses: {
            '200': { description: 'Bounded and redacted database and Linux host evidence', content: { 'application/json': { schema: refSchema(PublicApiSchemas.InstanceHostEvidenceResponse) } } },
            '400': { description: 'Invalid resource identifier', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '403': { description: 'Instance view permission required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '404': { description: 'Instance unavailable or unauthorized', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '500': { description: 'Evidence collection failed', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
          },
        },
      },
      '/api/database/instances/{id}/hosts': {
        get: {
          operationId: 'listInstanceHosts', security: [{ bearerAuth: [] }], parameters: [pathId('id')],
          responses: {
            '200': { description: 'Active Linux host mappings within the actor’s current authorized server scope', content: { 'application/json': { schema: refSchema(PublicApiSchemas.InstanceHostsResponse) } } },
            '400': { description: 'Invalid resource identifier', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '404': { description: 'Instance unavailable or unauthorized', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '500': { description: 'Relationship operation failed', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
          },
        },
        put: {
          operationId: 'replaceInstanceHosts', security: [{ bearerAuth: [] }], parameters: [pathId('id')],
          requestBody: { required: true, content: { 'application/json': { schema: refSchema(PublicApiSchemas.ReplaceInstanceHostsBody) } } },
          responses: {
            '200': { description: 'Atomically replaces and returns enriched mappings within the actor’s authorized server scope while preserving mappings outside it', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ReplaceInstanceHostsResponse) } } },
            '400': { description: 'Invalid mapping payload or missing target server', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '404': { description: 'Instance or requested server mapping unavailable or unauthorized', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '500': { description: 'Relationship operation failed', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
          },
        },
      },
      '/api/database/instances/{id}/hosts/{serverId}': {
        delete: {
          operationId: 'unlinkInstanceHost', security: [{ bearerAuth: [] }], parameters: [pathId('id'), pathId('serverId')],
          responses: {
            '200': { description: 'Expired active host mapping', content: { 'application/json': { schema: refSchema(PublicApiSchemas.OkResponse) } } },
            '400': { description: 'Invalid resource identifier', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '404': { description: 'Mapping unavailable or unauthorized', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '500': { description: 'Relationship operation failed', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
          },
        },
      },
      '/api/servers/{id}/instances': {
        get: {
          operationId: 'listServerInstances', security: [{ bearerAuth: [] }], parameters: [pathId('id')],
          responses: {
            '200': { description: 'Database instances hosted by the server and visible to the actor', content: { 'application/json': { schema: refSchema(PublicApiSchemas.HostedInstancesResponse) } } },
            '400': { description: 'Invalid resource identifier', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '404': { description: 'Server unavailable or unauthorized', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '500': { description: 'Relationship operation failed', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
          },
        },
      },
      '/api/servers/{id}/diagnostics': {
        get: {
          operationId: 'getServerDiagnostics', security: [{ bearerAuth: [] }], parameters: [
            pathId('id'),
            { name: 'refresh', in: 'query', required: false, description: 'Collect fresh evidence with server management permission. By default this operation only reads the latest snapshot.', schema: { type: 'boolean', default: false } },
          ],
          responses: {
            '200': { description: 'Fixed-profile server diagnostic snapshot, with stale evidence identified by its quality and gaps', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ServerDiagnostics) } } },
            '400': { description: 'Invalid server identifier', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '403': { description: 'Server view permission required. An explicit refresh also requires server management permission.', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '404': { description: 'Server or diagnostic snapshot unavailable', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '422': { description: 'Server operating-system profile unsupported', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '503': { description: 'Diagnostics unavailable', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
          },
        },
      },
      '/api/servers/{id}/collect-diagnostics': {
        post: {
          operationId: 'collectServerDiagnostics', security: [{ bearerAuth: [] }], parameters: [pathId('id')],
          responses: {
            '200': { description: 'Collected fixed-profile server diagnostics', content: { 'application/json': { schema: refSchema(PublicApiSchemas.CollectServerDiagnosticsResponse) } } },
            '400': { description: 'Invalid server identifier', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '401': { description: 'Authentication required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '403': { description: 'Server manage permission required', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '404': { description: 'Server unavailable', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '422': { description: 'Server operating-system profile unsupported', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
            '503': { description: 'Diagnostics collection failed', content: { 'application/json': { schema: refSchema(PublicApiSchemas.ErrorResponse) } } },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        hertzBeatSyncWebhookBearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: '64-char lowercase hex (32 bytes)',
          description: 'Dedicated static 32-byte lowercase hex token configured via SLIDE_HERTZBEAT_SYNC_WEBHOOK_TOKEN_FILE or SLIDE_HERTZBEAT_SYNC_WEBHOOK_TOKEN. Not a Slide JWT.',
        },
      },
      schemas: { ...PublicApiSchemas, ...operationsJsonSchemas, ...hertzBeatSchemas, EventInvestigationResponse, EventInvestigationsResponse },
    },
  });
}

function buildLegacyClientTypes(): string {
  return `// Generated by pnpm contracts:generate. Do not edit.\n\nexport type DatabaseType = 'mysql' | 'postgresql' | 'oracle' | 'dameng' | 'mongodb' | 'redis' | 'elasticsearch';\nexport type CapabilityState = 'declared' | 'configured' | 'verified' | 'degraded' | 'unsupported';\nexport type AdapterCapabilityName = 'connect' | 'query' | 'explain' | 'metrics' | 'health' | 'alerts' | 'reports' | 'writeApproval';\nexport type InstanceHostRole = 'standalone' | 'primary' | 'replica' | 'shard' | 'arbiter' | 'unknown';\nexport type EvidenceQuality = 'good' | 'partial' | 'unknown' | 'unsupported';\nexport type HostEvidenceSection = 'metrics' | 'filesystems' | 'systemLogs' | 'physicalFiles';\nexport type DiagnosticGapScope = 'instance' | 'host' | 'storage';\nexport type DiagnosticGapSection = 'instance' | 'realtime' | 'history' | 'alerts' | 'logs' | 'slowQueries' | 'storage' | 'relations' | 'hostEvidence' | 'evidencePack';\n\nexport interface HealthResponse {\n  status: 'ok';\n  timestamp: string;\n}\n\nexport interface AdapterCapability {\n  dbType: DatabaseType;\n  driver: string | null;\n  state: CapabilityState;\n  creatable: boolean;\n  capabilities: Partial<Record<AdapterCapabilityName, CapabilityState>>;\n  reason?: string;\n}\n\nexport interface AdapterCapabilitiesResponse {\n  adapters: AdapterCapability[];\n}\n\nexport interface DatabaseInstance {\n  id: number;\n  name: string;\n  db_type: DatabaseType;\n  db_version?: string | null;\n  data_size_gb?: number | null;\n  host: string;\n  port: number;\n  database_name: string;\n  username?: string | null;\n  health_status: 'healthy' | 'warning' | 'critical' | 'unknown';\n  health_score: number;\n  status: string;\n  created_at: string;\n  environment?: string | null;\n  description?: string | null;\n  hasCredential: boolean;\n  credentialUsable?: boolean;\n  credentialVersion: number;\n  lifecycle_state?: 'available' | 'deleting' | 'deleted';\n  removal_requested_at?: string | null;\n  removed_at?: string | null;\n  removal_reasons?: string[] | null;\n  hertzbeat?: HertzBeatResourceSummary;\n  [key: string]: unknown;\n}\n\nexport interface InstanceRemovalResponse {\n  message?: string;\n  error?: string;\n  lifecycle_state: 'deleting' | 'deleted';\n  reasons?: string[];\n}\n\nexport type DatabaseInstancesResponse = DatabaseInstance[];\n\nexport interface InstanceHostMapping {\n  serverId: number;\n  role: InstanceHostRole;\n  notes?: string | null;\n}\n\nexport interface InstanceHost extends InstanceHostMapping {\n  host: string;\n  port: number;\n  label: string | null;\n  osType: string;\n  status: string;\n  collectionEnabled: boolean;\n  validFrom: string;\n}\n\nexport interface HostedInstance extends InstanceHostMapping {\n  instanceId: number;\n  name: string;\n  dbType: DatabaseType;\n  environment: string;\n  status: string;\n  healthStatus: string;\n  validFrom: string;\n}\n\nexport interface ReplaceInstanceHostsRequest {\n  hosts: InstanceHostMapping[];\n}\n\nexport interface InstanceHostsResponse {\n  hosts: InstanceHost[];\n}\n\nexport interface ReplaceInstanceHostsResponse extends InstanceHostsResponse {\n  ok: true;\n}\n\nexport interface HostedInstancesResponse {\n  instances: HostedInstance[];\n}\n\nexport interface EvidenceSection {\n  source: string[];\n  collectedAt: string;\n  quality: EvidenceQuality;\n  reason?: string;\n}\n\nexport interface FilesystemEvidence {\n  mount: string;\n  device: string;\n  fsType: string | null;\n  sizeBytes: number;\n  usedBytes: number;\n  availableBytes: number;\n  usagePercent: number;\n  inodeTotal: number | null;\n  inodeUsed: number | null;\n  inodeAvailable: number | null;\n  inodeUsagePercent: number | null;\n}\n\nexport interface JournalEvidence {\n  timestamp: string | null;\n  severity: string;\n  unit: string | null;\n  identifier: string | null;\n  pid: string | null;\n  message: string;\n}\n\nexport interface PhysicalFileEvidence {\n  path: string;\n  quality: EvidenceQuality;\n  reason?: string;\n  type?: string;\n  sizeBytes?: number;\n  allocatedBytes?: number;\n  modifiedAt?: string;\n  mode?: string;\n  owner?: string;\n  group?: string;\n  filesystem?: FilesystemEvidence;\n}\n\nexport interface HostEvidenceGap {\n  section: HostEvidenceSection;\n  reason: string;\n}\n\nexport interface LinuxHostEvidence {\n  schemaVersion: 1;\n  serverId: number;\n  collectedAt: string;\n  expiresAt: string;\n  quality: EvidenceQuality;\n  truncated: boolean;\n  metrics: EvidenceSection & { values: Record<string, number | string> };\n  filesystems: EvidenceSection & { items: FilesystemEvidence[] };\n  systemLogs: EvidenceSection & { entries: JournalEvidence[] };\n  physicalFiles: EvidenceSection & { items: PhysicalFileEvidence[] };\n  gaps: HostEvidenceGap[];\n}\n\nexport interface StorageDescriptor {\n  path: string;\n  kind: string;\n  source: string;\n  hostInspectable: boolean;\n  tablespace?: string;\n  objectName?: string;\n  logicalBytes?: number;\n}\n\nexport interface DiagnosticGap {\n  scope: DiagnosticGapScope;\n  section?: DiagnosticGapSection;\n  code: string;\n  resource?: { type: 'instance' | 'server'; id: number };\n  source?: string;\n}\n\nexport interface InstanceHostEvidenceResponse {\n  schemaVersion: 1;\n  subject: { type: 'instance'; id: number };\n  collectedAt: string;\n  database: {\n    instance: Record<string, unknown> | null;\n    realtimeMetrics: Record<string, unknown> | null;\n    metricHistory: Array<Record<string, unknown>>;\n    alerts: Array<Record<string, unknown>>;\n    logs: Array<Record<string, unknown>>;\n    slowQueries: Array<Record<string, unknown>>;\n  };\n  storage: StorageDescriptor[];\n  hosts: Array<{ server: InstanceHost; evidence: LinuxHostEvidence | null }>;\n  gaps: DiagnosticGap[];\n}\n`;
}

const NETWORK_CLIENT_TYPES = `export type NetworkDeviceStatus = 'unknown' | 'online' | 'offline' | 'error' | 'unreachable';
export type NetworkDeviceVendor = 'huawei' | 'cisco';
export interface NetworkDevice { id: number; name: string; label: string | null; host: string; site: string | null; vendor: NetworkDeviceVendor; model: string | null; os_version: string | null; serial_number: string | null; snmp_port: number; ssh_port: number; status: NetworkDeviceStatus; last_check_at: string | null; collection_enabled: boolean; created_at: string; updated_at: string; snmpVersion?: 2 | 3 | null; hasSnmpCredential: boolean; hasSshCredential: boolean; sshCredentialType?: string | null; sshTrustMode?: string | null; hostKeyFingerprint?: string | null; hertzbeat?: HertzBeatResourceSummary; }
export interface NetworkDeviceHertzBeatMutation { monitorId?: number | null; app?: string | null; syncStatus: HertzBeatResourceSummary['syncStatus']; ownership?: HertzBeatResourceSummary['ownership']; collectionInterval?: number; monitorHost?: string | null; monitorPort?: number | null; lastError?: string | null; synced?: boolean; warning?: string; bindingKeyRotated?: boolean; }
export interface NetworkDeviceMutationResponse extends Omit<NetworkDevice, 'hertzbeat'> { hertzbeat?: NetworkDeviceHertzBeatMutation; }
export type NetworkDevicesResponse = NetworkDevice[];
export type NetworkDeviceSnmpSecurityLevel = 'noAuthNoPriv' | 'authNoPriv' | 'authPriv';
export interface NetworkDeviceSnmpCredential { username: string; securityLevel: NetworkDeviceSnmpSecurityLevel; authProtocol?: 'MD5' | 'SHA'; authSecret?: string; privacyProtocol?: 'DES' | 'AES'; privacySecret?: string; }
export interface NetworkDeviceSnmpV2Credential { version?: 2; community: string; }
export interface NetworkDeviceSshCredential { credentialType: 'password' | 'key'; username: string; credentialValue: string; sshTrustMode?: 'pinned' | 'insecure' | 'pending'; hostKeyFingerprint?: string; }
export interface NetworkDeviceTestConnectionRequest { host: string; mode?: 'snmp' | 'ssh'; version?: 2 | 3; snmpPort?: number; snmp_port?: number; sshPort?: number; ssh_port?: number; snmpv3?: NetworkDeviceSnmpCredential; snmpv2c?: NetworkDeviceSnmpV2Credential; snmpv2?: NetworkDeviceSnmpV2Credential; snmp?: NetworkDeviceSnmpCredential | NetworkDeviceSnmpV2Credential; ssh?: NetworkDeviceSshCredential; vendor?: NetworkDeviceVendor; }
export interface NetworkDeviceProbeResult { reachable: boolean; quality: string; reason?: string | null; observedAt: string; sysName?: string | null; uptimeSeconds?: number; }
export interface NetworkDeviceTestConnectionResponse { success: boolean; probe?: NetworkDeviceProbeResult; ssh?: { verified: boolean }; error?: string; }
export interface NetworkDeviceProbeResponse { success: boolean; observations?: number; interfaces?: number; error?: string; }
export interface NetworkDeviceMetric { metricId: string; value: number | null; observedAt: string | null; quality: string; source: string; dimensions?: Record<string, string> | null; }
export interface NetworkDeviceMetricsResponse { deviceId: number; metrics: NetworkDeviceMetric[]; }
export interface NetworkDeviceInterface { id: number; deviceId: number; ifIndex: number; ifName: string; ifAlias: string | null; speedBps: number | null; adminStatus: string; operStatus: string; lastSeenAt: string | null; }
export interface NetworkDeviceInterfacesResponse { interfaces: NetworkDeviceInterface[]; }
export interface NetworkDeviceCapability { key: string; state: CapabilityState; evidence: Record<string, unknown> | null; reason: string | null; checkedAt: string | null; validUntil: string | null; }
export interface NetworkDeviceCapabilitiesResponse { deviceId: number; capabilities: NetworkDeviceCapability[]; }
export interface ConfigBackupSummary { id: number; deviceId: number; versionNo: number; contentSha256: string; sourceProtocol: 'ssh'; collectedAt: string; sizeBytes: number; redactionStatus: 'redacted' | 'unredacted' | 'failed'; }
export interface ConfigBackupScheduleInput { enabled: boolean; dailyTime: string; }
export interface ConfigBackupSchedule extends ConfigBackupScheduleInput { timeZone: 'Asia/Shanghai'; lastRun: { date: string; status: 'running' | 'success' | 'failed'; errorCode: string | null } | null; }
export interface ConfigBackupDetail extends ConfigBackupSummary { preview: string; }
export interface ConfigBackupRaw extends ConfigBackupSummary { content: string; }
export type ConfigBackupResponse = ConfigBackupDetail | ConfigBackupRaw;
export interface ConfigBackupDiffResponse { fromId: number; toId: number; diff: string; }
export interface ConfigBackupSummariesResponse { backups: ConfigBackupSummary[]; }
export type NetworkResourceType = 'instance' | 'server' | 'network_device';
export interface NetworkResourceRef { type: NetworkResourceType; id: number; }
export type NetworkDeviceRelationType = 'runs_on' | 'hosts' | 'replicates_to' | 'depends_on' | 'connected_to' | 'serves';
export interface NetworkDeviceRelation { source: NetworkResourceRef; target: NetworkResourceRef; relationType: NetworkDeviceRelationType; provenance: string; metadata: Record<string, unknown> | null; validFrom: string; validUntil: string | null; }
export interface NetworkDeviceRelationInput { target: { type: 'server' | 'network_device'; id: number }; relationType: 'connected_to' | 'serves'; provenance?: string; metadata?: Record<string, unknown> | null; validFrom?: string; validUntil?: string | null; }
export interface NetworkDeviceRelationsRequest { relations: NetworkDeviceRelationInput[]; }
export interface NetworkDeviceRelationsResponse { relations: NetworkDeviceRelation[]; }

`;

const RESOURCE_CLIENT_TYPES = `export type ResourceType = 'instance' | 'server' | 'network_device';
export interface ResourceRef { type: ResourceType; id: number; }
export interface ResourceListItem { resource: ResourceRef; label: string; status: string; attributes: Record<string, string | number | boolean | null>; }
export interface ResourceListResponse { items: ResourceListItem[]; collectedAt: string; dataQuality: 'complete' | 'partial' | 'empty'; }
export interface ResourceMonitoringOverview { task: 'up' | 'down' | 'paused' | 'unbound' | 'unknown'; sample: 'fresh' | 'stale' | 'empty' | 'unknown'; sampleAt: number | null; alertCount: number | null; alertSeverity: 'emergency' | 'critical' | 'warning' | 'info' | null; alertId: number | null; alertsPartial?: true; }
export interface ResourceOverviewItem { resource: ResourceRef; monitoring?: ResourceMonitoringOverview; label: string; status: string; quality: 'good' | 'degraded' | 'invalid' | 'unknown' | 'partial'; freshness: 'fresh' | 'stale' | 'missing'; observedAt: string | null; unresolvedAlerts: number; relationCount: number; impactScope: ResourceRef[]; gaps: string[]; }
export interface ResourceOverviewResponse { schemaVersion: 1; collectedAt: string; dataQuality: 'complete' | 'partial' | 'empty'; summary: { total: number; byType: Record<ResourceType, number>; byStatus: Record<string, number>; fresh: number; stale: number; missing: number; unresolvedAlerts: number; impactedResources: number; }; items: ResourceOverviewItem[]; }
export interface ResourceSingleOverviewResponse { schemaVersion: 1; collectedAt: string; item: ResourceOverviewItem; }
export interface ResourceMetricAggregate { value: number | null; resourceCount: number; observedAt: string | null; }
export interface ResourceMetricsSummaryResponse { schemaVersion: 1; collectedAt: string; dataQuality: 'complete' | 'partial' | 'empty'; scopes: Record<ResourceType, { metrics: Record<string, ResourceMetricAggregate> }>; }
export interface AnalysisEvidenceSnapshot { schemaVersion: 1; id: string; hash: string; collectedAt: string; subject: { type: 'instance' | 'server' | 'network_device'; id: number }; authorizationVersion: string; data: unknown; gaps: Array<{ code: string; scope?: string }> }
export interface ResourceAgentDiagnosisResponse { success: boolean; analysisId?: number; status?: 'queued' | 'cached' | 'unknown'; error?: string; }

`;

const SERVER_CLIENT_TYPES = `export type ServerDiagnosticQuality = 'good' | 'partial' | 'unknown' | 'unsupported';
export interface ServerDiagnosticServiceStatus { name: string; loadState: string; activeState: string; subState: string; description: string | null; }
export interface ServerDiagnosticListeningPort { protocol: 'tcp' | 'udp' | 'unknown'; address: string; port: number; process: string | null; }
export interface ServerDiagnosticProcessSample { pid: number; command: string; cpuPercent: number; memoryPercent: number; }
export interface ServerDiagnosticLogEntry { timestamp: string | null; severity: string; unit: string | null; identifier: string | null; message: string; }
export interface ServerInterfaceErrorSummary { interface: string; rxBytes: number; txBytes: number; rxErrors: number; txErrors: number; rxDrops: number; txDrops: number; }
export interface ServerDiagnosticSection<T> { source: string[]; collectedAt: string; expiresAt: string; validForMs: number; quality: ServerDiagnosticQuality; reason?: string; truncated: boolean; items: T[]; }
export interface ServerDiagnostics {
  schemaVersion: 1; serverId: number; osType: string; collectedAt: string; expiresAt: string; validForMs: number;
  quality: ServerDiagnosticQuality; truncated: boolean;
  sections: {
    services: ServerDiagnosticSection<ServerDiagnosticServiceStatus>;
    listeningPorts: ServerDiagnosticSection<ServerDiagnosticListeningPort>;
    topProcesses: ServerDiagnosticSection<ServerDiagnosticProcessSample>;
    systemLogs: ServerDiagnosticSection<ServerDiagnosticLogEntry>;
    interfaceErrors: ServerDiagnosticSection<ServerInterfaceErrorSummary>;
  };
  serviceStatus: ServerDiagnosticSection<ServerDiagnosticServiceStatus>;
  listeningPorts: ServerDiagnosticSection<ServerDiagnosticListeningPort>;
  topProcesses: ServerDiagnosticSection<ServerDiagnosticProcessSample>;
  recentSystemLogs: ServerDiagnosticSection<ServerDiagnosticLogEntry>;
  interfaceErrors: ServerDiagnosticSection<ServerInterfaceErrorSummary>;
  gaps: Array<{ section: string; reason: string }>;
}
export interface CollectServerDiagnosticsResponse { success: true; diagnostics: ServerDiagnostics; }

`;

// New contracts are rendered from the backend schemas, not hand-maintained
// string copies. Fail closed if the baseline starts using an unsupported kind.
function schemaType(schema: TSchema, refs: Record<string,string> = {}): string {
  if (typeof schema.$ref === 'string') {
    const target = refs[schema.$ref];
    if (!target) throw new Error('Unsupported client schema reference');
    return target;
  }
  if (schema[Kind] === 'Never' || (schema.not && Object.keys(schema.not).length === 0)) return 'never';
  if (schema['x-typescript-type'] === 'ProjectionFrame') return 'ProjectionFrame';
  if (schema[Kind] === 'Unknown') return 'unknown';
  if ('const' in schema) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.map((v: unknown) => JSON.stringify(v)).join(' | ');
  if (Array.isArray(schema.type)) return schema.type.map((type: string) => schemaType({ ...schema, type }, refs)).join(' | ');
  if (schema.oneOf) return `(${(schema.oneOf as TSchema[]).map(value => schemaType(value, refs)).join(' | ')})`;
  if (schema.anyOf) return `(${(schema.anyOf as TSchema[]).map(value => schemaType(value, refs)).join(' | ')})`;
  if (schema.type === 'string') return 'string';
  if (schema.type === 'number' || schema.type === 'integer') return 'number';
  if (schema.type === 'boolean') return 'boolean';
  if (schema.type === 'null') return 'null';
  if (schema.type === 'array') return `Array<${schemaType(schema.items as TSchema, refs)}>`;
  if (schema.type === 'object') {
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object' && !schema.properties) {
      return `Record<string, ${schemaType(schema.additionalProperties as TSchema, refs)}>`;
    }
    if (schema.patternProperties) {
      const values = Object.values(schema.patternProperties) as TSchema[];
      if (values.length !== 1) throw new Error('Unsupported investigation record schema');
      return `Record<string, ${schemaType(values[0], refs)}>`;
    }
    const required = new Set(schema.required as string[] ?? []);
    return `{ ${Object.entries(schema.properties ?? {}).map(([key, value]) =>
      `${JSON.stringify(key)}${required.has(key) ? '' : '?'}: ${schemaType(value as TSchema, refs)};`).join(' ')} }`;
  }
  if (Object.keys(schema).length === 0) return 'unknown';
  throw new Error('Unsupported investigation client schema');
}
function buildInvestigationClientTypes(): string {
  return '// Generated investigation contract baseline; routes are not implemented by these types.\n'
    + "import type { ProjectionFrame } from '../../../../packages/agent-core/src/message-projection.ts';\n\n"
    + Object.entries({ ...InvestigationSchemas, ...InvestigationHttpSchemas, ...InvestigationObservationSchemas, ...InvestigationProfileSchemas, ...InvestigationGovernanceSchemas, ...InvestigationBridgeSchemas, ...InvestigationFeedbackSchemas, ...InvestigationWorkflowSchemas, ...SystemHttpSchemas }).map(([name, schema]) => `export type ${name} = ${schemaType(schema)};\n`).join('') + '\n';
}

export function buildClientTypes(): string {
  return Object.entries({ ...operationsJsonSchemas, ...hertzBeatSchemas,
    PlatformStatus: PublicApiSchemas.PlatformStatus, PlatformSelfCheck: PublicApiSchemas.PlatformSelfCheck,
    EventInvestigationResponse, EventInvestigationsResponse }).map(([name, schema]) => {
    const definitions = Object.entries((schema as any).$defs ?? {}) as [string,TSchema][];
    const refs = Object.fromEntries(definitions.map(([key]) => [`#/$defs/${key}`, `${name}_${key}`]));
    return definitions.map(([key, value]) => `export type ${refs[`#/$defs/${key}`]} = ${schemaType(value, refs)};\n`).join('')
      + `export type ${name} = ${schemaType(schema as unknown as TSchema, refs)};\n`;
  }).join('')
    + buildInvestigationClientTypes() + buildLegacyClientTypes()
    .replace('export interface HealthResponse {', `export interface QueueTypeObservation {
  jobType: string; queued: number; retry: number; scheduled: number; ready: number;
  running: number; deadLetter: number; expiredLeases: number; oldestReadyWaitMs: number | null;
}
export interface QueueObservation {
  schemaVersion: 1; generatedAt: string; persistence: 'mysql';
  quality: 'good' | 'degraded' | 'unknown'; types: QueueTypeObservation[]; gaps: string[];
}
export interface PlatformObservations {
  schemaVersion: 1; generatedAt: string; releaseId: string | null; commitSha: string | null;
  uptimeSeconds: number; components: unknown[]; logs: unknown; queue: QueueObservation; system?: unknown;
}

export interface HealthResponse {`)
    .replace('export interface HealthResponse {', 'export interface EventResolveRequest { resolution_notes: string; }\nexport interface EventRecoveryConfirmationRequest { reason: string; }\nexport interface EventTransitionResult { success: boolean; error?: string; }\n\nexport interface HealthResponse {')
    .replace(
      "health_status: 'healthy' | 'warning' | 'critical' | 'unknown';",
      "health_status: 'healthy' | 'warning' | 'critical' | 'unknown' | 'error';",
    )
    .replace(
      "lifecycle_state: 'deleting' | 'deleted';",
      "lifecycle_state: 'available' | 'deleting' | 'deleted';",
    )
    .replace('export interface HealthResponse {', `${NETWORK_CLIENT_TYPES}export interface HealthResponse {`)
    .replace('export interface HealthResponse {', `${RESOURCE_CLIENT_TYPES}export interface HealthResponse {`)
    .replace('export interface HealthResponse {', `export type CronRunStatus = 'queued' | 'running' | 'success' | 'partial' | 'failed' | 'unknown' | 'cancelled';
export interface CronRunAccepted { runId: string; jobId: number; status: CronRunStatus; message: string; }
export interface CronRun {
  runId: string; jobId: number; triggeredBy: number | null; status: CronRunStatus;
  queuedAt: string; startedAt: string | null; runnerFinishedAt: string | null; completedAt: string | null;
  completion: Record<string, unknown> | null; outputSchema: Record<string, unknown> | null;
  logId: number | null; errorCode: string | null;
}
export interface CronJobIdentity {
  owner_user_id: number | null;
  principal_type: 'user' | 'system-maintenance';
  identity_status: 'bound' | 'owner-required';
  identity_audit: Record<string, unknown> | null;
  target_database?: string;
  resource_scope: { version: 1; targetInstanceId: number | null; instanceIds: number[]; serverIds: number[]; networkDeviceIds: number[] } | null;
  [key: string]: unknown;
}
export interface CronJobUpdateRequest {
  name?: string; owner_user_id?: number; task_description?: string; cron_expr?: string; enabled?: boolean;
  task_type?: 'agent' | 'script'; target_instance_id?: number | null; target_database?: string | null; script_id?: number;
  control_sql_capability?: 'read-only' | 'baseline-cleanup-v1' | 'silence-cleanup-v1';
  timezone?: string; description?: string; timeout_seconds?: number; retry_count?: number;
}

export interface HealthResponse {`)
    .replace('export interface HealthResponse {', `export interface LLMConnectionTestRequest { providerName: string; apiKey?: string; baseURL?: string; model?: string; apiFormat?: string; deploymentType?: string; }\nexport interface LLMModelDiscoveryRequest extends Omit<LLMConnectionTestRequest, 'model' | 'baseURL'> { baseURL: string; providerType?: 'deepseek' | 'stepfun' | 'mimo'; }\n\nexport interface HealthResponse {`)
    .replace('export interface HealthResponse {', 'export interface InfrastructureReadiness { ready: boolean; }\n\nexport interface HealthResponse {')
    .replace('export interface EvidenceSection {', `${SERVER_CLIENT_TYPES}export interface EvidenceSection {`)
    // Extend only the legacy diagnostic gap reference. Network relation types
    // are already emitted by NETWORK_CLIENT_TYPES and must not be rewritten.
    .replace(
      "resource?: { type: 'instance' | 'server'; id: number }",
      "resource?: { type: 'instance' | 'server' | 'network_device'; id: number }",
    );
}

export async function generatePublicApi(): Promise<void> {
  await Promise.all([mkdir(dirname(openApiPath), { recursive: true }), mkdir(dirname(clientPath), { recursive: true })]);
  await Promise.all([
    writeFile(openApiPath, `${JSON.stringify(buildOpenApiDocument(), null, 2)}\n`),
    writeFile(clientPath, buildClientTypes()),
  ]);
}

export async function checkPublicApi(): Promise<boolean> {
  const expectedOpenApi = `${JSON.stringify(buildOpenApiDocument(), null, 2)}\n`;
  const expectedClient = buildClientTypes();
  const [actualOpenApi, actualClient] = await Promise.all([readFile(openApiPath, 'utf8'), readFile(clientPath, 'utf8')]);
  return actualOpenApi === expectedOpenApi && actualClient === expectedClient;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  if (check) {
    const current = await checkPublicApi().catch(() => false);
    if (!current) {
      console.error('Generated API contracts are stale. Run pnpm contracts:generate.');
      process.exitCode = 1;
    }
  } else {
    await generatePublicApi();
  }
}
