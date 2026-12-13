import {AlertDependencySchemas,alertDependencyPaths} from '../alert-dependencies.js';
import { studySchemas, studyPaths } from './study.js';
import { discoverySchemas, discoveryPaths } from './discovery.js';
import {TemplateGovernanceSchemas,templateGovernancePaths} from './template-governance.js';
import { TemplateAuthoringSchemas, templateAuthoringPaths, templateCreateOperation } from './template-authoring.js';
import { MetricConsumerQuerySchema, MetricHistoryContextSchema } from './history.js';
import {ResourceBindingCandidateSchema} from './templates.js';
import {TemplateTriggerDeleteSchema,TemplateTriggerPublishSchema,TriggerRuleVersionSchema,TemplateTriggerEpisodeSchema,TemplateTriggerOpeningSchema,TriggerResourceSnapshotSchema} from './triggers.js';
import { ConfigurationAtSchema } from './configuration-history.js';
import { z } from 'zod';
import { CONTRACT_VERSION, DimensionsSchema, IdSchema, MetricDefinitionSchema, MetricRefSchema, TimestampSchema, UnitSchema } from './definitions.js';
import { AccuracySchema, FreshnessSchema, MetricValueSchema, ObservationSourceRecord, ObservationVersionsRecord, QualitySchema } from './observations.js';
import { MetricConfigurationStatusSchema } from './configuration-status.js';
import { PackageReleaseSchema } from '../../metrics/packages/model.js';
import { BindingChangeSchema, OverridesSchema, RefSchema } from '../../metrics/policy/model.js';
import {
  TemplateBindingApplyBodySchema, TemplateBindingApplyResponseSchema, TemplateBindingBodySchema,
  TemplateBindingPreviewSchema, TemplateBindingStatusSchema, TemplateCatalogSchema,
  TemplateCollectRequestSchema, TemplateCollectResponseSchema,
  TemplateUnbindPreviewRequestSchema, TemplateUnbindPreviewResponseSchema,
  TemplateOperationStateSchema, TemplateProbeResponseSchema, TemplateRepinBodySchema, TemplateRepinResponseSchema,
  TemplateTrialBodySchema, TemplateTrialResponseSchema, TemplateVersionDetailSchema,
} from './template-bindings.js';

const metric = z.strictObject({ id: z.string(), semantic_version: z.string() });
export const MetricRecommendationsSchema = z.strictObject({
  resource: RefSchema, evaluated_at: z.iso.datetime(), packages: z.array(z.strictObject({
    release: PackageReleaseSchema, compatibility: z.enum(['compatible', 'incompatible', 'unknown']), recommended: z.boolean(),
    checks: z.array(z.strictObject({ attribute: z.string(), value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
      supported_values: z.array(z.string()), status: z.enum(['supported', 'unsupported', 'unknown']) })),
    coverage: z.array(metric), missing_core_metrics: z.array(z.string()),
  })),
});
export const MetricPolicyGroupsSchema = z.strictObject({ groups: z.array(z.strictObject({
  id: z.string(), revision: z.number().int().positive(), policy_revision: z.number().int().positive().optional(),
  overrides: OverridesSchema, can_manage: z.boolean(),
})) });
/** Cursor is opaque: the page position plus a binding to resource, metric, version, dimensions and window. */
export const MetricObservationPageRequestSchema = z.strictObject({
  resource: RefSchema, metric: MetricRefSchema, dimensions: DimensionsSchema.default({}),
  from: z.iso.datetime(), to: z.iso.datetime(),
  limit: z.number().int().min(1).max(1000).default(100),
  cursor: z.string().min(1).max(4096).optional(),
});
export const MetricObservationPageSchema = z.strictObject({
  contract_version: z.literal(CONTRACT_VERSION),
  resource: RefSchema, metric: MetricRefSchema, dimensions: DimensionsSchema,
  window: z.strictObject({ from: z.iso.datetime(), to: z.iso.datetime() }),
  order: z.literal('observed_at,observation_id'),
  /** Formal rows in the half-open window; never a truncated count. */
  total: z.number().int().nonnegative(),
  has_more: z.boolean(),
  next_cursor: z.string().optional(),
  observations: z.array(z.strictObject({
    id: IdSchema, observed_at: TimestampSchema, value: MetricValueSchema.nullable(), unit: UnitSchema,
    quality: QualitySchema, accuracy: AccuracySchema,
    sources: z.array(z.strictObject({ id: IdSchema, source: ObservationSourceRecord, versions: ObservationVersionsRecord })).min(1),
  })),
});
export const LatestMetricObservationsSchema = z.strictObject({
  resource: RefSchema, evaluated_at: TimestampSchema,
  metrics: z.array(z.strictObject({
    definition: MetricDefinitionSchema, state: z.string(),
    series: z.array(z.strictObject({
      observation_id: IdSchema,
      dimensions: DimensionsSchema, observed_at: TimestampSchema, value: MetricValueSchema.nullable(),
      unit: UnitSchema, quality: QualitySchema, accuracy: AccuracySchema, freshness: FreshnessSchema,
    })),
  })),
});
export const MetricOperationStateSchema = z.strictObject({
  state: z.enum(['committed', 'pending', 'absent']),
  operation: z.strictObject({ resource: RefSchema, target_revision: z.number().int().positive(),
    configuration_digest: z.string().regex(/^sha256:[a-f0-9]{64}$/).nullable(), committed_at: z.iso.datetime().nullable() }).nullable(),
});
const TriggerSourceAvailabilitySchema = z.enum(['available', 'expired', 'unknown']);
export const metricPublicSchemas = {
 ...studySchemas,
 ...discoverySchemas,
 ...AlertDependencySchemas,
 ...TemplateAuthoringSchemas,
 ...TemplateGovernanceSchemas,
  MetricConsumerQuery: MetricConsumerQuerySchema,
  MetricHistoryContext: MetricHistoryContextSchema,
  TemplateEventEvidence:z.strictObject({event_id:z.number().int().positive(),alert_id:z.number().int().positive(),
    can_manual_close:z.boolean().optional(),
    episode:TemplateTriggerEpisodeSchema,snapshot:z.strictObject({configuration:TriggerResourceSnapshotSchema,opening:TemplateTriggerOpeningSchema}),
    source_availability:z.strictObject({opening:TriggerSourceAvailabilitySchema,recovery:TriggerSourceAvailabilitySchema.optional()}).optional(),
    evaluation:z.strictObject({state:z.enum(['active','pending','stopped','unknown']),reason:z.string()}),
    current:ResourceBindingCandidateSchema.nullable(),processing:z.strictObject({status:z.string(),acknowledged_at:z.iso.datetime().nullable()}),
    deliveries:z.array(z.strictObject({job_id:z.string(),job_state:z.string(),channel_id:z.string().nullable(),state:z.string().nullable(),error_code:z.string().nullable(),attempt_id:z.string().nullable(),updated_at:z.iso.datetime().nullable()})),
    receipts:z.array(z.strictObject({id:z.number().int().positive(),channel_id:z.number().int().positive(),status:z.string(),sent_at:z.iso.datetime().nullable()}))}),
  TemplateTriggerPublish: TemplateTriggerPublishSchema,
  TemplateTriggerDelete: TemplateTriggerDeleteSchema,
  TemplateTriggerPublication: z.strictObject({
    template_id: z.string(),
    version: z.number().int().positive(),
    content_hash: z.string(),
    rule: TriggerRuleVersionSchema,
    sync_summary: TemplateAuthoringSchemas.TemplateAuthoringResult.shape.sync_summary,
  }),
  TemplateTriggerDeletion: z.strictObject({
    template_id: z.string(),
    version: z.number().int().positive(),
    content_hash: z.string(),
    deleted_rule_id: z.string(),
    outcome: z.enum(['deleted', 'restored_inherited']).optional(),
    restored_rule: z.strictObject({
      rule_id: z.string(),
      version: z.number().int().positive(),
      scope: z.string(),
    }).optional(),
    sync_summary: TemplateAuthoringSchemas.TemplateAuthoringResult.shape.sync_summary,
  }),
  ResourceEventList: z.strictObject({items:z.array(z.looseObject({id:z.number().int().positive(),title:z.string(),status:z.string()})),total:z.number().int().nonnegative()}),
  AlertEventStats: z.strictObject({
    total: z.number().int().nonnegative(), open: z.number().int().nonnegative(),
    investigating: z.number().int().nonnegative(), handled: z.number().int().nonnegative(),
    resolved: z.number().int().nonnegative(), closed: z.number().int().nonnegative(),
  }),
  AuthorizedAlertList: z.strictObject({
    items: z.array(z.looseObject({
      id: z.number().int().positive(),
      template_event_id: z.number().int().positive().optional(),
    })),
    total: z.number().int().nonnegative(), unread: z.number().int().nonnegative(),
    critical: z.number().int().nonnegative(), warning: z.number().int().nonnegative(),
    resolved: z.number().int().nonnegative(), level_counts: z.record(z.string(), z.number().int().nonnegative()),
  }),
  ResourceEffectiveTriggers: z.strictObject({resource:RefSchema,revision:z.number().int().positive().nullable(),state:z.enum(['available','unavailable']),snapshot:TriggerResourceSnapshotSchema.nullable()}),
  TemplateTriggerRules: z.strictObject({rules:z.array(TriggerRuleVersionSchema.nullable())}),
  ConfigurationAt: ConfigurationAtSchema,
  MetricConfigurationStatus: MetricConfigurationStatusSchema,
  MetricConfigurationMigration: z.strictObject({resource:RefSchema,items:MetricConfigurationStatusSchema.shape.legacy_configuration.unwrap()}),
  MetricBindingChange: BindingChangeSchema,
  MetricRecommendations: MetricRecommendationsSchema,
  MetricPolicyGroups: MetricPolicyGroupsSchema,
  MetricObservationPageRequest: MetricObservationPageRequestSchema,
  MetricObservationPage: MetricObservationPageSchema,
  LatestMetricResource: RefSchema,
  LatestMetricObservations: LatestMetricObservationsSchema,
  TemplateCatalog: TemplateCatalogSchema,
  TemplateVersionDetail: TemplateVersionDetailSchema,
  TemplateRepinResponse: TemplateRepinResponseSchema,
  TemplateRepinBody: TemplateRepinBodySchema,
  TemplateBindingStatus: TemplateBindingStatusSchema,
  TemplateOperationState: TemplateOperationStateSchema,
  TemplateBindingPreview: TemplateBindingPreviewSchema,
  TemplateProbeResponse: TemplateProbeResponseSchema,
  TemplateCollectRequest: TemplateCollectRequestSchema,
  TemplateCollectResponse: TemplateCollectResponseSchema,
  TemplateTrialResponse: TemplateTrialResponseSchema,
  TemplateBindingApplyResponse: TemplateBindingApplyResponseSchema,
  TemplateBindingRequest: TemplateBindingBodySchema,
  TemplateUnbindPreviewRequest: TemplateUnbindPreviewRequestSchema,
  TemplateUnbindPreviewResponse: TemplateUnbindPreviewResponseSchema,
  TemplateTrialRequest: TemplateTrialBodySchema,
  TemplateBindingApplyRequest: TemplateBindingApplyBodySchema,
};
export const metricJsonSchemas = Object.fromEntries(Object.entries(metricPublicSchemas).map(([name, schema]) =>
  [name, { ...z.toJSONSchema(schema, { unrepresentable: 'throw' }), $id: name }]));

const parameters = [{ name: 'type', in: 'path', required: true, schema: { type: 'string', enum: ['instance', 'server', 'network_device'] } },
  { name: 'id', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } }];
const schema = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const response = (name: string) => ({ description: 'Authorized live configuration facts', content: { 'application/json': { schema: schema(name) } } });
const errors = { '400': { description: 'Invalid input' }, '401': { description: 'Authentication required' },
  '403': { description: 'Live resource permission denied' }, '404': { description: 'Resource not found' }, '503': { description: 'Configuration facts unavailable' } };
const retiredCutoverResponses = (permission: 'metric:manage' | 'alert:manage' = 'metric:manage') => ({
  '401': { description: 'Authentication required or session revoked' },
  '403': { description: `Live ${permission} permission denied` },
  '409': {
    description: 'Retired after HertzBeat monitoring cutover (SLIDE_MONITORING_CUTOVER); no mutation or legacy probe is performed.',
    content: {
      'application/json': {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { error: { type: 'string', const: 'SLIDE_MONITORING_CUTOVER' } },
          required: ['error'],
        },
      },
    },
  },
  '503': { description: 'Authorization store unavailable' },
});
const triggerTemplateParameters = [{name:'templateId',in:'path',required:true,schema:{type:'string'}}];
export const metricPublicPaths = {
 ...studyPaths,
 ...discoveryPaths,
  '/api/alerts': {get: {
    operationId: 'listAuthorizedAlerts', security: [{bearerAuth: []}],
    description: 'Lists alerts within live resource authority. A row may include template_event_id from its exact alert_id association when the episode resource exists and the caller may read it. Missing or inaccessible associations omit the field. Fetch /api/metrics/template-events/{eventId} with current authority and verify alert_id against the selected row. Private/no-store.',
    parameters: [
      ...['status', 'level'].map(name => ({name, in: 'query', schema: {type: 'string'}})),
      ...['limit', 'offset'].map(name => ({name, in: 'query', schema: {type: 'integer', minimum: 0}})),
      {name: 'alert_id', in: 'query', schema: {type: 'integer', minimum: 1}},
      {name: 'instance_id', in: 'query', schema: {type: 'integer', minimum: 1}},
    ],
    responses: {
      '200': response('AuthorizedAlertList'), '400': errors['400'], '401': errors['401'],
      '403': errors['403'], '500': {description: 'Alert list read failed'}, '503': errors['503'],
    },
  }},
  '/api/alerts/events': {get: {
    operationId: 'listAuthorizedResourceEvents', security: [{bearerAuth: []}],
    description: 'Lists events within live resource authority. Optional resource type:id requires absolute from/to endpoints within 31 days and filters legacy resource columns and template episode identities with the same overlap for items and total. Omitting resource uses the globally authorized list.',
    parameters: [
      {name: 'resource', in: 'query', schema: {type: 'string', pattern: '^(instance|server|network_device):[1-9][0-9]*$'}},
      ...['from', 'to'].map(name => ({name, in: 'query', schema: {type: 'string'}})),
      {name: 'status', in: 'query', schema: {type: 'string'}, description: 'Comma-separated status groups. other matches historical values outside open, investigating, handled, resolved and closed, including reviewed and empty status.'},
      ...['limit', 'offset'].map(name => ({name, in: 'query', schema: {type: 'integer', minimum: 0}})),
    ],
    responses: {'200': response('ResourceEventList'), ...errors, '503': {description: 'Event list read unavailable'}},
  }},
  '/api/alerts/events/stats': {get: {
    operationId: 'getAuthorizedEventStats', security: [{bearerAuth: []}],
    description: 'All-time counts within live resource authority. Total includes every status. Subtract the five named status counts from total to get the historical other group.',
    responses: {'200': response('AlertEventStats'), ...errors, '503': {description: 'Event statistics read unavailable'}},
  }},
  '/api/metrics/template-bindings/{type}/{id}/effective-triggers': {get:{operationId:'getResourceEffectiveTriggers',security:[{bearerAuth:[]}],parameters,description:'Read only the actually applied immutable resource rule snapshot. Live metric:view and resource read access before and after query. Unavailable snapshot is explicit; drafts and failed target revisions are never presented as effective.',responses:{'200':response('ResourceEffectiveTriggers'),...errors}}},
 ...templateAuthoringPaths,
 ...templateGovernancePaths,
 ...alertDependencyPaths,
  '/api/metrics/templates/{templateId}/triggers': {post:{operationId:'publishTemplateTrigger',deprecated:true,security:[{bearerAuth:[]}],parameters:triggerTemplateParameters,
    description:'Retired after HertzBeat monitoring cutover. Checks live metric:manage authority and returns 409 SLIDE_MONITORING_CUTOVER without publishing trigger rules.',
    requestBody:{required:false,content:{'application/json':{schema:schema('TemplateTriggerPublish')}}},responses:retiredCutoverResponses('metric:manage')}},
  '/api/metrics/templates/{templateId}/triggers/delete': {post:{operationId:'deleteTemplateTrigger',deprecated:true,security:[{bearerAuth:[]}],parameters:triggerTemplateParameters,
    description:'Retired after HertzBeat monitoring cutover. Checks live metric:manage authority and returns 409 SLIDE_MONITORING_CUTOVER without deleting trigger rules.',
    requestBody:{required:false,content:{'application/json':{schema:schema('TemplateTriggerDelete')}}},responses:retiredCutoverResponses('metric:manage')}},
  '/api/metrics/templates/{templateId}/versions/{version}/triggers': {get:{operationId:'getTemplateTriggerVersion',security:[{bearerAuth:[]}],parameters:[...triggerTemplateParameters,{name:'version',in:'path',required:true,schema:{type:'integer',minimum:1}}],
    description:'Read exact immutable rule versions referenced by this published template; live metric:view before and after the query, private/no-store.',responses:{'200':response('TemplateTriggerRules'),...errors}}},
  '/api/metrics/template-events/{eventId}': {get:{operationId:'getTemplateEventEvidence',security:[{bearerAuth:[]}],parameters:[{name:'eventId',in:'path',required:true,schema:{type:'integer',minimum:1}}],
    description:'Read-only archived template-event evidence. Live alert:view and resource read authority before and after the query. Returns existing event/alert ids, episode opening/latest evidence, immutable configuration/rule/template/sample/attempt snapshot, separate current binding revision, processing status and existing workflow delivery/receipt facts. Private/no-store.',
    responses:{'200':response('TemplateEventEvidence'),...errors}}},
  '/api/metrics/template-events/{eventId}/acknowledge': {post:{operationId:'acknowledgeTemplateEvent',deprecated:true,security:[{bearerAuth:[]}],
    parameters:[{name:'eventId',in:'path',required:true,schema:{type:'integer',minimum:1}}],
    description:'Retired after HertzBeat monitoring cutover. Archived Slide template events are read-only; checks live alert:manage authority and returns 409 SLIDE_MONITORING_CUTOVER. Private/no-store.',
    responses:retiredCutoverResponses('alert:manage')}},
  '/api/metrics/template-events/{eventId}/close': {post:{operationId:'closeTemplateEvent',deprecated:true,security:[{bearerAuth:[]}],
    parameters:[{name:'eventId',in:'path',required:true,schema:{type:'integer',minimum:1}}],
    requestBody:{required:false,content:{'application/json':{schema:{type:'object',additionalProperties:false}}}},
    description:'Retired after HertzBeat monitoring cutover. Archived Slide template events are read-only; checks live alert:manage authority and returns 409 SLIDE_MONITORING_CUTOVER. Private/no-store.',
    responses:retiredCutoverResponses('alert:manage')}},
  '/api/metrics/config/resources/{type}/{id}/migration': { get: { operationId: 'getMetricConfigurationMigration', security: [{ bearerAuth: [] }], parameters,
    description: 'Requires live resource management permission. Returns pending custom-SQL/retained-template migration codes and actionable steps, without SQL or secrets. Reviewed means awaiting activation, not formal visibility.',
    responses: { '200': response('MetricConfigurationMigration'), ...errors } } },
  '/api/metrics/config/resources/{type}/{id}/status': { get: { operationId: 'getMetricConfigurationStatus', security: [{ bearerAuth: [] }], parameters,
    description: 'Binding, effective switch, execution, formal visibility and per-metric coverage are independent. Read failures never become unbound.',
    responses: { '200': response('MetricConfigurationStatus'), ...errors } } },
  '/api/metrics/config/resources/{type}/{id}/recommendations': { get: { operationId: 'getMetricRecommendations', security: [{ bearerAuth: [] }], parameters,
    description: 'Same resource type only; actual engine/version/protocol applicability. Unknown is never a compatible recommendation.',
    responses: { '200': response('MetricRecommendations'), ...errors } } },
  '/api/metrics/latest': { post: { operationId: 'listLatestMetricObservations', security: [{ bearerAuth: [] }],
    description: 'Configured metrics and the latest accepted observation of each retained series. Each observation_id is the identifier used by the authorized raw observation endpoint for that record. Samples retain their original units, exact values and quality, independent of chart windows. Current authorization is checked before and after storage reads.',
    requestBody: { required: true, content: { 'application/json': { schema: schema('LatestMetricResource') } } },
    responses: { '200': response('LatestMetricObservations'), ...errors } } },
  '/api/metrics/observations': { post: { operationId: 'listMetricObservations', security: [{ bearerAuth: [] }],
    description: 'Read-only formal raw observations, page by page. Current authorization is re-evaluated from each request, so a cursor cannot move to another resource, metric, version, dimensions or window. Same formal fence as the aggregate query: shadow, rolled-back and unaccepted revisions never appear. Half-open [from, to), ascending (observed_at, observation_id) keyset pages without duplicates or gaps at a same-timestamp boundary; no zero fill and no aggregate predecessor/successor. total and has_more come from the same snapshot. A window above the 50,000-row bound returns 400 instead of a truncated total.',
    requestBody: { required: true, content: { 'application/json': { schema: schema('MetricObservationPageRequest') } } },
    responses: { '200': { description: 'Authorized raw observation page', content: { 'application/json': { schema: schema('MetricObservationPage') } } }, ...errors } } },
  '/api/metrics/policy/groups': { get: { operationId: 'listMetricPolicyGroups', security: [{ bearerAuth: [] }],
    parameters: [{ name: 'query', in: 'query', schema: { type: 'string', maxLength: 128 } }],
    description: 'At most 100 visible groups; every member must be readable. Empty groups require admin. Management permission is evaluated separately.',
    responses: { '200': response('MetricPolicyGroups'), ...errors } } },
  '/api/metrics/templates': { get: { operationId: 'listMetricTemplates', security: [{ bearerAuth: [] }],
    parameters: [
      { name: 'query', in: 'query', schema: { type: 'string', maxLength: 128 } },
      { name: 'status', in: 'query', schema: { type: 'string', enum: ['draft', 'active', 'deprecated', 'archived'] } },
      { name: 'resource_type', in: 'query', schema: { type: 'string', enum: ['instance', 'server', 'network_device'] } },
      { name: 'cursor', in: 'query', schema: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' } },
      { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50 } },
    ],
    description: 'Persisted native template identities and their immutable versions. The version summary reports stored item, trigger and discovery counts and the default period for the published head, or latest version when there is no head. A null period means there is no verified shared default. Requires metric:view; read-only, private/no-store.',
    responses: { '200': response('TemplateCatalog'), ...errors } }, post: templateCreateOperation },
  '/api/metrics/templates/{templateId}/versions/{version}': { get: { operationId: 'getMetricTemplateVersion',
    security: [{ bearerAuth: [] }],
    parameters: [{ name: 'templateId', in: 'path', required: true, schema: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' } },
      { name: 'version', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } }],
    description: 'One immutable published or retired version with its items, discovery rules, trigger references and provenance. Collector metadata and platform retention defaults are resolved at read time. Requires metric:view; a missing version is 404.',
    responses: { '200': response('TemplateVersionDetail'), ...errors } } },
  '/api/metrics/templates/{templateId}/repin': { post: { operationId: 'repinMetricTemplateVersion', deprecated: true,
    security: [{ bearerAuth: [] }],
    parameters: [{ name: 'templateId', in: 'path', required: true, schema: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' } }],
    description: 'Retired after HertzBeat monitoring cutover. Checks live metric:manage authority and returns 409 SLIDE_MONITORING_CUTOVER without publishing a template version.',
    requestBody: { required: false, content: { 'application/json': { schema: schema('TemplateRepinBody') } } },
    responses: retiredCutoverResponses('metric:manage') } },
  '/api/metrics/template-bindings/{type}/{id}': { get: { operationId: 'getMetricTemplateBinding',
    security: [{ bearerAuth: [] }], parameters,
    description: 'Binding source, pending template plan, application status and effective snapshot. The effective configuration comes from the actual applied revision and reports settings, item decisions, parameters and known origins independently of the published selection. Missing historical provenance is omitted. Requires read access to the resource; a failure never becomes "unbound".',
    responses: { '200': response('TemplateBindingStatus'), ...errors } } },
  '/api/metrics/configuration-history/{type}/{id}/{revision}': { get: { operationId: 'readConfigurationAt',
    parameters: [...parameters, { in: 'path', name: 'revision', required: true, schema: { type: 'integer', minimum: 1 } }],
    description: 'Immutable resolved sampling settings at this exact resource revision. published is not effective. unknown means no recorded snapshot, never current defaults. Effective evidence states activation or exact formal observation commits, not continuous health. Requires current resource read access.',
    responses: { '200': response('ConfigurationAt'), ...errors, '409': { description: 'Corrupt or conflicting historical evidence' } } } },
  '/api/metrics/template-bindings/{type}/{id}/unbind-preview': { post: { operationId: 'previewMetricTemplateUnbind', deprecated: true,
    security: [{ bearerAuth: [] }], parameters,
    description: 'Retired after HertzBeat monitoring cutover. Checks live metric:manage authority and returns 409 SLIDE_MONITORING_CUTOVER.',
    requestBody: { required: false, content: { 'application/json': { schema: schema('TemplateUnbindPreviewRequest') } } },
    responses: retiredCutoverResponses('metric:manage') } },
  '/api/metrics/template-bindings/{type}/{id}/operations/{key}': { get: { operationId: 'getMetricTemplateOperation',
    security: [{ bearerAuth: [] }],
    parameters: [...parameters, { name: 'key', in: 'path', required: true, schema: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' } }],
    description: 'Authoritative read of one native apply intent from the host operation journal written with that binding revision and audit. `committed` returns the exact recorded target revision and digests; `pending` is an unknown outcome that must not be resent; `absent` proves no operation with that key exists for this resource. A key recorded for another resource is reported absent, never disclosed. Requires live read access on the resource, re-read after the operation row is read.',
    responses: { '200': response('TemplateOperationState'), ...errors } } },
  '/api/metrics/template-bindings/{type}/{id}/probe': { post: { operationId: 'probeMetricTemplateBindingCapabilities', deprecated: true,
    security: [{ bearerAuth: [] }], parameters,
    description: 'Retired after HertzBeat monitoring cutover. Checks live metric:manage authority and returns 409 SLIDE_MONITORING_CUTOVER without probing managed targets.',
    requestBody: { required: false, content: { 'application/json': { schema: schema('TemplateBindingRequest') } } },
    responses: retiredCutoverResponses('metric:manage') } },
  '/api/metrics/template-bindings/{type}/{id}/preview': { post: { operationId: 'previewMetricTemplateBinding', deprecated: true,
    security: [{ bearerAuth: [] }], parameters,
    description: 'Retired after HertzBeat monitoring cutover. Checks live metric:manage authority and returns 409 SLIDE_MONITORING_CUTOVER.',
    requestBody: { required: false, content: { 'application/json': { schema: schema('TemplateBindingRequest') } } },
    responses: retiredCutoverResponses('metric:manage') } },
  '/api/metrics/template-bindings/{type}/{id}/trial': { post: { operationId: 'trialMetricTemplateBinding', deprecated: true,
    security: [{ bearerAuth: [] }], parameters,
    description: 'Retired after HertzBeat monitoring cutover. Checks live metric:manage authority and returns 409 SLIDE_MONITORING_CUTOVER without contacting managed targets.',
    requestBody: { required: false, content: { 'application/json': { schema: schema('TemplateTrialRequest') } } },
    responses: retiredCutoverResponses('metric:manage') } },
  '/api/metrics/template-bindings/{type}/{id}/apply': { post: { operationId: 'applyMetricTemplateBinding', deprecated: true,
    security: [{ bearerAuth: [] }], parameters,
    description: 'Retired after HertzBeat monitoring cutover. Checks live metric:manage authority and returns 409 SLIDE_MONITORING_CUTOVER without modifying bindings.',
    requestBody: { required: false, content: { 'application/json': { schema: schema('TemplateBindingApplyRequest') } } },
    responses: retiredCutoverResponses('metric:manage') } },
  '/api/metrics/template-bindings/{type}/{id}/collect': { post: { operationId: 'collectMetricTemplateBindingNow', deprecated: true,
    security: [{ bearerAuth: [] }], parameters,
    description: 'Retired after HertzBeat monitoring cutover. Checks live metric:manage authority and returns 409 SLIDE_MONITORING_CUTOVER without enqueuing collection jobs.',
    requestBody: { required: false, content: { 'application/json': { schema: schema('TemplateCollectRequest') } } },
    responses: retiredCutoverResponses('metric:manage') } },
  '/api/metrics/template-bindings/{type}/{id}/collect/{key}': { get: { operationId: 'getMetricTemplateCollectionTask',
    security: [{ bearerAuth: [] }],
    parameters: [...parameters, { name: 'key', in: 'path', required: true, schema: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' } }],
    description: 'Authoritative read of one immediate-collection task for this principal and resource. `samples` are only the samples that task\'s own job committed, with their immutable id/metric/unit/value/observed_at/quality, so a completed task with no samples never reads as a successful collection. `absent` proves no task with that key exists for this principal, so a client must query rather than resend. Requires live read access, re-read after the row.',
    responses: { '200': response('TemplateCollectResponse'), ...errors } } },
};
