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
  InstanceRemovalResponseSchema,
  OkResponseSchema,
  ReplaceInstanceHostsBodySchema,
  ReplaceInstanceHostsResponseSchema,
  ServerDiagnosticsSchema,
  CollectServerDiagnosticsResponseSchema,
  NetworkDeviceMutationResponseSchema,
  NetworkDeviceRelationInputSchema,
  NetworkDeviceTestConnectionRequestSchema,
  NetworkDeviceTestConnectionResponseSchema,
  LLMConnectionTestRequestSchema,
  LLMModelDiscoveryRequestSchema,
} from './public-api.js';
import { buildClientTypes, buildOpenApiDocument } from './generate-public-api.js';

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
    expect(dto).toMatchObject({ hasCredential: true, credentialUsable: false });
    expect(Value.Check(DatabaseInstanceSchema, dto)).toBe(true);
    expect(Value.Check(DatabaseInstanceSchema, { ...dto, credentialUsable: true })).toBe(true);
    expect(Value.Check(DatabaseInstanceSchema, { ...dto, credentialUsable: 'yes' })).toBe(false);
    expect(Value.Check(DatabaseInstanceSchema, { ...dto, hasCredential: undefined })).toBe(false);
    expect(dto).not.toHaveProperty('password_encrypted');
  });

  it('accepts persisted error health status and serializes credentialUsable in the Fastify instance response contract', async () => {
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
    expect(response.json()).toMatchObject({ hasCredential: true, credentialUsable: false });
  });

  it('generates deterministic documented operations and frontend types', () => {
    const document = buildOpenApiDocument() as any;
    expect(Object.keys(document.paths).sort()).toEqual([
      '/api/adapters/capabilities',
      '/api/ai/analysis/{id}/evidence',
      '/api/ai/analysis/{id}/investigation',
      '/api/alerts/events/investigations',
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
      '/api/monitoring/hertzbeat/capabilities',
      '/api/monitoring/hertzbeat/events',
      '/api/monitoring/hertzbeat/events/sync-trigger',
      '/api/monitoring/hertzbeat/events/{kind}/{id}',
      '/api/monitoring/hertzbeat/events/{kind}/{id}/investigation',
      '/api/monitoring/hertzbeat/integration-incidents',
      '/api/monitoring/hertzbeat/tier2/monitors',
      '/api/monitoring/hertzbeat/tier2/monitors/{monitorId}/metrics',
      '/api/monitoring/hertzbeat/tier2/monitors/{monitorId}/metrics/query',
      '/api/monitoring/hertzbeat/tier2/summary',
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
    const integrationIncidents = document.paths['/api/monitoring/hertzbeat/integration-incidents'].get;
    expect(integrationIncidents.security).toEqual([{ bearerAuth: [] }]);
    expect(integrationIncidents.responses['200'].content['application/json'].schema.$ref)
      .toBe('#/components/schemas/HertzBeatIntegrationIncidentList');
    expect(integrationIncidents.responses['403']).toBeDefined();
    expect(buildClientTypes()).toContain('export type HertzBeatIntegrationIncidentList');
    const syncTrigger = document.paths['/api/monitoring/hertzbeat/events/sync-trigger'].post;
    expect(syncTrigger.security).toEqual([{ hertzBeatSyncWebhookBearerAuth: [] }]);
    expect(document.components.securitySchemes.hertzBeatSyncWebhookBearerAuth).toMatchObject({
      type: 'http',
      scheme: 'bearer',
    });
    expect(syncTrigger.responses['202'].content['application/json'].schema.properties.status.enum)
      .toEqual(['triggered', 'coalesced']);
    for (const code of ['400', '401', '404', '409', '413', '429', '503']) {
      expect(syncTrigger.responses[code]).toBeDefined();
    }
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
    expect(buildClientTypes()).toContain('credentialUsable?: boolean;');
    expect(buildClientTypes()).toContain("health_status: 'healthy' | 'warning' | 'critical' | 'unknown' | 'error';");
    expect(buildClientTypes()).toContain("lifecycle_state: 'available' | 'deleting' | 'deleted';");
    expect(document.paths['/api/database/instances/{id}'].delete.responses['503'].content['application/json'].schema.$ref).toBe('#/components/schemas/ErrorResponse');
    expect(buildClientTypes()).toContain('export interface InstanceHostEvidenceResponse');
    expect(buildClientTypes()).toContain('export interface FilesystemEvidence');
    expect(buildClientTypes()).toContain('export interface JournalEvidence');
    expect(buildClientTypes()).toContain('export interface PhysicalFileEvidence');
    expect(buildClientTypes()).toContain('export interface DiagnosticGap');
    expect(buildClientTypes()).toContain('export interface ServerDiagnostics');
    expect(buildClientTypes()).toContain('export interface CollectServerDiagnosticsResponse');
    expect(buildClientTypes()).toContain('export interface LLMConnectionTestRequest');
    expect(buildClientTypes()).toContain('export interface LLMModelDiscoveryRequest');
    expect(Value.Check(InstanceRemovalResponseSchema, { error: 'HERTZBEAT_ALERT_RULE_BOUND', lifecycle_state: 'available', reasons: ['HERTZBEAT_ALERT_RULE_BOUND'] })).toBe(true);
    expect(Value.Check(InstanceRemovalResponseSchema, { error: 'INSTANCE_REMOVAL_PENDING', lifecycle_state: 'deleting', reasons: [] })).toBe(true);
    expect(Value.Check(InstanceRemovalResponseSchema, { message: '删除成功', lifecycle_state: 'deleted' })).toBe(true);
    expect(Value.Check(InstanceRemovalResponseSchema, { error: 'BAD', lifecycle_state: 'unknown' })).toBe(false);
    expect(buildClientTypes()).toBe(buildClientTypes());
  });

  it('omits retired native-template routes from OpenAPI while keeping cron draft SQL retirement documented', async () => {
    const document = buildOpenApiDocument() as any;
    const retiredTemplatePaths = Object.keys(document.paths).filter(
      path => path.startsWith('/api/metrics/template') || path.startsWith('/api/metrics/configuration-history/') || path.startsWith('/api/metrics/discovery/'),
    );
    expect(retiredTemplatePaths).toEqual([]);

    // Cron draft SQL test endpoint remains retired with DATABASE_INVESTIGATION_ONLY.
    const cronDraftTest = document.paths['/api/cron/scripts/test'].post;
    expect(cronDraftTest.deprecated).toBe(true);
    expect(cronDraftTest.responses).not.toHaveProperty('200');
    expect(cronDraftTest.responses['409'].content['application/json'].schema.properties.error.const).toBe('DATABASE_INVESTIGATION_ONLY');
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

  it('documents NetworkDeviceMutationResponse for POST/PUT and preserves HertzBeat sync receipt through Fastify serialization (#1266)', async () => {
    const document = buildOpenApiDocument() as any;
    expect(document.paths['/api/network-devices'].post.responses['201'].content['application/json'].schema.$ref)
      .toBe('#/components/schemas/NetworkDeviceMutationResponse');
    expect(document.paths['/api/network-devices/{id}'].put.responses['200'].content['application/json'].schema.$ref)
      .toBe('#/components/schemas/NetworkDeviceMutationResponse');
    expect(document.paths['/api/network-devices/{id}'].get.responses['200'].content['application/json'].schema.$ref)
      .toBe('#/components/schemas/NetworkDevice');
    expect(buildClientTypes()).toContain('export interface NetworkDeviceHertzBeatMutation');
    expect(buildClientTypes()).toContain('export interface NetworkDeviceMutationResponse');

    const baseDevice = {
      id: 7,
      name: 'edge-1',
      label: null,
      host: '192.0.2.10',
      site: null,
      vendor: 'cisco' as const,
      model: null,
      os_version: null,
      serial_number: null,
      snmp_port: 161,
      ssh_port: 22,
      status: 'online' as const,
      last_check_at: null,
      collection_enabled: true,
      created_at: '2026-12-22T00:00:00.000Z',
      updated_at: '2026-12-22T00:00:00.000Z',
      hasSnmpCredential: true,
      hasSshCredential: false,
    };
    const withWarning = {
      ...baseDevice,
      hertzbeat: {
        monitorId: null,
        app: null,
        syncStatus: 'none' as const,
        ownership: 'none' as const,
        collectionInterval: 60,
        monitorHost: null,
        monitorPort: null,
        lastError: null,
        synced: false,
        warning: 'SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES',
      },
    };
    const withRotation = {
      ...baseDevice,
      vendor: 'huawei' as const,
      hertzbeat: {
        monitorId: 305,
        app: 'huawei_switch',
        syncStatus: 'synced' as const,
        ownership: 'managed' as const,
        collectionInterval: 60,
        monitorHost: '10.1.1.3',
        monitorPort: 1161,
        lastError: null,
        synced: true,
        bindingKeyRotated: true,
      },
    };
    expect(Value.Check(NetworkDeviceMutationResponseSchema, withWarning)).toBe(true);
    expect(Value.Check(NetworkDeviceMutationResponseSchema, withRotation)).toBe(true);
    expect(Value.Check(NetworkDeviceMutationResponseSchema, {
      ...withWarning,
      hertzbeat: { ...withWarning.hertzbeat, community: 'secret' },
    })).toBe(false);

    const app = Fastify();
    try {
      app.post('/net', { schema: { response: { 201: NetworkDeviceMutationResponseSchema } } }, async (_req, reply) =>
        reply.code(201).send({ ...withWarning, hertzbeat: { ...withWarning.hertzbeat, community: 'should-strip' } }));
      app.put('/net/:id', { schema: { response: { 200: NetworkDeviceMutationResponseSchema } } }, async () => withRotation);

      const postRes = await app.inject({ method: 'POST', url: '/net' });
      expect(postRes.statusCode).toBe(201);
      expect(postRes.json().hertzbeat).toMatchObject({
        synced: false,
        syncStatus: 'none',
        warning: 'SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES',
      });
      expect(postRes.json().hertzbeat).not.toHaveProperty('community');

      const putRes = await app.inject({ method: 'PUT', url: '/net/7' });
      expect(putRes.statusCode).toBe(200);
      expect(putRes.json().hertzbeat).toMatchObject({
        monitorId: 305,
        synced: true,
        syncStatus: 'synced',
        bindingKeyRotated: true,
      });
    } finally {
      await app.close();
    }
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
