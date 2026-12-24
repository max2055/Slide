import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Kind, Type, type TSchema } from '@sinclair/typebox';
import { InvestigationWorkflowSchemas } from '../investigations/workflow-contracts.js';
import { operationsJsonSchemas, operationsPublicPaths } from '../operations/public-api.js';
import { InvestigationFeedbackSchemas } from '../investigations/feedback-contracts.js';
import { PublicApiSchemas } from './public-api.js';
import { InvestigationHttpSchemas } from '../investigations/http-contracts.js';
import { InvestigationSchemas } from '../investigations/contracts.js';
import { InvestigationObservationSchemas } from '../investigations/observation-contracts.js';
import { InvestigationProfileSchemas } from '../investigations/profile-contracts.js';
import { InvestigationGovernanceSchemas } from '../investigations/governance-contracts.js';
import { SystemHttpSchemas } from '../investigations/system-http-contracts.js';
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
  ResourceMonitoringOverview,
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
  DatabaseLogAvailability, ...HertzBeatEventSchemas,
};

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

const refSchema = (schema: TSchema) => ({ $ref: `#/components/schemas/${schema.$id}` });
const schemaContent = (schema: TSchema) => ({ 'application/json': { schema: refSchema(schema) } });
const okJson = (description: string, schema: TSchema) => ({ description, content: schemaContent(schema) });
const errJson = (description: string) => okJson(description, PublicApiSchemas.ErrorResponse);
const errResponses = (entries: Record<string, string>) =>
  Object.fromEntries(Object.entries(entries).map(([code, description]) => [code, errJson(description)]));
const investigationId = () => ({ name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^[a-f0-9-]{36}$' } });
const pathId = (name: 'id' | 'serverId' | 'backupId' | 'monitorId') => ({ name, in: 'path', required: true, schema: { type: 'integer', minimum: 1 } });
const idempotencyHeader = (required = true, maxLength = 255) => ({
  name: 'Idempotency-Key', in: 'header', required, schema: { type: 'string', ...(required ? { minLength: 1 } : {}), maxLength },
});
const bearer = [{ bearerAuth: [] }];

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
  const kindParam = (values: string[]) => ({ name: 'kind', in: 'path', required: true, schema: { type: 'string', enum: values } });
  const resourceTypeParam = { name: 'type', in: 'path', required: true, schema: { type: 'string', enum: ['instance', 'server', 'network_device'] } };
  const metricParams = [kindParam(['instance', 'server', 'network-device']), pathId('id')];
  const eventParams = [kindParam(['alert', 'group']), pathId('id')];

  return stable({
    openapi: '3.1.0',
    info: { title: 'Slide Public API', version: '0.10' },
    paths: {
      ...operationsPublicPaths,
      '/api/logs/availability': { get: {
        operationId: 'getDatabaseLogAvailability', security: bearer,
        parameters: [{ name: 'instanceId', in: 'query', required: true, schema: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }],
        responses: {
          '200': okJson('Availability of the authorized source and historical database logs', DatabaseLogAvailability),
          '400': { description: 'Invalid resource identifier' }, '401': { description: 'Authentication required' },
          '403': { description: 'Logs and instance access required' }, '503': { description: 'Availability could not be verified' },
        },
      } },
      '/api/resources/{kind}/hertzbeat/monitoring-summary': { post: {
        operationId: 'getHertzBeatMonitoringSummary', security: bearer,
        parameters: [kindParam(['instance', 'server', 'network-device'])],
        requestBody: { required: true, content: schemaContent(HertzBeatMonitoringSummaryQuery) },
        responses: { '200': okJson('Authorized batch monitoring status and verified sample times', HertzBeatMonitoringSummary), ...hertzBeatAccessErrors },
      } },
      '/api/resources/{kind}/{id}/hertzbeat/metrics': { get: {
        operationId: 'getHertzBeatMetricProfile', security: bearer, parameters: metricParams,
        responses: { '200': okJson('Bound resource metric catalog and native display groups', HertzBeatMetricProfile), ...hertzBeatMetricReadErrors },
      } },
      '/api/resources/{kind}/{id}/hertzbeat/metrics/query': { post: {
        operationId: 'queryHertzBeatMetric', security: bearer, parameters: metricParams,
        requestBody: { required: true, content: schemaContent(HertzBeatMetricQuery) },
        responses: { '200': okJson('Projected current values or rows, or timestamped history and warehouse aggregates', HertzBeatMetricResult), ...hertzBeatMetricReadErrors },
      } },
      '/api/monitoring/hertzbeat/capabilities': { get: {
        operationId: 'getHertzBeatCapabilities', security: bearer,
        responses: { '200': okJson('Current Slide monitoring workflow ownership', HertzBeatCapabilities), ...hertzBeatAccessErrors },
      } },
      '/api/monitoring/hertzbeat/events': { get: {
        operationId: 'listHertzBeatEvents', security: bearer,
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
        responses: { '200': okJson('Authorized alerts, groups, or administrator mapping queue', HertzBeatEventSchemas.HertzBeatEventList), ...hertzBeatAccessErrors },
      } },
      '/api/monitoring/hertzbeat/events/{kind}/{id}': { get: {
        operationId: 'getHertzBeatEvent', security: bearer, parameters: eventParams,
        responses: { '200': okJson('Alert occurrence or group clipped to current resource grants', HertzBeatEventSchemas.HertzBeatEventItem), ...hertzBeatAccessErrors },
      } },
      '/api/monitoring/hertzbeat/events/{kind}/{id}/investigation': { post: {
        operationId: 'openHertzBeatInvestigation', security: bearer, parameters: eventParams,
        responses: {
          '202': okJson('Accepted or already linked authorized investigation', HertzBeatEventSchemas.HertzBeatInvestigationLaunch),
          '409': { description: 'The event evidence changed during admission' }, ...hertzBeatAccessErrors,
        },
      } },
      '/api/monitoring/hertzbeat/events/sync-trigger': { post: {
        operationId: 'triggerHertzBeatEventSync', security: [{ hertzBeatSyncWebhookBearerAuth: [] }],
        description: 'Wake-up-only internal webhook trigger for HertzBeat alert synchronization. Disabled by default (fail-closed 404 unless SLIDE_HERTZBEAT_SYNC_WEBHOOK_TOKEN_FILE or SLIDE_HERTZBEAT_SYNC_WEBHOOK_TOKEN is configured with a 64-char lowercase hex 32-byte static token; _FILE takes strict precedence without fallback). Never parses or persists webhook payload fields into alert tables: enforces a 4096-byte body limit, discards request body bytes, and wakes the existing HertzBeatReader pull sync with single-flight coalescing, 3s cooldown debounce, and dedicated rate limiting while preserving the 30s periodic pull fallback. Responses carry Cache-Control: private, no-store.',
        responses: {
          '202': {
            description: 'Wake-up accepted (either triggered immediately or coalesced into a single follow-up rerun)',
            content: { 'application/json': { schema: { type: 'object', additionalProperties: false, required: ['status'], properties: { status: { type: 'string', enum: ['triggered', 'coalesced'] } } } } },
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
        operationId: 'listHertzBeatIntegrationIncidents', security: bearer,
        description: 'Read-only deduplicated HertzBeat integration anomaly incidents (upstream unavailability, auth failure, sync lag/incomplete coverage, warehouse unavailability) and their automatic recovery lifecycle. Requires live config:view, alert:view, or admin:*; denies service and resource-bounded actors. Responses carry Cache-Control: private, no-store and contain only allowlisted sanitized reason codes and summaries.',
        parameters: [
          { name: 'status', in: 'query', schema: { type: 'string', enum: hertzBeatIntegrationIncidentStatusFilters, default: 'active' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 } },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 100000, default: 0 } },
        ],
        responses: {
          '200': okJson('Deduplicated HertzBeat integration incidents with active/resolved counts and pagination', HertzBeatEventSchemas.HertzBeatIntegrationIncidentList),
          '400': { description: 'Invalid query parameters' },
          '401': { description: 'Authentication required or session revoked' },
          '403': { description: 'Current human config:view, alert:view, or admin:* permission required' },
          '503': { description: 'Integration incident store unavailable' },
        },
      } },
      '/api/monitoring/hertzbeat/tier2/summary': { get: {
        operationId: 'getHertzBeatTier2Summary', security: bearer,
        description: 'Read-only category and app summary for non-Tier-1 HertzBeat monitors. Requires metric:view, config:view, or admin:*; denies service and resource-bounded actors.',
        responses: { '200': okJson('Sanitized Tier 2 monitor counts by category and app', HertzBeatTier2SummarySchema), ...hertzBeatAccessErrors },
      } },
      '/api/monitoring/hertzbeat/tier2/monitors': { get: {
        operationId: 'listHertzBeatTier2Monitors', security: bearer,
        description: 'Read-only paginated list of non-Tier-1 HertzBeat monitors with full parameter/credential stripping and post-redaction keyword filtering.',
        parameters: [
          { name: 'category', in: 'query', schema: { type: 'string', pattern: '^[a-z0-9][a-z0-9_.-]{0,63}$' } },
          { name: 'app', in: 'query', schema: { type: 'string', pattern: '^[a-z0-9][a-z0-9_.-]{0,63}$' } },
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['up', 'down', 'paused'] } },
          { name: 'keyword', in: 'query', schema: { type: 'string', maxLength: 64 } },
          { name: 'page', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 1000, default: 0 } },
          { name: 'pageSize', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 } },
        ],
        responses: { '200': okJson('Sanitized Tier 2 monitor list page', HertzBeatTier2MonitorListSchema), ...hertzBeatAccessErrors },
      } },
      '/api/monitoring/hertzbeat/tier2/monitors/{monitorId}/metrics': { get: {
        operationId: 'getHertzBeatTier2MonitorMetrics', security: bearer, parameters: [pathId('monitorId')],
        description: 'Read-only sanitized Tier 2 monitor metadata and visible metric group catalog.',
        responses: { '200': okJson('Sanitized Tier 2 monitor metadata and visible display groups', HertzBeatTier2MonitorMetricsSchema), ...hertzBeatMetricReadErrors },
      } },
      '/api/monitoring/hertzbeat/tier2/monitors/{monitorId}/metrics/query': { post: {
        operationId: 'queryHertzBeatTier2Metric', security: bearer, parameters: [pathId('monitorId')],
        description: 'Read-only latest-group metric query for a visible Tier 2 metric group.',
        requestBody: { required: true, content: schemaContent(HertzBeatTier2MetricQuerySchema) },
        responses: { '200': okJson('Projected latest-group metric rows (max 500 rows, sanitized text cells)', HertzBeatTier2MetricResultSchema), ...hertzBeatMetricReadErrors },
      } },
      ...Object.fromEntries(['scope', 'retest'].map(kind => [`/api/investigations/{id}/${kind}`, { post: {
        operationId: kind === 'scope' ? 'confirmInvestigationScope' : 'retestInvestigationWithoutAction', security: bearer,
        parameters: [investigationId(), idempotencyHeader()],
        description: 'Explicit human confirmation, current operator/all-scope authorization, immutable version and idempotent receipt. No model/action/collector/event-state writes.',
        requestBody: { required: true, content: schemaContent(kind === 'scope' ? InvestigationWorkflowSchemas.InvestigationScopeCommand : InvestigationWorkflowSchemas.InvestigationRetestCommand) },
        responses: { '200': { description: 'Immutable authorized receipt' }, '400': { description: 'Invalid input' }, '404': { description: 'Scope not visible' }, '409': { description: 'Version/active execution or changed source' }, '503': { description: 'Acceptance unknown; reconcile original key' } },
      } }])),
      '/api/investigations/{id}/workflow': { get: {
        operationId: 'readInvestigationWorkflow', security: bearer, parameters: [investigationId(), { name: 'before', in: 'query', schema: { type: 'integer', minimum: 1 } }],
        responses: { '200': { description: 'Authorized current relation suggestions and original scope/retest receipts; 20 per page' }, '404': { description: 'Scope withdrawn' } },
      } },
      ...Object.fromEntries(['policies', 'budget', 'usage'].map(kind => {
        const name = kind === 'policies' ? 'InvestigationPoliciesResponse' : kind === 'budget' ? 'InvestigationBudgetResponse' : 'InvestigationUsageResponse';
        return [`/api/investigation-${kind}`, { get: {
          operationId: `getInvestigation${kind[0].toUpperCase()}${kind.slice(1)}`, security: bearer,
          description: `Readonly governance facts. Requires live ai:view${kind === 'policies' ? '' : ' AND config:manage (global configuration management, not resource-scoped access)'}. Same-connection live identity reload before count/page; bounded delegated and service identities denied. All responses private, no-store. ${kind === 'policies' ? 'Separates persisted total switch, investigation lane switch, dedicated service identity, per-type resource coverage, durable entry wiring, historical alert receipts, durable execution outcomes and admission budget readiness. Configuration completeness never implies live authority, wiring or a successful model run; alert tags are observations only and durable owners/requests/jobs carry execution results. No principal or resource identifiers. investigation_engine persists only.' : kind === 'budget' ? 'Effective admission policy from the durable effective-budget setting (falling back to investigationBudgetConfiguration) plus persisted domain-policy matching/conflict for the domain revision new admissions target; reading does not initialize domains. Profile ceilings are at /api/investigation-profiles; automatic trigger status requires both enabled switches plus durable automatic ownership for the currently configured resources, never configuration or alert tags alone.' : 'All-history persisted ledger AGGREGATES ONLY, grouped by state/mode (with optional requestId reconciliation); default aggregates contain no individual ledger or resource identifiers. Offset pagination of groups after authorization, total counts reservations and groupCount counts groups; concurrent writes can shift pages. Counts cover every state. Token-only accounting without monetary conversion; input includes cached input, and unknown or pending usage retains token allowance rather than zero.'}`,
          ...(kind === 'usage' ? { parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 } }, { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 200000, default: 0 } }] } : {}),
          responses: { '200': okJson('Actual configuration or durable facts; no read-side writes', InvestigationGovernanceSchemas[name]),
            '400': { description: 'Invalid or unsupported query' }, '401': { description: 'Invalid or revoked identity' },
            '403': { description: 'Missing live governance authorization' }, '503': { description: 'Facts unavailable; no fabricated zero usage' } },
        } }];
      })),
      '/api/investigation-profiles': { get: {
        operationId: 'listInvestigationProfiles', security: bearer,
        description: 'Repository-versioned System/Ops presets for AI settings. Requires live ai:view; private, no-store on success and rejection. Prompt version/hash only, no credentials or principal data. Allowlist is an authority ceiling, not tool availability or execution permission. No query parameters or editing. Output schema is InvestigationResult at the profile outputSchemaVersion.',
        responses: {
          '200': okJson('Current preset facts; tool availability not evaluated', InvestigationProfileSchemas.InvestigationProfilesResponse),
          '400': { description: 'Unsupported query parameters' }, '401': { description: 'Missing, invalid, disabled or revoked identity' }, '403': { description: 'Live AI settings read permission absent' },
        },
      } },
      ...Object.fromEntries(['drafts', 'entry-facts'].map(op => [`/api/investigations/${op}`, { post: {
        operationId: op === 'drafts' ? 'createInvestigationDraft' : 'previewInvestigationEntryFacts', security: bearer,
        description: op === 'drafts' ? 'Explicit idempotent Investigation draft only. Existing Session/store; no admission, Run, workflow or model. Exact immutable entry context; live resource and event authorization on every retry. Private/no-store.' : 'Read authorized facts at the exact resource/window/metric semantic version/dimensions. No persistence, queue or model; live authorization before and after reads. Private/no-store.',
        parameters: op === 'drafts' ? [idempotencyHeader()] : [],
        requestBody: { required: true, content: schemaContent(PublicApiSchemas.InvestigationEntryContext) },
        responses: { '200': okJson(op === 'drafts' ? 'Draft saved or original recovered' : 'Authorized facts, possibly empty or paginated', op === 'drafts' ? PublicApiSchemas.InvestigationDraftResponse : PublicApiSchemas.InvestigationEntryFacts),
          '400': { description: 'Invalid context/window/metric/dimensions or source mismatch' }, '401': { description: 'JWT required' }, '403': { description: 'Metric/event grant denied' }, '404': { description: 'Resource/event not visible' }, '409': { description: 'Idempotency payload mismatch' }, '503': { description: 'Unavailable; recover original key before resubmitting' } },
      } }])),
      '/api/investigations/{id}/context-facts': { get: {
        operationId: 'getInvestigationContextFacts', security: bearer, parameters: [investigationId()],
        description: 'Reads the immutable creation entry context and current authorized formal facts; revalidates complete Investigation and source-event scope after storage waits. No model or writes. Private/no-store.',
        responses: { '200': okJson('Exact context and facts', PublicApiSchemas.InvestigationEntryFacts), '400': { description: 'No entry context or invalid query' }, '401': { description: 'JWT required' }, '403': { description: 'Read denied' }, '404': { description: 'Investigation/resource/event no longer visible' }, '503': { description: 'Read unavailable' } },
      } },
      '/api/investigations': {
        post: { operationId: 'createInvestigation', security: bearer,
          description: 'Atomic creation plus first admission/message/job/outbox. Server-owned actor and Profile version; all scopes revalidated even on retry. Same actor/key/command recovers the original investigation and Session. No executor registered by this API.',
          parameters: [idempotencyHeader()],
          requestBody: { required: true, content: schemaContent(PublicApiSchemas.InvestigationCreateRequest) },
          responses: { '202': okJson('Durably accepted', PublicApiSchemas.InvestigationAccepted),
            '400': { description: 'Invalid input or client authority field' }, '401': { description: 'Invalid JWT or service interactive token' },
            '404': { description: 'Not visible under all current scopes' }, '409': { description: 'Active Session or idempotency payload mismatch' },
            '422': { description: 'Profile subject unsupported' }, '503': { description: 'Rolled back; not accepted' } },
        },
        get: { operationId: 'listInvestigations', security: bearer,
          description: 'Items, nextCursor and authorizedCounts.total. Live authorization before count/limit. Cursor encodes an offset and filter hash; concurrent changes can shift pages. All responses private/no-store.',
          parameters: ['state', 'profile', 'resource', 'query', 'cursor', 'limit'].map(name => ({ name, in: 'query', schema: { type: 'string' }, description: name === 'resource' ? 'instance:id, server:id or network_device:id' : name === 'limit' ? '1 to 50; default 20' : undefined })),
          responses: { '200': { description: 'Authorized page' }, '400': { description: 'Invalid filters/cursor' }, '401': { description: 'JWT required' }, '503': { description: 'Store unavailable' } },
        },
      },
      '/api/investigations/{id}': {
        get: { operationId: 'getInvestigation', security: bearer, parameters: [investigationId()],
          description: 'Live all-scope metadata/context, persisted Run-derived state (queued/unknown distinct), latest V2 result and durable observation watermark. Automatic investigations can return optional sourceEventIds for currently authorized linked events. Admission is not a completed Run.',
          responses: { '200': { description: 'Authorized metadata' }, '404': { description: 'Absent or inaccessible' }, '401': { description: 'JWT required' }, '503': { description: 'Store unavailable' } } },
        patch: { operationId: 'patchInvestigation', security: bearer, parameters: [investigationId()],
          description: 'Operator, live all-scope authority and expectedVersion required. Active request prevents goal/lifecycle change. Immutable scopes/Profile/context; human recovery/verification fields belong to the feedback module.',
          requestBody: { required: true, content: schemaContent(PublicApiSchemas.InvestigationPatchRequest) },
          responses: { '200': { description: 'Persisted updated metadata/version' }, '400': { description: 'Invalid patch' }, '403': { description: 'Visible viewer cannot operate' }, '404': { description: 'Absent or inaccessible' }, '409': { description: 'Version/active request conflict' }, '503': { description: 'Rolled back' } } },
      },
      '/api/investigations/{id}/runs': { post: { operationId: 'admitInvestigationRequest', security: bearer, parameters: [investigationId(), idempotencyHeader()],
        requestBody: { required: true, content: schemaContent(PublicApiSchemas.InvestigationRequest) },
        responses: { '202': okJson('Durable request; no fabricated Run', PublicApiSchemas.InvestigationAccepted), '403': { description: 'Viewer cannot append' }, '404': { description: 'Absent or inaccessible' }, '409': { description: 'Version, payload or active request conflict' }, '503': { description: 'Rolled back; no message/job/outbox orphan' } } } },
      '/api/investigations/{id}/messages': { get: { operationId: 'getInvestigationMessages', security: bearer, parameters: [investigationId(), { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200 } }],
        responses: { '200': { description: 'Authorized chronological messages from the existing Session' }, '404': { description: 'Absent or any required scope missing' } } } },
      '/api/investigations/{id}/events': { get: { operationId: 'replayInvestigationEvents', security: bearer, parameters: [investigationId(), { name: 'after', in: 'query', schema: { type: 'integer', minimum: 0 } }, { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200 } }],
        description: 'Durable per-investigation sequence, no-store and current all-scope authorization. Expired/future cursor returns replay_required; reconnect with investigation.watch receives a snapshot watermark plus its live suffix. Disconnect never cancels Run.',
        responses: { '200': okJson('Authorized replay or replay_required', InvestigationObservationSchemas.InvestigationReplay), '400': { description: 'Invalid cursor/limit' }, '404': { description: 'Absent or inaccessible' } } } },
      '/api/investigations/{id}/facts': { get: { operationId: 'getInvestigationCanonicalFacts', security: bearer, parameters: [investigationId(), { name: 'before', in: 'query', schema: { type: 'string', pattern: '^\\d+:\\d+:\\d+$' } }, { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200 } }],
        description: 'Authorized canonical Parts page in original turn/ordinal order, including tool facts. documents/nextBefore reuse the existing CanonicalStore cursor. Display data excludes reasoning and exact legacy rollback payloads; text/tool previews are bounded. Watch snapshots may be truncated and refer to this paginated history for older details; evidence raw data uses its own authorized endpoint.',
        responses: { '200': { description: 'Authorized canonical Parts page' }, '400': { description: 'Invalid cursor/limit' }, '404': { description: 'Absent or inaccessible' } } } },
      '/api/investigations/{id}/evidence/{eid}': { get: { operationId: 'getInvestigationEvidence', security: bearer, parameters: [investigationId(), { name: 'eid', in: 'path', required: true, schema: { type: 'string' } }, { name: 'raw', in: 'query', schema: { const: 'true' } }],
        description: 'Investigation/original request/Run bound redacted evidence. Missing observation windows are null. Default response retains metadata/hash/tombstone; raw=true reauthorizes all resource scopes and returns redacted raw data only before seven-day retention. Expired raw returns 410 after authorization; invisible evidence always 404.',
        responses: { '200': okJson('Evidence or tombstone', InvestigationObservationSchemas.InvestigationEvidence), '404': { description: 'Absent or inaccessible' }, '410': { description: 'Authorized raw snapshot expired' } } } },
      '/api/investigations/{id}/feedback': {
        get: { operationId: 'listInvestigationFeedback', security: bearer, parameters: [investigationId(), { name: 'before', in: 'query', schema: { type: 'integer', minimum: 1 } }, { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50 } }],
          responses: { '200': okJson('Version-bound human feedback with expired reference tombstones', InvestigationFeedbackSchemas.InvestigationFeedbackPage), '400': { description: 'Invalid query' }, '401': { description: 'JWT required' }, '404': { description: 'Absent or live authority withdrawn' }, '503': { description: 'Store unavailable' } } },
        post: { operationId: 'recordInvestigationFeedback', security: bearer, parameters: [investigationId(), idempotencyHeader()],
          description: 'Human operator only, live all-resource authorization and expected investigation/result versions. Root cause and business recovery are independent; resolved requires current bounded recovery evidence. Negative feedback never publishes trusted knowledge.',
          requestBody: { required: true, content: schemaContent(InvestigationFeedbackSchemas.InvestigationFeedbackRequest) },
          responses: { '200': okJson('Atomic audit/state/stream record, or authorized idempotent replay', InvestigationFeedbackSchemas.InvestigationFeedbackRecord),
            '400': { description: 'Invalid command or missing evidence' }, '401': { description: 'JWT required' }, '403': { description: 'Operator required' }, '404': { description: 'Absent or inaccessible' },
            '409': { description: 'Stale result/version, active request or idempotency conflict' }, '410': { description: 'Evidence expired' }, '503': { description: 'Transaction rolled back' } } },
      },
      '/api/investigations/{id}/results': { get: { operationId: 'listInvestigationResults', security: bearer, parameters: [investigationId(), { name: 'before', in: 'query', schema: { type: 'integer', minimum: 1 } }, { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50 } }],
        description: 'Immutable V2 result versions. Every supporting/contradicting reference is bound to the original investigation/request/Run and reauthorized. Expired references retain tombstones and never become new proof. Machine results cannot assert human/experimental verification or resolved. Execution summaries do not expose unbounded reasoning or confidence as accuracy.',
        responses: { '200': okJson('Authorized version page', InvestigationObservationSchemas.InvestigationResultPage), '404': { description: 'Absent or evidence/derived conclusion inaccessible' } } } },
      '/api/investigations/{id}/requests/{requestId}/cancel': { post: { operationId: 'cancelInvestigationRequest', security: bearer, parameters: [investigationId(), { name: 'requestId', in: 'path', required: true, schema: { type: 'string' } }],
        description: 'Real-time operator/all-scope authorization. Atomically records cancellation intent. Unclaimed queued/retry job becomes cancelled and releases active admission. Running owner retains active admission; T04 consumes intent and owns Run termination.',
        responses: { '202': { description: 'Intent persisted, repeat safe' }, '403': { description: 'Viewer cannot cancel' }, '404': { description: 'Request or investigation inaccessible' }, '503': { description: 'Rolled back' } } } },
      '/api/platform/observations': { get: {
        operationId: 'getPlatformObservations', security: bearer,
        description: 'Requires config:view, config:* or *. Queue gauges are a current MySQL snapshot (not restricted by the log time window), capped at 100 job types. Logs are process-local, retained for one hour with at most 10000 events and 100 groups: queue lifecycle groups include jobType, count, durationMs (sum), durationSamples and maxDurationMs. job.wait is overdue time from max(created_at, available_at) at claim, including reclaimed jobs; job.executed is handler elapsed time and terminal events include settlement time. Retry scheduling delays are excluded. Missing logs, omitted groups and unavailable queue stores are explicit gaps, never zero backlog or a throughput SLA. Ready follows claim eligibility including ANALYSIS_DISPATCH_ENABLED; queued/retry include scheduled and disabled jobs. No payloads, handler error text or credentials.',
        parameters: [{ name: 'from', in: 'query', schema: { type: 'string', format: 'date-time' } }, { name: 'to', in: 'query', schema: { type: 'string', format: 'date-time' } }, { name: 'component', in: 'query', schema: { type: 'string', maxLength: 128 } }],
        responses: { '200': okJson('Observation evidence; inspect quality and gaps', PublicApiSchemas.PlatformObservations), '400': { description: 'Invalid log time window or component filter' }, '401': { description: 'Authentication required' }, '403': { description: 'Observation permission denied' } },
      } },
      '/api/platform/system-events/{id}/investigation': { post: { operationId: 'createSystemInvestigationDraft', security: bearer,
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: false, properties: {} } } } },
        description: 'Explicit original-event draft; live System authority and original Investigation ACL. One unique event link; no Run, model or automatic policy mutation.',
        responses: { '200': okJson('Existing authorized or new read-only draft', SystemHttpSchemas.SystemDraft), '404': { description: 'Original event or linked investigation inaccessible' }, '409': { description: 'Concurrent association changed' }, '503': { description: 'Unavailable; retry original event' } } } },
      '/api/platform/system-events/{id}/verifications': { post: { operationId: 'verifySystemEvent', security: bearer,
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: schemaContent(SystemHttpSchemas.SystemVerificationRequest) },
        description: 'Explicit no-action recheck: current operator/revision, exact event association; server post-failure same-callsite/deployment evidence only. Immutable receipt and original Investigation problem status/stream audit commit together. Missing/disabled/failed evidence stays unknown. No model or HTTP replay.',
        responses: { '200': okJson('Audited recheck or idempotent original', SystemHttpSchemas.SystemVerification), '400': { description: 'Invalid request/key' }, '403': { description: 'Operator required' }, '404': { description: 'Not visible or wrong event/scope' }, '409': { description: 'Version conflict or active request' }, '503': { description: 'Unavailable; retry original key' } } } },
      '/api/investigations/{id}/platform-events': { get: { operationId: 'getSystemInvestigationFacts', security: bearer, parameters: [investigationId()],
        description: 'Authorized original platform events, immutable failure deployments and recent verification receipts; no model or writes.',
        responses: { '200': okJson('Original event evidence and audit', SystemHttpSchemas.SystemInvestigationFacts), '404': { description: 'System investigation not visible' }, '503': { description: 'Evidence unavailable' } } } },
      '/api/platform/status': { get: { operationId: 'getPlatformStatus', security: bearer, responses: { '200': okJson('Latest approved probes, local runtime, task queue and alert sync status', PublicApiSchemas.PlatformStatus), '401': { description: 'Authentication required' }, '403': { description: 'Platform view required' } } } },
      '/api/platform/self-check': { get: { operationId: 'runPlatformSelfCheck', security: bearer, responses: { '200': okJson('On-demand internal consistency results', PublicApiSchemas.PlatformSelfCheck), '401': { description: 'Authentication required' }, '403': { description: 'Platform view required' } } } },
      '/api/platform/system-events': { get: { operationId: 'listSystemEvents', security: bearer,
        description: 'Live chat:view and config:view required. At most 100 durable System events, including suppressed engine failures. Investigation links require the original ACL; no implicit service sharing.',
        responses: { '200': okJson('Durable System event summaries', SystemHttpSchemas.SystemEventsPage), '401': { description: 'Authentication required' }, '404': { description: 'No authorized System scope' }, '503': { description: 'Store unavailable' } } } },
      '/api/platform/system-events/{id}': { get: { operationId: 'getSystemEvent', security: bearer, parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        description: 'Live System scope required. Returns immutable body-free original fact and hash; never request/job/model payloads.',
        responses: { '200': okJson('Original System event fact', SystemHttpSchemas.SystemEventDetail), '401': { description: 'Authentication required' }, '404': { description: 'Absent or unauthorized' }, '503': { description: 'Store unavailable' } } } },
      '/api/database/instances/{id}': { delete: {
        operationId: 'removeDatabaseInstance', security: bearer, parameters: [pathId('id')],
        description: 'Requires instance:delete and instance admin access. Commits deletion intent before stopping tasks and closing connections. Retains an ID tombstone and historical data; never nulls task targets. Repeat DELETE retries incomplete cleanup. History endpoints retain their response shape and expose X-Instance-Lifecycle-State.',
        responses: {
          '200': okJson('All cleanup settled; tombstone committed', PublicApiSchemas.InstanceRemovalResponse),
          '400': { description: 'Invalid instance ID' }, '401': { description: 'Authentication required' },
          '403': { description: 'Permission or instance admin access denied' }, '404': { description: 'Instance absent' },
          '409': okJson('Pre-check blocked (lifecycle_state unchanged) or access revoked with incomplete cleanup. Retry DELETE after resolving; never reconnect automatically.', PublicApiSchemas.InstanceRemovalResponse),
          '503': errJson('Cleanup runtime, durable intent store, or instance removal unavailable'),
        },
      } },
      '/api/health/ready': { get: { operationId: 'getInfrastructureReadiness', security: [],
        description: 'D1 infrastructure probe. Ready only after this instance owns the worker lease, completes initialization, and can access the control database and dispatch schema. A standby never auto-promotes. Detailed /api/health/readiness still requires JWT and config:view.',
        responses: {
          '200': okJson('Declared worker role ready', PublicApiSchemas.InfrastructureReadiness),
          '503': okJson('Starting, standby, dependency unavailable or lease lost', PublicApiSchemas.InfrastructureReadiness),
        },
      } },
      '/api/cron/scripts/test': { post: {
        operationId: 'testCronDraftScript', deprecated: true, security: bearer,
        description: 'Retired outside AI investigations. Validates input, cron:manage permission, and target instance read access, then returns 409 DATABASE_INVESTIGATION_ONLY without executing SQL or creating a library script.',
        requestBody: { required: true, content: schemaContent(PublicApiSchemas.CronDraftTestRequest) },
        responses: {
          '400': { description: 'Invalid draft or target' }, '401': { description: 'Unauthenticated' }, '403': { description: 'Permission or target access denied' },
          '409': { description: 'Retired direct target-instance SQL execution (DATABASE_INVESTIGATION_ONLY)', content: { 'application/json': { schema: { type: 'object', additionalProperties: false, properties: { error: { type: 'string', const: 'DATABASE_INVESTIGATION_ONLY' } }, required: ['error'] } } } },
          '429': { description: 'Rate limit exceeded' },
        },
      } },
      '/api/cron/jobs/{id}': {
        get: { operationId: 'getCronJob', security: bearer, parameters: [pathId('id')], responses: {
          '200': okJson('Job configuration including persisted identity and resource ceiling. Retired monitoring and target-instance SQL script jobs report retired=true, retired_reason, enabled=false and next_run_at=null.', PublicApiSchemas.CronJobIdentity),
          '404': { description: 'Job absent or inaccessible' },
        } },
        put: { operationId: 'updateCronJob', security: bearer, parameters: [pathId('id')],
          description: 'Requires cron:manage and current target access. owner_user_id is admin-only; principal_type, handler_key, resource_scope and identity fields are server-owned. Maintenance handlers cannot be replaced by arbitrary descriptions or Agent tasks. Retired monitoring jobs (SLIDE_MONITORING_CUTOVER) and target-instance SQL script jobs (DATABASE_INVESTIGATION_ONLY) cannot be enabled or edited, except single-field disable ({ enabled: false }).',
          requestBody: { required: true, content: schemaContent(PublicApiSchemas.CronJobUpdateRequest) },
          responses: { '200': { description: 'Updated' }, '400': { description: 'Invalid name, binding or server-owned authority supplied' }, '403': { description: 'Current target or owner rebinding permission denied' }, '404': { description: 'Job absent or inaccessible' }, '409': { description: 'Job name conflict, retired monitoring job (SLIDE_MONITORING_CUTOVER), or retired target-instance SQL script (DATABASE_INVESTIGATION_ONLY)' } },
        },
        delete: { operationId: 'deleteCronJob', security: bearer, parameters: [pathId('id')],
          description: 'Requires cron:manage and current target read-write access. Retired monitoring jobs (SLIDE_MONITORING_CUTOVER) and target-instance SQL script jobs (DATABASE_INVESTIGATION_ONLY) cannot be deleted so historical execution records stay auditable.',
          responses: { '200': { description: 'Deleted' }, '403': { description: 'Permission denied' }, '404': { description: 'Job absent or inaccessible' }, '409': { description: 'Retired monitoring job (SLIDE_MONITORING_CUTOVER) or retired target-instance SQL script (DATABASE_INVESTIGATION_ONLY)' } },
        },
      },
      '/api/cron/jobs/{id}/run': { post: {
        operationId: 'runCronJob', security: bearer, parameters: [pathId('id'), idempotencyHeader(false, 200)],
        description: 'Accepts a durable asynchronous run for active platform SQL scripts, maintenance handlers, or Agent jobs. Retired monitoring jobs return 409 SLIDE_MONITORING_CUTOVER and target-instance SQL script jobs return 409 DATABASE_INVESTIGATION_ONLY without enqueueing a run.',
        responses: { '202': okJson('Run accepted; poll its runId for business outcome', PublicApiSchemas.CronRunAccepted), '409': { description: 'Idempotency key conflict, retired monitoring job (SLIDE_MONITORING_CUTOVER), or retired target-instance SQL script (DATABASE_INVESTIGATION_ONLY)' }, '400': { description: 'Task unbound, target changed/deleted, or invalid capability' }, '403': { description: 'Current owner or trigger authorization denied' }, '404': { description: 'Job absent or inaccessible' }, '500': { description: 'Execution or database failure' }, '503': { description: 'Execution authority, durable audit or workflow runtime unavailable' } },
      } },
      '/api/cron/jobs/{id}/runs/{runId}': { get: {
        operationId: 'getCronRun', security: bearer, parameters: [pathId('id'), { name: 'runId', in: 'path', required: true, schema: { type: 'string' } }],
        description: 'Requires current job and target access. runnerFinishedAt and completedAt are separate. unknown means no verified completion; never automatically retry.',
        responses: { '200': okJson('Exact run business state', PublicApiSchemas.CronRun), '404': { description: 'Run/job absent or inaccessible' } },
      } },
      '/api/cron/jobs/{id}/runs': { get: {
        operationId: 'findCronRequest', security: bearer, parameters: [pathId('id'), { name: 'requestKey', in: 'query', required: true, schema: { type: 'string', maxLength: 200 } }],
        description: 'Recovers the authenticated actor own request after a dropped POST response; no execution is triggered.',
        responses: { '200': okJson('Original run', PublicApiSchemas.CronRun), '404': { description: 'Request absent or job inaccessible' } },
      } },
      '/api/health': { get: { operationId: 'getHealth', responses: { '200': okJson('Service health', PublicApiSchemas.HealthResponse) } } },
      ...Object.fromEntries([
        ['/api/llm/test', 'testLLMConnection', PublicApiSchemas.LLMConnectionTestRequest],
        ['/api/llm/models', 'discoverLLMModels', PublicApiSchemas.LLMModelDiscoveryRequest],
      ].map(([path, operationId, schema]) => [path, { post: {
        operationId, security: bearer,
        description: 'Requires llm:manage. Saved credentials are bound to the configured origin and exact proxy base path. Update the saved provider configuration or supply an explicit draft key to change destinations. Redirects are rejected. Limit: 10 requests/minute; connection probes use at most 50 output tokens and no SDK retries.',
        requestBody: { required: true, content: schemaContent(schema as TSchema) },
        responses: {
          '200': { description: 'Connection result or discovered model list' }, '400': { description: 'Invalid input, URL, or missing credential' },
          '401': { description: 'Authentication required' }, '403': { description: 'llm:manage required or saved credential destination mismatch' },
          '404': { description: 'Saved provider not found (connection test)' }, '409': { description: 'Saved configuration changed during credential resolution; retry with current configuration' },
          '413': { description: 'Request body exceeds 16384 bytes' }, '429': { description: 'Expensive operation rate limit exceeded' },
          '502': { description: 'Model discovery upstream failure; no upstream body returned' }, '503': { description: 'Configuration unavailable' },
        },
      } }])),
      '/api/resources': { get: { operationId: 'listResources', security: bearer, responses: { '200': okJson('Permission-filtered infrastructure resources', PublicApiSchemas.ResourceListResponse) } } },
      '/api/resources/overview': { get: { operationId: 'getResourceOverview', security: bearer, responses: { '200': okJson('Cross-resource state, freshness, alerts and impact scope', PublicApiSchemas.ResourceOverviewResponse) } } },
      '/api/resources/{type}/{id}/overview': { get: { operationId: 'getSingleResourceOverview', security: bearer, parameters: [pathId('id'), resourceTypeParam], responses: { '200': okJson('Single-resource state, freshness, alerts and impact scope', PublicApiSchemas.ResourceSingleOverviewResponse) } } },
      '/api/resources/metrics/summary': { get: { operationId: 'getResourceMetricsSummary', security: bearer, responses: { '200': okJson('Permission-filtered latest metric aggregates by resource type', PublicApiSchemas.ResourceMetricsSummaryResponse) } } },
      '/api/resources/{type}/{id}/observations': { get: { operationId: 'getResourceObservations', security: bearer, parameters: [pathId('id'), resourceTypeParam, { name: 'metricIds', in: 'query', required: false, schema: { type: 'string' } }, { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200 } }], responses: { '200': { description: 'Latest resource observations', content: { 'application/json': { schema: { type: 'object' } } } } } } },
      '/api/resources/{type}/{id}/diagnose': { post: { operationId: 'diagnoseResource', security: bearer, parameters: [pathId('id'), resourceTypeParam], responses: { '200': { description: 'Bounded cross-resource evidence pack', content: { 'application/json': { schema: { type: 'object' } } } } } } },
      '/api/adapters/capabilities': { get: { operationId: 'getAdapterCapabilities', security: bearer, responses: { '200': okJson('Database adapter capabilities', PublicApiSchemas.AdapterCapabilitiesResponse) } } },
      '/api/database/instances': { get: { operationId: 'listDatabaseInstances', security: bearer, responses: { '200': okJson('Redacted managed database instances', PublicApiSchemas.DatabaseInstancesResponse) } } },
      '/api/network-devices': {
        get: { operationId: 'listNetworkDevices', security: bearer, responses: { '200': okJson('Redacted managed network devices', PublicApiSchemas.NetworkDevicesResponse) } },
        post: { operationId: 'createNetworkDevice', security: bearer, responses: { '201': okJson('Network device created with HertzBeat sync receipt when applicable', PublicApiSchemas.NetworkDeviceMutationResponse) } },
      },
      '/api/network-devices/test-connection': { post: {
        operationId: 'testNetworkDeviceConnection', security: bearer,
        requestBody: { required: true, content: schemaContent(PublicApiSchemas.NetworkDeviceTestConnectionRequest) },
        responses: {
          '200': okJson('Validated read-only SNMP probe or command-free SSH handshake result', PublicApiSchemas.NetworkDeviceTestConnectionResponse),
          '400': okJson('Invalid probe input or rejected probe. Request validation can return only error. An SSH fingerprint mismatch returns SSH_HOST_KEY_MISMATCH with success set to false.', PublicApiSchemas.NetworkDeviceTestConnectionBadRequest),
          ...errResponses({ '401': 'Authentication required', '403': 'Network-device manage permission required', '502': 'Probe failed or target was denied' }),
        },
      } },
      '/api/network-devices/{id}': {
        get: { operationId: 'getNetworkDevice', security: bearer, parameters: [pathId('id')], responses: { '200': okJson('Redacted network device', PublicApiSchemas.NetworkDevice) } },
        put: { operationId: 'updateNetworkDevice', security: bearer, parameters: [pathId('id')], responses: { '200': okJson('Network device updated with HertzBeat sync receipt when applicable', PublicApiSchemas.NetworkDeviceMutationResponse) } },
        delete: { operationId: 'deleteNetworkDevice', security: bearer, parameters: [pathId('id')], responses: { '200': okJson('Network device deleted', PublicApiSchemas.OkResponse) } },
      },
      '/api/network-devices/{id}/backup-schedule': {
        get: { operationId: 'getConfigBackupSchedule', security: bearer, parameters: [pathId('id')], responses: { '200': okJson('Daily backup schedule in Beijing time; requires network_devices:view', PublicApiSchemas.ConfigBackupSchedule) } },
        put: { operationId: 'updateConfigBackupSchedule', security: bearer, parameters: [pathId('id')], requestBody: { required: true, content: schemaContent(PublicApiSchemas.ConfigBackupScheduleInput) }, responses: { '200': okJson('Saved schedule; requires network_devices:backup', PublicApiSchemas.ConfigBackupSchedule), ...errResponses({ '400': 'Invalid schedule', '403': 'Backup permission required' }) } },
      },
      '/api/network-devices/{id}/probe': { post: {
        operationId: 'probeNetworkDevice', security: bearer, parameters: [pathId('id')],
        responses: {
          '200': okJson('Collected read-only device observations', PublicApiSchemas.NetworkDeviceProbeResponse),
          ...errResponses({ '400': 'Invalid resource identifier or collection request', '401': 'Authentication required', '403': 'Network-device view permission required', '404': 'Network device unavailable', '502': 'Collection failed' }),
        },
      } },
      '/api/network-devices/{id}/capabilities': { get: {
        operationId: 'getNetworkDeviceCapabilities', security: bearer, parameters: [pathId('id'), { name: 'key', in: 'query', required: false, schema: { type: 'string' } }],
        responses: {
          '200': okJson('Capability state and bounded evidence', PublicApiSchemas.NetworkDeviceCapabilitiesResponse),
          ...errResponses({ '400': 'Invalid resource identifier', '401': 'Authentication required', '403': 'Network-device view permission required', '500': 'Capability lookup failed' }),
        },
      } },
      '/api/network-devices/{id}/metrics': { get: { operationId: 'getNetworkDeviceMetrics', security: bearer, parameters: [pathId('id')], responses: { '200': okJson('Network device observations', PublicApiSchemas.NetworkDeviceMetricsResponse) } } },
      '/api/network-devices/{id}/interfaces': { get: { operationId: 'listNetworkDeviceInterfaces', security: bearer, parameters: [pathId('id')], responses: { '200': okJson('Network device interfaces', PublicApiSchemas.NetworkDeviceInterfacesResponse) } } },
      '/api/network-devices/{id}/config-backups': {
        get: { operationId: 'listNetworkDeviceConfigBackups', security: bearer, parameters: [pathId('id')], responses: { '200': okJson('Configuration backup summaries without raw content', PublicApiSchemas.ConfigBackupSummariesResponse) } },
        post: { operationId: 'captureNetworkDeviceConfigBackup', security: bearer, parameters: [pathId('id')], responses: { '201': okJson('New immutable configuration backup summary and redacted preview', PublicApiSchemas.ConfigBackupDetail), ...errResponses({ '400': 'Invalid backup request', '401': 'Authentication required', '403': 'Network-device backup permission required', '502': 'Backup collection failed' }) } },
      },
      '/api/network-devices/{id}/config-backups/{backupId}': { get: {
        operationId: 'getNetworkDeviceConfigBackup', security: bearer, parameters: [pathId('id'), pathId('backupId'), { name: 'raw', in: 'query', required: false, schema: { type: 'boolean', default: false } }],
        responses: { '200': okJson('Redacted backup detail by default; raw content only with backup permission', PublicApiSchemas.ConfigBackupResponse), ...errResponses({ '400': 'Invalid backup identifier', '401': 'Authentication required', '403': 'Raw backup permission required', '404': 'Backup unavailable' }) },
      } },
      '/api/network-devices/{id}/config-backups/{backupId}/diff': { get: {
        operationId: 'diffNetworkDeviceConfigBackups', security: bearer, parameters: [pathId('id'), pathId('backupId'), { name: 'from', in: 'query', required: true, schema: { type: 'integer', minimum: 1 } }],
        responses: { '200': okJson('Bounded redacted configuration diff', PublicApiSchemas.ConfigBackupDiffResponse), ...errResponses({ '400': 'Invalid diff identifiers', '401': 'Authentication required', '403': 'Network-device view permission required', '404': 'Backup unavailable' }) },
      } },
      '/api/network-devices/{id}/relations': {
        get: { operationId: 'listNetworkDeviceRelations', security: bearer, parameters: [pathId('id')], responses: { '200': okJson('Visible active resource relations', PublicApiSchemas.NetworkDeviceRelationsResponse), ...errResponses({ '400': 'Invalid resource identifier', '401': 'Authentication required', '403': 'Network-device view permission required' }) } },
        put: { operationId: 'replaceNetworkDeviceRelations', security: bearer, parameters: [pathId('id')], requestBody: { required: true, content: schemaContent(PublicApiSchemas.NetworkDeviceRelationsRequest) }, responses: { '200': okJson('Created active network-device relations', PublicApiSchemas.NetworkDeviceRelationsResponse), ...errResponses({ '400': 'Invalid relation payload', '401': 'Authentication required', '403': 'Network-device manage permission required' }) } },
      },
      '/api/database/instances/{id}/host-evidence': { get: {
        operationId: 'getInstanceHostEvidence', security: bearer, parameters: [pathId('id')],
        responses: {
          '200': okJson('Bounded and redacted database and Linux host evidence', PublicApiSchemas.InstanceHostEvidenceResponse),
          ...errResponses({ '400': 'Invalid resource identifier', '401': 'Authentication required', '403': 'Instance view permission required', '404': 'Instance unavailable or unauthorized', '500': 'Evidence collection failed' }),
        },
      } },
      '/api/database/instances/{id}/hosts': {
        get: { operationId: 'listInstanceHosts', security: bearer, parameters: [pathId('id')], responses: {
          '200': okJson('Active Linux host mappings within the actor’s current authorized server scope', PublicApiSchemas.InstanceHostsResponse),
          ...errResponses({ '400': 'Invalid resource identifier', '401': 'Authentication required', '404': 'Instance unavailable or unauthorized', '500': 'Relationship operation failed' }),
        } },
        put: { operationId: 'replaceInstanceHosts', security: bearer, parameters: [pathId('id')], requestBody: { required: true, content: schemaContent(PublicApiSchemas.ReplaceInstanceHostsBody) }, responses: {
          '200': okJson('Atomically replaces and returns enriched mappings within the actor’s authorized server scope while preserving mappings outside it', PublicApiSchemas.ReplaceInstanceHostsResponse),
          ...errResponses({ '400': 'Invalid mapping payload or missing target server', '401': 'Authentication required', '404': 'Instance or requested server mapping unavailable or unauthorized', '500': 'Relationship operation failed' }),
        } },
      },
      '/api/database/instances/{id}/hosts/{serverId}': { delete: {
        operationId: 'unlinkInstanceHost', security: bearer, parameters: [pathId('id'), pathId('serverId')],
        responses: {
          '200': okJson('Expired active host mapping', PublicApiSchemas.OkResponse),
          ...errResponses({ '400': 'Invalid resource identifier', '401': 'Authentication required', '404': 'Mapping unavailable or unauthorized', '500': 'Relationship operation failed' }),
        },
      } },
      '/api/servers/{id}/instances': { get: {
        operationId: 'listServerInstances', security: bearer, parameters: [pathId('id')],
        responses: {
          '200': okJson('Database instances hosted by the server and visible to the actor', PublicApiSchemas.HostedInstancesResponse),
          ...errResponses({ '400': 'Invalid resource identifier', '401': 'Authentication required', '404': 'Server unavailable or unauthorized', '500': 'Relationship operation failed' }),
        },
      } },
      '/api/servers/{id}/diagnostics': { get: {
        operationId: 'getServerDiagnostics', security: bearer,
        parameters: [pathId('id'), { name: 'refresh', in: 'query', required: false, description: 'Collect fresh evidence with server management permission. By default this operation only reads the latest snapshot.', schema: { type: 'boolean', default: false } }],
        responses: {
          '200': okJson('Fixed-profile server diagnostic snapshot, with stale evidence identified by its quality and gaps', PublicApiSchemas.ServerDiagnostics),
          ...errResponses({ '400': 'Invalid server identifier', '401': 'Authentication required', '403': 'Server view permission required. An explicit refresh also requires server management permission.', '404': 'Server or diagnostic snapshot unavailable', '422': 'Server operating-system profile unsupported', '503': 'Diagnostics unavailable' }),
        },
      } },
      '/api/servers/{id}/collect-diagnostics': { post: {
        operationId: 'collectServerDiagnostics', security: bearer, parameters: [pathId('id')],
        responses: {
          '200': okJson('Collected fixed-profile server diagnostics', PublicApiSchemas.CollectServerDiagnosticsResponse),
          ...errResponses({ '400': 'Invalid server identifier', '401': 'Authentication required', '403': 'Server manage permission required', '404': 'Server unavailable', '422': 'Server operating-system profile unsupported', '503': 'Diagnostics collection failed' }),
        },
      } },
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
      schemas: { ...PublicApiSchemas, ...operationsJsonSchemas, ...hertzBeatSchemas },
    },
  });
}

const VALID_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

interface SchemaRenderOptions {
  refs?: Record<string, string>;
  namedIds?: ReadonlySet<string>;
  rootId?: string;
  pretty?: boolean;
}

const formatLiteral = (value: unknown, singleQuote: boolean): string =>
  singleQuote && typeof value === 'string' ? `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'` : JSON.stringify(value);

const formatPropKey = (key: string, pretty: boolean): string =>
  pretty && VALID_IDENT.test(key) ? key : JSON.stringify(key);

function renderObjectMembers(schema: TSchema, opts: SchemaRenderOptions): string {
  const required = new Set((schema.required as string[] | undefined) ?? []);
  const members = Object.entries((schema.properties ?? {}) as Record<string, TSchema>).map(([key, value]) => {
    const typeExpr = schemaType(value, { ...opts, rootId: undefined }, false);
    return `${formatPropKey(key, Boolean(opts.pretty))}${required.has(key) ? '' : '?'}: ${typeExpr};`;
  });
  if (schema.additionalProperties === true) members.push('[key: string]: unknown;');
  return `{ ${members.join(' ')} }`;
}

// Render TypeScript client types directly from backend TypeBox schemas so no hand-typed duplicates drift.
function schemaType(schema: TSchema, opts: SchemaRenderOptions = {}, wrapUnion = true): string {
  if (typeof schema.$ref === 'string') {
    const target = opts.refs?.[schema.$ref];
    if (!target) throw new Error('Unsupported client schema reference');
    return target;
  }
  if (opts.namedIds && typeof schema.$id === 'string' && schema.$id !== opts.rootId && opts.namedIds.has(schema.$id)) {
    return schema.$id;
  }
  if (schema[Kind] === 'Never' || (schema.not && Object.keys(schema.not).length === 0)) return 'never';
  if (schema['x-typescript-type'] === 'ProjectionFrame') return 'ProjectionFrame';
  if (schema[Kind] === 'Unknown') return 'unknown';
  if ('const' in schema) return formatLiteral(schema.const, Boolean(opts.pretty));
  if (schema.enum) return schema.enum.map((v: unknown) => formatLiteral(v, Boolean(opts.pretty))).join(' | ');
  if (Array.isArray(schema.type)) return schema.type.map((type: string) => schemaType({ ...schema, type }, opts, false)).join(' | ');
  if (schema.oneOf || schema.anyOf) {
    const branches = ((schema.oneOf ?? schema.anyOf) as TSchema[]).map(value => schemaType(value, { ...opts, rootId: undefined }, true));
    const joined = branches.join(' | ');
    return wrapUnion ? `(${joined})` : joined;
  }
  if (schema.type === 'string') return 'string';
  if (schema.type === 'number' || schema.type === 'integer') return 'number';
  if (schema.type === 'boolean') return 'boolean';
  if (schema.type === 'null') return 'null';
  if (schema.type === 'array') {
    const item = schemaType(schema.items as TSchema, { ...opts, rootId: undefined }, true);
    return opts.pretty && VALID_IDENT.test(item) ? `${item}[]` : `Array<${item}>`;
  }
  if (schema.type === 'object') {
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object' && !schema.properties) {
      return `Record<string, ${schemaType(schema.additionalProperties as TSchema, { ...opts, rootId: undefined }, false)}>`;
    }
    if (schema.patternProperties) {
      const values = Object.values(schema.patternProperties) as TSchema[];
      if (values.length !== 1) throw new Error('Unsupported investigation record schema');
      return `Record<string, ${schemaType(values[0], { ...opts, rootId: undefined }, false)}>`;
    }
    const props = (schema.properties ?? {}) as Record<string, TSchema>;
    if (opts.pretty && 'source' in props && 'collectedAt' in props && 'quality' in props && !('expiresAt' in props)) {
      const extraKeys = Object.keys(props).filter(k => !['source', 'collectedAt', 'quality', 'reason'].includes(k));
      if (extraKeys.length > 0) {
        const required = new Set((schema.required as string[] | undefined) ?? []);
        const rest = extraKeys.map(k => `${formatPropKey(k, true)}${required.has(k) ? '' : '?'}: ${schemaType(props[k], { ...opts, rootId: undefined }, false)}`).join('; ');
        return `EvidenceSection & { ${rest} }`;
      }
    }
    return renderObjectMembers(schema, opts);
  }
  if (Object.keys(schema).length === 0) return 'unknown';
  throw new Error('Unsupported investigation client schema');
}

const INVESTIGATION_AND_SYSTEM_SCHEMAS = {
  ...InvestigationSchemas,
  ...InvestigationHttpSchemas,
  ...InvestigationObservationSchemas,
  ...InvestigationProfileSchemas,
  ...InvestigationGovernanceSchemas,
  ...InvestigationFeedbackSchemas,
  ...InvestigationWorkflowSchemas,
  ...SystemHttpSchemas,
};

const ALREADY_EMITTED_PUBLIC_KEYS = new Set<string>([
  ...Object.keys(INVESTIGATION_AND_SYSTEM_SCHEMAS),
  'PlatformStatus',
  'PlatformSelfCheck',
]);

export function buildClientTypes(): string {
  const topBlock = Object.entries({
    ...operationsJsonSchemas,
    ...hertzBeatSchemas,
    ResourceMonitoringOverview,
    PlatformStatus: PublicApiSchemas.PlatformStatus,
    PlatformSelfCheck: PublicApiSchemas.PlatformSelfCheck,
  }).map(([name, schema]) => {
    const definitions = Object.entries((schema as any).$defs ?? {}) as [string, TSchema][];
    const refs = Object.fromEntries(definitions.map(([key]) => [`#/$defs/${key}`, `${name}_${key}`]));
    return definitions.map(([key, value]) => `export type ${refs[`#/$defs/${key}`]} = ${schemaType(value, { refs })};\n`).join('')
      + `export type ${name} = ${schemaType(schema as unknown as TSchema, { refs })};\n`;
  }).join('');

  const investigationBlock = '// Generated investigation contract baseline; routes are not implemented by these types.\n'
    + "import type { ProjectionFrame } from '../../../../packages/agent-core/src/message-projection.ts';\n\n"
    + Object.entries(INVESTIGATION_AND_SYSTEM_SCHEMAS)
      .map(([name, schema]) => `export type ${name} = ${schemaType(schema)};\n`).join('') + '\n';

  const publicEntries = Object.entries(PublicApiSchemas)
    .filter(([name]) => !ALREADY_EMITTED_PUBLIC_KEYS.has(name));
  const namedIds = new Set<string>([
    ...Object.keys(hertzBeatSchemas),
    'ResourceMonitoringOverview',
    ...publicEntries.map(([name, schema]) => (typeof schema.$id === 'string' ? schema.$id : name)),
  ]);

  const publicBlock = [
    '// Generated by pnpm contracts:generate. Do not edit.',
    "export interface EvidenceSection { source: string[]; collectedAt: string; quality: EvidenceQuality; reason?: string; }",
    ...publicEntries.map(([name, schema]) => {
      const opts: SchemaRenderOptions = { namedIds, rootId: typeof schema.$id === 'string' ? schema.$id : name, pretty: true };
      const isPlainObject = schema.type === 'object' && Boolean(schema.properties) && !schema.patternProperties && !schema.anyOf && !schema.oneOf;
      return isPlainObject
        ? `export interface ${name} ${renderObjectMembers(schema, opts)}`
        : `export type ${name} = ${schemaType(schema, opts, false)};`;
    }),
    "export type CronRunStatus = CronRun['status'];",
    "export type NetworkDeviceVendor = NetworkDevice['vendor'];",
    'export type ReplaceInstanceHostsRequest = ReplaceInstanceHostsBody;',
    "export type ResourceType = NetworkResourceRef['type'];",
    'export type ResourceRef = NetworkResourceRef;',
    "export type ResourceListItem = ResourceListResponse['items'][number];",
    "export type QueueTypeObservation = QueueObservation['types'][number];",
    '',
  ].join('\n');

  return topBlock + investigationBlock + publicBlock;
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
