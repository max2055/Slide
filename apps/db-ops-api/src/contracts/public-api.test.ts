import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { listAdapterCapabilities } from '../adapters/capability-matrix.js';
import { publicInstanceDto } from '../security/public-dto.js';
import {
  AdapterCapabilitiesResponseSchema,
  DatabaseInstanceSchema,
  DatabaseInstancesResponseSchema,
  HealthResponseSchema,
  LinuxHostEvidenceSchema,
  HostedInstancesResponseSchema,
  InstanceHostEvidenceResponseSchema,
  InstanceHostsResponseSchema,
  OkResponseSchema,
  ReplaceInstanceHostsBodySchema,
  ReplaceInstanceHostsResponseSchema,
  ServerDiagnosticsSchema,
  CollectServerDiagnosticsResponseSchema,
  NetworkDeviceRelationInputSchema,
  NetworkDeviceTestConnectionRequestSchema,
  NetworkDeviceTestConnectionResponseSchema,
  LLMConnectionTestRequestSchema,
  LLMModelDiscoveryRequestSchema,
} from './public-api.js';
import { buildClientTypes, buildOpenApiDocument } from './generate-public-api.js';
import { registerTemplateAuthoringRoutes } from '../metrics/templates/authoring-routes.js';
import { registerMetricTemplateRoutes } from '../metrics/templates/routes.js';

describe('generated public API contract', () => {
  it('MAX-400 keeps exact counter strings through the Fastify response serializer', async () => {
    const section = { source: ['fixture'], collectedAt: '2026-11-12T00:00:00Z', quality: 'good' as const };
    const evidence = { schemaVersion: 1, serverId: 400, collectedAt: section.collectedAt, expiresAt: section.collectedAt,
      quality: 'good', truncated: false, gaps: [],
      metrics: { ...section, values: { network_rx_bytes: '9007199254740993', disk_read_bytes: '9007199254741504', top_processes_cpu: 812.5 } },
      filesystems: { ...section, items: [] }, systemLogs: { ...section, entries: [] }, physicalFiles: { ...section, items: [] } };
    expect(Value.Check(LinuxHostEvidenceSchema, evidence)).toBe(true);
    const app = Fastify();
    try {
      app.get('/', { schema: { response: { 200: LinuxHostEvidenceSchema } } }, async () => evidence);
      const response = await app.inject({ method: 'GET', url: '/' });
      expect(response.statusCode).toBe(200);
      expect(response.json().metrics.values).toEqual(evidence.metrics.values);
      expect(Value.Check(LinuxHostEvidenceSchema, { ...evidence, metrics: { ...evidence.metrics, values: { bad: 'NaN' } } })).toBe(false);
    } finally { await app.close(); }
  });

  it('documents protected observations with durable gauges and process-local timings', () => {
    const document = buildOpenApiDocument() as any;
    const operation = document.paths['/api/platform/observations']?.get;
    expect(operation?.security).toEqual([{ bearerAuth: [] }]);
    expect(operation?.responses['403']).toBeDefined();
    expect(operation?.description).toContain('process-local');
    expect(document.components.schemas.QueueObservation.properties.quality).toBeDefined();
    expect(buildClientTypes()).toContain('export interface QueueObservation');
  });
  it('documents archived event transition retirement and retains recovery request schema', () => {
    const document = buildOpenApiDocument() as any;
    for (const action of ['investigate', 'resolve', 'verify-recovery', 'close']) {
      const op = document.paths[`/api/alerts/events/{id}/${action}`]?.post;
      expect(op?.deprecated).toBe(true);
      expect(op?.responses).not.toHaveProperty('200');
      expect(op?.responses['409']?.content?.['application/json']?.schema?.properties?.error?.const).toBe('SLIDE_MONITORING_CUTOVER');
    }
    expect(document.paths['/api/alerts/events/{id}/verify-recovery'].post.description).toContain('manual');
    expect(document.paths['/api/alerts/events/{id}/close'].post.description).toContain('confirmation');
    expect(document.components.schemas.EventRecoveryConfirmationRequest.properties.reason).toMatchObject({ type: 'string', minLength: 1, maxLength: 1024, pattern: '\\S' });
  });
  it('accepts actual health and adapter capability responses', () => {
    expect(Value.Check(HealthResponseSchema, { status: 'ok', timestamp: new Date().toISOString() })).toBe(true);
    expect(Value.Check(AdapterCapabilitiesResponseSchema, { adapters: listAdapterCapabilities() })).toBe(true);
  });

  it('accepts redacted instance DTOs and rejects missing credential metadata', () => {
    const dto = publicInstanceDto({
      id: 1, name: 'primary', db_type: 'mysql', host: '127.0.0.1', port: 3306,
      database_name: 'slide', health_status: 'healthy', health_score: 100, status: 'active',
      created_at: '2026-07-23T00:00:00.000Z', password_encrypted: 'ciphertext',
    });
    expect(Value.Check(DatabaseInstanceSchema, dto)).toBe(true);
    expect(Value.Check(DatabaseInstanceSchema, { ...dto, hasCredential: undefined })).toBe(false);
    expect(dto).not.toHaveProperty('password_encrypted');
  });

  it('accepts persisted error health status in the Fastify instance response contract', async () => {
    const dto = publicInstanceDto({
      id: 2, name: 'broken', db_type: 'mysql', host: '127.0.0.1', port: 3306,
      database_name: 'slide', health_status: 'error', health_score: 0, status: 'error',
      created_at: '2026-07-23T00:00:00.000Z', password_encrypted: 'ciphertext',
    });
    expect(Value.Check(DatabaseInstanceSchema, dto)).toBe(true);

    const app = Fastify();
    app.get('/', { schema: { response: { 200: DatabaseInstanceSchema } } }, async () => dto);
    const response = await app.inject({ method: 'GET', url: '/' });
    await app.close();
    expect(response.statusCode).toBe(200);
  });

  it('generates deterministic documented operations and frontend types', () => {
    const document = buildOpenApiDocument() as any;
    expect(Object.keys(document.paths).sort()).toEqual([
      '/api/adapters/capabilities',
      '/api/ai/analysis/{id}/evidence',
      '/api/ai/analysis/{id}/investigation',
      '/api/alerts',
      '/api/alerts/dependencies',
      '/api/alerts/dependencies/operations/{key}',
      '/api/alerts/dependencies/resources',
      '/api/alerts/dependencies/{id}',
      '/api/alerts/events',
      '/api/alerts/events/investigations',
      '/api/alerts/events/stats',
      '/api/alerts/events/{id}/close',
      '/api/alerts/events/{id}/investigate',
      '/api/alerts/events/{id}/investigation',
      '/api/alerts/events/{id}/resolve',
      '/api/alerts/events/{id}/verify-recovery',
      '/api/alerts/{id}/investigation',
      '/api/cron/jobs/{id}',
      '/api/cron/jobs/{id}/run',
      '/api/cron/jobs/{id}/runs',
      '/api/cron/jobs/{id}/runs/{runId}',
      '/api/cron/scripts/test',
      '/api/database/instances',
      '/api/database/instances/{id}',
      '/api/database/instances/{id}/host-evidence',
      '/api/database/instances/{id}/hosts',
      '/api/database/instances/{id}/hosts/{serverId}',
      '/api/health',
      '/api/health/ready',
      '/api/investigation-budget',
      '/api/investigation-policies',
      '/api/investigation-profiles',
      '/api/investigation-usage',
      '/api/investigations',
      '/api/investigations/drafts',
      '/api/investigations/entry-facts',
      '/api/investigations/{id}',
      '/api/investigations/{id}/context-facts',
      '/api/investigations/{id}/events',
      '/api/investigations/{id}/evidence/{eid}',
      '/api/investigations/{id}/facts',
      '/api/investigations/{id}/feedback',
      '/api/investigations/{id}/messages',
      '/api/investigations/{id}/platform-events',
      '/api/investigations/{id}/requests/{requestId}/cancel',
      '/api/investigations/{id}/results',
      '/api/investigations/{id}/retest',
      '/api/investigations/{id}/runs',
      '/api/investigations/{id}/scope',
      '/api/investigations/{id}/workflow',
      '/api/llm/models',
      '/api/llm/test',
      '/api/logs/availability',
      '/api/metrics/config/resources/{type}/{id}/migration',
      '/api/metrics/config/resources/{type}/{id}/recommendations',
      '/api/metrics/config/resources/{type}/{id}/status',
      '/api/metrics/configuration-history/{type}/{id}/{revision}',
      '/api/metrics/discovery/{type}/{id}',
      '/api/metrics/discovery/{type}/{id}/stop',
      '/api/metrics/latest',
      '/api/metrics/observations',
      '/api/metrics/policy/groups',
      '/api/metrics/study/capacity',
      '/api/metrics/study/catalog',
      '/api/metrics/study/dimensions',
      '/api/metrics/study/replay',
      '/api/metrics/study/trend',
      '/api/metrics/template-bindings/{type}/{id}',
      '/api/metrics/template-bindings/{type}/{id}/apply',
      '/api/metrics/template-bindings/{type}/{id}/collect',
      '/api/metrics/template-bindings/{type}/{id}/collect/{key}',
      '/api/metrics/template-bindings/{type}/{id}/effective-triggers',
      '/api/metrics/template-bindings/{type}/{id}/operations/{key}',
      '/api/metrics/template-bindings/{type}/{id}/preview',
      '/api/metrics/template-bindings/{type}/{id}/probe',
      '/api/metrics/template-bindings/{type}/{id}/trial',
      '/api/metrics/template-bindings/{type}/{id}/unbind-preview',
      '/api/metrics/template-events/{eventId}',
      '/api/metrics/template-events/{eventId}/acknowledge',
      '/api/metrics/template-events/{eventId}/close',
      '/api/metrics/template-governance/batches',
      '/api/metrics/template-governance/batches/{id}',
      '/api/metrics/template-governance/batches/{id}/{type}/{resourceId}',
      '/api/metrics/template-governance/preview',
      '/api/metrics/template-governance/resources',
      '/api/metrics/template-governance/templates/{id}/diff',
      '/api/metrics/template-governance/templates/{id}/inheritance',
      '/api/metrics/templates',
      '/api/metrics/templates/capabilities',
      '/api/metrics/templates/library',
      '/api/metrics/templates/{templateId}/copy',
      '/api/metrics/templates/{templateId}/discovery-preview',
      '/api/metrics/templates/{templateId}/draft',
      '/api/metrics/templates/{templateId}/editor',
      '/api/metrics/templates/{templateId}/item',
      '/api/metrics/templates/{templateId}/name',
      '/api/metrics/templates/{templateId}/publish',
      '/api/metrics/templates/{templateId}/repin',
      '/api/metrics/templates/{templateId}/save',
      '/api/metrics/templates/{templateId}/triggers',
      '/api/metrics/templates/{templateId}/triggers/delete',
      '/api/metrics/templates/{templateId}/versions/{version}',
      '/api/metrics/templates/{templateId}/versions/{version}/triggers',
      '/api/monitoring/hertzbeat/capabilities',
      '/api/monitoring/hertzbeat/events',
      '/api/monitoring/hertzbeat/events/{kind}/{id}',
      '/api/monitoring/hertzbeat/events/{kind}/{id}/investigation',
      '/api/network-devices',
      '/api/network-devices/test-connection',
      '/api/network-devices/{id}',
      '/api/network-devices/{id}/backup-schedule',
      '/api/network-devices/{id}/capabilities',
      '/api/network-devices/{id}/config-backups',
      '/api/network-devices/{id}/config-backups/{backupId}',
      '/api/network-devices/{id}/config-backups/{backupId}/diff',
      '/api/network-devices/{id}/interfaces',
      '/api/network-devices/{id}/metrics',
      '/api/network-devices/{id}/probe',
      '/api/network-devices/{id}/relations',
      '/api/notification/deliveries',
      '/api/operations/action-executions/{id}',
      '/api/operations/action-executions/{id}/cancel',
      '/api/operations/action-executions/{id}/reconcile',
      '/api/operations/action-executions/{id}/verification',
      '/api/operations/action-executions/{id}/verification/versions/{version}',
      '/api/operations/action-plans/{id}/versions/{version}/execute',
      '/api/operations/actions/drafts',
      '/api/operations/actions/plans',
      '/api/operations/actions/plans/{id}',
      '/api/operations/actions/plans/{id}/review',
      '/api/operations/actions/plans/{id}/submit',
      '/api/operations/actions/plans/{id}/versions',
      '/api/operations/attention',
      '/api/operations/attention/{id}',
      '/api/operations/attention/{id}/overrides',
      '/api/operations/baselines',
      '/api/operations/baselines/{id}',
      '/api/operations/knowledge',
      '/api/operations/knowledge/prepare',
      '/api/operations/knowledge/{id}',
      '/api/operations/knowledge/{id}/bind',
      '/api/operations/knowledge/{id}/review',
      '/api/operations/knowledge/{id}/submit',
      '/api/operations/knowledge/{id}/watch',
      '/api/operations/knowledge/{id}/withdraw',
      '/api/operations/relations',
      '/api/operations/relations/{id}/review',
      '/api/operations/relations/{id}/revisions',
      '/api/operations/resources/{type}/{id}/relations',
      '/api/platform/observations',
      '/api/platform/self-check',
      '/api/platform/status',
      '/api/platform/system-events',
      '/api/platform/system-events/{id}',
      '/api/platform/system-events/{id}/investigation',
      '/api/platform/system-events/{id}/verifications',
      '/api/resources',
      '/api/resources/metrics/summary',
      '/api/resources/overview',
      '/api/resources/{kind}/hertzbeat/monitoring-summary',
      '/api/resources/{kind}/{id}/hertzbeat/metrics',
      '/api/resources/{kind}/{id}/hertzbeat/metrics/query',
      '/api/resources/{type}/{id}/diagnose',
      '/api/resources/{type}/{id}/diagnose-agent',
      '/api/resources/{type}/{id}/observations',
      '/api/resources/{type}/{id}/overview',
      '/api/servers/{id}/collect-diagnostics',
      '/api/servers/{id}/diagnostics',
      '/api/servers/{id}/instances',
    ]);
    const eventInvestigation = document.paths['/api/alerts/events/{id}/investigation'].get;
    const eventInvestigations = document.paths['/api/alerts/events/investigations'].get;
    expect(eventInvestigation.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/EventInvestigationResponse');
    expect(eventInvestigations.parameters[0]).toMatchObject({ name: 'ids', explode: false, schema: { minItems: 1, maxItems: 20, uniqueItems: true } });
    expect(eventInvestigations.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/EventInvestigationsResponse');
    expect(buildClientTypes()).toContain('export type EventInvestigationsResponse');
    expect(document.paths['/api/metrics/config/resources/{type}/{id}/activate']).toBeUndefined();
    expect(document.paths['/api/metrics/config/resources/{type}/{id}/operations/{key}']).toBeUndefined();
    expect(document.paths['/api/operations/knowledge'].post.security).toEqual([{ bearerAuth: [] }]);
    expect(document.paths['/api/operations/knowledge'].post.requestBody.content['application/json'].schema.$ref).toBe('#/components/schemas/OperationsCaseCandidate');
    expect(document.paths['/api/operations/actions/execute']).toBeUndefined();
    expect(buildClientTypes()).toContain('export type OperationsCaseCandidate');
    expect(document.paths['/api/health/ready'].get.security).toEqual([]);
    expect(document.paths['/api/health/ready'].get.responses['503']).toBeDefined();
    expect(buildClientTypes()).toContain('export interface InfrastructureReadiness { ready: boolean; }');
    expect(buildClientTypes()).toContain('export interface DatabaseInstance');
    expect(buildClientTypes()).toContain("health_status: 'healthy' | 'warning' | 'critical' | 'unknown' | 'error';");
    expect(buildClientTypes()).toContain('export interface InstanceHostEvidenceResponse');
    expect(buildClientTypes()).toContain('export interface FilesystemEvidence');
    expect(buildClientTypes()).toContain('export interface JournalEvidence');
    expect(buildClientTypes()).toContain('export interface PhysicalFileEvidence');
    expect(buildClientTypes()).toContain('export interface DiagnosticGap');
    expect(buildClientTypes()).toContain('export interface ServerDiagnostics');
    expect(buildClientTypes()).toContain('export interface CollectServerDiagnosticsResponse');
    expect(buildClientTypes()).toContain('export interface LLMConnectionTestRequest');
    expect(buildClientTypes()).toContain('export interface LLMModelDiscoveryRequest');
    expect(buildClientTypes()).toBe(buildClientTypes());
  });

  it('documents every registered native-template route and loses none', async () => {
    const document = buildOpenApiDocument() as any;
    // Derive the surface from the real registration, not from a second list: a
    // route that exists but is undocumented (or the reverse) fails here.
    const app = Fastify();
    // Fastify also exposes an implicit HEAD route for every GET; only the
    // documented methods count.
    const registered = new Set<string>();
    app.addHook('onRoute', route => {
      if (route.method === 'GET' || route.method === 'POST') registered.add(route.url.replace(/:(\w+)/g, '{$1}'));
    });
    await registerMetricTemplateRoutes(app, async () => undefined);
    await registerTemplateAuthoringRoutes(app, async () => undefined);
    const {registerTemplateTriggerRoutes}=await import('../metrics/triggers/routes.js');
    await registerTemplateTriggerRoutes(app,async()=>undefined);
    const {registerTemplateGovernanceRoutes}=await import('../metrics/templates/governance-routes.js');
    const {registerDiscoveryRoutes}=await import('../metrics/templates/discovery-routes.js');
    await registerTemplateGovernanceRoutes(app,async()=>undefined);
    await registerDiscoveryRoutes(app,async()=>undefined);
    const {registerResourceTriggerRead}=await import('../metrics/triggers/resource-detail-routes.js');
    await registerResourceTriggerRead(app,async()=>undefined);
    await app.ready();
    await app.close();
    expect([...registered].sort()).toEqual([
      '/api/metrics/configuration-history/{type}/{id}/{revision}',
      '/api/metrics/discovery/{type}/{id}',
      '/api/metrics/discovery/{type}/{id}/stop',
      '/api/metrics/template-bindings/{type}/{id}',
      '/api/metrics/template-bindings/{type}/{id}/apply',
      '/api/metrics/template-bindings/{type}/{id}/collect',
      '/api/metrics/template-bindings/{type}/{id}/collect/{key}',
      '/api/metrics/template-bindings/{type}/{id}/effective-triggers',
      '/api/metrics/template-bindings/{type}/{id}/operations/{key}',
      '/api/metrics/template-bindings/{type}/{id}/preview',
      '/api/metrics/template-bindings/{type}/{id}/probe',
      '/api/metrics/template-bindings/{type}/{id}/trial',
      '/api/metrics/template-bindings/{type}/{id}/unbind-preview',
      '/api/metrics/template-events/{eventId}',
      '/api/metrics/template-events/{eventId}/acknowledge',
      '/api/metrics/template-events/{eventId}/close',
      '/api/metrics/template-governance/batches',
      '/api/metrics/template-governance/batches/{id}',
      '/api/metrics/template-governance/batches/{id}/{type}/{resourceId}',
      '/api/metrics/template-governance/preview',
      '/api/metrics/template-governance/resources',
      '/api/metrics/template-governance/templates/{id}/diff',
      '/api/metrics/template-governance/templates/{id}/inheritance',
      '/api/metrics/templates',
      '/api/metrics/templates/capabilities',
      '/api/metrics/templates/library',
      '/api/metrics/templates/{templateId}/copy',
      '/api/metrics/templates/{templateId}/discovery-preview',
      '/api/metrics/templates/{templateId}/draft',
      '/api/metrics/templates/{templateId}/editor',
      '/api/metrics/templates/{templateId}/item',
      '/api/metrics/templates/{templateId}/name',
      '/api/metrics/templates/{templateId}/publish',
      '/api/metrics/templates/{templateId}/repin',
      '/api/metrics/templates/{templateId}/save',
      '/api/metrics/templates/{templateId}/triggers',
      '/api/metrics/templates/{templateId}/triggers/delete',
      '/api/metrics/templates/{templateId}/versions/{version}',
      '/api/metrics/templates/{templateId}/versions/{version}/triggers',
    ]);
    const documented = Object.keys(document.paths).filter(path => (path.startsWith('/api/metrics/template') || path.startsWith('/api/metrics/configuration-history/') || path.startsWith('/api/metrics/discovery/'))).sort();
    expect(documented).toEqual([...registered].sort());

    const operation = (path: string, method: 'get' | 'post') => document.paths[path][method];
    const resourceParameters = ['type', 'id'].map(name => [name, 'path', true]);
    const catalog = operation('/api/metrics/templates', 'get');
    expect(catalog.operationId).toBe('listMetricTemplates');
    expect(catalog.security).toEqual([{ bearerAuth: [] }]);
    expect(catalog.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/TemplateCatalog');
    expect(catalog.responses).toHaveProperty('403');

    const version = operation('/api/metrics/templates/{templateId}/versions/{version}', 'get');
    expect(version.operationId).toBe('getMetricTemplateVersion');
    expect(version.parameters.map((parameter: any) => [parameter.name, parameter.in, parameter.required]))
      .toEqual([['templateId', 'path', true], ['version', 'path', true]]);
    expect(version.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/TemplateVersionDetail');
    expect(version.responses).toHaveProperty('404');

    const repin = operation('/api/metrics/templates/{templateId}/repin', 'post');
    expect(repin.operationId).toBe('repinMetricTemplateVersion');
    expect(repin.deprecated).toBe(true);
    expect(repin.security).toEqual([{ bearerAuth: [] }]);
    expect(repin.requestBody.content['application/json'].schema.$ref).toBe('#/components/schemas/TemplateRepinBody');
    expect(repin.responses).not.toHaveProperty('200');
    expect(repin.responses['409'].content['application/json'].schema.properties.error.const).toBe('SLIDE_MONITORING_CUTOVER');

    const status = operation('/api/metrics/template-bindings/{type}/{id}', 'get');
    expect(status.operationId).toBe('getMetricTemplateBinding');
    expect(status.parameters.map((parameter: any) => [parameter.name, parameter.in, parameter.required]))
      .toEqual(resourceParameters);
    expect(status.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/TemplateBindingStatus');

    const flow: Array<[string, string, string]> = [
      ['preview', 'previewMetricTemplateBinding', 'TemplateBindingRequest'],
      ['trial', 'trialMetricTemplateBinding', 'TemplateTrialRequest'],
      ['apply', 'applyMetricTemplateBinding', 'TemplateBindingApplyRequest'],
      ['probe', 'probeMetricTemplateBindingCapabilities', 'TemplateBindingRequest'],
      ['unbind-preview', 'previewMetricTemplateUnbind', 'TemplateUnbindPreviewRequest'],
      ['collect', 'collectMetricTemplateBindingNow', 'TemplateCollectRequest'],
    ];
    for (const [suffix, operationId, request] of flow) {
      const route = operation(`/api/metrics/template-bindings/{type}/{id}/${suffix}`, 'post');
      expect(route.operationId).toBe(operationId);
      expect(route.deprecated).toBe(true);
      expect(route.security).toEqual([{ bearerAuth: [] }]);
      expect(route.parameters.map((parameter: any) => [parameter.name, parameter.in, parameter.required]))
        .toEqual(resourceParameters);
      expect(route.requestBody.content['application/json'].schema.$ref).toBe(`#/components/schemas/${request}`);
      expect(route.responses).not.toHaveProperty('200');
      expect(route.responses).toHaveProperty('403');
      expect(route.responses['409'].content['application/json'].schema.properties.error.const).toBe('SLIDE_MONITORING_CUTOVER');
    }

    // Cross-check every POST path under template/discovery/template-governance/template-events in OpenAPI:
    // all of them are retired in production (installLegacyMetricWriteRetirement) and must NOT advertise 200.
    for (const path of documented) {
      const postOp = document.paths[path]?.post;
      if (!postOp) continue;
      expect(postOp.deprecated, `POST ${path} deprecated`).toBe(true);
      expect(postOp.responses, `POST ${path} no 200`).not.toHaveProperty('200');
      expect(
        postOp.responses['409']?.content?.['application/json']?.schema?.properties?.error?.const,
        `POST ${path} 409 cutover`,
      ).toBe('SLIDE_MONITORING_CUTOVER');
    }

    // Cron draft SQL test endpoint is also retired with DATABASE_INVESTIGATION_ONLY.
    const cronDraftTest = document.paths['/api/cron/scripts/test'].post;
    expect(cronDraftTest.deprecated).toBe(true);
    expect(cronDraftTest.responses).not.toHaveProperty('200');
    expect(cronDraftTest.responses['409'].content['application/json'].schema.properties.error.const).toBe('DATABASE_INVESTIGATION_ONLY');

    const collectTask = operation('/api/metrics/template-bindings/{type}/{id}/collect/{key}', 'get');
    expect(collectTask.operationId).toBe('getMetricTemplateCollectionTask');
    expect(collectTask.parameters.map((parameter: any) => [parameter.name, parameter.in, parameter.required]))
      .toEqual([['type', 'path', true], ['id', 'path', true], ['key', 'path', true]]);
    expect(collectTask.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/TemplateCollectResponse');

    // The generated client carries the same shapes a UI would import.
    const client = buildClientTypes();
    for (const name of ['TemplateCatalog', 'TemplateVersionDetail', 'TemplateRepinResponse', 'TemplateBindingStatus',
      'TemplateBindingPreview', 'TemplateTrialResponse', 'TemplateBindingApplyResponse',
      'TemplateBindingRequest', 'TemplateTrialRequest', 'TemplateBindingApplyRequest',
      'TemplateCollectRequest', 'TemplateCollectResponse']) {
      expect(client, name).toContain(`export type ${name} = `);
    }
  });

  it('documents LLM management permission, saved destination binding and probe limits', () => {
    const document = buildOpenApiDocument() as any;
    for (const path of ['/api/llm/test', '/api/llm/models']) {
      expect(document.paths[path].post.description).toContain('llm:manage');
      expect(document.paths[path].post.responses).toHaveProperty('403');
      expect(document.paths[path].post.responses).toHaveProperty('409');
      expect(document.paths[path].post.responses).toHaveProperty('429');
    }
    expect(Value.Check(LLMConnectionTestRequestSchema, { providerName: 'private' })).toBe(true);
    expect(Value.Check(LLMModelDiscoveryRequestSchema, { providerName: 'private', baseURL: 'http://localhost:11434/v1' })).toBe(true);
    expect(Value.Check(LLMConnectionTestRequestSchema, { providerName: 'private', apiKey: 'x'.repeat(4097) })).toBe(false);
    expect(Value.Check(LLMModelDiscoveryRequestSchema, { providerName: 'private' })).toBe(false);
  });

  it('documents optional SSH host-key probing and the server-only relation boundary', () => {
    expect(Value.Check(NetworkDeviceTestConnectionRequestSchema, {
      host: '192.0.2.10', version: 3, snmpPort: 161, sshPort: 22,
      snmpv3: { username: 'monitor', securityLevel: 'authPriv', authProtocol: 'SHA', authSecret: '12345678', privacyProtocol: 'AES', privacySecret: '12345678' },
      ssh: { credentialType: 'password', username: 'readonly', credentialValue: 'secret', hostKeyFingerprint: `SHA256:${'A'.repeat(43)}` },
    })).toBe(true);
    expect(Value.Check(NetworkDeviceTestConnectionRequestSchema, {
      mode: 'ssh', host: '192.0.2.10', sshPort: 22,
      ssh: { credentialType: 'password', username: 'readonly', credentialValue: 'secret' },
    })).toBe(true);
    expect(Value.Check(NetworkDeviceTestConnectionResponseSchema, { success: true, ssh: { verified: true } })).toBe(true);
    expect(Value.Check(NetworkDeviceRelationInputSchema, { target: { type: 'server', id: 3 }, relationType: 'connected_to' })).toBe(true);
    expect(Value.Check(NetworkDeviceRelationInputSchema, { target: { type: 'instance', id: 11 }, relationType: 'serves' })).toBe(false);
  });

  it('types complete host freshness, filesystems, journals, physical files, roles, and gaps', () => {
    const collectedAt = '2026-08-10T00:00:00.000Z';
    const response = {
      schemaVersion: 1,
      subject: { type: 'instance', id: 10 },
      collectedAt,
      database: {
        instance: { id: 10, name: 'orders', db_type: 'mysql' },
        realtimeMetrics: null,
        metricHistory: [], alerts: [], logs: [], slowQueries: [],
      },
      storage: [{ path: '/data/orders.db', kind: 'data-file', source: 'mysql', hostInspectable: true }],
      hosts: [{
        server: {
          serverId: 20, role: 'primary', host: 'db-a', port: 22, label: 'DB A', osType: 'RHEL 8',
          status: 'online', collectionEnabled: true, validFrom: collectedAt,
        },
        evidence: {
          schemaVersion: 1, serverId: 20, collectedAt, expiresAt: '2026-08-10T00:05:00.000Z',
          quality: 'partial', truncated: false,
          metrics: { source: ['procfs'], collectedAt, quality: 'good', values: { cpu: 12 } },
          filesystems: {
            source: ['df'], collectedAt, quality: 'good', items: [{
              mount: '/data', device: '/dev/mapper/data', fsType: 'xfs', sizeBytes: 1000,
              usedBytes: 750, availableBytes: 250, usagePercent: 75,
              inodeTotal: 100, inodeUsed: 20, inodeAvailable: 80, inodeUsagePercent: 20,
            }],
          },
          systemLogs: {
            source: ['journald'], collectedAt, quality: 'partial', reason: 'SYSTEM_LOG_SOURCE_PARTIAL',
            entries: [{ timestamp: collectedAt, severity: 'warning', unit: 'mysqld.service', identifier: 'mysqld', pid: '10', message: 'I/O warning' }],
          },
          physicalFiles: {
            source: ['stat'], collectedAt, quality: 'good', items: [{
              path: '/data/orders.db', quality: 'good', sizeBytes: 100,
            }],
          },
          gaps: [{ section: 'systemLogs', reason: 'SYSTEM_LOG_SOURCE_PARTIAL' }],
        },
      }],
      gaps: [{
        scope: 'host', section: 'hostEvidence', code: 'SSH_COMMAND_TIMEOUT',
        resource: { type: 'server', id: 20 },
      }],
    };

    expect(Value.Check(InstanceHostEvidenceResponseSchema, response)).toBe(true);
    const missingFreshness = structuredClone(response);
    delete (missingFreshness.hosts[0].evidence.systemLogs as any).collectedAt;
    expect(Value.Check(InstanceHostEvidenceResponseSchema, missingFreshness)).toBe(false);
  });

  it('serializes the template flow responses without dropping a documented field', async () => {
    // A response schema that strips fields would silently break the page; a real
    // registration plus one representative payload proves the round trip.
    const status = {
      source: 'template', revision: 5,
      application: { status: 'pending', applied_revision: 4, reported_at: '2026-10-29T15:00:00.000Z', error_code: null },
      template_pins: [{ template_id: 'tpl', version: 2, content_hash: `sha256:${'a'.repeat(64)}` }],
      pending: { base_revision: 4, target_revision: 5, resolution_identity: `sha256:${'d'.repeat(64)}`,
        plan: { kind: 'template_collection_plan',
          settings: { enabled: true, interval_ms: 300000, timeout_ms: 5000, stale_after_ms: 900000,
            max_counter_gap_ms: 900000, max_rows: 1000, max_concurrency: 1, max_series_per_resource: 100 },
          parameters: [], releases: [{ nested: [1, 2] }], excluded: [] },
        decided_at: '2026-10-29T15:00:00.000Z', operation_key: 'contract-pending' },
      configuration: { overrides: { interval_ms: { mode: 'set', value: 30000 }, metrics: { 'db.uptime_seconds@1.0.0': 'disable' } }, group_id: null },
      effective: { revision: 4, resolution_identity: `sha256:${'b'.repeat(64)}` },
      published_at: '2026-10-29T15:00:00.000Z',
    };
    const preview = {
      template: true, resource: { type: 'instance', id: 1 }, revision: 4,
      resolution_identity: `sha256:${'a'.repeat(64)}`, executable: true,
      settings: { enabled: true, interval_ms: 300000, timeout_ms: 5000, stale_after_ms: 900000,
        max_counter_gap_ms: 900000, max_rows: 1000, max_concurrency: 1, max_series_per_resource: 100 },
      parameters: [{ pin: { template_id: 'tpl', version: 1, content_hash: `sha256:${'a'.repeat(64)}` },
        parameters: [{ name: 'interval_ms', type: 'integer', default: 300000, override: null, effective: 300000, source: 'default' }] }],
      releases: [{ release: { id: 'mysql-basic', version: '2.0.0', digest: `sha256:${'c'.repeat(64)}` },
        release_ref: 'mysql-basic@2.0.0', interval_ms: 300000, timeout_ms: 5000, collector_ids: ['status'],
        metric_keys: ['db.uptime_seconds@1.0.0'], requests_per_hour_estimate: 12,
        applicability: [{ attribute: 'db.version', value: '9.6.0', supported_values: ['9.6.0'], status: 'supported' }] }],
      items: [{ template_id: 'tpl', item_id: 'uptime', item_version: 1,
        canonical_metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' }, unit: 's', dimensions: {},
        release: { id: 'mysql-basic', version: '2.0.0', digest: `sha256:${'c'.repeat(64)}` },
        release_ref: 'mysql-basic@2.0.0', collector_id: 'status', implementation_id: 'mysql-status',
        enabled: true, decision: 'collect', capability: 'supported' }],
      excluded: [], budget: { estimate: true, request_unit: 'logical_reads', estimated_series_upper_bound: 1,
        max_series_per_resource: 100, requests_per_hour_estimate: 12 },
      plan: { kind: 'template_collection_plan', internal: true, persisted: false, applied: false, executable: true,
        identity: `sha256:${'a'.repeat(64)}`, resource: { type: 'instance', id: '1' }, revision: 4,
        settings: { enabled: true, interval_ms: 300000, timeout_ms: 5000, stale_after_ms: 900000,
          max_counter_gap_ms: 900000, max_rows: 1000, max_concurrency: 1, max_series_per_resource: 100 },
        parameters: [], releases: [{ steps: [{ items: [{ nested: 'kept' }] }] }], excluded: [],
        budget: { estimate: true, request_unit: 'logical_reads', estimated_series_upper_bound: 1,
          max_series_per_resource: 100, requests_per_hour_estimate: 12 } },
    };
    const stubs = { status: async () => status, preview: async () => preview, trial: async () => ({}), apply: async () => ({}) };
    const app = Fastify();
    await registerMetricTemplateRoutes(app, async request => {
      // The pre-handler is the only place the platform attaches the authenticated actor.
      (request as unknown as { user?: unknown }).user = {
        userId: 1, username: 'contract', roles: ['admin'], permissions: ['*'], sessionVersion: 1,
        instanceScopes: {}, requestId: 'contract-test',
      };
    }, stubs as never);
    try {
      const response = await app.inject({ method: 'GET', url: '/api/metrics/template-bindings/instance/1' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(status);
      const body = { expected_revision: 4, template_pins: [{ template_id: 'tpl', version: 1, content_hash: `sha256:${'a'.repeat(64)}` }] };
      const previewed = await app.inject({ method: 'POST', url: '/api/metrics/template-bindings/instance/1/preview', payload: body });
      expect(previewed.statusCode).toBe(200);
      expect(previewed.json()).toEqual(preview);
    } finally { await app.close(); }
  });

  it('compiles all response schemas in Fastify', async () => {
    const app = Fastify();
    app.get('/health', { schema: { response: { 200: HealthResponseSchema } } }, async () => ({ status: 'ok', timestamp: new Date().toISOString() }));
    app.get('/capabilities', { schema: { response: { 200: AdapterCapabilitiesResponseSchema } } }, async () => ({ adapters: listAdapterCapabilities() }));
    app.get('/instances', { schema: { response: { 200: DatabaseInstancesResponseSchema } } }, async () => []);
    app.get('/instance-hosts', { schema: { response: { 200: InstanceHostsResponseSchema } } }, async () => ({ hosts: [] }));
    app.get('/instance-host-evidence', { schema: { response: { 200: InstanceHostEvidenceResponseSchema } } }, async () => ({
      schemaVersion: 1,
      subject: { type: 'instance', id: 1 },
      collectedAt: new Date().toISOString(),
      database: { instance: null, realtimeMetrics: null, metricHistory: [], alerts: [], logs: [], slowQueries: [] },
      storage: [], hosts: [], gaps: [],
    }));
    app.put('/instance-hosts', { schema: { body: ReplaceInstanceHostsBodySchema, response: { 200: ReplaceInstanceHostsResponseSchema } } }, async () => ({ ok: true, hosts: [] }));
    app.delete('/instance-hosts', { schema: { response: { 200: OkResponseSchema } } }, async () => ({ ok: true }));
    app.get('/hosted-instances', { schema: { response: { 200: HostedInstancesResponseSchema } } }, async () => ({ instances: [] }));
    app.get('/server-diagnostics', { schema: { response: { 200: ServerDiagnosticsSchema } } }, async () => ({}));
    app.post('/server-diagnostics/collect', { schema: { response: { 200: CollectServerDiagnosticsResponseSchema } } }, async () => ({}));
    await expect(app.ready()).resolves.toBe(app);
    await app.close();
  });
});
