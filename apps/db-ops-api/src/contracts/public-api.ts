import { PlatformSelfCheckSchema, PlatformStatusSchema } from '../platform/platform-status-contract.js';
import { InvestigationWorkflowSchemas } from '../investigations/workflow-contracts.js';
import { InvestigationFeedbackSchemas } from '../investigations/feedback-contracts.js';
import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { InvestigationHttpSchemas } from '../investigations/http-contracts.js';
import { InvestigationSchemas } from '../investigations/contracts.js';
import { InvestigationProfileSchemas } from '../investigations/profile-contracts.js';
import { InvestigationGovernanceSchemas } from '../investigations/governance-contracts.js';
import { InvestigationObservationSchemas } from '../investigations/observation-contracts.js';
import { SystemHttpSchemas } from '../investigations/system-http-contracts.js';
import { HertzBeatResourceSummarySchema, HertzBeatSyncStatusSchema, ResourceMonitoringOverview } from '../monitoring/hertzbeat/contract.js';

const { String: S, Number: N, Integer: I, Boolean: B, Literal: L, Union: U, Object: O, Array: A, Optional: Opt, Record: Rec, Null, Unknown, Composite, Partial: Part } = Type;
const nStr = () => U([S(), Null()]);
const nNum = () => U([N(), Null()]);
const posInt = () => I({ minimum: 1 });
const nonNegInt = () => I({ minimum: 0 });
const portInt = () => I({ minimum: 1, maximum: 65535 });
const UnknownRecordSchema = Rec(S(), Unknown());
const DataQualityEnum = () => U([L('complete'), L('partial'), L('empty')]);
const EvidenceQualityValueSchema = U([L('good'), L('partial'), L('unknown'), L('unsupported')]);

export const InfrastructureReadinessSchema = O({ ready: B() }, { $id: 'InfrastructureReadiness', additionalProperties: false });

export const QueueObservationSchema = O({
  schemaVersion: L(1), generatedAt: S(), persistence: L('mysql'),
  quality: U([L('good'), L('degraded'), L('unknown')]),
  gaps: A(S()),
  types: A(O({
    jobType: S({ maxLength: 128 }), queued: nonNegInt(), retry: nonNegInt(), scheduled: nonNegInt(),
    ready: nonNegInt(), running: nonNegInt(), deadLetter: nonNegInt(), expiredLeases: nonNegInt(),
    oldestReadyWaitMs: U([N({ minimum: 0 }), Null()]),
  }, { additionalProperties: false }), { maxItems: 100 }),
}, { $id: 'QueueObservation', additionalProperties: false });

export const PlatformObservationsSchema = O({
  schemaVersion: L(1), generatedAt: S(), releaseId: nStr(), commitSha: nStr(),
  uptimeSeconds: nonNegInt(), components: A(Unknown()), logs: Unknown(),
  queue: QueueObservationSchema, system: Opt(Unknown()),
}, { $id: 'PlatformObservations', additionalProperties: false });

export const HealthResponseSchema = O({
  status: L('ok'), timestamp: S({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z$' }),
}, { $id: 'HealthResponse', additionalProperties: false });

export const ErrorResponseSchema = O({ error: S() }, { $id: 'ErrorResponse', additionalProperties: false });

const LLMTestFields = {
  providerName: S({ minLength: 1, maxLength: 255 }),
  apiKey: Opt(S({ maxLength: 4096, description: 'Explicit draft key. Empty/redacted values reuse the saved credential only at its approved origin and base path.' })),
  apiFormat: Opt(S({ maxLength: 255 })), deploymentType: Opt(S({ maxLength: 255 })),
};
export const LLMConnectionTestRequestSchema = O({ ...LLMTestFields, baseURL: Opt(S({ maxLength: 2048 })), model: Opt(S({ maxLength: 255 })) }, { $id: 'LLMConnectionTestRequest', additionalProperties: false });
export const LLMModelDiscoveryRequestSchema = O({ ...LLMTestFields, baseURL: S({ minLength: 1, maxLength: 2048 }), providerType: Opt(U([L('deepseek'), L('stepfun'), L('mimo')])) }, { $id: 'LLMModelDiscoveryRequest', additionalProperties: false });

export const DatabaseTypeSchema = U([L('mysql'), L('postgresql'), L('oracle'), L('dameng'), L('mongodb'), L('redis'), L('elasticsearch')]);
export const CapabilityStateSchema = U([L('declared'), L('configured'), L('verified'), L('degraded'), L('unsupported')]);
export const NetworkDeviceStatusSchema = U([L('unknown'), L('online'), L('offline'), L('error'), L('unreachable')], { $id: 'NetworkDeviceStatus' });

export const NetworkDeviceSchema = O({
  id: posInt(), name: S({ minLength: 1, maxLength: 128 }), label: nStr(), host: S({ minLength: 1 }), site: nStr(),
  vendor: U([L('huawei'), L('cisco')]), model: nStr(), os_version: nStr(), serial_number: nStr(),
  snmp_port: portInt(), ssh_port: portInt(), status: NetworkDeviceStatusSchema, last_check_at: nStr(),
  collection_enabled: B(), created_at: S(), updated_at: S(),
  snmpVersion: Opt(U([L(2), L(3), Null()])), hasSnmpCredential: B(), hasSshCredential: B(),
  sshCredentialType: Opt(nStr()), sshTrustMode: Opt(nStr()), hostKeyFingerprint: Opt(nStr()),
  hertzbeat: Opt(HertzBeatResourceSummarySchema),
}, { $id: 'NetworkDevice', additionalProperties: false });

export const NetworkDeviceHertzBeatMutationSchema = O({
  monitorId: Opt(U([I({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), Null()])),
  app: Opt(nStr()), syncStatus: HertzBeatSyncStatusSchema,
  ownership: Opt(U([L('managed'), L('adopted'), L('none')])),
  collectionInterval: Opt(I({ minimum: 1, maximum: 86_400 })),
  monitorHost: Opt(nStr()), monitorPort: Opt(U([I({ minimum: 1, maximum: 65_535 }), Null()])),
  lastError: Opt(nStr()), synced: Opt(B()), warning: Opt(S()), bindingKeyRotated: Opt(B()),
}, { $id: 'NetworkDeviceHertzBeatMutation', additionalProperties: false });

export const NetworkDeviceMutationResponseSchema = O({ ...NetworkDeviceSchema.properties, hertzbeat: Opt(NetworkDeviceHertzBeatMutationSchema) }, { $id: 'NetworkDeviceMutationResponse', additionalProperties: false });
export const NetworkDevicesResponseSchema = A(NetworkDeviceSchema, { $id: 'NetworkDevicesResponse' });

export const NetworkDeviceMetricSchema = O({
  metricId: S(), value: nNum(), observedAt: nStr(), quality: S(), source: S(),
  dimensions: Opt(U([Rec(S(), S()), Null()])),
}, { $id: 'NetworkDeviceMetric', additionalProperties: false });
export const NetworkDeviceMetricsResponseSchema = O({ deviceId: posInt(), metrics: A(NetworkDeviceMetricSchema) }, { $id: 'NetworkDeviceMetricsResponse', additionalProperties: false });

export const NetworkDeviceInterfaceSchema = O({
  id: posInt(), deviceId: posInt(), ifIndex: nonNegInt(), ifName: S(), ifAlias: nStr(),
  speedBps: U([nonNegInt(), Null()]), adminStatus: S(), operStatus: S(), lastSeenAt: nStr(),
}, { $id: 'NetworkDeviceInterface', additionalProperties: false });
export const NetworkDeviceInterfacesResponseSchema = O({ interfaces: A(NetworkDeviceInterfaceSchema) }, { $id: 'NetworkDeviceInterfacesResponse', additionalProperties: false });

export const NetworkDeviceSnmpSecurityLevelSchema = U([L('noAuthNoPriv'), L('authNoPriv'), L('authPriv')], { $id: 'NetworkDeviceSnmpSecurityLevel' });
export const NetworkDeviceSnmpCredentialSchema = O({
  username: S({ minLength: 1, maxLength: 64 }), securityLevel: NetworkDeviceSnmpSecurityLevelSchema,
  authProtocol: Opt(U([L('MD5'), L('SHA')])), authSecret: Opt(S({ minLength: 8 })),
  privacyProtocol: Opt(U([L('DES'), L('AES')])), privacySecret: Opt(S({ minLength: 8 })),
}, { $id: 'NetworkDeviceSnmpCredential', additionalProperties: false });
export const NetworkDeviceSnmpV2CredentialSchema = O({ version: Opt(L(2)), community: S({ minLength: 1, maxLength: 512 }) }, { $id: 'NetworkDeviceSnmpV2Credential', additionalProperties: false });
export const NetworkDeviceSnmpCredentialUnionSchema = U([NetworkDeviceSnmpCredentialSchema, NetworkDeviceSnmpV2CredentialSchema], { $id: 'NetworkDeviceSnmpCredentialUnion' });

const SshCredentialCommon = {
  username: S({ minLength: 1, maxLength: 255 }),
  sshTrustMode: Opt(U([L('pinned'), L('insecure'), L('pending')])),
  hostKeyFingerprint: Opt(S({ pattern: '^SHA256:[A-Za-z0-9+/]{43}$' })),
};
export const NetworkDeviceSshCredentialSchema = U([
  O({ credentialType: L('password'), ...SshCredentialCommon, credentialValue: S({ minLength: 1, maxLength: 512 }) }, { additionalProperties: false }),
  O({ credentialType: L('key'), ...SshCredentialCommon, credentialValue: S({ minLength: 1, maxLength: 8192 }) }, { additionalProperties: false }),
], { $id: 'NetworkDeviceSshCredential' });

export const NetworkDeviceTestConnectionRequestSchema = O({
  host: S({ minLength: 1 }), mode: Opt(U([L('snmp'), L('ssh')])), version: Opt(U([L(2), L(3)])),
  snmpPort: Opt(portInt()), snmp_port: Opt(portInt()), sshPort: Opt(portInt()), ssh_port: Opt(portInt()),
  snmpv3: Opt(NetworkDeviceSnmpCredentialSchema), snmpv2c: Opt(NetworkDeviceSnmpV2CredentialSchema),
  snmpv2: Opt(NetworkDeviceSnmpV2CredentialSchema), snmp: Opt(NetworkDeviceSnmpCredentialUnionSchema),
  ssh: Opt(NetworkDeviceSshCredentialSchema), vendor: Opt(U([L('huawei'), L('cisco')])),
}, { $id: 'NetworkDeviceTestConnectionRequest', additionalProperties: false });

export const NetworkDeviceProbeResultSchema = O({
  reachable: B(), quality: S(), reason: Opt(nStr()), observedAt: S(),
  sysName: Opt(nStr()), uptimeSeconds: Opt(N({ minimum: 0 })),
}, { $id: 'NetworkDeviceProbeResult', additionalProperties: false });

export const NetworkDeviceTestConnectionResponseSchema = O({
  success: B(), probe: Opt(NetworkDeviceProbeResultSchema),
  ssh: Opt(O({ verified: B({ description: 'Whether the SSH handshake verified the remote host key against the configured fingerprint. A successful handshake without a fingerprint returns false.' }) }, { additionalProperties: false })),
  error: Opt(S()),
}, { $id: 'NetworkDeviceTestConnectionResponse', additionalProperties: false });

export const NetworkDeviceTestConnectionBadRequestSchema = O({ ...ErrorResponseSchema.properties, success: Opt(L(false)) }, { $id: 'NetworkDeviceTestConnectionBadRequest', additionalProperties: false });
export const NetworkDeviceProbeResponseSchema = O({ success: B(), observations: Opt(nonNegInt()), interfaces: Opt(nonNegInt()), error: Opt(S()) }, { $id: 'NetworkDeviceProbeResponse', additionalProperties: false });

export const NetworkDeviceCapabilitySchema = O({
  key: S(), state: CapabilityStateSchema, evidence: U([UnknownRecordSchema, Null()]),
  reason: nStr(), checkedAt: nStr(), validUntil: nStr(),
}, { $id: 'NetworkDeviceCapability', additionalProperties: false });
export const NetworkDeviceCapabilitiesResponseSchema = O({ deviceId: posInt(), capabilities: A(NetworkDeviceCapabilitySchema) }, { $id: 'NetworkDeviceCapabilitiesResponse', additionalProperties: false });

export const ConfigBackupScheduleInputSchema = O({ enabled: B(), dailyTime: S({ pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' }) }, { $id: 'ConfigBackupScheduleInput', additionalProperties: false });
export const ConfigBackupScheduleSchema = O({
  enabled: B(), dailyTime: S(), timeZone: L('Asia/Shanghai'),
  lastRun: U([Null(), O({ date: S(), status: U([L('running'), L('success'), L('failed')]), errorCode: nStr() })]),
}, { $id: 'ConfigBackupSchedule', additionalProperties: false });

export const ConfigBackupSummarySchema = O({
  id: posInt(), deviceId: posInt(), versionNo: posInt(), contentSha256: S({ pattern: '^[a-f0-9]{64}$' }),
  sourceProtocol: L('ssh'), collectedAt: S(), sizeBytes: I({ minimum: 0, maximum: 2097152 }),
  redactionStatus: U([L('redacted'), L('unredacted'), L('failed')]),
}, { $id: 'ConfigBackupSummary', additionalProperties: false });
export const ConfigBackupSummariesResponseSchema = O({ backups: A(ConfigBackupSummarySchema) }, { $id: 'ConfigBackupSummariesResponse', additionalProperties: false });
export const ConfigBackupDetailSchema = Composite([ConfigBackupSummarySchema, O({ preview: S() })], { $id: 'ConfigBackupDetail', additionalProperties: false });
export const ConfigBackupRawSchema = Composite([ConfigBackupSummarySchema, O({ content: S() })], { $id: 'ConfigBackupRaw', additionalProperties: false });
export const ConfigBackupResponseSchema = U([ConfigBackupDetailSchema, ConfigBackupRawSchema], { $id: 'ConfigBackupResponse' });
export const ConfigBackupDiffResponseSchema = O({ fromId: posInt(), toId: posInt(), diff: S() }, { $id: 'ConfigBackupDiffResponse', additionalProperties: false });

export const NetworkResourceRefSchema = O({ type: U([L('instance'), L('server'), L('network_device')]), id: posInt() }, { $id: 'NetworkResourceRef', additionalProperties: false });
export const NetworkDeviceRelationTypeSchema = U([L('runs_on'), L('hosts'), L('replicates_to'), L('depends_on'), L('connected_to'), L('serves')], { $id: 'NetworkDeviceRelationType' });
export const NetworkDeviceRelationSchema = O({
  source: NetworkResourceRefSchema, target: NetworkResourceRefSchema, relationType: NetworkDeviceRelationTypeSchema,
  provenance: S({ minLength: 1, maxLength: 64 }), metadata: U([UnknownRecordSchema, Null()]), validFrom: S(), validUntil: nStr(),
}, { $id: 'NetworkDeviceRelation', additionalProperties: false });
export const NetworkDeviceRelationInputSchema = O({
  target: O({ type: U([L('server'), L('network_device')]), id: posInt() }, { additionalProperties: false }),
  relationType: U([L('connected_to'), L('serves')]), provenance: Opt(S({ minLength: 1, maxLength: 64 })),
  metadata: Opt(U([UnknownRecordSchema, Null()])), validFrom: Opt(S()), validUntil: Opt(nStr()),
}, { $id: 'NetworkDeviceRelationInput', additionalProperties: false });
export const NetworkDeviceRelationsRequestSchema = O({ relations: A(NetworkDeviceRelationInputSchema, { maxItems: 32 }) }, { $id: 'NetworkDeviceRelationsRequest', additionalProperties: false });
export const NetworkDeviceRelationsResponseSchema = O({ relations: A(NetworkDeviceRelationSchema) }, { $id: 'NetworkDeviceRelationsResponse', additionalProperties: false });

const ResourceTypeSchema = U([L('instance'), L('server'), L('network_device')], { $id: 'ResourceType' });
const ResourceRefSchema = O({ type: ResourceTypeSchema, id: posInt() }, { $id: 'ResourceRef' });
const AttrsRecord = () => Rec(S(), U([S(), N(), B(), Null()]));

export const ResourceListResponseSchema = O({
  items: A(O({ resource: ResourceRefSchema, label: S(), status: S(), attributes: AttrsRecord() }, { additionalProperties: false }), { maxItems: 500 }),
  collectedAt: S(), dataQuality: DataQualityEnum(),
}, { $id: 'ResourceListResponse', additionalProperties: false });

const ResourceObservationItemSchema = O({
  resource: ResourceRefSchema, metricId: S(), dimensions: Opt(Rec(S(), S())), value: nNum(),
  observedAt: nStr(), validUntil: nStr(), source: S(),
  quality: U([L('good'), L('degraded'), L('invalid'), L('unknown')]), reason: Opt(S()),
}, { additionalProperties: false });

export const ResourceOverviewItemSchema = O({
  resource: ResourceRefSchema, label: S(), status: S(), monitoring: Opt(ResourceMonitoringOverview),
  attributes: Opt(AttrsRecord()), observations: Opt(A(ResourceObservationItemSchema, { maxItems: 32 })),
  alertIds: Opt(A(S())), alertSeverity: Opt(S()), alertsTruncated: Opt(B()),
  quality: U([L('good'), L('degraded'), L('invalid'), L('unknown'), L('partial')]),
  freshness: U([L('fresh'), L('stale'), L('missing')]), observedAt: nStr(),
  unresolvedAlerts: nonNegInt(), relationCount: nonNegInt(),
  impactScope: A(ResourceRefSchema, { maxItems: 64 }), gaps: A(S(), { maxItems: 32 }),
}, { $id: 'ResourceOverviewItem', additionalProperties: false });

export const ResourceOverviewResponseSchema = O({
  schemaVersion: L(1), collectedAt: S(), dataQuality: DataQualityEnum(),
  unavailableTypes: Opt(A(ResourceTypeSchema)), truncated: Opt(B()), limit: Opt(posInt()),
  summary: O({
    total: nonNegInt(),
    byType: O({ instance: nonNegInt(), server: nonNegInt(), network_device: nonNegInt() }, { additionalProperties: false }),
    byStatus: Rec(S(), nonNegInt()), fresh: nonNegInt(), stale: nonNegInt(), missing: nonNegInt(),
    unresolvedAlerts: nonNegInt(), impactedResources: nonNegInt(),
  }, { additionalProperties: false }),
  items: A(ResourceOverviewItemSchema, { maxItems: 500 }),
}, { $id: 'ResourceOverviewResponse', additionalProperties: false });

export const ResourceSingleOverviewResponseSchema = O({ schemaVersion: L(1), collectedAt: S(), item: ResourceOverviewItemSchema }, { $id: 'ResourceSingleOverviewResponse', additionalProperties: false });
export const ResourceMetricAggregateSchema = O({ value: nNum(), resourceCount: nonNegInt(), observedAt: nStr() }, { $id: 'ResourceMetricAggregate', additionalProperties: false });
const ScopeMetricsSchema = () => O({ metrics: Rec(S(), ResourceMetricAggregateSchema) }, { additionalProperties: false });
export const ResourceMetricsSummaryResponseSchema = O({
  schemaVersion: L(1), collectedAt: S(), dataQuality: DataQualityEnum(),
  scopes: O({ instance: ScopeMetricsSchema(), server: ScopeMetricsSchema(), network_device: ScopeMetricsSchema() }, { additionalProperties: false }),
}, { $id: 'ResourceMetricsSummaryResponse', additionalProperties: false });

const AdapterCapabilitiesSchema = Part(O({
  connect: CapabilityStateSchema, query: CapabilityStateSchema, explain: CapabilityStateSchema, metrics: CapabilityStateSchema,
  health: CapabilityStateSchema, alerts: CapabilityStateSchema, reports: CapabilityStateSchema, writeApproval: CapabilityStateSchema,
}));
export const AdapterCapabilitySchema = O({
  dbType: DatabaseTypeSchema, driver: nStr(), state: CapabilityStateSchema, creatable: B(),
  capabilities: AdapterCapabilitiesSchema, reason: Opt(S()),
}, { $id: 'AdapterCapability', additionalProperties: false });
export const AdapterCapabilitiesResponseSchema = O({ adapters: A(AdapterCapabilitySchema) }, { $id: 'AdapterCapabilitiesResponse', additionalProperties: false });

export const DatabaseInstanceSchema = O({
  id: N(), name: S(), db_type: DatabaseTypeSchema, db_version: Opt(nStr()), data_size_gb: Opt(nNum()),
  host: S(), port: N(), database_name: nStr(), username: Opt(nStr()),
  health_status: U([L('healthy'), L('warning'), L('critical'), L('unknown'), L('error')]),
  health_score: N(), status: S(), created_at: S(), environment: Opt(nStr()), description: Opt(nStr()),
  hasCredential: B(), credentialUsable: Opt(B()), credentialVersion: N(),
  lifecycle_state: Opt(U([L('available'), L('deleting'), L('deleted')])),
  removal_requested_at: Opt(nStr()), removed_at: Opt(nStr()), removal_reasons: Opt(U([A(S()), Null()])),
  hertzbeat: Opt(HertzBeatResourceSummarySchema),
}, { $id: 'DatabaseInstance', additionalProperties: true });

export const InstanceRemovalResponseSchema = O({
  message: Opt(S()), error: Opt(S()), lifecycle_state: U([L('available'), L('deleting'), L('deleted')]), reasons: Opt(A(S())),
}, { $id: 'InstanceRemovalResponse', additionalProperties: false });
export const DatabaseInstancesResponseSchema = A(DatabaseInstanceSchema, { $id: 'DatabaseInstancesResponse' });

export const InstanceHostRoleSchema = U([L('standalone'), L('primary'), L('replica'), L('shard'), L('arbiter'), L('unknown')], { $id: 'InstanceHostRole' });
const InstanceHostMappingFields = { serverId: posInt(), role: InstanceHostRoleSchema, notes: Opt(U([S({ maxLength: 500 }), Null()])) };
export const InstanceHostMappingSchema = O(InstanceHostMappingFields, { $id: 'InstanceHostMapping', additionalProperties: false });
export const InstanceHostSchema = O({ ...InstanceHostMappingFields, host: S(), port: portInt(), label: nStr(), osType: S(), status: S(), collectionEnabled: B(), validFrom: S() }, { $id: 'InstanceHost', additionalProperties: false });
export const HostedInstanceSchema = O({ ...InstanceHostMappingFields, instanceId: posInt(), name: S(), dbType: DatabaseTypeSchema, environment: S(), status: S(), healthStatus: S(), validFrom: S() }, { $id: 'HostedInstance', additionalProperties: false });
export const ReplaceInstanceHostsBodySchema = O({ hosts: A(InstanceHostMappingSchema, { maxItems: 32 }) }, { $id: 'ReplaceInstanceHostsBody', additionalProperties: false });
export const InstanceHostsResponseSchema = O({ hosts: A(InstanceHostSchema) }, { $id: 'InstanceHostsResponse', additionalProperties: false });
export const ReplaceInstanceHostsResponseSchema = O({ ok: L(true), hosts: A(InstanceHostSchema) }, { $id: 'ReplaceInstanceHostsResponse', additionalProperties: false });
export const HostedInstancesResponseSchema = O({ instances: A(HostedInstanceSchema) }, { $id: 'HostedInstancesResponse', additionalProperties: false });

const ServerDiagnosticSectionProperties = {
  source: A(S(), { maxItems: 8 }), collectedAt: S(), expiresAt: S(), validForMs: posInt(),
  quality: U([L('good'), L('partial'), L('unknown'), L('unsupported')]), reason: Opt(S()), truncated: B(),
};
const ServerServiceStatusSchema = O({ name: S(), loadState: S(), activeState: S(), subState: S(), description: nStr() }, { additionalProperties: false });
const ServerListeningPortSchema = O({ protocol: U([L('tcp'), L('udp'), L('unknown')]), address: S(), port: portInt(), process: nStr() }, { additionalProperties: false });
const ServerProcessSampleSchema = O({ pid: posInt(), command: S(), cpuPercent: N({ minimum: 0 }), memoryPercent: N({ minimum: 0 }) }, { additionalProperties: false });
const ServerDiagnosticLogEntrySchema = O({ timestamp: nStr(), severity: S(), unit: nStr(), identifier: nStr(), message: S() }, { additionalProperties: false });
const ServerInterfaceErrorSummarySchema = O({ interface: S(), rxBytes: N({ minimum: 0 }), txBytes: N({ minimum: 0 }), rxErrors: N({ minimum: 0 }), txErrors: N({ minimum: 0 }), rxDrops: N({ minimum: 0 }), txDrops: N({ minimum: 0 }) }, { additionalProperties: false });
const ServerDiagnosticSectionSchema = <T extends TSchema>(itemSchema: T) => O({ ...ServerDiagnosticSectionProperties, items: A(itemSchema) }, { additionalProperties: false });

export const ServerDiagnosticsSchema = O({
  schemaVersion: L(1), serverId: posInt(), osType: S(), collectedAt: S(), expiresAt: S(), validForMs: posInt(),
  quality: U([L('good'), L('partial'), L('unknown'), L('unsupported')]), truncated: B(),
  sections: O({
    services: ServerDiagnosticSectionSchema(ServerServiceStatusSchema),
    listeningPorts: ServerDiagnosticSectionSchema(ServerListeningPortSchema),
    topProcesses: ServerDiagnosticSectionSchema(ServerProcessSampleSchema),
    systemLogs: ServerDiagnosticSectionSchema(ServerDiagnosticLogEntrySchema),
    interfaceErrors: ServerDiagnosticSectionSchema(ServerInterfaceErrorSummarySchema),
  }, { additionalProperties: false }),
  serviceStatus: ServerDiagnosticSectionSchema(ServerServiceStatusSchema),
  listeningPorts: ServerDiagnosticSectionSchema(ServerListeningPortSchema),
  topProcesses: ServerDiagnosticSectionSchema(ServerProcessSampleSchema),
  recentSystemLogs: ServerDiagnosticSectionSchema(ServerDiagnosticLogEntrySchema),
  interfaceErrors: ServerDiagnosticSectionSchema(ServerInterfaceErrorSummarySchema),
  gaps: A(O({ section: S(), reason: S() }, { additionalProperties: false })),
}, { $id: 'ServerDiagnostics', additionalProperties: false });

export const CollectServerDiagnosticsResponseSchema = O({ success: L(true), diagnostics: ServerDiagnosticsSchema }, { $id: 'CollectServerDiagnosticsResponse', additionalProperties: false });
export const EvidenceQualitySchema = U([L('good'), L('partial'), L('unknown'), L('unsupported')], { $id: 'EvidenceQuality' });

const FilesystemEvidenceProperties = {
  mount: S(), device: S(), fsType: nStr(), sizeBytes: N({ minimum: 0 }), usedBytes: N({ minimum: 0 }),
  availableBytes: N({ minimum: 0 }), usagePercent: N({ minimum: 0 }),
  inodeTotal: U([N({ minimum: 0 }), Null()]), inodeUsed: U([N({ minimum: 0 }), Null()]),
  inodeAvailable: U([N({ minimum: 0 }), Null()]), inodeUsagePercent: U([N({ minimum: 0 }), Null()]),
  inodeSupported: Opt(B()),
};
const FilesystemEvidenceValueSchema = O(FilesystemEvidenceProperties, { additionalProperties: false });
export const FilesystemEvidenceSchema = O(FilesystemEvidenceProperties, { $id: 'FilesystemEvidence', additionalProperties: false });

export const JournalEvidenceSchema = O({ timestamp: nStr(), severity: S(), unit: nStr(), identifier: nStr(), pid: nStr(), message: S() }, { $id: 'JournalEvidence', additionalProperties: false });
export const PhysicalFileEvidenceSchema = O({
  path: S(), quality: EvidenceQualityValueSchema, reason: Opt(S()), type: Opt(S()),
  sizeBytes: Opt(N({ minimum: 0 })), allocatedBytes: Opt(N({ minimum: 0 })), modifiedAt: Opt(S()),
  mode: Opt(S()), owner: Opt(S()), group: Opt(S()), filesystem: Opt(FilesystemEvidenceValueSchema),
}, { $id: 'PhysicalFileEvidence', additionalProperties: false });
export const HostEvidenceGapSchema = O({ section: U([L('metrics'), L('filesystems'), L('systemLogs'), L('physicalFiles')]), reason: S() }, { $id: 'HostEvidenceGap', additionalProperties: false });

const EvidenceSectionFields = { source: A(S()), collectedAt: S(), quality: EvidenceQualityValueSchema, reason: Opt(S()) };
export const LinuxHostEvidenceSchema = O({
  schemaVersion: L(1), serverId: posInt(), collectedAt: S(), expiresAt: S(), quality: EvidenceQualityValueSchema, truncated: B(),
  metrics: O({ ...EvidenceSectionFields, values: Rec(S(), U([N(), S({ pattern: '^\\d+$' })])) }, { additionalProperties: false }),
  filesystems: O({ ...EvidenceSectionFields, items: A(FilesystemEvidenceValueSchema) }, { additionalProperties: false }),
  systemLogs: O({ ...EvidenceSectionFields, entries: A(JournalEvidenceSchema) }, { additionalProperties: false }),
  physicalFiles: O({ ...EvidenceSectionFields, items: A(PhysicalFileEvidenceSchema) }, { additionalProperties: false }),
  gaps: A(HostEvidenceGapSchema),
}, { $id: 'LinuxHostEvidence', additionalProperties: false });

export const StorageDescriptorSchema = O({
  path: S(), kind: S(), source: S(), hostInspectable: B(),
  tablespace: Opt(S()), objectName: Opt(S()), logicalBytes: Opt(N({ minimum: 0 })),
}, { $id: 'StorageDescriptor', additionalProperties: false });

export const DiagnosticGapSchema = O({
  scope: U([L('instance'), L('host'), L('storage')]),
  section: Opt(U([L('instance'), L('realtime'), L('history'), L('alerts'), L('logs'), L('slowQueries'), L('storage'), L('relations'), L('hostEvidence'), L('evidencePack')])),
  code: S(), resource: Opt(O({ type: U([L('instance'), L('server'), L('network_device')]), id: posInt() }, { additionalProperties: false })), source: Opt(S()),
}, { $id: 'DiagnosticGap', additionalProperties: false });

export const InstanceHostEvidenceResponseSchema = O({
  schemaVersion: L(1), subject: O({ type: L('instance'), id: posInt() }, { additionalProperties: false }), collectedAt: S(),
  database: O({
    instance: U([UnknownRecordSchema, Null()]), realtimeMetrics: U([UnknownRecordSchema, Null()]),
    metricHistory: A(UnknownRecordSchema), alerts: A(UnknownRecordSchema), logs: A(UnknownRecordSchema), slowQueries: A(UnknownRecordSchema),
  }, { additionalProperties: false }),
  storage: A(StorageDescriptorSchema),
  hosts: A(O({ server: InstanceHostSchema, evidence: U([LinuxHostEvidenceSchema, Null()]), diagnostics: Opt(ServerDiagnosticsSchema) }, { additionalProperties: false })),
  gaps: A(DiagnosticGapSchema),
}, { $id: 'InstanceHostEvidenceResponse', additionalProperties: false });

export const OkResponseSchema = O({ ok: L(true) }, { $id: 'OkResponse', additionalProperties: false });

const CRON_STATUSES = ['queued', 'running', 'success', 'partial', 'failed', 'unknown', 'cancelled'];

export const PublicApiSchemas = {
  CronDraftTestRequest: O({ instance_id: posInt(), content: S({ minLength: 1 }), database: Opt(nStr()) }, { $id: 'CronDraftTestRequest', additionalProperties: false }),
  ...InvestigationProfileSchemas, ...InvestigationGovernanceSchemas, ...InvestigationSchemas, ...InvestigationObservationSchemas,
  ...InvestigationHttpSchemas, ...InvestigationFeedbackSchemas, ...InvestigationWorkflowSchemas, ...SystemHttpSchemas,
  QueueObservation: QueueObservationSchema, PlatformObservations: PlatformObservationsSchema,
  CronRunAccepted: O({ runId: S(), jobId: I(), status: U(CRON_STATUSES.map(v => L(v))), message: S() }, { $id: 'CronRunAccepted', additionalProperties: false }),
  CronRun: O({
    runId: S(), jobId: I(), triggeredBy: U([I(), Null()]), status: U(CRON_STATUSES.map(v => L(v))),
    queuedAt: S(), startedAt: nStr(), runnerFinishedAt: nStr(), completedAt: nStr(),
    completion: U([UnknownRecordSchema, Null()]), outputSchema: U([UnknownRecordSchema, Null()]),
    logId: U([I(), Null()]), errorCode: nStr(),
  }, { $id: 'CronRun', additionalProperties: false }),
  CronJobIdentity: O({
    owner_user_id: U([posInt(), Null()]), principal_type: U([L('user'), L('system-maintenance')]),
    identity_status: U([L('bound'), L('owner-required')]), identity_audit: U([UnknownRecordSchema, Null()]),
    target_database: Opt(S({ minLength: 1, maxLength: 64, description: 'Explicit database pinned to the MySQL Script binding.' })),
    resource_scope: U([O({ version: L(1), targetInstanceId: U([posInt(), Null()]), instanceIds: A(posInt()), serverIds: A(posInt()), networkDeviceIds: A(posInt()) }), Null()]),
  }, { $id: 'CronJobIdentity', additionalProperties: true }),
  CronJobUpdateRequest: O({
    name: Opt(S({ minLength: 1, maxLength: 100, pattern: '\\S' })),
    owner_user_id: Opt(I({ minimum: 1, description: 'Admin-only explicit rebinding of user tasks; never changes a user task to system maintenance.' })),
    task_description: Opt(S()), cron_expr: Opt(S()), enabled: Opt(B()),
    task_type: Opt(U([L('agent'), L('script')])), target_instance_id: Opt(U([posInt(), Null()])),
    target_database: Opt(U([S({ minLength: 1, maxLength: 64 }), Null()], { description: 'MySQL Script database. Omit to retain the existing selection for the same instance. Null clears it.' })),
    script_id: Opt(posInt()),
    control_sql_capability: Opt(U([L('read-only'), L('baseline-cleanup-v1'), L('silence-cleanup-v1')])),
    timezone: Opt(S()), description: Opt(S()), timeout_seconds: Opt(posInt()), retry_count: Opt(nonNegInt()),
  }, { $id: 'CronJobUpdateRequest', additionalProperties: false }),
  HealthResponse: HealthResponseSchema, PlatformStatus: PlatformStatusSchema, PlatformSelfCheck: PlatformSelfCheckSchema,
  InfrastructureReadiness: InfrastructureReadinessSchema, ErrorResponse: ErrorResponseSchema,
  LLMConnectionTestRequest: LLMConnectionTestRequestSchema, LLMModelDiscoveryRequest: LLMModelDiscoveryRequestSchema,
  DatabaseType: DatabaseTypeSchema, CapabilityState: CapabilityStateSchema, AdapterCapability: AdapterCapabilitySchema,
  AdapterCapabilitiesResponse: AdapterCapabilitiesResponseSchema, NetworkDeviceStatus: NetworkDeviceStatusSchema,
  NetworkDevice: NetworkDeviceSchema, NetworkDeviceHertzBeatMutation: NetworkDeviceHertzBeatMutationSchema,
  NetworkDeviceMutationResponse: NetworkDeviceMutationResponseSchema, NetworkDevicesResponse: NetworkDevicesResponseSchema,
  NetworkDeviceMetric: NetworkDeviceMetricSchema, NetworkDeviceMetricsResponse: NetworkDeviceMetricsResponseSchema,
  NetworkDeviceInterface: NetworkDeviceInterfaceSchema, NetworkDeviceInterfacesResponse: NetworkDeviceInterfacesResponseSchema,
  NetworkDeviceSnmpSecurityLevel: NetworkDeviceSnmpSecurityLevelSchema, NetworkDeviceSnmpCredential: NetworkDeviceSnmpCredentialSchema,
  NetworkDeviceSnmpV2Credential: NetworkDeviceSnmpV2CredentialSchema, NetworkDeviceSnmpCredentialUnion: NetworkDeviceSnmpCredentialUnionSchema,
  NetworkDeviceSshCredential: NetworkDeviceSshCredentialSchema, NetworkDeviceTestConnectionRequest: NetworkDeviceTestConnectionRequestSchema,
  NetworkDeviceProbeResult: NetworkDeviceProbeResultSchema, NetworkDeviceTestConnectionResponse: NetworkDeviceTestConnectionResponseSchema,
  NetworkDeviceTestConnectionBadRequest: NetworkDeviceTestConnectionBadRequestSchema, NetworkDeviceProbeResponse: NetworkDeviceProbeResponseSchema,
  NetworkDeviceCapability: NetworkDeviceCapabilitySchema, NetworkDeviceCapabilitiesResponse: NetworkDeviceCapabilitiesResponseSchema,
  ConfigBackupSummary: ConfigBackupSummarySchema, ConfigBackupScheduleInput: ConfigBackupScheduleInputSchema,
  ConfigBackupSchedule: ConfigBackupScheduleSchema, ConfigBackupSummariesResponse: ConfigBackupSummariesResponseSchema,
  ConfigBackupDetail: ConfigBackupDetailSchema, ConfigBackupRaw: ConfigBackupRawSchema, ConfigBackupResponse: ConfigBackupResponseSchema,
  ConfigBackupDiffResponse: ConfigBackupDiffResponseSchema, NetworkResourceRef: NetworkResourceRefSchema,
  NetworkDeviceRelationType: NetworkDeviceRelationTypeSchema, NetworkDeviceRelation: NetworkDeviceRelationSchema,
  NetworkDeviceRelationInput: NetworkDeviceRelationInputSchema, NetworkDeviceRelationsRequest: NetworkDeviceRelationsRequestSchema,
  NetworkDeviceRelationsResponse: NetworkDeviceRelationsResponseSchema, ResourceOverviewItem: ResourceOverviewItemSchema,
  ResourceListResponse: ResourceListResponseSchema, ResourceOverviewResponse: ResourceOverviewResponseSchema,
  ResourceSingleOverviewResponse: ResourceSingleOverviewResponseSchema, ResourceMetricAggregate: ResourceMetricAggregateSchema,
  ResourceMetricsSummaryResponse: ResourceMetricsSummaryResponseSchema, DatabaseInstance: DatabaseInstanceSchema,
  DatabaseInstancesResponse: DatabaseInstancesResponseSchema, InstanceRemovalResponse: InstanceRemovalResponseSchema,
  InstanceHostRole: InstanceHostRoleSchema, InstanceHostMapping: InstanceHostMappingSchema, InstanceHost: InstanceHostSchema,
  HostedInstance: HostedInstanceSchema, ReplaceInstanceHostsBody: ReplaceInstanceHostsBodySchema,
  InstanceHostsResponse: InstanceHostsResponseSchema, ReplaceInstanceHostsResponse: ReplaceInstanceHostsResponseSchema,
  HostedInstancesResponse: HostedInstancesResponseSchema, ServerDiagnostics: ServerDiagnosticsSchema,
  CollectServerDiagnosticsResponse: CollectServerDiagnosticsResponseSchema, EvidenceQuality: EvidenceQualitySchema,
  FilesystemEvidence: FilesystemEvidenceSchema, JournalEvidence: JournalEvidenceSchema, PhysicalFileEvidence: PhysicalFileEvidenceSchema,
  HostEvidenceGap: HostEvidenceGapSchema, LinuxHostEvidence: LinuxHostEvidenceSchema, StorageDescriptor: StorageDescriptorSchema,
  DiagnosticGap: DiagnosticGapSchema, InstanceHostEvidenceResponse: InstanceHostEvidenceResponseSchema, OkResponse: OkResponseSchema,
} as const satisfies Record<string, TSchema>;

export type HealthResponse = Static<typeof HealthResponseSchema>;
export type AdapterCapabilitiesResponse = Static<typeof AdapterCapabilitiesResponseSchema>;
export type NetworkDevice = Static<typeof NetworkDeviceSchema>;
export type NetworkDeviceHertzBeatMutation = Static<typeof NetworkDeviceHertzBeatMutationSchema>;
export type NetworkDeviceMutationResponse = Static<typeof NetworkDeviceMutationResponseSchema>;
export type NetworkDevicesResponse = Static<typeof NetworkDevicesResponseSchema>;
export type NetworkDeviceMetric = Static<typeof NetworkDeviceMetricSchema>;
export type NetworkDeviceMetricsResponse = Static<typeof NetworkDeviceMetricsResponseSchema>;
export type NetworkDeviceInterface = Static<typeof NetworkDeviceInterfaceSchema>;
export type NetworkDeviceInterfacesResponse = Static<typeof NetworkDeviceInterfacesResponseSchema>;
export type NetworkDeviceSnmpSecurityLevel = Static<typeof NetworkDeviceSnmpSecurityLevelSchema>;
export type NetworkDeviceSnmpCredential = Static<typeof NetworkDeviceSnmpCredentialSchema>;
export type NetworkDeviceSshCredential = Static<typeof NetworkDeviceSshCredentialSchema>;
export type NetworkDeviceTestConnectionRequest = Static<typeof NetworkDeviceTestConnectionRequestSchema>;
export type NetworkDeviceProbeResult = Static<typeof NetworkDeviceProbeResultSchema>;
export type NetworkDeviceTestConnectionResponse = Static<typeof NetworkDeviceTestConnectionResponseSchema>;
export type NetworkDeviceProbeResponse = Static<typeof NetworkDeviceProbeResponseSchema>;
export type NetworkDeviceCapability = Static<typeof NetworkDeviceCapabilitySchema>;
export type NetworkDeviceCapabilitiesResponse = Static<typeof NetworkDeviceCapabilitiesResponseSchema>;
export type ConfigBackupSummary = Static<typeof ConfigBackupSummarySchema>;
export type ConfigBackupSummariesResponse = Static<typeof ConfigBackupSummariesResponseSchema>;
export type ConfigBackupDetail = Static<typeof ConfigBackupDetailSchema>;
export type ConfigBackupRaw = Static<typeof ConfigBackupRawSchema>;
export type ConfigBackupResponse = Static<typeof ConfigBackupResponseSchema>;
export type ConfigBackupDiffResponse = Static<typeof ConfigBackupDiffResponseSchema>;
export type NetworkResourceRef = Static<typeof NetworkResourceRefSchema>;
export type NetworkDeviceRelationType = Static<typeof NetworkDeviceRelationTypeSchema>;
export type NetworkDeviceRelation = Static<typeof NetworkDeviceRelationSchema>;
export type NetworkDeviceRelationInput = Static<typeof NetworkDeviceRelationInputSchema>;
export type NetworkDeviceRelationsRequest = Static<typeof NetworkDeviceRelationsRequestSchema>;
export type NetworkDeviceRelationsResponse = Static<typeof NetworkDeviceRelationsResponseSchema>;
export type ResourceOverviewItem = Static<typeof ResourceOverviewItemSchema>;
export type ResourceOverviewResponse = Static<typeof ResourceOverviewResponseSchema>;
export type ResourceSingleOverviewResponse = Static<typeof ResourceSingleOverviewResponseSchema>;
export type ResourceMetricAggregate = Static<typeof ResourceMetricAggregateSchema>;
export type ResourceMetricsSummaryResponse = Static<typeof ResourceMetricsSummaryResponseSchema>;
export type DatabaseInstance = Static<typeof DatabaseInstanceSchema>;
export type InstanceHostRole = Static<typeof InstanceHostRoleSchema>;
export type InstanceHostMapping = Static<typeof InstanceHostMappingSchema>;
export type InstanceHost = Static<typeof InstanceHostSchema>;
export type HostedInstance = Static<typeof HostedInstanceSchema>;
export type ReplaceInstanceHostsBody = Static<typeof ReplaceInstanceHostsBodySchema>;
export type InstanceHostsResponse = Static<typeof InstanceHostsResponseSchema>;
export type ReplaceInstanceHostsResponse = Static<typeof ReplaceInstanceHostsResponseSchema>;
export type HostedInstancesResponse = Static<typeof HostedInstancesResponseSchema>;
export type ServerDiagnostics = Static<typeof ServerDiagnosticsSchema>;
export type CollectServerDiagnosticsResponse = Static<typeof CollectServerDiagnosticsResponseSchema>;
export type EvidenceQuality = Static<typeof EvidenceQualitySchema>;
export type FilesystemEvidence = Static<typeof FilesystemEvidenceSchema>;
export type JournalEvidence = Static<typeof JournalEvidenceSchema>;
export type PhysicalFileEvidence = Static<typeof PhysicalFileEvidenceSchema>;
export type HostEvidenceGap = Static<typeof HostEvidenceGapSchema>;
export type LinuxHostEvidence = Static<typeof LinuxHostEvidenceSchema>;
export type StorageDescriptor = Static<typeof StorageDescriptorSchema>;
export type DiagnosticGap = Static<typeof DiagnosticGapSchema>;
export type InstanceHostEvidenceResponse = Static<typeof InstanceHostEvidenceResponseSchema>;
