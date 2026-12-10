/**
 * Slide - Database Operations API Server
 */
import 'dotenv/config';
import { drainWorkers } from './src/lifecycle/drain-workers.js';
import { registerIndexRoutes } from './src/index-routes.js';
import { recordSshTrustRequest } from './src/security/ssh-trust-audit.js';
import { SystemEventWorkflow } from './src/investigations/system-event-workflow.js';
import { registerResourceIdentityRoutes } from './src/resources/resource-identity-routes.js';
import { managedDatabasesEnabled, managedPostgresEnabled, managedMysql84Enabled, isManagedMonitor } from './src/monitoring/hertzbeat/managed-bindings.js';
import { databaseMonitoringOnly } from './src/monitoring/hertzbeat/database-snapshots.js';
import { registerManagedDatabases } from './src/monitoring/hertzbeat/managed-routes.js';
import { registerHertzBeatMetricRoutes, registerHertzBeatPilotRoutes } from './src/monitoring/hertzbeat/routes.js';
import { readHertzBeatBindings } from './src/monitoring/hertzbeat/bindings.js';
import { registerHertzBeatEventRoutes } from './src/monitoring/hertzbeat/events-routes.js';
import { readHertzBeatReceiptConfig, registerHertzBeatReceiptIngest } from './src/monitoring/hertzbeat/delivery-receipts.js';
import { hertzBeatMonitoringCutoverEnabled, SLIDE_MONITORING_CUTOVER } from './src/monitoring/hertzbeat/cutover.js';
import { createHertzBeatEventSync } from './src/monitoring/hertzbeat/events-sync.js';
import { createHertzBeatReader, readHertzBeatConnection, readOrigin } from './src/monitoring/hertzbeat/transport.js';
import { eventPollIntervalMs } from './src/monitoring/hertzbeat/events-source.js';
import { registerResourceTriggerRead } from './src/metrics/triggers/resource-detail-routes.js';
import { registerAlertEscalationRoute } from './src/alert-escalation-routes.js';
import { deliveryStore } from './src/workflows/delivery-store.js';
import { registerAlertDependencyRoutes } from './src/alert-dependency-routes.js';
import { registerTemplateGovernanceRoutes } from './src/metrics/templates/governance-routes.js';
import { registerTemplateAuthoringRoutes } from './src/metrics/templates/authoring-routes.js';
import { registerDiscoveryRoutes } from './src/metrics/templates/discovery-routes.js';
import { registerAlertListRoute } from './src/alert-list-route.js';
import { registerMaintenanceRoutes } from './src/maintenance-routes.js';
import { registerEventReadRoutes, requireEventAccess } from './src/alert-event-access.js';
import { excludeActionJobs } from './src/operations/actions/worker.js';
import { createOperationsComposition } from './src/operations/composition.js';
import { investigationBudgetConfiguration } from './src/investigations/session-bridge.js';
import {investigationRuntimeConfiguration} from './src/investigations/runtime-configuration.js';
import { InvestigationExecutor } from './src/investigations/executor.js';
import { createSystemComposition, type SystemComposition } from './src/investigations/system-composition.js';
import { registerSystemEventRoutes, SystemEventReader } from './src/investigations/system-event-routes.js';
import { instanceHistoryContext } from './src/resources/instance-history-context.js';
import { InstanceRemovalResponseSchema } from './src/contracts/public-api.js';
import { instanceRemovalStore, instanceRemovalService } from './src/resources/instance-removal-service.js';
import { instanceAccessLifecycle } from './src/resources/instance-access-lifecycle.js';
import { startMetricRetention } from './src/workflows/metric-retention-handler.js';
import { registerWorkflowHandlers, registerCronRunHandler } from './src/workflows/register-workflow-handlers.js';
import { registerHealthRoutes } from './src/health-routes.js';
import { registerLLMSceneRoutes } from './src/llm/scene-routes.js';
import { LLMConfigurationError, resolveSceneModel } from './src/llm/scene-routing.js';
import { registerModelDiscoveryRoutes } from './src/llm/model-discovery.js';
import { registerConnectionTestRoutes } from './src/llm/connection-test-routes.js';
import { capacityInstanceIds } from './src/capacity-scope.js';
import { reportAttachmentDisposition } from './src/report-download.js';
import { randomUUID } from 'node:crypto';
import { createFatalProcessHandler } from './src/security/fatal-process.js';
import { installConsoleRedaction } from './src/security/log-redaction.js';

installConsoleRedaction();
process.on('uncaughtException', createFatalProcessHandler('FATAL_UNCAUGHT_EXCEPTION'));
process.on('unhandledRejection', createFatalProcessHandler('FATAL_UNHANDLED_REJECTION'));

import Fastify from 'fastify';
import { authDatabaseService } from './src/auth-database-service.js';
import { createVerifyToken } from './src/auth-middleware.js';
import {
  actorContextService,
  signAccessToken,
} from './src/auth/actor-context.js';
import { hasPermission, requirePermission } from './src/auth/require-permission.js';
import {
  getAccessibleInstanceIds,
  hasInstanceAccess,
  hasUnrestrictedInstanceAccess,
  requireInstanceAccess,
  requireUnrestrictedInstanceAccess,
} from './src/auth/require-instance-access.js';
import { RbacService } from './src/auth/rbac-service.js';
import { rbacApiRoutes } from './src/auth/rbac-api.js';
import { registerAuthSessionConfigRoutes } from './src/auth/session-config-routes.js';
import { registerInstanceListRoutes } from './src/instance-list-routes.js';
import { registerInstanceQueryRoutes } from './src/instance-query-routes.js';
import { registerQueryAnalysisRoutes } from './src/query-analysis-routes.js';
import { registerFeedbackRoutes } from './src/feedback-routes.js';
import { authSessionConfigService } from './src/auth/session-config.js';
import { strictBody, warnUnknown } from './src/utils/strict-body.js';
import { instanceDatabaseService } from './src/instance-database-service.js';
import { llmDatabaseService } from './src/llm-database-service.js';
import { publicLLMProvider } from './src/llm/public-provider.js';
import { resolveProviderFromBaseUrl, getProvider } from './src/llm/provider-catalog.js';
import { alertDatabaseService, resolveAlertTarget } from './src/alert-database-service.js';
import { alertRuleTemplateService } from './src/alert-rule-template-service.js';
import { metricsDatabaseService } from './src/metrics-database-service.js';
import { metricConsumerService } from './src/metrics/consumers/runtime.js';
import { resourceMetricRead } from './src/metrics/consumers/resource-api.js';
import { PolicyError } from './src/metrics/policy/model.js';
import { metricConfigurationService } from './src/metrics/config/routes.js';
import { databaseService } from './src/database-service.js';
import { getOracleClientStatus, initializeOracleClient } from './src/oracle-client.js';
import { llmService } from './src/llm-service.js';
import { dbConnection } from './src/db-connection.js';
import { bindApiListener } from './src/config/api-listen.js';
import { resolveApiProxyTrust } from './src/config/api-proxy.js';
import { loadSecurityConfig } from './src/config/security-config.js';
import { publicInstanceDto, publicNotificationDto, publicServerDto } from './src/security/public-dto.js';
import { isNotificationChannelType, validateNotificationChannelConfig } from './src/notification-channel-config.js';
import { requireBrandingWrite } from './src/security/branding-policy.js';
import { API_BODY_LIMIT, createLoginIpRateLimit, expensiveOperationRateLimitConfig, loginRateLimitConfig, registerHttpSecurity, sensitiveOperationRateLimitConfig } from './src/security/http-security.js';
import {
  AdapterCapabilitiesResponseSchema,
  ErrorResponseSchema,
  ServerDiagnosticsSchema,
  CollectServerDiagnosticsResponseSchema,
} from './src/contracts/public-api.js';
import { monitorCollector, createSlowQueryCollectionJob } from './src/monitor-collector.js';
import { chatDatabaseService } from './src/chat-database-service.js';
import { handleChatSend } from './src/chat-handler.js';
import { registerInvestigationFeedbackRoutes } from './src/investigations/feedback-routes.js';
import { registerInvestigationRoutes } from './src/investigations/routes.js';
import { registerInvestigationProfileRoutes } from './src/investigations/profile-routes.js';
import { registerInvestigationGovernanceRoutes } from './src/investigations/governance-routes.js';
import { registerAnalysisBridgeRoutes } from './src/investigations/bridge-routes.js';
import { registerChatRoutes } from './src/chat-routes.js';
import { reportService } from './src/report-service.js';
import { getReportAccessScope } from './src/report-access.js';
import { reportDatabaseService } from './src/report-database-service.js';
import { reportConfigService, ReportConfigCreateOutcomeUnknownError, ReportConfigTargetConflictError, type UpdateReportConfigData } from './src/report-config-database-service.js';
import { InvalidReportCronError } from './src/report-cron.js';
import { ReportType } from './src/report-database-service.js';
import { reportExporter } from './src/report-exporter.js';
import { alertEngine } from './src/alert-engine.js';
import { notificationDatabaseService } from './src/notification-database-service.js';
import { notificationService } from './src/notification-service.js';
import { schemaService } from './src/schema-service.js';
import { schemaDatabaseService } from './src/schema-database-service.js';
import { topsqlAnalysisService } from './src/topsql-analysis-service.js';
import { alertRCAService } from './src/alert-rca-service.js';
import { faultDiagnosisService } from './src/fault-diagnosis-service.js';
import { analysisDispatchStore } from './src/analysis/analysis-runtime.js';
import { registerAnalysisDispatchHandler } from './src/analysis/analysis-dispatch-handler.js';
import { authorizeAnalysisRequest, analysisConfigurationVersion } from './src/analysis/analysis-identity.js';
import { createAnalysisRecoveryJob, registerAnalysisRecoveryHandler } from './src/analysis/analysis-recovery-schedule.js';
import { parseFaultDiagnosisInstanceId } from './src/fault-diagnosis-route-input.js';
import { metricRegistry } from './src/metric-registry.js';
import { findAlertMetric } from './src/metrics/alert-metric-catalog.js';
import { validateAlertThresholdUnits } from './src/alerts/threshold-units.js';
import { metricDatabaseService, type MetricTargetType } from './src/metric-database-service.js';
import { baselineCalculator } from './src/baseline-calculator.js';
import { alertEscalationService } from './src/alert-escalation-service.js';
import { alertSilenceService } from './src/alert-silence-service.js';
import { maintenanceWindowService } from './src/maintenance-window-service.js';
import { alertEventService } from './src/alert-event-service.js';
import { eventAggregator } from './src/event-aggregator.js';
import { capacityPredictor, assertPredictionHorizon, PredictionHorizonError } from './src/capacity-predictor.js';
import { aiAnalysisDatabaseService } from './src/ai-analysis-database-service.js';
import { analysisAccessSql, canReadAnalysis } from './src/analysis/analysis-access.js';
import { aiAnalysisConfigService } from './src/ai-analysis-config-service.js';
import { getAgentGreeting } from './src/agent-service.js';
import { scoringConfigService } from './src/scoring-config-service.js';
import { brandingConfigService } from './src/branding-config-service.js';
import { consistencyChecker } from './src/consistency-checker.js';
import { CapacityConsistencyMonitor, createCapacityConsistencyJob } from './src/capacity-consistency-monitor.js';
import { userPreferenceService } from './src/user-preference-service.js';
import { collectionCapabilityTracker } from './src/collection-capabilities.js';
import { assertReportTarget } from './src/report-target.js';
import { resourceService, canReadResource } from './src/resources/resource-service.js';
import { capabilityService } from './src/resources/capability-service.js';
import { observationService } from './src/resources/observation-service.js';
import { instanceHostService } from './src/resources/instance-host-service.js';
import { registerInstanceHostRoutes } from './src/instance-host-routes.js';
import { instanceDiagnosticContextService } from './src/instance-diagnostic-context-service.js';
import { sqlAuditService } from './src/sql-audit-service.js';
import { queryAuditLogs, auditLogManager, DatabaseAuditLogStore } from './src/audit/audit-log.js';
import { registerSystemAuditRoutes } from './src/audit/system-audit-routes.js';
import { sqlExecutor } from './src/sql-executor.js';
import { classifySql } from './src/sql-validator.js';
import { OperationRetryUnavailableError, PersistentOperationService } from './src/operations/operation-service.js';
import { migrateNotificationCredentials } from './src/notification-credential-migration.js';
import { MigrationRunner } from './src/migrations/runner.js';
import { WorkerLease, type LeasePool } from './src/lifecycle/worker-lease.js';
import { WorkerStartup } from './src/lifecycle/worker-startup.js';
import { InfrastructureReadiness } from './src/lifecycle/infrastructure-readiness.js';
import { WorkerRecovery } from './src/lifecycle/worker-recovery.js';
import { boundedPoolQuery } from './src/lifecycle/bounded-pool-query.js';
import { PlatformUnavailableError, platformUnavailableResponse } from './src/lifecycle/platform-unavailable.js';
import { ActorAuthenticationError } from './src/auth/actor-context.js';
import { startupConfig } from './src/lifecycle/startup-config.js';
import { registerDeliveryRoutes } from './src/workflows/delivery-routes.js';
import { JobRegistry } from './src/workflows/job-registry.js';
import { MysqlWorkflowStore } from './src/workflows/worker-runtime.js';
import { BoundedWorkflowRuntime, workflowConcurrency } from './src/workflows/bounded-worker.js';
import { createMetricSchedulerLifecycle, assertMetricSchedulerSchema } from './src/metrics/scheduler/runtime.js';
import type { MetricSchedulerLifecycle } from './src/metrics/scheduler/lifecycle.js';
import { createNotificationDispatchJob, NotificationDispatchReconciler, NotificationDispatchScheduler } from './src/workflows/notification-dispatch.js';
import { createReportScheduleJob, MysqlReportOccurrenceStore } from './src/report-scheduler.js';
import { assertCreatableDatabaseType, listAdapterCapabilities } from './src/adapters/capability-matrix.js';
import { approvalService } from './src/approval-service.js';
import { databaseLogService } from './src/database-log-service.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import { CronJobDatabaseService, cronJobService } from './src/cron/cron-job-service';
import { CronManager } from './src/cron/cron-manager';
import { CronExecutor } from './src/cron/cron-executor';
import { CronJob } from 'cron';
import { registerCronRoutes } from './src/cron/cron-routes.js';
import { createBootstrapLLMProvider, createLLMProvider, createActorBoundToolRegistry, getAgentEngine, createCronToolRegistry, resumeAgentEngine, disposeAgentEngine } from './src/adapter/get-agent-engine.js';
import { reloadOutcome } from './src/llm-config-reload.js';
import { DirectAdapter } from './src/adapter/direct-adapter.js';
import { AgentRunner } from '@slide/agent-core';
import { agentManagementService } from './src/agent-management-service.js';
import { startSessionCleanup, stopSessionCleanup } from './src/session-cleanup.js';
import { loadPredefinedSkills, skillRegistry } from './src/skills/loader.js';
import { promptManager } from './src/prompts/prompt-manager.js';
import { optimizePromptContent } from './src/prompts/optimize.js';
import { SERVER_HAS_HISTORICAL_REPORTS, SERVER_HISTORICAL_REPORT_DELETE_ERROR, serverDatabaseService } from './src/server-database-service.js';
import { serverReportService } from './src/server-report-service.js';
import { serverDiagnosticService } from './src/server-diagnostic-service.js';
import sshSessionPool from './src/ssh-session-pool.js';
import { registerAgentToolApprovalRoutes } from './src/security/agent-tool-approval-routes.js';
import { registerAgentSecurityRoutes } from './src/security/agent-security-routes.js';
import { getAgentToolApprovalService } from './src/security/agent-tool-approval-service.js';
import { registerDeviceAuthRoutes } from './src/security/device-auth-routes.js';
import { agentSecurityPolicyService } from './src/security/agent-security-policy-service.js';
import { registerNetworkDeviceRoutes } from './src/network-devices/network-device-routes.js';
import { networkDeviceCollector } from './src/network-devices/network-device-collector.js';
import { configBackupScheduler } from './src/network-devices/config-backup-scheduler.js';
import { registerResourceRoutes } from './src/resources/resource-routes.js';
import { registerMetricConsumerRoutes } from './src/metrics/consumers/routes.js';
import { registerMetricConfigurationRoutes } from './src/metrics/config/routes.js';
import { registerMetricPolicyRoutes } from './src/metrics/policy/routes.js';
import { upgradeMonitoringBindings } from './src/metrics/templates/upgrade-bindings.js';
import { registerMetricTemplateRoutes } from './src/metrics/templates/routes.js';
import { registerTemplateTriggerRoutes } from './src/metrics/triggers/routes.js';
import { registerEvidenceRoutes } from './src/evidence/evidence-api.js';
import { registerEvidenceEvaluationRoutes } from './src/evidence/evidence-evaluation-api.js';
import { registerPlatformStatusRoutes } from './src/platform/platform-status-service.js';
import { installPlatformObservation } from './src/platform/platform-observation-service.js';
import { registerSourceRoutes } from './src/platform/source-routes.js';

const fastify = Fastify({
  logger: false,
  bodyLimit: API_BODY_LIMIT,
  trustProxy: resolveApiProxyTrust(),
});

// JWT 密钥
const securityConfig = loadSecurityConfig();
const JWT_SECRET = securityConfig.jwtSecret || 'development-only-jwt-secret-not-for-production';
const rbacService = new RbacService();
const operationService = new PersistentOperationService(() => dbConnection.getPool() as any);
const workflowWorkerId = randomUUID();
// Set only after the control-plane database and worker registry are ready.
let notificationWorkflowStore: MysqlWorkflowStore | undefined;

function approvalOperationLifecycle(actorId: number) {
  return {
    onClaimed: async (approval: { operation_id: string | null; id: number }) => {
      if (approval.operation_id) {
        await operationService.transition(approval.operation_id, 'claimed', 'APPROVAL_CLAIMED', actorId, { approvalRequestId: approval.id });
      }
    },
    onExecutionStarted: async (approval: { operation_id: string | null }) => {
      if (approval.operation_id) await operationService.transition(approval.operation_id, 'running', 'APPROVAL_EXECUTION_STARTED', actorId);
    },
    onCompleted: async (approval: { operation_id: string | null; id: number }, result: { success: boolean; error?: string }, executed: boolean) => {
      if (approval.operation_id) {
        await operationService.transition(
          approval.operation_id,
          result.success ? 'succeeded' : 'failed',
          result.success ? (executed ? 'APPROVAL_EXECUTION_SUCCEEDED' : 'APPROVAL_GRANTED') : 'APPROVAL_EXECUTION_FAILED',
          actorId,
          result.success ? { approvalRequestId: approval.id } : { approvalRequestId: approval.id, error: result.error ?? 'execution_failed' },
        );
      }
    },
    onRejected: async (requestId: number) => {
      const approval = await approvalService.getRequestById(requestId);
      if (approval?.operation_id) {
        await operationService.transition(approval.operation_id, 'cancelled', 'APPROVAL_REJECTED', actorId, { approvalRequestId: requestId });
      }
    },
  };
}

const verifyToken = createVerifyToken(JWT_SECRET, actorContextService);

async function start() {
  console.info('[StartupConfig]', JSON.stringify(startupConfig()));
  // 初始化数据库连接
  console.log('🔄 正在初始化数据库连接...');
  const dbInitialized = await dbConnection.initialize();
  if (!dbInitialized) {
    console.error('❌ 数据库连接失败');
    throw new Error('数据库连接失败');
  }
  console.log('✅ 数据库连接成功');

  // 初始化 SQL 执行历史持久化存储
  const pool = dbConnection.getPool();
  if (!pool) throw new Error('数据库连接池不可用');

  // Fail fast before registering auth routes or starting the WS adapter.
  await new MigrationRunner(pool as any).run();
  console.log('✅ Schema migration ledger is current');
  await migrateNotificationCredentials(pool);
  const upgradedBindings = await upgradeMonitoringBindings(pool);
  if (upgradedBindings > 0) console.info(`[Metrics] Migrated ${upgradedBindings} monitoring bindings`);
  instanceAccessLifecycle.configure(id => instanceRemovalStore.available(id));

  if (pool) {
    const dbAuditLogStore = new DatabaseAuditLogStore(pool);
    auditLogManager.setPersistentStore(dbAuditLogStore);
    console.log('✅ SQL 执行历史持久化存储已就绪');
  }

  let cronManager: CronManager | undefined;
  let engine: Awaited<ReturnType<typeof getAgentEngine>> | undefined;
  let stopWorkflow: (() => Promise<boolean>) | undefined;
  let systemComposition: SystemComposition | undefined;
  let workflowTimer: ReturnType<typeof setInterval> | undefined;
  let dispatchAvailable = false;
  let metricLifecycle: MetricSchedulerLifecycle | undefined;
  const controlPool: LeasePool = { async query<T = unknown>(sql: string, values?: unknown[]): Promise<[T, unknown?]> {
    return boundedPoolQuery<T>(pool, sql, values);
  } };
  const ledgerSql = 'SELECT migration_id, checksum, status FROM app_schema_migrations ORDER BY migration_id';
  const [ledger] = await controlPool.query(ledgerSql);
  const schemaFingerprint = JSON.stringify(ledger);
  const probeInfrastructure = async () => {
    const [current] = await controlPool.query(ledgerSql);
    if (JSON.stringify(current) !== schemaFingerprint) throw new Error('WORKER_SCHEMA_INCOMPATIBLE');
    await controlPool.query('SELECT id, state, lease_owner, lease_expires_at FROM workflow_jobs LIMIT 0');
    return true;
  };
  const recoveredConnections = new Set<number>();
  const hertzBeatConnection = readHertzBeatConnection();
  const hertzBeatMonitoringCutover = hertzBeatMonitoringCutoverEnabled();
  if (managedDatabasesEnabled() && !hertzBeatMonitoringCutover) throw new Error('HERTZBEAT_MANAGED_DATABASES_REQUIRE_CUTOVER');
  if (hertzBeatMonitoringCutover && !hertzBeatConnection) throw new Error('HERTZBEAT_MONITORING_SOURCE_REQUIRED');
  const hertzBeatEventOptions = hertzBeatConnection && {
    sourceId: hertzBeatConnection.sourceId,
    reader: createHertzBeatReader(hertzBeatConnection),
    bindings: readHertzBeatBindings(),
    sourceUiOrigin: readOrigin(process.env.SLIDE_HERTZBEAT_ADMIN_UI_ORIGIN, true),
    pool: () => dbConnection.getPool(),
  };
  let hertzBeatTimer: ReturnType<typeof setInterval> | undefined;
  let hertzBeatRun: Promise<unknown> | undefined;
  let stopWorkersPromise: Promise<void> | undefined;
  const waitForDrain = async (stop: () => Promise<boolean>) => {
    // A bounded shutdown result of false is NOT permission to replace a worker.
    while (!await stop()) { /* wait for the same quarantined runtime */ }
  };
  const stopWorkers = () => stopWorkersPromise ??= (async () => {
    dispatchAvailable = false;
    notificationWorkflowStore = undefined;
    if (workflowTimer) clearInterval(workflowTimer);
    if (hertzBeatTimer) clearInterval(hertzBeatTimer);
    hertzBeatTimer = undefined;
    await drainWorkers([
      { name: 'hertzbeat-events', stop: () => hertzBeatRun },
      { name: 'monitor-collector', stop: () => monitorCollector.stop() },
      { name: 'network-collector', stop: () => networkDeviceCollector.stop() },
      { name: 'session-cleanup', stop: () => stopSessionCleanup() },
      { name: 'prompt-watch', stop: () => promptManager.stopWatch() },
      { name: 'alerts', stop: () => alertEngine.stopEvaluationLoop() },
      { name: 'escalation', stop: () => alertEscalationService.stop() },
      { name: 'maintenance', stop: () => maintenanceWindowService.stopCacheRefresh() },
      { name: 'config-backup', stop: () => configBackupScheduler.stop() },
      { name: 'cron', stop: () => cronManager?.stop() },
      { name: 'agent-engine', stop: () => disposeAgentEngine() },
      { name: 'metrics', stop: () => metricLifecycle && waitForDrain(() => metricLifecycle!.stop()) },
      { name: 'workflow', stop: () => stopWorkflow && waitForDrain(stopWorkflow) },
      ...Array.from(recoveredConnections, id => ({ name: `connection:${id}`, stop: () => databaseService.removeConnection(id) })),
    ], event => console.info('[WorkerDrain]', JSON.stringify(event)));
    recoveredConnections.clear();
  })();
  const recovery = new WorkerRecovery({
    lease: () => new WorkerLease(controlPool),
    probe: probeInfrastructure,
    close: stopWorkers,
    report: (state, reason) => console.info('[WorkerRecovery]', JSON.stringify({ state, reason })),
  });
  const readiness = new InfrastructureReadiness(() => recovery.ready && dispatchAvailable && !!cronManager?.getStatus().running, async () => {
    try { await recovery.assertOwned(); return await probeInfrastructure(); }
    catch { recovery.degrade(); return false; }
  }, 5_000);
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = () => shutdownPromise ??= (async () => {
    const deadline = setTimeout(() => { console.error('[WorkerRecovery] FINAL_CLOSE_TIMEOUT'); process.exit(1); }, 10_000);
    try {
      await recovery.stop();
      await systemComposition?.close();
      await fastify.close();
      // HTTP drain finishes diagnostic requests before closing reusable resource clients.
      sshSessionPool.closeAll();
      await Promise.all([databaseService.closeAllConnections(), dbConnection.close()]);
    } finally { clearTimeout(deadline); }
  })();
  process.once('SIGTERM', () => { void shutdown().catch(() => process.exit(1)); });
  process.once('SIGINT', () => { void shutdown().catch(() => process.exit(1)); });
  fastify.addHook('onClose', async () => { await recovery.stop(); });
  fastify.addHook('onRequest', async (request, reply) => {
    if (request.url.split('?')[0] === '/api/health' || request.url.split('?')[0] === '/api/health/ready') return;
    if (!recovery.ready && recovery.state !== 'standby') return reply.code(503).send(platformUnavailableResponse);
    if (recovery.ready) {
      try { await recovery.assertOwned(); }
      catch { return reply.code(503).send(platformUnavailableResponse); }
    }
  });
  fastify.addHook('onSend', async (_request, reply, payload) => {
    if (reply.statusCode === 503 && typeof payload === 'string' && payload.includes('PLATFORM_UNAVAILABLE')) recovery.degrade();
    return payload;
  });

  // Required on every API process; timers and connection recovery are leader-only.
  let apiInitialized = false;
  const initializeApi = async () => {
  await agentSecurityPolicyService.initialize();
  systemComposition = await createSystemComposition(() => dbConnection.getPool());
  systemComposition.install(); // every API process records; only the leader consumes

  // 加载预定义技能到 skillRegistry
  try {
    const skills = await loadPredefinedSkills();
    for (const entry of skills) {
      skillRegistry.register(entry);
    }
    if (skills.length > 0) {
      console.log(`✅ 已加载 ${skills.length} 个 AI 技能`);
    }
  } catch (err) {
    console.warn('⚠️ 加载技能失败:', (err as Error).message);
  }

  // 加载 AI 分析提示词（支持 PROMPT_VERSION 切换）
  await promptManager.initialize();

  // 初始化 LLM 服务（加载已启用的提供商）
  await llmService.initialize();

  await metricRegistry.initialize();
  databaseService.setInstanceConfigLoader(hertzBeatMonitoringCutover ? null : async (id) => {
    const instance = await instanceDatabaseService.getInstanceById(id);
    if (!instance || (instance.lifecycle_state && instance.lifecycle_state !== 'available')) return null;
    const password = await instanceDatabaseService.getInstancePassword(id);
    if (!password) return null;
    return {
      name: instance.name,
      config: {
        host: instance.host,
        port: instance.port,
        user: instance.username,
        password,
        database: instance.database_name || (instance.db_type === 'postgresql' ? 'postgres' : undefined),
        db_type: instance.db_type,
      },
    };
  });
  apiInitialized = true;
  };

  const initializeLeaderConnections = async (startup: WorkerStartup) => {
  if (hertzBeatMonitoringCutover) return;
  // 自动重连所有 active 实例（服务重启后恢复连接池）
  console.log('🔄 正在恢复数据库连接...');
  try {
    const activeInstances = await startup.step(() => instanceDatabaseService.getAllInstances());
    const activeList = (activeInstances || []).filter((inst: any) => inst.status === 'active');
    let reconnected = 0;
    for (const inst of activeList) {
      if (managedDatabasesEnabled() && await startup.step(() => databaseMonitoringOnly(inst.id))) continue;
      try {
        const password = await startup.step(() => instanceDatabaseService.getInstancePassword(inst.id));
        if (!password) {
          console.warn(`  ⚠️  实例 ${inst.name} (id=${inst.id}) 未配置密码，跳过`);
          continue;
        }
        await startup.assertOwned();
        const ok = await startup.step(() => databaseService.addConnection(inst.id, inst.name, {
          host: inst.host,
          port: inst.port,
          user: inst.username,
          password,
          database: inst.database_name || (inst.db_type === 'postgresql' ? 'postgres' : undefined),
          db_type: inst.db_type,
        }), () => databaseService.removeConnection(inst.id));
        if (ok) {
          recoveredConnections.add(inst.id); reconnected++;
          await instanceDatabaseService.recordDetectedVersion(inst.id, await databaseService.detectVersion(inst.id), inst.db_type);
        }
      } catch (e: any) {
        startup.signal.throwIfAborted();
        console.warn(`  ⚠️  实例 ${inst.name} (id=${inst.id}) 重连失败: ${e.message}`);
      }
    }
    console.log(`✅ 已恢复 ${reconnected}/${activeList.length} 个连接`);
  } catch (e: any) {
    startup.signal.throwIfAborted();
    console.warn('⚠️  自动重连失败（不影响启动）:', e.message);
  }

  // 清理过期 refresh tokens（超过30天过期）
  try {
    const deleted = await startup.step(() => rbacService.cleanupExpiredRefreshTokens());
    if (deleted > 0) console.log(`🧹 清理了 ${deleted} 个过期的 refresh token`);
  } catch (e: any) {
    startup.signal.throwIfAborted();
    console.warn('⚠️ 清理过期 refresh token 失败:', e.message);
  }
  };

  await registerHttpSecurity(fastify);
  await registerSystemAuditRoutes(fastify, verifyToken);

  registerHealthRoutes(fastify, verifyToken, undefined, () => readiness.ready());
  const requireWorker = async (_request: unknown, reply: import('fastify').FastifyReply) => {
    if (!recovery.ready || !dispatchAvailable) return reply.code(503).send({ error: 'WORKFLOW_RUNTIME_UNAVAILABLE' });
    try { await recovery.assertOwned(); }
    catch { return reply.code(503).send({ error: 'WORKFLOW_RUNTIME_UNAVAILABLE' }); }
  };

  // 手动触发容量采集（认证保护）
  fastify.post('/api/monitor/collect-capacity', {
    config: { rateLimit: expensiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('collector:manage'), requireUnrestrictedInstanceAccess(), requireWorker],
  }, async (_request, reply) => {
    try {
      await (monitorCollector as any).collectCapacity();
      reply.send({ message: '容量采集完成' });
    } catch (err: any) {
      reply.code(500).send({ error: err.message });
    }
  });

  // 注册 verifyToken 装饰器供 rbac-api.ts 使用
  fastify.decorate('verifyToken', verifyToken);

  // 注册 RBAC 管理 API
  await fastify.register(rbacApiRoutes);
  await registerAuthSessionConfigRoutes(fastify, verifyToken);
  await registerFeedbackRoutes(fastify, verifyToken);
  await registerInvestigationRoutes(fastify, verifyToken);
  await createOperationsComposition(() => dbConnection.getPool(), { jwtSecret: JWT_SECRET }).register(fastify);
  await registerInvestigationFeedbackRoutes(fastify, verifyToken);
  await registerInvestigationProfileRoutes(fastify, verifyToken);
  await registerInvestigationGovernanceRoutes(fastify, verifyToken);
  await registerSystemEventRoutes(fastify, verifyToken, new SystemEventReader(() => dbConnection.getPool()),
    new SystemEventWorkflow(() => dbConnection.getPool(), undefined, undefined, undefined, () => systemComposition!.collectionActive()));
  await registerAnalysisBridgeRoutes(fastify, verifyToken);
  await registerAgentToolApprovalRoutes(fastify, verifyToken);
  await registerAgentSecurityRoutes(fastify, verifyToken);
  await registerDeviceAuthRoutes(fastify, verifyToken);
  await registerNetworkDeviceRoutes(fastify, verifyToken);
  registerHertzBeatPilotRoutes(fastify, verifyToken, hertzBeatConnection ? { config: undefined } : undefined);
  const readHertzBeatOverview = registerHertzBeatMetricRoutes(fastify, verifyToken, {
    connection: hertzBeatConnection, eventOptions: hertzBeatEventOptions, monitoringCutover: hertzBeatMonitoringCutover,
  });
  await registerResourceRoutes(fastify, verifyToken, undefined, undefined,
    hertzBeatMonitoringCutover ? readHertzBeatOverview : undefined);
  const hertzBeatReceiptConfig = hertzBeatMonitoringCutover ? readHertzBeatReceiptConfig() : undefined;
  registerHertzBeatEventRoutes(fastify, verifyToken, hertzBeatEventOptions, undefined, hertzBeatReceiptConfig,
    hertzBeatMonitoringCutover && process.env.SLIDE_HERTZBEAT_RECEIPTS_READ === 'true');
  if (hertzBeatEventOptions && hertzBeatReceiptConfig) {
    registerHertzBeatReceiptIngest(fastify, hertzBeatEventOptions.sourceId, hertzBeatEventOptions.pool, hertzBeatReceiptConfig);
  }
  await fastify.register(async app => {
    await registerMetricPolicyRoutes(app, verifyToken);
    await registerMetricConfigurationRoutes(app, verifyToken);
    await registerMetricConsumerRoutes(app, verifyToken);
    await registerMetricTemplateRoutes(app, verifyToken);
    await registerTemplateAuthoringRoutes(app, verifyToken);
    await registerDiscoveryRoutes(app, verifyToken);
    await registerTemplateTriggerRoutes(app, verifyToken);
    await registerResourceTriggerRead(app, verifyToken);
  });
  const observePlatformQueue = () => new MysqlWorkflowStore(() => dbConnection.getPool() as any).observeQueue();
  await installPlatformObservation(fastify, verifyToken, undefined, observePlatformQueue, () => systemComposition!.observation());
  registerPlatformStatusRoutes(fastify, verifyToken, observePlatformQueue, hertzBeatEventOptions, () => ({
    agent: recovery.ready && engine ? 'running' : recovery.state === 'standby' ? 'standby' : 'unknown',
    websocket: engine instanceof DirectAdapter
      ? engine.isWebSocketListening() ? 'listening' : 'not_listening'
      : recovery.state === 'standby' ? 'not_listening' : 'unknown',
  }));
  await registerSourceRoutes(fastify, verifyToken);
  await registerEvidenceRoutes(fastify, verifyToken);
  await registerEvidenceEvaluationRoutes(fastify, verifyToken);
  await registerInstanceHostRoutes(fastify, {
    verifyToken,
    service: instanceHostService,
    serverLookup: serverDatabaseService,
    evidenceService: instanceDiagnosticContextService,
  });

  // 版本信息（无需认证）
  fastify.get('/api/version', async (_request, reply) => {
    try {
      const [rows] = await dbConnection.getPool()!.query(
        'SELECT config_key, config_value FROM system_config WHERE config_key = ?',
        ['slide_version']
      ) as any;
      const config: Record<string, string> = {};
      for (const r of rows) config[r.config_key] = r.config_value;
      return reply.send({
        version: config.slide_version || 'v0.10',
      });
    } catch {
      return reply.send({ version: 'v0.10' });
    }
  });

  // ========== 文档查看 API ==========

  /** Doc titles in display order */
  const DOC_TITLES: Record<string, string> = {
    'README.html': '项目概述',
    'ARCHITECTURE.html': '系统架构',
    'PROJECT_STRUCTURE.html': '项目结构',
    'SECURITY.html': '安全机制',
    'USER-GUIDE.html': '用户手册',
    'OPERATIONS.html': '运维部署',
    'DEVELOPMENT-HISTORY.html': '开发历程',
    'DB-OPS-AI.html': '数据库运维与 AI 交互',
  };
  const DOC_ORDER = Object.keys(DOC_TITLES);

  fastify.get('/api/docs/list', { preHandler: [verifyToken] }, async (_request, reply) => {
    try {
      const docsDir = path.resolve(process.cwd(), '..', '..', 'docs', 'slide');
      const files = await fs.readdir(docsDir);
      const htmlFiles = files
        .filter(f => f.endsWith('.html'))
        .map(f => ({
          file: f,
          title: DOC_TITLES[f] || f.replace('.html', '').replace(/-/g, ' ').replace(/_/g, ' '),
        }))
        .sort((a, b) => DOC_ORDER.indexOf(a.file) - DOC_ORDER.indexOf(b.file));
      return reply.send({ docs: htmlFiles });
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to list docs' });
    }
  });

  fastify.get('/api/docs/files/:file', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const { file } = request.params as { file: string };
      // Path traversal protection
      if (file.includes('..') || file.includes('/') || file.includes('\\')) {
        return reply.code(400).send({ error: 'Invalid file name' });
      }
      if (!file.endsWith('.html')) {
        return reply.code(400).send({ error: 'Only .html files allowed' });
      }
      const filePath = path.resolve(process.cwd(), '..', '..', 'docs', 'slide', file);
      try {
        const content = await fs.readFile(filePath, 'utf-8');
        return reply.send({ content });
      } catch {
        return reply.code(404).send({ error: 'Document not found' });
      }
    } catch (err) {
      return reply.code(500).send({ error: 'Failed to read doc' });
    }
  });

  // 登录接口
  fastify.post('/api/auth/login', { onRequest: createLoginIpRateLimit(fastify), config: { rateLimit: loginRateLimitConfig } }, async (request, reply) => {
    const check = strictBody(request.body as Record<string, unknown>,
      ['username', 'password'], 'POST /api/auth/login');
    if (check.error) return reply.code(400).send(check.error);
    const { username, password } = check.body as { username: string; password: string };

    if (!username || !password) {
      return reply.code(400).send({ error: '用户名和密码不能为空' });
    }

    try {
      // 验证用户
      const user = await authDatabaseService.getUserByUsername(username);
      if (!user) {
        await auditLogManager.logLogin({
          username,
          success: false,
          errorMessage: 'INVALID_CREDENTIALS',
          clientIp: request.ip,
          userAgent: request.headers['user-agent'],
        }).catch(error => console.error('记录登录审计失败:', error));
        return reply.code(401).send({ error: '用户名或密码错误' });
      }

      const passwordValid = await authDatabaseService.verifyPassword(username, password);
      if (!passwordValid) {
        await auditLogManager.logLogin({
          userId: String(user.id),
          username,
          success: false,
          errorMessage: 'INVALID_CREDENTIALS',
          clientIp: request.ip,
          userAgent: request.headers['user-agent'],
        }).catch(error => console.error('记录登录审计失败:', error));
        return reply.code(401).send({ error: '用户名或密码错误' });
      }

      const actor = await actorContextService.loadActiveActor(
        user.id,
        undefined,
        String(request.id),
      );
      const sessionConfig = await authSessionConfigService.get();
      const expiresIn = authSessionConfigService.accessTokenSeconds(sessionConfig);
      const token = signAccessToken(actor, JWT_SECRET, expiresIn);
      const refreshToken = await actorContextService.issueRefreshToken(
        actor,
        authSessionConfigService.expiresAt(sessionConfig),
      );

      await auditLogManager.logLogin({
        userId: String(actor.userId),
        username: actor.username,
        success: true,
        clientIp: request.ip,
        userAgent: request.headers['user-agent'],
      }).catch(error => console.error('记录登录审计失败:', error));

      return reply.send({
        token,
        refreshToken,
        expiresIn,
        user: {
          id: actor.userId,
          username: actor.username,
        },
      });
    } catch (error: any) {
      if (error instanceof PlatformUnavailableError) return reply.code(503).send(platformUnavailableResponse);
      console.error('登录失败:', error);
      return reply.code(500).send({ error: '登录失败：' + error.message });
    }
  });

  // ========== Refresh Token API ==========

  fastify.post('/api/auth/refresh', async (request, reply) => {
    const { refreshToken } = request.body as { refreshToken: string };
    if (!refreshToken) return reply.code(400).send({ error: '缺少 refreshToken' });

    try {
      const sessionConfig = await authSessionConfigService.get();
      const rotated = await actorContextService.rotateRefreshToken(
        refreshToken,
        String(request.id),
        authSessionConfigService.expiresAt(sessionConfig),
      );
      const expiresIn = authSessionConfigService.accessTokenSeconds(sessionConfig);
      const newAccessToken = signAccessToken(rotated.actor, JWT_SECRET, expiresIn);
      return reply.send({
        token: newAccessToken,
        refreshToken: rotated.refreshToken,
        expiresIn,
      });
    } catch (error) {
      if (!(error instanceof ActorAuthenticationError)) return reply.code(503).send(platformUnavailableResponse);
      return reply.code(401).send({ error: '无效的 refresh token' });
    }
  });

  // ========== 权限查询 API ==========

  fastify.get('/api/auth/permissions', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const user = (request as any).user;
      if (!user) return reply.code(401).send({ error: '请先登录' });
      return reply.send([...user.permissions]);
    } catch (error: any) {
      console.error('获取权限失败:', error);
      return reply.code(500).send({ error: '获取权限失败：' + error.message });
    }
  });

  // ========== 用户管理 API ==========

  // 列出所有用户
  fastify.get('/api/users', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    try {
      const users = await authDatabaseService.getAllUsers();
      return reply.send(users);
    } catch (error: any) {
      return reply.code(500).send({ error: '获取用户列表失败：' + error.message });
    }
  });

  // ========== 用户管理 API ==========

  // 创建用户
  fastify.post('/api/users', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    try {
      const check = strictBody(request.body as Record<string, unknown>,
        ['username', 'password', 'email'],
        'POST /api/users',
        { role: '角色分配请使用 POST /api/v1/rbac/users/{userId}/roles' });
      if (check.error) return reply.code(400).send(check.error);
      const { username, password, email } = check.body as { username: string; password: string; email?: string };
      if (!username || !password) {
        return reply.code(400).send({ error: '用户名和密码不能为空' });
      }
      if (password.length < 8) {
        return reply.code(400).send({ error: '密码长度至少 8 位' });
      }
      // role 分配通过 RBAC API (POST /api/v1/rbac/users/:userId/roles) 完成
      const result = await authDatabaseService.createUser(username, password, email);
      if (!result.success) {
        return reply.code(400).send(result);
      }
      return reply.code(201).send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: '创建用户失败：' + error.message });
    }
  });

  // 更新用户
  fastify.put('/api/users/:id', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const check = strictBody(request.body as Record<string, unknown>,
        ['status', 'email'],
        'PUT /api/users/:id',
        { role: '角色更新请使用 POST/DELETE /api/v1/rbac/users/{userId}/roles' });
      if (check.error) return reply.code(400).send(check.error);
      const { status, email } = check.body as { status?: string; email?: string };
      const validStatuses = ['active', 'inactive', 'locked'];
      if (status !== undefined && !validStatuses.includes(status)) {
        return reply.code(400).send({ error: '无效的状态' });
      }
      if (email !== undefined && typeof email !== 'string') {
        return reply.code(400).send({ error: '邮箱必须是字符串' });
      }
      // role 更新通过 RBAC API (POST /api/v1/rbac/users/:userId/roles) 完成
      if (status === undefined && email === undefined) return reply.code(400).send({ error: '没有要更新的字段' });
      const result = await authDatabaseService.updateUserById(Number(id), { status, email });
      if (!result.success) {
        return reply.code(400).send(result);
      }
      return reply.send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: '更新用户失败：' + error.message });
    }
  });

  // 删除用户
  fastify.delete('/api/users/:id', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const userId = (request as any).user?.userId;
      if (Number(id) === userId) {
        return reply.code(400).send({ error: '不能删除自己' });
      }
      const result = await authDatabaseService.deleteUserById(Number(id));
      if (!result.success) {
        return reply.code(result.code === 'USER_HAS_RETAINED_RECORDS' ? 409 : 400).send(result);
      }
      return reply.send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: '删除用户失败，请稍后重试' });
    }
  });

  // 重置密码
  fastify.post('/api/users/:id/password', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const { password } = request.body as { password: string };
      if (!password || password.length < 8) {
        return reply.code(400).send({ error: '密码长度至少 8 位' });
      }
      const result = await authDatabaseService.changePassword(Number(id), password);
      if (!result.success) {
        return reply.code(400).send(result);
      }
      return reply.send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: '重置密码失败：' + error.message });
    }
  });

  // 获取用户偏好
  fastify.get('/api/user/preferences', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const userId = (request as any).user.userId;
      const preferences = await userPreferenceService.getPreferences(userId);
      return reply.send({ preferences });
    } catch (error: any) {
      return reply.code(500).send({ error: '获取偏好失败：' + error.message });
    }
  });

  // 保存用户偏好
  fastify.put('/api/user/preferences', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const userId = (request as any).user.userId;
      const body = request.body as { preferences?: unknown } | null | undefined;
      const preferences = body && typeof body === 'object' ? body.preferences : undefined;
      if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) {
        return reply.code(400).send({ error: 'preferences 必须是对象' });
      }
      const result = await userPreferenceService.savePreferences(userId, preferences as Record<string, unknown>);
      if (!result.success) {
        return reply.code(400).send(result);
      }
      return reply.send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: '保存偏好失败：' + error.message });
    }
  });

  registerManagedDatabases(fastify, verifyToken, hertzBeatConnection);
  await registerInstanceListRoutes(fastify, verifyToken);
  await registerInstanceQueryRoutes(fastify, verifyToken);
  await registerQueryAnalysisRoutes(fastify, verifyToken);

  await registerLLMSceneRoutes(fastify, verifyToken, requirePermission('llm:manage'));
  await registerModelDiscoveryRoutes(fastify, verifyToken, requirePermission('llm:manage'), llmDatabaseService);

  // ========== LLM 配置管理 API (CRUD) ==========

  let providerReload = Promise.resolve();
  function reloadChatProvider(): Promise<void> {
    const reload = providerReload.then(async () => {
      const engine = await getAgentEngine();
      const provider = engine instanceof DirectAdapter ? await createLLMProvider() : undefined;
      await llmService.reloadConfig();
      if (engine instanceof DirectAdapter && provider) engine.setProvider(provider);
    });
    providerReload = reload.catch(() => undefined);
    return reload;
  }

  fastify.post('/api/llm/configs/reload', { preHandler: [verifyToken, requirePermission('llm:manage')] }, async (request, reply) => {
    return reply.send(await reloadOutcome(request.log, reloadChatProvider));
  });

  // 列表
  fastify.get('/api/llm/configs', { preHandler: [verifyToken, requirePermission('llm:view')] }, async (request, reply) => {
    try {
      const configs = await llmDatabaseService.getAllProviders();
      return reply.send(configs.map(publicLLMProvider));
    } catch (error: any) {
      return reply.code(500).send({ error: '获取 LLM 配置失败：' + error.message });
    }
  });

  // 单个
  fastify.get('/api/llm/configs/:id', { preHandler: [verifyToken, requirePermission('llm:view')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const config = await llmDatabaseService.getProviderById(Number(id));
      if (!config) return reply.code(404).send({ error: '提供商不存在' });
      return reply.send(publicLLMProvider(config));
    } catch (error: any) {
      return reply.code(500).send({ error: '获取 LLM 配置失败：' + error.message });
    }
  });

  // 创建
  fastify.post('/api/llm/configs', { preHandler: [verifyToken, requirePermission('llm:manage')] }, async (request, reply) => {
    try {
      const data = request.body as any;
      const bodyError = warnUnknown(data, ['name','displayName','deploymentType','apiKey','apiFormat','model','baseURL','modelsSupported','contextWindow','supportsFunctionCall','supportsVision','inputCostPer1k','outputCostPer1k','enabled','temperature','maxTokens','timeoutMs','rateLimitPerMinute','dailyQuota'], 'POST /api/llm/configs');
      if (bodyError) return reply.code(400).send(bodyError);
      const result = await llmDatabaseService.configureProvider(data)
      if (!result.success) return reply.send(result);
      return reply.send({ ...result, ...await reloadOutcome(request.log, reloadChatProvider) });
    } catch (error: any) {
      reply.code(500).send({ error: '创建 LLM 配置失败：' + error.message });
    }
  });

  // 更新
  fastify.put('/api/llm/configs/:id', { preHandler: [verifyToken, requirePermission('llm:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const data = request.body as any;
      const existing = await llmDatabaseService.getProviderById(Number(id));
      if (!existing) return reply.code(404).send({ error: '提供商不存在' });
      const result = await llmDatabaseService.configureProvider({ ...existing, ...data, id: Number(id) });
      if (!result.success) return reply.send(result);
      return reply.send({ ...result, ...await reloadOutcome(request.log, reloadChatProvider) });
    } catch (error: any) {
      reply.code(500).send({ error: '更新 LLM 配置失败：' + error.message });
    }
  });

  // 删除
  fastify.delete('/api/llm/configs/:id', { preHandler: [verifyToken, requirePermission('llm:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const provider = await llmDatabaseService.getProviderById(Number(id));
      if (!provider) return reply.code(404).send({ error: '提供商不存在' });
      const result = await llmDatabaseService.deleteProvider(provider.name);
      if (!result.success) return reply.send(result);
      return reply.send({ ...result, ...await reloadOutcome(request.log, reloadChatProvider) });
    } catch (error: any) {
      return reply.code(500).send({ error: '删除 LLM 配置失败：' + error.message });
    }
  });

  // 启用/禁用
  fastify.post('/api/llm/configs/:id/toggle', { preHandler: [verifyToken, requirePermission('llm:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const provider = await llmDatabaseService.getProviderById(Number(id));
      if (!provider) return reply.code(404).send({ error: '提供商不存在' });
      const result = await llmDatabaseService.toggleProvider(provider.name, !provider.enabled);
      if (!result.success) return reply.send(result);
      return reply.send({ ...result, ...await reloadOutcome(request.log, reloadChatProvider) });
    } catch (error: any) {
      reply.code(500).send({ error: '切换状态失败：' + error.message });
    }
  });

  // 设为默认
  fastify.post('/api/llm/configs/:id/default', { preHandler: [verifyToken, requirePermission('llm:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const provider = await llmDatabaseService.getProviderById(Number(id));
      if (!provider) return reply.code(404).send({ error: '提供商不存在' });
      const result = await llmDatabaseService.setDefaultProvider(provider.name);
      if (!result.success) return reply.send(result);
      return reply.send({ ...result, ...await reloadOutcome(request.log, reloadChatProvider) });
    } catch (error: any) {
      reply.code(500).send({ error: '设置默认失败：' + error.message });
    }
  });

  await registerConnectionTestRoutes(fastify, verifyToken, requirePermission('llm:manage'), llmDatabaseService, llmService);

  // 根据 Base URL 查询已知模型列表
  // 供聊天界面模型下拉框使用 — 只展示每个 provider 实际配置的 default_model
  fastify.get('/api/models', { preHandler: [verifyToken] }, async (_request, reply) => {
    try {
      const providers = await llmDatabaseService.getEnabledProviders();
      const catalog: Array<{
        id: string; name: string; provider: string;
        contextWindow?: number; reasoning?: boolean;
      }> = [];
      for (const p of providers) {
        if (p.default_model) {
          catalog.push({
            id: p.default_model,
            name: p.default_model,
            provider: p.name,
            contextWindow: p.context_window || undefined,
            reasoning: false,
          });
        }
      }
      return reply.send(catalog);
    } catch (err: any) {
      return reply.code(500).send({ error: '获取模型列表失败：' + err.message });
    }
  });

  fastify.get('/api/llm/models', { preHandler: [verifyToken] }, async (request, reply) => {
    const { baseUrl } = request.query as { baseUrl?: string };
    if (!baseUrl) return reply.send({ models: [] });
    const providerId = resolveProviderFromBaseUrl(baseUrl);
    if (!providerId) return reply.send({ models: [] });
    const provider = getProvider(providerId);
    if (!provider) return reply.send({ models: [] });
    return reply.send({ models: provider.models.map(m => ({ id: m.id, name: m.name })) });
  });

  async function requireAlertAccess(request: any, reply: any, alertId: number, minLevel: 'read-only' | 'read-write' = 'read-only') {
    const alert = await alertDatabaseService.getAlertAccessTarget(alertId);
    if (!alert) {
      reply.code(404).send({ error: '告警不存在' });
      return null;
    }
    const permissions = new Set<string>(Array.isArray(request.user?.permissions) ? request.user.permissions : []);
    const resolved = resolveAlertTarget(alert);
    const boundary = request.user?.resourceBoundary;
    const isUnrestrictedAdmin = permissions.has('*') && !boundary;
    let targetAllowed = false;
    if (resolved.anomaly) {
      targetAllowed = isUnrestrictedAdmin;
    } else if (resolved.target_type === 'network_device') {
      targetAllowed = hasPermission(permissions, minLevel === 'read-only' ? 'network_devices:view' : 'network_devices:manage')
        && (!boundary?.networkDeviceIds || boundary.networkDeviceIds.includes(resolved.network_device_id!));
    } else if (resolved.target_type === 'server') {
      targetAllowed = hasPermission(permissions, minLevel === 'read-only' ? 'servers:view' : 'servers:manage')
        && (!boundary?.serverIds || boundary.serverIds.includes(resolved.server_id!));
    } else if (resolved.target_type === 'instance') {
      targetAllowed = hasInstanceAccess(request.user, resolved.instance_id!, minLevel);
    }
    if (!targetAllowed) {
      reply.code(404).send({ error: '告警不存在' });
      return null;
    }
    return alert;
  }

  // 告警列表
  await registerAlertListRoute(fastify,verifyToken);

  // 确认告警（人工确认：设置 status = 'acknowledged'）
  fastify.post('/api/alerts/:id/read', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (!await requireAlertAccess(request, reply, Number(id), 'read-write')) return reply;
      const result = await alertDatabaseService.acknowledgeAlert(Number(id), (request as any).user.userId);
      return reply.code(result.success ? 200 : result.error === 'ALERT_NOT_ACKNOWLEDGEABLE' ? 409 : 503).send(result);
    } catch (error: any) { return reply.code(500).send({ error: error.message }); }
  });

  fastify.delete('/api/alerts', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      if (!hasUnrestrictedInstanceAccess((request as any).user)) {
        return reply.code(403).send({ error: '清除全局告警需要不受限的实例管理权限' });
      }
      const { retentionDays } = request.query as { retentionDays?: unknown };
      // 默认保留最近 30 天；前端主动传 0 可强制清除全部
      if (retentionDays !== undefined && (typeof retentionDays !== 'string' || retentionDays.trim() === '')) {
        return reply.code(400).send({ error: 'retentionDays 必须为非负整数' });
      }
      const days = retentionDays !== undefined ? Number(retentionDays) : 30;
      if (!Number.isSafeInteger(days) || days < 0) {
        return reply.code(400).send({ error: 'retentionDays 必须为非负整数' });
      }
      const result = await alertDatabaseService.clearAllAlerts(days);
      if (result.success) {
        reply.send({ message: '已清除告警', deletedCount: result.deletedCount });
      } else {
        reply.code(500).send({ error: result.error });
      }
    } catch (error: any) {
      reply.code(500).send({ error: '清除告警失败：' + error.message });
    }
  });

  // 监控指标
  fastify.get('/api/metrics/:instanceId', { preHandler: [verifyToken, requirePermission('metric:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    const { instanceId } = request.params as any;
    try {
      const metrics = await resourceMetricRead((request as any).user,{type:'instance',id:Number(instanceId)});
      const live = await actorContextService.revalidateActor((request as any).user, request.id);
      if (!hasPermission(new Set(live.permissions), 'metric:view')) return reply.code(403).send({ error: 'POLICY_FORBIDDEN' });
      reply.send(metrics);
    } catch (error: any) {
      if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      if (error instanceof PolicyError) return reply.code(error.status).send({ error: error.code });
      reply.code(500).send({ error: '获取监控指标失败：' + error.message });
    }
  });

  await registerChatRoutes(fastify, {
    verifyToken,
    service: chatDatabaseService,
    handleChatSend,
    getGreeting: getAgentGreeting,
    getModelDefaults: async () => {
      const { provider, model } = await resolveSceneModel(llmDatabaseService, 'chat', { requiresFunctionCall: true });
      return { model, modelProvider: provider.name };
    },
  });

  fastify.get('/api/resources/:type/:id', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const { type, id } = request.params as { type: 'instance' | 'server' | 'network_device'; id: string };
      if (!['instance', 'server', 'network_device'].includes(type) || !Number.isInteger(Number(id)) || Number(id) < 1) return reply.code(400).send({ error: 'Invalid resource reference' });
      return reply.send({ detail: await resourceService.detail((request as any).user, { type, id: Number(id) }) });
    } catch (error: any) {
      return reply.code(error?.message === 'RESOURCE_FORBIDDEN' || error?.message === 'RESOURCE_NOT_FOUND' ? 404 : 500).send({ error: error?.message || 'Resource lookup failed' });
    }
  });

  fastify.get('/api/resources/:type/:id/relations', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const { type, id } = request.params as { type: 'instance' | 'server' | 'network_device'; id: string };
      if (!['instance', 'server', 'network_device'].includes(type) || !Number.isInteger(Number(id)) || Number(id) < 1) {
        return reply.code(400).send({ error: 'Invalid resource reference' });
      }
      const relations = await resourceService.currentRelations((request as any).user, { type, id: Number(id) });
      return reply.send({ relations });
    } catch (error: any) {
      return reply.code(error?.message === 'RESOURCE_FORBIDDEN' ? 404 : 500).send({ error: error?.message || 'Resource lookup failed' });
    }
  });

  fastify.post('/api/resources/:type/:id/relations', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const { type, id } = request.params as { type: 'instance' | 'server' | 'network_device'; id: string };
      const body = request.body as Record<string, unknown>;
      const target = body?.target as { type?: 'instance' | 'server' | 'network_device'; id?: number } | undefined;
      if (!['instance', 'server', 'network_device'].includes(type) || !target || !['instance', 'server', 'network_device'].includes(target.type ?? '') || !Number.isInteger(Number(id)) || !Number.isInteger(target.id)) {
        return reply.code(400).send({ error: 'Invalid relation reference' });
      }
      await resourceService.createRelation((request as any).user, {
        source: { type, id: Number(id) }, target: { type: target.type, id: target.id },
        relationType: body.relationType as any, provenance: typeof body.provenance === 'string' ? body.provenance : '',
        validFrom: body.validFrom ? new Date(String(body.validFrom)) : new Date(),
        validUntil: body.validUntil ? new Date(String(body.validUntil)) : null,
      });
      return reply.code(201).send({ ok: true });
    } catch (error: any) {
      const code = error?.message === 'RESOURCE_FORBIDDEN' ? 404 : error?.message?.startsWith('RESOURCE_') ? 400 : 500;
      return reply.code(code).send({ error: error?.message || 'Resource relation failed' });
    }
  });

  fastify.get('/api/resources/:type/:id/capabilities/:key', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const { type, id, key } = request.params as { type: 'instance' | 'server' | 'network_device'; id: string; key: string };
      if (!['instance', 'server', 'network_device'].includes(type) || !Number.isInteger(Number(id)) || !key) return reply.code(400).send({ error: 'Invalid capability reference' });
      const capability = await capabilityService.get((request as any).user, { type, id: Number(id) }, key);
      return reply.send({ capability });
    } catch (error: any) {
      return reply.code(error?.message === 'RESOURCE_FORBIDDEN' ? 404 : 500).send({ error: error?.message || 'Capability lookup failed' });
    }
  });

  fastify.put('/api/resources/:type/:id/capabilities/:key', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const { type, id, key } = request.params as { type: 'instance' | 'server' | 'network_device'; id: string; key: string };
      const body = request.body as Record<string, unknown>;
      if (!['instance', 'server', 'network_device'].includes(type) || !Number.isInteger(Number(id)) || !key || typeof body.state !== 'string') return reply.code(400).send({ error: 'Invalid capability payload' });
      await capabilityService.put((request as any).user, {
        resource: { type, id: Number(id) }, key, state: body.state as any,
        evidence: body.evidence as Record<string, unknown> | undefined, reason: typeof body.reason === 'string' ? body.reason : undefined,
        checkedAt: body.checkedAt ? new Date(String(body.checkedAt)) : new Date(), validUntil: body.validUntil ? new Date(String(body.validUntil)) : null,
      });
      return reply.send({ ok: true });
    } catch (error: any) {
      const code = error?.message === 'RESOURCE_FORBIDDEN' ? 404 : error?.message?.startsWith('CAPABILITY_') ? 400 : 500;
      return reply.code(code).send({ error: error?.message || 'Capability update failed' });
    }
  });

  fastify.get('/api/resources/:type/:id/observations/:metricId', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const { type, id, metricId } = request.params as { type: 'instance' | 'server' | 'network_device'; id: string; metricId: string };
      const { validForMs, from, to, limit } = request.query as { validForMs?: string; from?: string; to?: string; limit?: string };
      const validity = validForMs === undefined ? 300_000 : Number(validForMs);
      if (!['instance', 'server', 'network_device'].includes(type) || !Number.isInteger(Number(id)) || !metricId || !Number.isFinite(validity) || validity < 1 || validity > 86_400_000) {
        return reply.code(400).send({ error: 'Invalid observation query' });
      }
      if (from !== undefined || to !== undefined || limit !== undefined) {
        const fromAt = new Date(String(from));
        const toAt = new Date(String(to));
        const parsedLimit = limit === undefined ? undefined : Number(limit);
        if (!from || !to || Number.isNaN(fromAt.getTime()) || Number.isNaN(toAt.getTime()) || (parsedLimit !== undefined && (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 1_000))) {
          return reply.code(400).send({ error: 'Invalid observation range query' });
        }
        const observations = await observationService.range((request as any).user, { type, id: Number(id) }, metricId, {
          from: fromAt, to: toAt, validForMs: validity, limit: parsedLimit,
        });
        return reply.send({ observations });
      }
      const observation = await observationService.latest((request as any).user, { type, id: Number(id) }, metricId, { validForMs: validity });
      return reply.send({ observation });
    } catch (error: any) {
      if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      if (error instanceof PolicyError) return reply.code(error.status).send({ error: error.code });
      const code = error?.message === 'RESOURCE_FORBIDDEN' ? 404 : error?.message === 'METRIC_ID_UNSUPPORTED' || error?.message === 'OBSERVATION_RANGE_INVALID' ? 400 : 500;
      return reply.code(code).send({ error: error?.message || 'Observation lookup failed' });
    }
  });

  // ========== Agent List API (DirectAdapter) ==========
  fastify.get('/api/agents', { preHandler: [verifyToken] }, async (_request, reply) => {
    const engine = await getAgentEngine();
    return reply.send({
      defaultId: 'slide-db-ops',
      mainKey: 'main',
      scope: 'default',
      agents: [
        { id: 'slide-db-ops', name: 'Slide', identity: { name: 'Slide', avatarUrl: '' } },
      ],
      capabilities: engine.capabilities().features,
    });
  });

  // ========== Agent Management API ==========

  // GET /api/agent/skills — 列出所有技能
  fastify.get('/api/agent/skills', { preHandler: [verifyToken, requirePermission('ai:view')] }, async (_request, reply) => {
    try {
      const skills = agentManagementService.listSkills();
      return { ok: true, skills };
    } catch (error: any) {
      return reply.code(500).send({ error: '获取技能列表失败：' + error.message });
    }
  });

  // POST /api/agent/skills/:name/toggle — 启用/禁用技能
  fastify.post('/api/agent/skills/:name/toggle', { preHandler: [verifyToken, requirePermission('config:manage')] }, async (request, reply) => {
    try {
      const { name } = request.params as { name: string };
      const check = strictBody(request.body, ['enabled'], 'POST /api/agent/skills/:name/toggle');
      if (check.error) return reply.code(400).send(check.error);
      const { enabled } = check.body;
      if (typeof enabled !== 'boolean') return reply.code(400).send({ error: 'enabled 必须为布尔值' });
      const success = agentManagementService.toggleSkill(name, enabled);
      if (!success) {
        return reply.code(404).send({ ok: false, error: 'Skill not found' });
      }
      return { ok: true };
    } catch (error: any) {
      return reply.code(500).send({ error: '切换技能状态失败：' + error.message });
    }
  });

  // Controlled Tool/Skill extension lifecycle. Extensions are persisted as
  // drafts and are never loaded as executable API-process code.
  fastify.get('/api/agent/extensions', { preHandler: [verifyToken, requirePermission('ai:view')] }, async (request, reply) => {
    const kind = (request.query as any)?.kind;
    if (kind !== undefined && kind !== 'tool' && kind !== 'skill') return reply.code(400).send({ reasonCode: 'AGENT_EXTENSION_KIND_INVALID' });
    try {
      return reply.send({ extensions: await agentManagementService.listExtensions(kind) });
    } catch (error: any) {
      return reply.code(503).send({ reasonCode: error?.message === 'AGENT_EXTENSION_STORE_UNAVAILABLE' ? error.message : 'AGENT_EXTENSION_LIST_FAILED' });
    }
  });

  fastify.post('/api/agent/extensions', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    const actor = (request as any).user;
    try {
      const extension = await agentManagementService.createExtension(request.body as any, actor.userId);
      return reply.code(201).send({ extension });
    } catch (error: any) {
      const reasonCode = /^[A-Z0-9_]+$/.test(error?.message || '') ? error.message : 'AGENT_EXTENSION_CREATE_FAILED';
      return reply.code(reasonCode === 'AGENT_EXTENSION_STORE_UNAVAILABLE' ? 503 : 400).send({ reasonCode });
    }
  });

  // Agents and non-admin operators may submit an inert draft proposal. Only
  // administrators can edit, publish, or archive it.
  fastify.post('/api/agent/extensions/proposals', { preHandler: [verifyToken, requirePermission('ai:view')] }, async (request, reply) => {
    const actor = (request as any).user;
    try {
      const extension = await agentManagementService.createExtension(request.body as any, actor.userId);
      return reply.code(201).send({ extension, requiresAdminPublish: true });
    } catch (error: any) {
      const reasonCode = /^[A-Z0-9_]+$/.test(error?.message || '') ? error.message : 'AGENT_EXTENSION_PROPOSAL_FAILED';
      return reply.code(reasonCode === 'AGENT_EXTENSION_STORE_UNAVAILABLE' ? 503 : 400).send({ reasonCode });
    }
  });

  fastify.put('/api/agent/extensions/:id', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    const actor = (request as any).user;
    const id = Number((request.params as any)?.id);
    if (!Number.isSafeInteger(id) || id <= 0) return reply.code(400).send({ reasonCode: 'AGENT_EXTENSION_ID_INVALID' });
    try {
      const extension = await agentManagementService.updateExtension(id, request.body as any, actor.userId);
      return extension ? reply.send({ extension }) : reply.code(404).send({ reasonCode: 'AGENT_EXTENSION_NOT_FOUND' });
    } catch (error: any) {
      const reasonCode = /^[A-Z0-9_]+$/.test(error?.message || '') ? error.message : 'AGENT_EXTENSION_UPDATE_FAILED';
      return reply.code(reasonCode === 'AGENT_EXTENSION_STORE_UNAVAILABLE' ? 503 : 400).send({ reasonCode });
    }
  });

  fastify.post('/api/agent/extensions/:id/publish', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    const actor = (request as any).user;
    const id = Number((request.params as any)?.id);
    if (!Number.isSafeInteger(id) || id <= 0) return reply.code(400).send({ reasonCode: 'AGENT_EXTENSION_ID_INVALID' });
    try {
      const extension = await agentManagementService.setExtensionStatus(id, 'published', actor.userId);
      return extension ? reply.send({ extension }) : reply.code(409).send({ reasonCode: 'AGENT_EXTENSION_PUBLISH_NOT_ALLOWED' });
    } catch (error: any) {
      return reply.code(error?.message === 'AGENT_EXTENSION_STORE_UNAVAILABLE' ? 503 : 400).send({ reasonCode: error?.message || 'AGENT_EXTENSION_PUBLISH_FAILED' });
    }
  });

  fastify.delete('/api/agent/extensions/:id', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    const actor = (request as any).user;
    const id = Number((request.params as any)?.id);
    if (!Number.isSafeInteger(id) || id <= 0) return reply.code(400).send({ reasonCode: 'AGENT_EXTENSION_ID_INVALID' });
    try {
      const extension = await agentManagementService.setExtensionStatus(id, 'archived', actor.userId);
      return extension ? reply.send({ extension }) : reply.code(404).send({ reasonCode: 'AGENT_EXTENSION_NOT_FOUND' });
    } catch (error: any) {
      return reply.code(error?.message === 'AGENT_EXTENSION_STORE_UNAVAILABLE' ? 503 : 400).send({ reasonCode: error?.message || 'AGENT_EXTENSION_DELETE_FAILED' });
    }
  });

  // GET /api/agent/tools — 列出所有工具
  fastify.get('/api/agent/tools', { preHandler: [verifyToken, requirePermission('ai:view')] }, async (_request, reply) => {
    try {
      const tools = await agentManagementService.listTools();
      return { ok: true, tools };
    } catch (error: any) {
      return reply.code(500).send({ error: '获取工具列表失败：' + error.message });
    }
  });

  // GET /api/agent/status — 获取 Agent 运行时状态
  fastify.get('/api/agent/status', { preHandler: [verifyToken] }, async (_request, reply) => {
    try {
      const engine = await getAgentEngine();
      const caps = engine.capabilities();
      return {
        ok: true,
        status: {
          streaming: caps.streaming,
          toolCalling: caps.toolCalling,
          maxContextTokens: caps.maxContextTokens,
          supportsCustomSystemPrompt: caps.supportsCustomSystemPrompt,
        },
      };
    } catch (error: any) {
      reply.code(500).send({ error: '获取 Agent 状态失败：' + error.message });
    }
  });

  // ========== 提示词管理 API ==========

  // GET /api/ai/prompts — 列出所有提示词类型和版本
  fastify.get('/api/ai/prompts', { preHandler: [verifyToken, requirePermission('ai:view')] }, async (_request, reply) => {
    try {
      const types = promptManager.getAllTypes();
      return { ok: true, types };
    } catch (error: any) {
      reply.code(500).send({ error: '获取提示词列表失败：' + error.message });
    }
  });

  // GET /api/ai/prompts/:type — 获取单个类型的版本信息
  fastify.get('/api/ai/prompts/:type', { preHandler: [verifyToken, requirePermission('ai:view')] }, async (request, reply) => {
    try {
      const { type } = request.params as { type: string };
      const info = promptManager.getTypeInfo(type);
      if (!info) return reply.code(404).send({ error: '提示词类型不存在' });
      return { ok: true, ...info };
    } catch (error: any) {
      reply.code(500).send({ error: '获取提示词失败：' + error.message });
    }
  });

  // POST /api/ai/prompts/:type/switch — 切换活跃版本
  fastify.post('/api/ai/prompts/:type/switch', { preHandler: [verifyToken, requirePermission('ai:manage')] }, async (request, reply) => {
    try {
      const { type } = request.params as { type: string };
      const { version } = request.body as { version: number };
      if (!Number.isSafeInteger(version) || version < 1) return reply.code(400).send({ error: '版本号无效' });
      const info = promptManager.getTypeInfo(type);
      if (!info) return reply.code(404).send({ error: '提示词类型不存在' });
      const exists = await promptManager.setActiveVersion(type, version);
      if (!exists) return reply.code(404).send({ error: `版本 v${version} 不存在` });
      return { ok: true, activeVersion: version };
    } catch (error: any) {
      request.log.error({ code: 'PROMPT_VERSION_SWITCH_FAILED' }, 'Prompt activation could not be saved');
      return reply.code(500).send({ error: '切换版本失败，请重试' });
    }
  });

  // PUT /api/ai/prompts/:type/versions/:version — 更新版本内容
  fastify.put('/api/ai/prompts/:type/versions/:version', { preHandler: [verifyToken, requirePermission('ai:manage')] }, async (request, reply) => {
    try {
      const { type, version: versionStr } = request.params as { type: string; version: string };
      const version = parseInt(versionStr, 10);
      const { content } = request.body as { content: string };
      if (!content) return reply.code(400).send({ error: '内容不能为空' });
      const ok = await promptManager.setVersionContent(type, version, content);
      if (!ok) return reply.code(404).send({ error: '版本不存在' });
      return { ok: true, type, version, length: content.length };
    } catch (error: any) {
      reply.code(500).send({ error: '保存提示词失败：' + (error.code || error.message), detail: error.message });
    }
  });

  // POST /api/ai/prompts/:type/versions — 创建新版本
  fastify.post('/api/ai/prompts/:type/versions', { preHandler: [verifyToken, requirePermission('ai:manage')] }, async (request, reply) => {
    try {
      const { type } = request.params as { type: string };
      const { content } = request.body as { content: string };
      if (!content) return reply.code(400).send({ error: '内容不能为空' });
      const result = await promptManager.createVersion(type, content);
      return { ok: true, ...result, type };
    } catch (error: any) {
      reply.code(500).send({ error: '创建版本失败：' + (error.code || error.message), detail: error.message });
    }
  });

  // POST /api/ai/prompts/:type/optimize — AI 辅助优化提示词
  fastify.post('/api/ai/prompts/:type/optimize', { preHandler: [verifyToken, requirePermission('ai:manage')] }, async (request, reply) => {
    try {
      const { type } = request.params as { type: string };
      const { version, focus } = request.body as { version?: number; focus?: string };

      const info = promptManager.getTypeInfo(type);
      if (!info) return reply.code(404).send({ error: '提示词类型不存在' });

      const v = version ?? info.activeVersion;
      const currentContent = promptManager.getVersionContent(type, v);
      if (!currentContent) return reply.code(404).send({ error: '版本内容不存在' });

      const displayType = { 'fault-diagnosis': '故障诊断', 'alert-rca': '告警根因分析', 'topsql-analysis': 'SQL 优化' }[type] || type;

      const optimizePrompt = `你是一个 AI 提示词优化专家。请分析下面这条用于指导 AI Agent 执行${displayType}任务的提示词，给出优化建议。

## 需要保持的要点
- 面向 AI Agent（不是人）的指令
- 必须包含可用的工具列表和工具说明
- 必须包含执行流程
- 必须要求最后调用 slide_complete_analysis 保存结果
- 输出 Markdown 格式要求

## 当前提示词
\`\`\`markdown
${currentContent}
\`\`\`

${focus ? `## 优化重点\n${focus}\n` : ''}
## 要求
1. 分析当前提示词的不足（具体指出哪些地方可以改进）
2. 给出优化后的完整提示词（直接可用）
3. 用一句话说明优化要点`;

      const optimizedContent = await optimizePromptContent(optimizePrompt);

      return {
        ok: true,
        analysis: optimizedContent,
        type,
        currentVersion: v,
      };
    } catch (error: any) {
      reply.code(error.name === 'TimeoutError' ? 408 : 500).send({ error: 'AI 优化失败：' + error.message });
    }
  });

  // ========== 数据库实例管理 API ==========

  fastify.get('/api/adapters/capabilities', { preHandler: [verifyToken], schema: { response: { 200: AdapterCapabilitiesResponseSchema } } }, async (_request, reply) => reply.send({ adapters: listAdapterCapabilities() }));

  // 创建实例
  fastify.post('/api/database/instances', { preHandler: [verifyToken, requirePermission('instance:create')] }, async (request, reply) => {
    try {
      const data = request.body as any;
      const bodyError = warnUnknown(data, ['name','environment','db_type','host','port','username','password','database_name','max_connections','connection_timeout_ms','description','tags','created_by'], 'POST /api/database/instances');
      if (bodyError) return reply.code(400).send(bodyError);
      if (managedPostgresEnabled() && data.db_type === 'postgresql') return reply.code(409).send({ error: 'MANAGED_POSTGRES_CREATE_REQUIRED' });
      if (managedMysql84Enabled() && data.db_type === 'mysql') return reply.code(409).send({ error: 'MANAGED_MONITOR_CREATE_REQUIRED' });
      const result = await instanceDatabaseService.createInstance(data);
      if (result.success) {
        return reply.send({ id: result.instanceId, message: '创建成功' });
      } else {
        return reply.code(400).send({ error: result.error });
      }
    } catch (error: any) {
      return reply.code(500).send({ error: '创建实例失败：' + error.message });
    }
  });

  await registerResourceIdentityRoutes(fastify, verifyToken);
  // Resource identity handlers are shared with isolated integration acceptance.


  // 更新实例
  fastify.put('/api/database/instances/:id', { preHandler: [verifyToken, requirePermission('instance:update'), requireInstanceAccess('read-write')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const data = request.body as any;
      const bodyError = warnUnknown(data, ['name','environment','db_type','host','port','username','password','database_name','max_connections','connection_timeout_ms','description','tags'], 'PUT /api/database/instances/:id');
      if (bodyError) return reply.code(400).send(bodyError);
      if (await databaseMonitoringOnly(Number(id))) {
        const current = await instanceDatabaseService.getPublicConnectionMetadata(Number(id));
        if (!current || (['host', 'port', 'database_name', 'db_type'] as const).some(key =>
          data[key] !== undefined && String(data[key] ?? '') !== String(current[key] ?? ''))) {
          return reply.code(409).send({ error: 'MANAGED_MONITOR_IDENTITY_LOCKED' });
        }
      }
      const result = await instanceDatabaseService.updateInstance(Number(id), data);
      if (result.success) {
        if (['host', 'port', 'username', 'password', 'database_name', 'db_type'].some(k => data && Object.prototype.hasOwnProperty.call(data, k))) {
          await databaseService.removeConnection(Number(id)).catch(() => undefined);
        }
        reply.send({ message: '更新成功' });
      } else {
        reply.code(400).send({ error: result.error });
      }
    } catch (error: any) {
      reply.code(500).send({ error: '更新实例失败：' + error.message });
    }
  });

  // 删除实例
  fastify.delete('/api/database/instances/:id', { preHandler: [verifyToken, requirePermission('instance:delete'), requireInstanceAccess('admin')], schema: { response: { 200: InstanceRemovalResponseSchema, 400: InstanceRemovalResponseSchema, 404: InstanceRemovalResponseSchema, 409: InstanceRemovalResponseSchema, 503: InstanceRemovalResponseSchema } } }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (await isManagedMonitor(Number(id))) return reply.code(409).send({ error: 'MANAGED_MONITOR_RETIRE_REQUIRED' });
      const result = await instanceDatabaseService.deleteInstance(Number(id));
      if (result.success) {
        return reply.send({ message: '删除成功', lifecycle_state: result.state });
      } else {
        return reply.code(result.statusCode ?? 409).send({ error: result.error, lifecycle_state: result.state, reasons: result.reasons ?? [] });
      }
    } catch (error: any) {
      return reply.code(503).send({ error: 'INSTANCE_REMOVAL_FAILED', lifecycle_state: 'deleting' });
    }
  });

  // 重新加载实例连接（测试成功保存密码后使用）
  fastify.post('/api/database/instances/:id/reload', { preHandler: [verifyToken, requirePermission('instance:manage'), requireInstanceAccess('read-write')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const instance = await instanceDatabaseService.getInstanceById(Number(id));
      if (!instance) {
        return reply.code(404).send({ error: '实例不存在' });
      }
      if (instance.lifecycle_state && instance.lifecycle_state !== 'available') return reply.code(410).send({ error: 'INSTANCE_REMOVED', lifecycle_state: instance.lifecycle_state });
      if (hertzBeatMonitoringCutover || await databaseMonitoringOnly(Number(id))) return reply.code(409).send({ error: 'DATABASE_INVESTIGATION_ONLY' });
      const password = await instanceDatabaseService.getInstancePassword(Number(id));
      if (!password) {
        return reply.code(400).send({ error: '实例未设置密码' });
      }
      const added = await databaseService.addConnection(Number(id), instance.name, {
        host: instance.host,
        port: instance.port,
        user: instance.username,
        password,
          database: instance.database_name || (instance.db_type === 'postgresql' ? 'postgres' : undefined),
        db_type: instance.db_type,
      });
      if (added) {
        await instanceDatabaseService.markInstanceActive(Number(id));
        await instanceDatabaseService.recordDetectedVersion(Number(id), await databaseService.detectVersion(Number(id)), instance.db_type);
        const usesHertzBeat = hertzBeatMonitoringCutover || hertzBeatEventOptions?.bindings.some(binding =>
          binding.resourceKind === 'instance' && binding.resourceId === Number(id));
        return reply.send({
          success: true,
          message: usesHertzBeat ? 'Slide 诊断连接已建立' : '连接已建立，统一采集按当前绑定调度',
          configuration: await metricConfigurationService.status((request as any).user, { type: 'instance', id: Number(id) }),
        });
      } else {
        reply.code(500).send({ success: false, error: '连接建立失败' });
      }
    } catch (error: any) {
      reply.code(500).send({ error: '重载连接失败：' + error.message });
    }
  });

  // Test a persisted target with the password supplied for this probe only.
  fastify.post('/api/database/instances/:id/test-connection', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('instance:manage'), requireInstanceAccess('read-only')],
  }, async (request, reply) => {
    if (hertzBeatMonitoringCutover) return reply.code(409).send({ error: 'DATABASE_INVESTIGATION_ONLY' });
    const check = strictBody(request.body as Record<string, unknown>, ['password'], 'POST /api/database/instances/:id/test-connection');
    if (check.error) return reply.code(400).send(check.error);
    const { password } = check.body;
    if (typeof password !== 'string' || !password.trim()) return reply.code(400).send({ error: '请输入密码' });
    try {
      const { id } = request.params as { id: string };
      const result = await instanceDatabaseService.testRegisteredConnection(Number(id), password);
      if (!result) return reply.code(404).send({ error: '实例不存在' });
      return reply.send(result);
    } catch (error) {
      if (error instanceof Error && error.message === 'INSTANCE_REMOVED') return reply.code(410).send({ error: 'INSTANCE_REMOVED' });
      return reply.code(500).send({ error: '测试连接失败' });
    }
  });

  // Test connection parameters that have not been saved.
  fastify.post('/api/database/instances/test-connection', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('instance:manage')],
  }, async (request, reply) => {
    if (hertzBeatMonitoringCutover) return reply.code(409).send({ error: 'DATABASE_INVESTIGATION_ONLY' });
    try {
      const check = strictBody(request.body as Record<string, unknown>,
          ['host', 'port', 'username', 'password', 'database_name', 'db_type'], 'POST /api/database/instances/test-connection');
        if (check.error) return reply.code(400).send(check.error);
        const { host, port, username, password, database_name, db_type } = check.body as { host: string; port: number; username: string; password: string; database_name?: string; db_type: string };
      try { assertCreatableDatabaseType(String(db_type)); } catch (error: any) { return reply.code(400).send({ error: error.message }); }
      const result = await instanceDatabaseService.testConnection({
        db_type,
        host,
        port: Number(port),
        username,
        password,
        database: database_name,
      });
      return reply.send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: '测试连接失败：' + error.message });
    }
  });

  // ========== 服务器管理 API ==========

  // 获取所有服务器

  // 创建服务器
  fastify.post('/api/servers', { preHandler: [verifyToken, requirePermission('servers:manage')] }, async (request, reply) => {
    try {
      const data = request.body as any;
      const bodyError = warnUnknown(data, ['host','port','label','environment','os_type','credential_type','credential_username','credential_value','host_key_fingerprint','ssh_trust_mode','created_by'], 'POST /api/servers');
      if (bodyError) return reply.code(400).send(bodyError);
      if (!data.host) return reply.code(400).send({ error: '缺少必填字段：host' });
      if (!data.os_type) return reply.code(400).send({ error: '缺少必填字段：os_type' });
      if (!data.credential_type) return reply.code(400).send({ error: '缺少必填字段：credential_type' });
      if (!data.credential_username) return reply.code(400).send({ error: '缺少必填字段：credential_username' });
      if (!data.credential_value) return reply.code(400).send({ error: '缺少必填字段：credential_value' });
      if (data.credential_type === 'key') await recordSshTrustRequest(Number((request as any).user?.userId), 'server', String(data.host), data.ssh_trust_mode);
      const result = await serverDatabaseService.createServer(data);
      if (result.success) {
        return reply.send({ id: result.serverId, message: '创建成功' });
      } else {
        return reply.code(400).send({ error: result.error });
      }
    } catch (error: any) {
      return reply.code(500).send({ error: '创建服务器失败：' + error.message });
    }
  });

  // 更新服务器
  fastify.put('/api/servers/:id', { preHandler: [verifyToken, requirePermission('servers:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const data = request.body as any;
      const bodyError = warnUnknown(data, ['host','port','label','environment','os_type','credential_type','credential_username','credential_value','host_key_fingerprint','ssh_trust_mode','collection_enabled'], 'PUT /api/servers/:id');
      if (bodyError) return reply.code(400).send(bodyError);
      if (data.ssh_trust_mode === 'insecure' && (data.credential_type ?? (await serverDatabaseService.getServerById(Number(id)))?.credential_type) === 'key') {
        await recordSshTrustRequest(Number((request as any).user?.userId), 'server', String(id), data.ssh_trust_mode);
      }
      const result = await serverDatabaseService.updateServer(Number(id), data);
      if (result.success) {
        return reply.send({ message: '更新成功' });
      } else {
        return reply.code(400).send({ error: result.error });
      }
    } catch (error: any) {
      reply.code(500).send({ error: '更新服务器失败：' + error.message });
    }
  });

  // 删除服务器
  fastify.delete('/api/servers/:id', { preHandler: [verifyToken, requirePermission('servers:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const result = await serverDatabaseService.deleteServer(Number(id));
      if (result.success) {
        reply.send({ message: '删除成功' });
      } else {
        if (result.error === 'SERVER_HAS_INSTANCE_RELATIONS') {
          return reply.code(409).send({ error: result.error });
        }
        if (result.error === SERVER_HAS_HISTORICAL_REPORTS) {
          return reply.code(409).send({
            error: SERVER_HISTORICAL_REPORT_DELETE_ERROR,
            code: SERVER_HAS_HISTORICAL_REPORTS,
          });
        }
        reply.code(400).send({ error: result.error });
      }
    } catch (error: any) {
      reply.code(500).send({ error: '删除服务器失败：' + error.message });
    }
  });

  // 测试连接（stateless — accepts raw credentials, not encrypted）
  fastify.post('/api/servers/test-connection', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('servers:manage')],
  }, async (request, reply) => {
    try {
      const check = strictBody(request.body as Record<string, unknown>,
        ['host', 'port', 'credential_type', 'credential_username', 'credential_value', 'host_key_fingerprint','ssh_trust_mode'], 'POST /api/servers/test-connection');
      if (check.error) return reply.code(400).send(check.error);
      const { host, port, credential_type, credential_username, credential_value, host_key_fingerprint, ssh_trust_mode } = check.body as { host: string; port: number; credential_type: string; credential_username: string; credential_value: string; host_key_fingerprint?: string; ssh_trust_mode?: string };
      if (credential_type === 'key') await recordSshTrustRequest(Number((request as any).user?.userId), 'server_probe', String(host), ssh_trust_mode);
      const result = await serverDatabaseService.testConnection(String(host), Number(port), String(credential_type), String(credential_value), String(credential_username), host_key_fingerprint, ssh_trust_mode);
      return reply.send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: '测试连接失败：' + error.message });
    }
  });

  // 轮换密钥
  fastify.post('/api/servers/:id/rotate-key', { preHandler: [verifyToken, requirePermission('servers:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const data = request.body as any;
      const bodyError = warnUnknown(data, ['credential_type','credential_username','credential_value'], 'POST /api/servers/:id/rotate-key');
      if (bodyError) return reply.code(400).send(bodyError);
      if (!data.credential_type) return reply.code(400).send({ error: '缺少必填字段：credential_type' });
      if (!data.credential_username) return reply.code(400).send({ error: '缺少必填字段：credential_username' });
      if (!data.credential_value) return reply.code(400).send({ error: '缺少必填字段：credential_value' });
      const result = await serverDatabaseService.rotateKey(Number(id), data.credential_type, data.credential_username, data.credential_value);
      if (!result.success) {
        return reply.code(400).send({ error: result.message || '密钥轮换失败' });
      }
      reply.send(result);
    } catch (error: any) {
      reply.code(500).send({ error: '密钥轮换失败：' + error.message });
    }
  });

  // ========== 服务器指标 API ==========

  const metricReadFailure = (reply: any, error: unknown) => error instanceof ActorAuthenticationError
    ? reply.code(401).send({ error: 'AUTH_REQUIRED' })
    : error instanceof PolicyError
    ? reply.code(error.status).send({ error: error.code })
    : reply.code(503).send({ error: 'METRIC_QUERY_UNAVAILABLE' });

  // 批量获取所有服务器最新指标摘要
  fastify.get('/api/servers/metrics/summary', { preHandler: [verifyToken, requirePermission('servers:view')] }, async (request, reply) => {
    try {
      const servers: Record<number, Awaited<ReturnType<typeof resourceMetricRead>>> = {};
      for (const server of await serverDatabaseService.getAllServers({ strict: true })) {
        servers[server.id] = await resourceMetricRead((request as any).user, { type: 'server', id: server.id });
      }
      const recorded_at = Object.values(servers).reduce<string | null>((latest, entry) =>
        entry.recorded_at && (!latest || entry.recorded_at > latest) ? entry.recorded_at : latest, null);
      return reply.send({ source_contract: 'metrics', servers, recorded_at });
    } catch (error) { return metricReadFailure(reply, error); }
  });

  // 获取服务器最新指标
  fastify.get('/api/servers/:id/metrics', { preHandler: [verifyToken, requirePermission('servers:view')] }, async (request, reply) => {
    try {
      const id = Number((request.params as any).id);
      if (!Number.isSafeInteger(id) || id <= 0) return reply.code(400).send({ error: 'POLICY_RESOURCE' });
      if (!await serverDatabaseService.getServerById(id)) return reply.code(404).send({ error: '服务器不存在' });
      return reply.send({ server_id: id, ...await resourceMetricRead((request as any).user, { type: 'server', id }) });
    } catch (error) { return metricReadFailure(reply, error); }
  });

  // 获取服务器指标历史
  fastify.get('/api/servers/:id/metrics/history', { preHandler: [verifyToken, requirePermission('servers:view')] }, async (request, reply) => {
    try {
      const id = Number((request.params as any).id);
      if (!Number.isSafeInteger(id) || id <= 0) return reply.code(400).send({ error: 'POLICY_RESOURCE' });
      const { range = '1h', metric } = request.query as { range?: string; metric?: string };
      const hours: Record<string, number> = { '1h': 1, '6h': 6, '24h': 24, '7d': 168, '30d': 720 };
      if (!Object.hasOwn(hours, range)) return reply.code(400).send({ error: 'QUERY_WINDOW' });
      if (!await serverDatabaseService.getServerById(id)) return reply.code(404).send({ error: '服务器不存在' });
      const to = new Date().toISOString(), from = new Date(Date.parse(to) - hours[range] * 3600000).toISOString();
      const ids = metric?.split(',').map(m => m.trim()).filter(Boolean);
      if (ids && (ids.length > 32 || ids.some(m => !/^[a-z][a-z0-9_.]{0,127}$/.test(m)))) return reply.code(400).send({ error: 'UNKNOWN_METRIC' });
      return reply.send({ server_id: id, range, ...await resourceMetricRead((request as any).user, { type: 'server', id }, {
        from, to, bucket_ms: Math.max(60000, Math.ceil(hours[range] * 3600000 / 1000)), ...(ids?.length ? { metric_ids: ids } : {}),
      }) });
    } catch (error) { return metricReadFailure(reply, error); }
  });

  const requireDiagnosticManagement = requirePermission('servers:manage');
  const publicDiagnosticError = (code: string) => code === 'SSH_COMMAND_PROTOCOL_ERROR' ? 'SSH_COMMAND_FAILED' : code;
  fastify.get('/api/servers/:id/diagnostics', {
    preHandler: [verifyToken, requirePermission('servers:view'), async (request, reply) => {
      if ((request.query as { refresh?: string })?.refresh === 'true') {
        return requireDiagnosticManagement(request, reply);
      }
    }],
    schema: { response: { 200: ServerDiagnosticsSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema, 404: ErrorResponseSchema, 422: ErrorResponseSchema, 503: ErrorResponseSchema } },
  }, async (request, reply) => {
    const id = Number((request.params as { id?: string }).id);
    if (!Number.isSafeInteger(id) || id <= 0) return reply.code(400).send({ error: 'SERVER_ID_INVALID' });
    try {
      const query = request.query as { refresh?: string };
      if (query?.refresh !== 'true') return reply.send(await serverDiagnosticService.readDiagnosticsSnapshot(id));
      const diagnostics = await serverDiagnosticService.getDiagnostics(id, { refresh: true });
      return reply.send({
        ...diagnostics,
        gaps: diagnostics.gaps.map(gap => ({ ...gap, reason: publicDiagnosticError(gap.reason) })),
      });
    } catch (error: any) {
      const code = typeof error?.message === 'string' ? error.message : 'DIAGNOSTIC_COLLECTION_FAILED';
      if (code === 'SERVER_NOT_FOUND' || code === 'DIAGNOSTIC_SNAPSHOT_NOT_FOUND') return reply.code(404).send({ error: code });
      if (code === 'HOST_OS_UNSUPPORTED') return reply.code(422).send({ error: code });
      if (code === 'SERVER_ID_INVALID') return reply.code(400).send({ error: code });
      return reply.code(503).send({ error: publicDiagnosticError(code) });
    }
  });

  fastify.post('/api/servers/:id/collect-diagnostics', {
    preHandler: [verifyToken, requirePermission('servers:manage')],
    schema: { response: { 200: CollectServerDiagnosticsResponseSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema, 404: ErrorResponseSchema, 422: ErrorResponseSchema, 503: ErrorResponseSchema } },
  }, async (request, reply) => {
    const id = Number((request.params as { id?: string }).id);
    if (!Number.isSafeInteger(id) || id <= 0) return reply.code(400).send({ error: 'SERVER_ID_INVALID' });
    try {
      const diagnostics = await serverDiagnosticService.collectDiagnostics(id);
      return reply.send({ success: true, diagnostics });
    } catch (error: any) {
      const code = typeof error?.message === 'string' ? error.message : 'DIAGNOSTIC_COLLECTION_FAILED';
      if (code === 'SERVER_NOT_FOUND') return reply.code(404).send({ error: code });
      if (code === 'HOST_OS_UNSUPPORTED' || code === 'SSH_TRUST_CONFIRMATION_REQUIRED') return reply.code(422).send({ error: code });
      if (code === 'SERVER_ID_INVALID') return reply.code(400).send({ error: code });
      return reply.code(503).send({ error: publicDiagnosticError(code) });
    }
  });

  // ========== 服务器报告 API ==========

  // POST /api/servers/reports/generate — Generate and persist server health report
  fastify.post('/api/servers/reports/generate', { preHandler: [verifyToken, requirePermission('servers:manage')] }, async (request, reply) => {
    try {
      const { server_id } = (request.body ?? {}) as { server_id?: number | null };
      if (server_id != null && (!Number.isSafeInteger(server_id) || server_id <= 0)) {
        return reply.code(400).send({ error: 'SERVER_ID_INVALID' });
      }
      const result = await serverReportService.generateAndPersist(server_id == null ? undefined : [server_id], (request as any).user);
      if (result.success) {
        return reply.send({ reportId: result.reportId, message: '报告生成并持久化成功' });
      }
      return reply.code(500).send({ error: result.error || '生成服务器健康报告失败' });
    } catch (error: any) {
      if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      if (error instanceof PolicyError) return reply.code(error.status).send({ error: error.code });
      return reply.code(500).send({ error: '生成服务器健康报告失败：' + error.message });
    }
  });

  // GET /api/servers/reports?format=html|md — Generate and return formatted report
  fastify.get('/api/servers/reports', { preHandler: [verifyToken, requirePermission('servers:view')] }, async (request, reply) => {
    try {
      const { format = 'html' } = request.query as { format?: string };
      const safeFormat = (format === 'md' || format === 'markdown') ? 'md' : 'html';
      const reportData = await serverReportService.generateReport(undefined, (request as any).user);

      if (safeFormat === 'md') {
        const md = serverReportService.generateMarkdown(reportData);
        reply.header('Content-Type', 'text/markdown; charset=utf-8').send(md);
      } else {
        const html = serverReportService.generateHtml(reportData);
        reply.header('Content-Type', 'text/html; charset=utf-8').send(html);
      }
    } catch (error: any) {
      if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      if (error instanceof PolicyError) return reply.code(error.status).send({ error: error.code });
      reply.code(500).send({ error: '生成服务器健康报告失败：' + error.message });
    }
  });

  // SQL 执行
  fastify.post('/api/database/instances/:id/execute', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('instance:query'), requireInstanceAccess('read-only')],
  }, async (request, reply) => {
    try {
      if (hertzBeatMonitoringCutover) return reply.code(409).send({ error: 'DATABASE_INVESTIGATION_ONLY' });
      const { id } = request.params as any;
      const check = strictBody(request.body as Record<string, unknown>,
          ['sql', 'database'], 'POST /api/database/instances/:id/execute');
        if (check.error) return reply.code(400).send(check.error);
        const { sql, database } = check.body;
      if (!sql) return reply.code(400).send({ error: '缺少参数：sql' });

      const instance = await instanceDatabaseService.getInstanceById(Number(id));
      if (!instance) return reply.code(404).send({ error: '实例不存在' });
      const classification = classifySql(String(sql), instance.db_type);
      if (classification.commandType !== 'read') {
        return reply.code(409).send({
          reasonCode: 'NEEDS_APPROVAL',
          classification: classification.commandType,
          detail: classification.reasonCode,
          approvalUrl: '/api/approval/submit',
        });
      }

      const user = (request as any).user;
      const rawIdempotency = request.headers['idempotency-key'];
      const idempotencyKey = typeof rawIdempotency === 'string' && rawIdempotency.length <= 128
        ? rawIdempotency
        : randomUUID();
      const operation = await operationService.create({
        actorId: user.userId,
        origin: 'sql-console',
        resource: { type: 'database-instance', id: String(id) },
        commandType: classification.commandType,
        risk: 'low',
        idempotencyKey,
        correlationId: user.requestId,
      });
      if (operation.state !== 'queued') {
        return reply.code(409).send({ reasonCode: 'OPERATION_ALREADY_EXISTS', operationId: operation.id, state: operation.state });
      }
      await operationService.transition(operation.id, 'claimed', 'READ_CLAIMED', user.userId);
      await operationService.transition(operation.id, 'running', 'READ_STARTED', user.userId);
      const result = await sqlExecutor.executeSql(Number(id), String(sql), {
        userId: String(user.userId),
        username: user.username,
        ipAddress: request.ip,
        database: typeof database === 'string' ? database : undefined,
      });
      await operationService.transition(
        operation.id,
        result.success ? 'succeeded' : 'failed',
        result.success ? 'READ_SUCCEEDED' : 'READ_FAILED',
        user.userId,
        result.success ? { rowCount: result.rowCount ?? 0, durationMs: result.duration_ms ?? 0 } : { error: result.error ?? 'execution_failed' },
      );
      if (!result.success) {
        return reply.code(400).send({ ...result, operationId: operation.id });
      }
      return reply.send({ ...result, operationId: operation.id, correlationId: user.requestId });
    } catch (error: any) {
      return reply.code(500).send({ error: 'SQL 执行失败：' + error.message });
    }
  });

  // SQL 审批
  fastify.post('/api/approval/submit', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('instance:query')],
  }, async (request, reply) => {
    try {
      const check = strictBody(request.body as Record<string, unknown>,
          ['instance_id', 'sql_text', 'database_name'], 'POST /api/approval/submit');
        if (check.error) return reply.code(400).send(check.error);
        const { instance_id, sql_text, database_name } = check.body;
      if (!instance_id || !sql_text) return reply.code(400).send({ error: '缺少参数' });
      const user = (request as any).user;
      const targetInstanceId = Number(instance_id);
      if (!hasInstanceAccess(user, targetInstanceId, 'read-write')) return reply.code(403).send({ error: '无权以读写级别访问该实例' });
      if (hertzBeatMonitoringCutover) return reply.code(409).send({ error: 'DATABASE_INVESTIGATION_ONLY' });
      const instance = await instanceDatabaseService.getInstanceById(targetInstanceId);
      if (!instance) return reply.code(404).send({ error: '实例不存在' });
      const classification = classifySql(String(sql_text), instance.db_type);
      if (classification.commandType === 'read') {
        return reply.code(400).send({ reasonCode: 'READ_DOES_NOT_REQUIRE_APPROVAL', executeUrl: `/api/database/instances/${targetInstanceId}/execute` });
      }
      if (classification.commandType !== 'write' && classification.commandType !== 'ddl') {
        return reply.code(400).send({ reasonCode: 'SQL_STATEMENT_NOT_APPROVABLE', detail: classification.reasonCode });
      }
      const rawIdempotency = request.headers['idempotency-key'];
      const operation = await operationService.create({
        actorId: user.userId,
        origin: 'sql-approval',
        resource: { type: 'database-instance', id: String(targetInstanceId) },
        commandType: classification.commandType,
        risk: classification.commandType === 'ddl' ? 'high' : 'medium',
        idempotencyKey: typeof rawIdempotency === 'string' && rawIdempotency.length <= 128 ? rawIdempotency : randomUUID(),
        correlationId: user.requestId,
      });
      if (operation.state !== 'queued') return reply.code(409).send({ reasonCode: 'OPERATION_ALREADY_EXISTS', operationId: operation.id, state: operation.state });
      try {
        // Atomically claim the queued operation before LLM evaluation/insertion so
        // concurrent replays with the same Idempotency-Key never create duplicate approvals.
        await operationService.transition(operation.id, 'claimed', 'APPROVAL_EVALUATING', user.userId);
      } catch {
        return reply.code(409).send({ reasonCode: 'OPERATION_ALREADY_EXISTS', operationId: operation.id });
      }
      let result: Awaited<ReturnType<typeof approvalService.submitForApproval>>;
      try {
        result = await approvalService.submitForApproval({
          instance_id: targetInstanceId,
          sql_text: String(sql_text),
          submitted_by: user.userId,
          target_database: typeof database_name === 'string' ? database_name : undefined,
          operation_id: operation.id,
        });
      } catch (submitError) {
        await operationService.transition(operation.id, 'unknown', 'APPROVAL_SUBMIT_FAILED', user.userId).catch(() => undefined);
        throw submitError;
      }
      if (result.request_id) await operationService.setApproval(operation.id, result.request_id);
      await operationService.transition(operation.id, 'waiting_approval', 'NEEDS_APPROVAL', user.userId, { approvalRequestId: result.request_id ?? null, commandType: classification.commandType });
      return reply.send({ ...result, operationId: operation.id, correlationId: user.requestId });
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  async function requireApprovalAccess(request: any, reply: any, approvalId: number, minLevel: 'read-only' | 'read-write' = 'read-only') {
    const approval = await approvalService.getRequestById(approvalId);
    if (!approval || !hasInstanceAccess(request.user, Number(approval.instance_id), minLevel)) {
      reply.code(404).send({ error: '审批请求不存在' });
      return null;
    }
    return approval;
  }

  fastify.post('/api/approval/batch-review', { preHandler: [verifyToken, requirePermission('approval:approve')] }, async (request, reply) => {
    try {
      const check = strictBody(request.body as Record<string, unknown>,
          ['ids', 'action', 'notes', 'execute_ids'], 'POST /api/approval/batch-review');
        if (check.error) return reply.code(400).send(check.error);
        const { ids, action, notes, execute_ids } = check.body as { ids: number[]; action: string; notes?: string; execute_ids?: number[] };
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || !ids.every((i: any) => Number.isSafeInteger(i) && i > 0)) {
        return reply.code(400).send({ error: 'ids 必须是最多 100 个正整数' });
      }
      if (!action || !['approve', 'reject'].includes(String(action))) {
        return reply.code(400).send({ error: 'action 必须是 approve 或 reject' });
      }
      const user = (request as any).user;
      const uniqueIds = [...new Set(ids as number[])];
      for (const approvalId of uniqueIds) {
        if (!await requireApprovalAccess(request, reply, approvalId, 'read-write')) return reply;
      }
      if (execute_ids !== undefined && (!Array.isArray(execute_ids)
        || !execute_ids.every((id) => uniqueIds.includes(id)))) {
        return reply.code(400).send({ error: 'execute_ids 必须是 ids 的子集' });
      }
      const items = uniqueIds.map(id => ({
        id,
        action: String(action) as 'approve' | 'reject',
        execute_after_approve: execute_ids ? execute_ids.includes(id) : true,
      }));
      const results = await approvalService.batchReview(
        { items, reviewed_by: user?.userId, notes: String(notes || '') },
        () => approvalOperationLifecycle(user.userId),
      );

      // Fire-and-forget per-item notifications
      for (const result of results) {
        if (result.success) {
          try {
            const reqDetail = await approvalService.getRequestById(result.id);
            if (reqDetail) {
              // Resolve instance name for D-13 (notification includes instance name)
              const inst = await instanceDatabaseService.getInstanceById(reqDetail.instance_id);
              const instanceName = inst?.name || String(reqDetail.instance_id);

              const channels = await notificationDatabaseService.getEnabledChannels();
              for (const channel of channels) {
                const msg = notificationService.buildApprovalMessage(channel.type, {
                  action: String(action) as 'approve' | 'reject',
                  notes: String(notes || ''),
                  sqlSummary: reqDetail.sql_text.substring(0, 100),
                  instanceName,
                  submitTime: reqDetail.created_at,
                  reviewerName: user?.username || '',
                  riskLevel: reqDetail.risk_level,
                });
                notificationService.sendWithRetry(channel, msg).catch(e =>
                  console.error(`审批通知发送失败 (#${result.id}):`, e)
                );
              }

              // D-02: Record notification sent event in timeline
              await approvalService.writeEvent(result.id, 'notified', {
                action: action as 'approve' | 'reject',
                channel_count: channels.length,
              }, user?.userId).catch(e => console.error('写入通知事件失败:', e));
            }
          } catch (e) {
            console.error(`审批通知准备失败 (#${result.id}):`, e);
          }
        }
      }

      return reply.send(results);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  fastify.post('/api/approval/:id/review', { preHandler: [verifyToken, requirePermission('approval:approve')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (!await requireApprovalAccess(request, reply, Number(id), 'read-write')) return reply;
      const check = strictBody(request.body as Record<string, unknown>,
          ['action', 'notes', 'execute_after_approve'], 'POST /api/approval/:id/review');
        if (check.error) return reply.code(400).send(check.error);
        const { action, notes, execute_after_approve } = check.body as { action: string; notes?: string; execute_after_approve?: boolean };
      if (!action || !['approve', 'reject'].includes(String(action))) {
        return reply.code(400).send({ error: 'action 必须是 approve 或 reject' });
      }
      const user = (request as any).user;
      const result = await approvalService.reviewRequest(Number(id), {
        action: action as 'approve' | 'reject',
        reviewed_by: user?.userId,
        notes: typeof notes === 'string' ? notes : undefined,
        execute_after_approve: execute_after_approve !== false,
      }, approvalOperationLifecycle(user.userId));

      // Fire-and-forget notification
      if (result.success) {
        try {
          const reqDetail = await approvalService.getRequestById(Number(id));
          if (reqDetail) {
            // Resolve instance name for D-13 (notification includes instance name)
            const inst = await instanceDatabaseService.getInstanceById(reqDetail.instance_id);
            const instanceName = inst?.name || String(reqDetail.instance_id);

            const channels = await notificationDatabaseService.getEnabledChannels();
            for (const channel of channels) {
              const message = notificationService.buildApprovalMessage(channel.type, {
                action: action as 'approve' | 'reject',
                notes: typeof notes === 'string' ? notes : '',
                sqlSummary: reqDetail.sql_text.substring(0, 100),
                instanceName,
                submitTime: reqDetail.created_at,
                reviewerName: user?.username || '',
                riskLevel: reqDetail.risk_level,
              });
              notificationService.sendWithRetry(channel, message).catch(e =>
                console.error(`审批通知发送失败 (#${id}):`, e)
              );
            }

            // D-02: Record notification sent event in timeline
            await approvalService.writeEvent(Number(id), 'notified', {
              action,
              channel_count: channels.length,
            }, user?.userId).catch(e => console.error('写入通知事件失败:', e));
          }
        } catch (e) {
          console.error(`审批通知准备失败 (#${id}):`, e);
        }
      }

      return reply.send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  fastify.get('/api/approval/pending', { preHandler: [verifyToken, requirePermission('approval:view')] }, async (request, reply) => {
    try {
      const list = await approvalService.getPendingRequests(
        getAccessibleInstanceIds((request as any).user),
      );
      return reply.send(list);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  // Unified approval feed used by the UI. `kind` is deliberately part of
  // every item so SQL and Agent approvals can be filtered without separate pages.
  fastify.get('/api/approval/unified', { preHandler: [verifyToken, requirePermission('approval:view')] }, async (request, reply) => {
    const query = request.query as { status?: unknown; limit?: unknown };
    const status = query.status === undefined ? 'pending' : String(query.status);
    if (status !== 'pending' && status !== 'processed') return reply.code(400).send({ reasonCode: 'APPROVAL_STATUS_INVALID' });
    const rawLimit = query.limit === undefined ? 100 : Number(query.limit);
    const limit = Number.isSafeInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : NaN;
    if (Number.isNaN(limit)) return reply.code(400).send({ reasonCode: 'APPROVAL_LIMIT_INVALID' });
    try {
      const [sql, agent] = await Promise.all([
        status === 'pending'
          ? approvalService.getPendingRequests(getAccessibleInstanceIds((request as any).user))
          : approvalService.getProcessedRequests(limit, getAccessibleInstanceIds((request as any).user)),
        getAgentToolApprovalService().list(status, limit),
      ]);
      const sqlItems = (sql as any[]).map((item) => ({ ...item, kind: 'sql' as const }));
      const agentItems = (agent as any[]).map((item) => ({ ...item, kind: 'agent' as const }));
      return reply.send({ items: [...sqlItems, ...agentItems].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))) });
    } catch (error: any) {
      return reply.code(503).send({ reasonCode: error?.message || 'APPROVAL_LIST_UNAVAILABLE' });
    }
  });

  fastify.get('/api/operations', { preHandler: [verifyToken] }, async (request, reply) => {
    const user = (request as any).user;
    const rawLimit = Number((request.query as any)?.limit ?? 50);
    const operations = await operationService.listForActor(user.userId, Number.isSafeInteger(rawLimit) ? rawLimit : 50);
    return reply.send({ operations });
  });

  fastify.get('/api/operations/:id', { preHandler: [verifyToken] }, async (request, reply) => {
    const user = (request as any).user;
    const operation = await operationService.getForActor(String((request.params as any).id), user.userId);
    return operation ? reply.send(operation) : reply.code(404).send({ error: 'Operation not found' });
  });

  fastify.get('/api/operations/:id/events', { preHandler: [verifyToken] }, async (request, reply) => {
    const user = (request as any).user;
    const events = await operationService.eventsForActor(String((request.params as any).id), user.userId);
    return events ? reply.send({ events }) : reply.code(404).send({ error: 'Operation not found' });
  });

  fastify.post('/api/operations/:id/cancel', { preHandler: [verifyToken] }, async (request, reply) => {
    const user = (request as any).user;
    try {
      const operation = await operationService.cancelForActor(String((request.params as any).id), user.userId);
      return operation ? reply.send({ operation }) : reply.code(404).send({ error: 'Operation not found' });
    } catch (error) {
      return reply.code(409).send({ reasonCode: 'CANCEL_NOT_AVAILABLE' });
    }
  });

  fastify.post('/api/operations/:id/retry', { preHandler: [verifyToken] }, async (request, reply) => {
    const user = (request as any).user;
    const scopeDenied = new Error('Approval retry scope denied');
    try {
      const operation = await operationService.retryForActor(String((request.params as any).id), user.userId, {
        authorize: async (connection, previous) => {
          const current = await actorContextService.revalidateActorOn({ execute: connection.query.bind(connection) }, user, String(request.id), true);
          const instanceId = Number(previous.resource.id);
          if (previous.resource.type !== 'database-instance' || !Number.isSafeInteger(instanceId) || instanceId <= 0
            || !hasPermission(new Set(current.permissions), 'instance:query') || !hasInstanceAccess(current, instanceId, 'read-write')) {
            throw scopeDenied;
          }
        },
        create: (connection, previous, nextId) => approvalService.createRollbackRetry(connection, previous, nextId),
      });
      return operation ? reply.code(202).send({ operation }) : reply.code(404).send({ error: 'Operation not found' });
    } catch (error) {
      if (error === scopeDenied) return reply.code(403).send({ reasonCode: 'RETRY_SCOPE_DENIED' });
      if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      if (error instanceof PlatformUnavailableError) return reply.code(503).send(platformUnavailableResponse);
      if (error instanceof OperationRetryUnavailableError) return reply.code(409).send({ reasonCode: 'RETRY_NOT_AVAILABLE' });
      const code = (error as { code?: unknown })?.code;
      request.log.error({ code: typeof code === 'string' ? code : undefined }, 'Operation retry could not be confirmed');
      return reply.code(503).send({ reasonCode: 'RETRY_OUTCOME_UNCONFIRMED' });
    }
  });

  // NOTE: /history MUST be registered BEFORE /:id to avoid Fastify route conflict
  fastify.get('/api/approval/history', { preHandler: [verifyToken, requirePermission('approval:view')] }, async (request, reply) => {
    try {
      const query = request.query as any;
      const rawLimit = parseInt(query.limit || '50', 10);
      const limit = Number.isFinite(rawLimit) ? Math.min(rawLimit, 200) : 50;
      const list = await approvalService.getProcessedRequests(
        limit,
        getAccessibleInstanceIds((request as any).user),
      );
      return reply.send(list);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  fastify.get('/api/approval/:id', { preHandler: [verifyToken, requirePermission('approval:view')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const req = await requireApprovalAccess(request, reply, Number(id));
      if (!req) return;
      // Enrich with instance name and db_type for detail view (per D-03, checker fix)
      const inst = await instanceDatabaseService.getInstanceById(req.instance_id);
      return reply.send({
        ...req,
        instance_name: inst?.name || String(req.instance_id),
        db_type: inst?.db_type || 'mysql',
      });
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.get('/api/approval/:id/events', { preHandler: [verifyToken, requirePermission('approval:view')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (!await requireApprovalAccess(request, reply, Number(id))) return reply;
      const events = await approvalService.getApprovalEvents(Number(id));
      return reply.send(events);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  // 获取实例指标
  fastify.get('/api/database/instances/:id/metrics', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    if (hertzBeatMonitoringCutover) return reply.code(410).send({ error: SLIDE_MONITORING_CUTOVER });
    try {
      const { id } = request.params as any;
      const resource = { type: 'instance' as const, id: Number(id) };
      const semantic = await metricConsumerService.query((request as any).user, { resource, view: 'all' });
      return reply.send({ source_contract: 'metrics', semantic_metrics: semantic });
    } catch (error: any) {
      reply.code(503).send({ error: 'METRIC_QUERY_UNAVAILABLE' });
    }
  });

  // 获取实例历史指标
  fastify.get('/api/database/instances/:id/metrics/history', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only'), instanceHistoryContext] }, async (request, reply) => {
    if (hertzBeatMonitoringCutover) return reply.code(410).send({ error: SLIDE_MONITORING_CUTOVER });
    try {
      const { id } = request.params as any;
      const { period = '1h', interval = '5m', metrics } = request.query as { period?: string; interval?: string; metrics?: string };

      // 验证参数范围
      const validPeriods = ['1h', '6h', '24h', '7d'];
      const validIntervals = ['1m', '5m', '15m', '1h'];
      if (!validPeriods.includes(period)) {
        return reply.code(400).send({ error: `period 必须为 ${validPeriods.join('/')} 之一` });
      }
      if (!validIntervals.includes(interval)) {
        return reply.code(400).send({ error: `interval 必须为 ${validIntervals.join('/')} 之一` });
      }

      const metricIds = metrics ? metrics.split(',').map(s => s.trim()).filter(Boolean) : undefined;
      // Validate metric IDs early — reject non-alphanumeric chars to prevent SQL injection
      if (metricIds) {
        const INVALID = metricIds.find(id => !/^[a-z][a-z0-9_.]{0,127}$/.test(id));
        if (INVALID) return reply.code(400).send({ error: `无效的指标 ID: ${INVALID}` });
      }
      const resource = { type: 'instance' as const, id: Number(id) };
      const periodMs = { '1h': 3600000, '6h': 21600000, '24h': 86400000, '7d': 604800000 }[period]!;
      const bucketMs = { '1m': 60000, '5m': 300000, '15m': 900000, '1h': 3600000 }[interval]!;
      const to = new Date().toISOString();
      const from = new Date(Date.parse(to) - periodMs).toISOString();
      const semantic = await metricConsumerService.query((request as any).user, { resource, view: 'all', from, to, bucket_ms: bucketMs,
        ...(metricIds?.length ? {metric_ids:metricIds} : {}) });
      return reply.send({ source_contract: 'metrics', semantic_metrics: semantic });
    } catch (error: any) {
      reply.code(503).send({ error: 'METRIC_QUERY_UNAVAILABLE' });
    }
  });

  // 获取数据库对象树（SQL 控制台用）
  // List all databases for an instance (for database selector dropdown)
  fastify.get('/api/database/instances/:id/databases', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    if (hertzBeatMonitoringCutover) return reply.code(503).send({ error: 'SOURCE_NOT_COLLECTED' });
    const { id } = request.params as any;
    try {
      const instanceId = Number(id);
      if (!databaseService.getConnection(instanceId)) {
        await databaseService.ensureConnectionAlive(instanceId);
      }
      const conn = databaseService.getConnection(instanceId);
      if (!conn) return reply.send([]);
      if (conn.db_type === 'postgresql' && conn.pgClient) {
        const res = await conn.pgClient.query('SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname');
        return reply.send((res.rows || []).map((r: any) => r.datname));
      } else if (conn.pool) {
        const [rows] = await conn.pool.query('SHOW DATABASES') as any;
        return reply.send(rows.map((r: any) => r.Database));
      } else {
        return reply.send([]);
      }
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  // 查询历史（SQL 控制台用）— 数据库持久化版本
  fastify.get('/api/database/instances/:id/query-history', { preHandler: [verifyToken, requirePermission('instance:query'), requireInstanceAccess(), instanceHistoryContext] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const query = request.query as any;
      const rawLimit = parseInt(query.limit || '50', 10);
      const limit = Number.isFinite(rawLimit) ? Math.min(rawLimit, 200) : 50;
      const offset = parseInt(query.offset || '0');
      const search = (query.search || '').trim();

      const filterParams: any = {
        eventType: 'sql_execution',
        limit,
        offset,
      };
      if (search) filterParams.search = search;
      if (id !== '0' && id !== 'all') filterParams.resourceId = String(id);

      const result = await queryAuditLogs(filterParams);

      return reply.send({
        items: result.entries.map(e => ({
          id: e.id,
          sql: e.details?.sql || '',
          instanceName: e.details?.instanceName || '',
          instanceId: e.resourceId,
          durationMs: e.details?.durationMs || 0,
          rowCount: e.details?.rowCount || 0,
          status: e.result,
          timestamp: e.timestamp,
        })),
        total: result.total,
        limit,
        offset,
      });
    } catch (error: any) {
      return reply.code(500).send({ error: '获取查询历史失败：' + error.message });
    }
  });

  // 获取容量历史趋势
  fastify.get('/api/database/instances/:id/capacity/history', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only'), instanceHistoryContext] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const hours = Number((request.query as any)?.hours) || 168; // 默认 7 天
      const history = await metricsDatabaseService.getCapacityHistory(Number(id), hours);
      return reply.send({ history });
    } catch {
      return reply.code(503).send({ error: 'SOURCE_CAPACITY_HISTORY_READ_FAILED' });
    }
  });

  // ========== 健康评分和采集能力 API (Phase 105) ==========

  // 获取健康评分历史趋势
  fastify.get('/api/database/instances/:id/health-history', {
    preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only'), instanceHistoryContext],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const query = request.query as any;
        const days = Math.min(Math.max(1, parseInt(query.days) || 7), 90);
        const history = await instanceDatabaseService.getHealthScoreHistory(Number(id), days);
        return reply.send(history);
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    },
  });

  // 获取最新一次健康检查的详细 checks
  fastify.get('/api/database/instances/:id/health-checks', {
    preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only'), instanceHistoryContext],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const latest = await instanceDatabaseService.getLatestHealthChecks(Number(id));
        if (!latest) {
          return reply.send({ checks: [], status: 'unknown' });
        }
        return reply.send(latest);
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    },
  });

  // 获取实例的采集能力状态
  fastify.get('/api/database/instances/:id/collection-capabilities', {
    preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const instance = await instanceDatabaseService.getInstanceById(Number(id));
        if (!instance) {
          return reply.code(404).send({ error: '实例不存在' });
        }
        const capabilities = collectionCapabilityTracker.getCapabilities(Number(id), instance.db_type);
        return reply.send(capabilities);
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    },
  });

  // 获取当前评分权重配置
  fastify.get('/api/scoring/config', {
    preHandler: [verifyToken, requirePermission('metric:view')],
    handler: async (request, reply) => {
      try {
        const weights = await scoringConfigService.getConfiguredWeights();
        return reply.send(weights);
      } catch (error) {
        request.log.error({ err: error }, '读取评分权重失败');
        return reply.code(500).send({ error: '无法读取有效的评分权重，请检查配置后重试' });
      }
    },
  });

  // 更新评分权重配置
  fastify.put('/api/scoring/config', {
    preHandler: [verifyToken, requirePermission('metric:manage')],
    handler: async (request, reply) => {
      try {
        const result = await scoringConfigService.saveWeights(request.body);
        if (result.success) {
          reply.send({ success: true });
        } else {
          reply.code(result.statusCode ?? 400).send({ error: result.error });
        }
      } catch (error) {
        request.log.error({ err: error }, '保存评分权重失败');
        reply.code(500).send({ error: '保存评分权重失败' });
      }
    },
  });

  // 获取品牌配置
  fastify.get('/api/branding/config', {
    preHandler: [verifyToken],
    handler: async (request, reply) => {
      try {
        const config = await brandingConfigService.getBranding();
        return reply.send(config);
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    },
  });

  // 更新品牌配置
  fastify.put('/api/branding/config', {
    preHandler: [verifyToken, requireBrandingWrite],
    handler: async (request, reply) => {
      try {
        const check = strictBody(request.body as Record<string, unknown>,
          ['cli_name', 'product_name', 'env_prefix', 'state_dir'], 'PUT /api/branding/config');
        if (check.error) return reply.code(400).send(check.error);
        const body = check.body as any;
        const result = await brandingConfigService.saveBranding(body);
        if (result.success) {
          const user = (request as any).user;
          await auditLogManager.logConfigChange({
            userId: String(user.userId),
            username: user.username,
            configKey: 'system-branding',
            newValue: Object.keys(body).sort(),
            clientIp: request.ip,
          });
          reply.send({ success: true });
        } else {
          reply.code(400).send({ error: result.error });
        }
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    },
  });

  // Dashboard: aggregated data volume trend (DASH-02 / D-07)
  // Supports instance_id (D-06) and start_date/end_date (D-05) filtering
  fastify.get('/api/dashboard/capacity-trend', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const query = request.query as any;
      const hours = Number(query?.hours) || 168;
      const instance_id = query?.instance_id ? Number(query.instance_id) : null;
      let allowedInstanceIds = getAccessibleInstanceIds((request as any).user);
      if (instance_id !== null && (!Number.isSafeInteger(instance_id) || instance_id <= 0)) {
        return reply.code(400).send({ error: 'instance_id 必须为正整数' });
      }
      if (instance_id !== null && !hasInstanceAccess((request as any).user, instance_id, 'read-only')) {
        return reply.code(403).send({ error: '无权访问该实例' });
      }
      if (query.instance_ids !== undefined) {
        if (instance_id !== null) return reply.code(400).send({ error: 'CAPACITY_SCOPE_INVALID' });
        try {
          allowedInstanceIds = capacityInstanceIds(query.instance_ids, id => hasInstanceAccess((request as any).user, id, 'read-only'));
        } catch (error) {
          const code = (error as Error).message;
          return reply.code(code === 'CAPACITY_SCOPE_FORBIDDEN' ? 403 : 400).send({ error: code });
        }
      }
      const start_date = query?.start_date || null;
      const end_date = query?.end_date || null;
      const validDate = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
      if ((start_date || end_date) && (!validDate(start_date) || !validDate(end_date) || start_date > end_date || Date.parse(end_date) > Date.now())) {
        return reply.code(400).send({ error: 'CAPACITY_DATE_RANGE_INVALID' });
      }
      if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 366) return reply.code(400).send({ error: 'CAPACITY_HOURS_INVALID' });
      const pool = dbConnection.getPool();
      if (!pool) return reply.code(500).send({ error: '数据库未连接' });

      // Build WHERE clause: support hours-based OR date-range-based filtering
      let whereClause = '';
      const params: any[] = [];

      if (start_date && end_date) {
        whereClause = 'WHERE recorded_at >= ? AND recorded_at < DATE_ADD(?, INTERVAL 1 DAY)';
        params.push(start_date, end_date);
      } else {
        whereClause = 'WHERE recorded_at >= NOW() - INTERVAL ? HOUR';
        params.push(hours);
      }

      if (instance_id) {
        whereClause += ' AND instance_id = ?';
        params.push(instance_id);
      } else if (allowedInstanceIds !== null) {
        if (allowedInstanceIds.length === 0) {
          whereClause += ' AND 1 = 0';
        } else {
          whereClause += ` AND instance_id IN (${allowedInstanceIds.map(() => '?').join(', ')})`;
          params.push(...allowedInstanceIds);
        }
      }

      // Cross-instance aggregation with hour-level bucket
      const [rows] = await pool.execute(
        `SELECT time_bucket, SUM(total_size_gb) AS total_size_gb,
           COUNT(total_size_gb) AS instance_count, MAX(recorded_at) AS observed_at
         FROM (
           SELECT instance_id, total_size_gb, recorded_at,
             DATE_FORMAT(recorded_at, '%Y-%m-%d %H:00:00') AS time_bucket,
             ROW_NUMBER() OVER (PARTITION BY instance_id, DATE_FORMAT(recorded_at, '%Y-%m-%d %H:00:00') ORDER BY recorded_at DESC, id DESC) AS sample_rank
           FROM capacity_history ${whereClause}
         ) samples
         WHERE sample_rank = 1
         GROUP BY time_bucket ORDER BY time_bucket ASC`,
        params
      ) as any;

      // Current total uses the same managed-instance scope shown by instance management.
      let currentTotal = 0;
      if (instance_id) {
        const [current] = await pool.execute(
          `SELECT data_size_gb as current_total
           FROM database_instances
           WHERE id = ?`,
          [instance_id]
        ) as any;
        currentTotal = Number(current[0]?.current_total || 0);
      } else {
        const currentScope = allowedInstanceIds === null
          ? ''
          : allowedInstanceIds.length > 0
            ? `WHERE id IN (${allowedInstanceIds.map(() => '?').join(', ')})`
            : 'WHERE 1 = 0';
        const [current] = await pool.execute(
          `SELECT COALESCE(SUM(data_size_gb), 0) as current_total
           FROM database_instances ${currentScope}`,
          allowedInstanceIds ?? [],
        ) as any;
        currentTotal = Number(current[0]?.current_total || 0);
      }

      return reply.send({
        current_total_gb: currentTotal,
        trend: rows.map((r: any) => ({
          time: r.time_bucket,
          total_size_gb: r.total_size_gb == null ? null : Number(r.total_size_gb),
          observed_at: r.observed_at,
          instance_count: Number(r.instance_count),
        })),
      });
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  // Dashboard: AI analysis daily count (DASH-03 / D-15)
  fastify.get('/api/dashboard/ai-stats', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const pool = dbConnection.getPool();
      if (!pool) return reply.code(500).send({ error: '数据库未连接' });

      const access = analysisAccessSql((request as any).user);
      const scopeSql = ` AND ${access.sql}`;

      const [rows] = await pool.execute(
        `SELECT COUNT(*) as cnt, analysis_type
         FROM ai_analysis
         WHERE created_at >= CURDATE()
         ${scopeSql}
         GROUP BY analysis_type
         UNION ALL
         SELECT COUNT(*) as cnt, NULL as analysis_type
         FROM ai_analysis
         WHERE created_at >= CURDATE()
         ${scopeSql}`,
        [...access.params, ...access.params],
      ) as any;

      let today_total = 0;
      const breakdown: Record<string, number> = {};

      for (const r of rows) {
        if (r.analysis_type === null) {
          today_total = Number(r.cnt);
        } else {
          breakdown[r.analysis_type] = Number(r.cnt);
        }
      }

      reply.send({
        today_total,
        breakdown,
        last_updated: new Date().toISOString(),
      });
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  // 获取容量数据库明细
  fastify.get('/api/database/instances/:id/capacity/databases', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    if (hertzBeatMonitoringCutover) return reply.code(503).send({ error: 'SOURCE_NOT_COLLECTED' });
    try {
      const { id } = request.params as any;
      const databases = await metricsDatabaseService.getCapacityDatabases(Number(id));
      return reply.send({ databases });
    } catch {
      return reply.code(503).send({ error: 'SOURCE_CAPACITY_DETAILS_READ_FAILED' });
    }
  });

  // 手动触发容量采集
  fastify.post('/api/database/instances/:id/capacity/collect', {
    preHandler: [verifyToken, requirePermission('instance:manage'), requireInstanceAccess('read-write')],
    handler: async (request, reply) => {
      if (hertzBeatMonitoringCutover) return reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER });
      try {
        const { id } = request.params as any;
        const capacity = await databaseService.getCapacityInfo(Number(id));
        if (!capacity) {
          return reply.code(404).send({ error: '无法获取容量信息' });
        }
        if (!Number.isFinite(capacity.total_size_gb)) {
          return reply.code(503).send({ error: 'SOURCE_CAPACITY_UNAVAILABLE' });
        }
        const totalTableCount = capacity.databases
          ? capacity.databases.reduce((sum: number, db: any) => sum + (db.table_count || 0), 0)
          : 0;
        const result = await metricsDatabaseService.recordCapacity({
          instance_id: Number(id),
          total_size_gb: capacity.total_size_gb,
          db_count: capacity.databases?.length || 0,
          table_count: totalTableCount,
          databases: capacity.databases || [],
        });
        if (result.success) {
          return reply.send({ success: true, data: { total_size_gb: capacity.total_size_gb, db_count: capacity.databases?.length, table_count: totalTableCount } });
        } else {
          return reply.code(503).send({ error: 'SOURCE_CAPACITY_STORE_FAILED' });
        }
      } catch {
        return reply.code(503).send({ error: 'SOURCE_CAPACITY_STORE_FAILED' });
      }
    }
  });

  // ========== 采集任务管理 API ==========

  // 启动采集任务
  fastify.post('/api/collector/start', {
    preHandler: [verifyToken, requirePermission('collector:manage'), requireUnrestrictedInstanceAccess(), requireWorker],
    handler: async (request, reply) => {
      const { type } = request.body as { type?: 'metrics' | 'slowQueries' | 'capacity' | 'all' };
      try {
        if (type === 'all' || !type) {
          reply.code(409).send({error:'METRIC_GLOBAL_CONTROL_REQUIRES_RESTART', configuration:'METRICS_COLLECTION_ENABLED'});
        } else {
          // 单个任务启动（需要扩展 monitorCollector）
          reply.code(400).send({ error: '暂不支持单独启动特定任务类型' });
        }
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 停止采集任务
  fastify.post('/api/collector/stop', {
    preHandler: [verifyToken, requirePermission('collector:manage'), requireUnrestrictedInstanceAccess(), requireWorker],
    handler: async (request, reply) => {
      const { type } = request.body as { type?: 'metrics' | 'slowQueries' | 'capacity' | 'all' };
      try {
        if (type === 'all' || !type) {
          reply.code(409).send({error:'METRIC_GLOBAL_CONTROL_REQUIRES_RESTART', configuration:'METRICS_COLLECTION_ENABLED'});
        } else {
          reply.code(400).send({ error: '暂不支持单独停止特定任务类型' });
        }
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 获取采集状态
  fastify.get('/api/collector/status', {
    preHandler: [verifyToken, requirePermission('collector:view')],
    handler: async (request, reply) => {
      try {
        return reply.send({ source_contract: 'metrics', ...(metricLifecycle?.status() ?? {
          enabled: false, running: false, tick_in_flight: false, configuration: 'METRICS_COLLECTION_ENABLED',
        }) });
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // ========== 报表管理 API ==========

  // 获取报表统计
  fastify.get('/api/reports/stats', {
    preHandler: [verifyToken, requirePermission('report:view')],
    handler: async (request, reply) => {
      try {
        const { instanceIds, serverIds } = getReportAccessScope((request as any).user);
        const stats = await reportDatabaseService.getReportStats(instanceIds, serverIds);
        return reply.send(stats);
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 获取报表列表
  fastify.get('/api/reports', {
    preHandler: [verifyToken, requirePermission('report:view')],
    handler: async (request, reply) => {
      try {
        const { type, instance_id, status, target_type, page = '1', limit = '20' } = request.query as any;
        const filters = {
          type: type as any,
          instance_id: instance_id ? Number(instance_id) : undefined,
          status: status as any,
          target_type: target_type as any,
          limit: Number(limit),
          offset: (Number(page) - 1) * Number(limit),
        };
        const reports = await reportDatabaseService.getReportsByFilters(filters, getReportAccessScope((request as any).user));
        return reply.send(reports);
      } catch {
        request.log.warn('REPORT_LIST_UNAVAILABLE');
        return reply.code(503).send({ error: 'REPORT_LIST_UNAVAILABLE' });
      }
    }
  });

  // ========== 定时报表配置 API ==========

  // 获取所有报表配置
  fastify.get('/api/reports/configs', {
    preHandler: [verifyToken, requirePermission('report:view')],
    handler: async (request, reply) => {
      try {
        const { target_type } = request.query as any;
        const configs = await reportConfigService.getConfigs(getReportAccessScope((request as any).user));

        // Filter by target_type at route level
        let filtered = configs;
        if (target_type === 'server') {
          filtered = filtered.filter((c: any) => c.server_id != null);
        } else if (target_type === 'instance') {
          filtered = filtered.filter((c: any) => c.server_id == null);
        }

        // Compute next_run for each config
        const result = filtered.map((config: any) => {
          let next_run: string | null = null;
          try {
            const job = new CronJob(config.cron, () => {});
            const next = job.nextDates(1)[0];
            if (next) {
              next_run = next.toISO() ?? null;
            }
          } catch {
            // Invalid cron expression — skip next_run computation
          }
          return { ...config, next_run };
        });
        return reply.send(result);
      } catch (error: any) {
        return reply.code(503).send({ error: 'REPORT_CONFIG_LIST_UNAVAILABLE' });
      }
    }
  });

  // 创建报表配置
  fastify.post('/api/reports/configs', {
    preHandler: [verifyToken, requirePermission('report:create')],
    handler: async (request, reply) => {
      try {
        const body = request.body as any;
        const { name, cron, type, instance_id, server_id, format, enabled, notification_channel_ids } = body;

        // Validate required fields
        if (!name || !cron || !type) {
          return reply.code(400).send({ error: '缺少必要参数：name, cron, type' });
        }
        if ((instance_id === undefined || instance_id === null) === (server_id === undefined || server_id === null)) {
          return reply.code(400).send({ error: 'instance_id 或 server_id 必须且只能提供一个' });
        }
        try { assertReportTarget({ type, instance_id, server_id }); }
        catch (error: any) { return reply.code(400).send({ error: error.message }); }
        if (server_id != null && !canReadResource((request as any).user, { type: 'server', id: server_id })) {
          return reply.code(403).send({ error: '无权访问该服务器' });
        }
        if (instance_id != null && !hasInstanceAccess((request as any).user, Number(instance_id), 'read-only')) {
          return reply.code(403).send({ error: '无权访问该实例' });
        }

        const validTypes = ['health', 'performance', 'slow_query', 'capacity', 'server_health'];
        if (!validTypes.includes(type)) {
          return reply.code(400).send({ error: `无效的报表类型：${type}，有效值：${validTypes.join(', ')}` });
        }

        const validFormats = ['html', 'pdf', 'md', 'json'];
        if (format && !validFormats.includes(format)) {
          return reply.code(400).send({ error: `无效的输出格式：${format}，有效值：${validFormats.join(', ')}` });
        }

        const channelIds = notification_channel_ids === undefined ? [] : notification_channel_ids;
        if (!Array.isArray(channelIds) || channelIds.length > 50
          || !channelIds.every((id: unknown) => Number.isSafeInteger(id) && Number(id) > 0)) {
          return reply.code(400).send({ error: 'notification_channel_ids 必须为最多 50 个正整数' });
        }
        const uniqueChannelIds = [...new Set(channelIds.map(Number))];
        for (const channelId of uniqueChannelIds) {
          const channel = await notificationDatabaseService.getChannelById(channelId);
          if (!channel?.enabled) return reply.code(400).send({ error: `通知渠道不可用: ${channelId}` });
        }

        const result = await reportConfigService.createConfig({
          name,
          cron,
          type,
          instance_id: instance_id == null ? null : Number(instance_id),
          server_id: server_id == null ? undefined : Number(server_id),
          format: format || 'html',
          notification_channel_ids: uniqueChannelIds,
          enabled: enabled !== undefined ? enabled : true,
        });

        return reply.send({ id: result.id, message: '创建成功' });
      } catch (error: any) {
        if (error instanceof ReportConfigCreateOutcomeUnknownError) {
          return reply.code(409).send({
            error: error.message, code: 'REPORT_CONFIG_CREATE_OUTCOME_UNKNOWN', retryable: false,
          });
        }
        if (error instanceof InvalidReportCronError) return reply.code(400).send({ error: error.message });
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 更新报表配置
  fastify.put('/api/reports/configs/:id', {
    preHandler: [verifyToken, requirePermission('report:create')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
          return reply.code(400).send({ error: '报表配置更新必须提供对象' });
        }
        const body = request.body as UpdateReportConfigData;

        // Validate config exists
        const scope = getReportAccessScope((request as any).user);
        const existing = await reportConfigService.getConfigById(Number(id), scope);
        if (!existing) {
          return reply.code(404).send({ error: '报表配置不存在' });
        }
        const target = {
          type: body.type === undefined ? existing.type : body.type,
          instance_id: body.instance_id === undefined ? existing.instance_id : body.instance_id,
          server_id: body.server_id === undefined ? existing.server_id : body.server_id,
        };
        if (body.enabled !== false || body.type !== undefined || body.instance_id !== undefined || body.server_id !== undefined) {
          try { assertReportTarget(target); }
          catch (error: any) { return reply.code(400).send({ error: error.message }); }
        }
        if (body.instance_id != null && !hasInstanceAccess((request as any).user, body.instance_id, 'read-only')) {
          return reply.code(403).send({ error: '无权访问该实例' });
        }
        if (target.server_id != null && !canReadResource((request as any).user, { type: 'server', id: target.server_id })) {
          return reply.code(403).send({ error: '无权访问该服务器' });
        }

        // Validate format if provided
        if (body.format) {
          const validFormats = ['html', 'pdf', 'md', 'json'];
          if (!validFormats.includes(body.format)) {
            return reply.code(400).send({ error: `无效的输出格式：${body.format}，有效值：${validFormats.join(', ')}` });
          }
        }

        let notificationChannelIds: number[] | undefined;
        if (body.notification_channel_ids !== undefined) {
          if (!Array.isArray(body.notification_channel_ids) || body.notification_channel_ids.length > 50
            || !body.notification_channel_ids.every((channelId: unknown) => Number.isSafeInteger(channelId) && Number(channelId) > 0)) {
            return reply.code(400).send({ error: 'notification_channel_ids 必须为最多 50 个正整数' });
          }
          notificationChannelIds = [...new Set(body.notification_channel_ids.map((channelId: unknown) => Number(channelId)))] as number[];
          for (const channelId of notificationChannelIds) {
            const channel = await notificationDatabaseService.getChannelById(channelId);
            if (!channel?.enabled) return reply.code(400).send({ error: `通知渠道不可用: ${channelId}` });
          }
        }
        const updated = await reportConfigService.updateConfig(Number(id), {
          name: body.name,
          cron: body.cron,
          type: body.type,
          instance_id: body.instance_id,
          server_id: body.server_id,
          format: body.format,
          notification_channel_ids: notificationChannelIds,
          enabled: body.enabled !== undefined ? body.enabled : undefined,
        }, scope, existing);

        if (!updated) {
          return reply.code(400).send({ error: '没有可更新的字段' });
        }

        return reply.send({ message: '更新成功' });
      } catch (error: any) {
        if (error instanceof ReportConfigTargetConflictError) {
          return reply.code(409).send({ code: 'REPORT_CONFIG_TARGET_CONFLICT', error: error.message });
        }
        if (error instanceof InvalidReportCronError) return reply.code(400).send({ error: error.message });
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 删除报表配置
  fastify.delete('/api/reports/configs/:id', {
    preHandler: [verifyToken, requirePermission('report:create')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const configId = Number(id);
        const deleted = Number.isSafeInteger(configId) && configId > 0
          && await reportConfigService.deleteConfig(configId, getReportAccessScope((request as any).user));
        if (!deleted) {
          return reply.code(404).send({ error: '报表配置不存在' });
        }
        return reply.send({ message: '删除成功' });
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 获取单个报表详情
  fastify.get('/api/reports/:id', {
    preHandler: [verifyToken, requirePermission('report:view')],
    handler: async (request, reply) => {
      const { id } = request.params as { id: string };
      const reportId = Number(id);
      if (!Number.isSafeInteger(reportId) || reportId <= 0) {
        return reply.code(404).send({ error: '报表不存在' });
      }
      try {
        const report = await reportDatabaseService.getReportById(reportId, getReportAccessScope((request as any).user));
        if (!report) {
          return reply.code(404).send({ error: '报表不存在' });
        }
        return reply.send(report);
      } catch {
        request.log.warn('REPORT_DETAIL_UNAVAILABLE');
        return reply.code(503).send({ error: 'REPORT_DETAIL_UNAVAILABLE' });
      }
    }
  });

  fastify.get('/api/reports/:id/notifications', {
    preHandler: [verifyToken, requirePermission('report:view')],
    handler: async (request, reply) => {
      const { id } = request.params as { id: string };
      const reportId = Number(id);
      if (!Number.isSafeInteger(reportId) || reportId <= 0) return reply.code(400).send({ error: '无效的报表 ID' });
      const report = await reportDatabaseService.getReportById(reportId, getReportAccessScope((request as any).user));
      if (!report) {
        return reply.code(404).send({ error: '报表不存在' });
      }
      return reply.send(await reportDatabaseService.getNotificationDeliveries(reportId));
    },
  });

  // 生成报表
  fastify.post('/api/reports/generate', {
    preHandler: [verifyToken, requirePermission('report:create')],
    handler: async (request, reply) => {
      try {
        const { type, instanceId: rawInstanceId, format = 'html' } = request.body as {
          type: string;
          instanceId: number | string;
          format?: string;
        };

        const instanceId = typeof rawInstanceId === 'number'
          || (typeof rawInstanceId === 'string' && /^\d+$/.test(rawInstanceId)) ? Number(rawInstanceId) : NaN;
        if (!type || !Number.isSafeInteger(instanceId) || instanceId < 1) {
          return reply.code(400).send({ error: '缺少必要参数：type, instanceId' });
        }
        if (!hasInstanceAccess((request as any).user, instanceId, 'read-only')) {
          return reply.code(403).send({ error: '无权访问该实例' });
        }

        const validTypes = ['health', 'performance', 'slow_query', 'capacity'];
        if (!validTypes.includes(type)) {
          return reply.code(400).send({ error: `无效的报表类型：${type}，有效值：${validTypes.join(', ')}` });
        }

        const validFormats = ['html', 'pdf', 'json', 'md', 'csv'] as const;
        const safeFormat: string = validFormats.includes(format as any) ? format : 'html';

        const report = await reportService.generateReport(type as 'health' | 'performance' | 'slow_query' | 'capacity', instanceId, { format: safeFormat as 'pdf' | 'html' | 'json' | 'csv', actor: (request as any).user });
        return reply.send({ id: report.id, status: report.status, name: report.name });
      } catch (error: any) {
        if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
        if (error instanceof PolicyError) return reply.code(error.status).send({ error: error.code });
        if (error instanceof Error && error.message === 'METRIC_SOURCE_PENDING') {
          return reply.code(422).send({ error: '当前指标来源尚未就绪，请等待正式指标发布后再生成。', reasonCode: 'METRIC_SOURCE_PENDING' });
        }
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 下载报表
  fastify.get('/api/reports/:id/download', {
    preHandler: [verifyToken, requirePermission('report:view')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const { format } = request.query as { format?: 'pdf' | 'html' | 'json' | 'md' };

        const report = await reportDatabaseService.getReportById(Number(id), getReportAccessScope((request as any).user));
        if (!report) {
          return reply.code(404).send({ error: '报表不存在' });
        }

        const exportFormat = format || report.format;
        const content = await reportExporter.export(report, exportFormat);
        const mimeType = reportExporter.getFormatMimeType(exportFormat);

        return reply
          .header('Content-Type', mimeType)
          .header('Content-Disposition', reportAttachmentDisposition(report.name, reportExporter.getExtension(exportFormat), Number(id)))
          .send(content);
      } catch {
        return reply.code(500).send({ error: 'INTERNAL_ERROR' });
      }
    }
  });

  // 删除报表
  fastify.delete('/api/reports/:id', {
    preHandler: [verifyToken, requirePermission('report:create')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const reportId = Number(id);
        const deleted = Number.isSafeInteger(reportId) && reportId > 0
          && await reportDatabaseService.deleteReport(reportId, getReportAccessScope((request as any).user));
        if (!deleted) {
          return reply.code(404).send({ error: '报表不存在' });
        }
        return reply.send({ message: '删除成功' });
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // ========== 告警规则管理 API ==========

  function parseAlertRuleInstanceIds(value: unknown): number[] | null {
    if (value == null) return null;
    let parsed = value;
    if (typeof value === 'string') {
      try { parsed = JSON.parse(value); } catch { return []; }
    }
    return Array.isArray(parsed) ? parsed.map(Number) : [];
  }

  function validateAlertRuleInstanceIds(request: any, reply: any, value: unknown): number[] | null | undefined {
    const ids = parseAlertRuleInstanceIds(value);
    if (ids === null) {
      if (!hasUnrestrictedInstanceAccess(request.user)) {
        reply.code(403).send({ error: '创建全实例告警规则需要不受限的实例管理权限' });
        return undefined;
      }
      return null;
    }
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0 || uniqueIds.length > 100
      || !uniqueIds.every((id) => Number.isSafeInteger(id) && id > 0)) {
      reply.code(400).send({ error: 'instance_ids 必须为 1-100 个正整数' });
      return undefined;
    }
    if (!uniqueIds.every((id) => hasInstanceAccess(request.user, id, 'read-write'))) {
      reply.code(403).send({ error: '无权以读写级别访问一个或多个目标实例' });
      return undefined;
    }
    return uniqueIds;
  }

  function filterAlertRulesForActor(actor: any, rules: any[]): any[] {
    return rules.filter((rule) => {
      const ids = parseAlertRuleInstanceIds(rule.instance_ids);
      return ids === null || (ids.length > 0 && ids.every((id) => hasInstanceAccess(actor, id, 'read-only')));
    });
  }

  async function requireAlertRuleAccess(request: any, reply: any, ruleId: number) {
    const rule = await alertDatabaseService.getRuleById(ruleId);
    if (!rule) {
      reply.code(404).send({ error: '告警规则不存在' });
      return null;
    }
    const ids = parseAlertRuleInstanceIds(rule.instance_ids);
    const allowed = ids === null
      ? hasUnrestrictedInstanceAccess(request.user)
      : ids.length > 0 && ids.every((id) => hasInstanceAccess(request.user, id, 'read-write'));
    if (!allowed) {
      reply.code(404).send({ error: '告警规则不存在' });
      return null;
    }
    return rule;
  }

  // 获取告警规则列表
  fastify.get('/api/alert-rules', {
    preHandler: [verifyToken, requirePermission('alert:view')],
    handler: async (request, reply) => {
      try {
        const { enabled } = request.query as { enabled?: 'true' | 'false' };
        const rules = await alertDatabaseService.getAlertRules(
          enabled === 'true' || enabled === 'false' ? enabled === 'true' : undefined
        );
        reply.send(filterAlertRulesForActor((request as any).user, rules));
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 创建告警规则
  fastify.post('/api/alert-rules', {
    preHandler: [verifyToken, requirePermission('alert:manage')],
    handler: async (request, reply) => {
      try {
        const data = request.body as any;
        const instanceIds = validateAlertRuleInstanceIds(request, reply, data.instance_ids ?? null);
        if (instanceIds === undefined) return;
        // D-14: 验证 metric_name 存在于旧注册表或已审核语义指标目录，且可采集
        let metricDef: any = null;
        if (data.metric_name) {
          metricDef = findAlertMetric(data.metric_name, data.target_type || 'instance');
          if (!metricDef) {
            reply.code(400).send({ error: `指标 "${data.metric_name}" 不存在` });
            return;
          }
          if (!metricDef.is_collected) {
            reply.code(400).send({ error: `指标 "${data.metric_name}" 未启用采集，无法创建告警规则` });
            return;
          }
        }
        // #256: ratios are 0–1 (0.80/0.90/0.95); byte metrics keep absolute integers.
        const thresholdViolation = validateAlertThresholdUnits({
          metricId: data.metric_name,
          unit: metricDef?.unit,
          threshold: data.threshold,
          threshold_template: data.threshold_template,
        });
        if (thresholdViolation) {
          reply.code(400).send({ error: thresholdViolation.message, code: thresholdViolation.code });
          return;
        }
        const result = await alertDatabaseService.createAlertRule({
          name: data.name,
          description: data.description,
          metric_name: data.metric_name,
          operator: data.operator,
          threshold: Number(data.threshold),
          duration_seconds: data.duration_seconds,
          severity: data.severity,
          notification_channels: data.notification_channels,
          threshold_type: data.threshold_type,
          threshold_template: data.threshold_template,
          dynamic_config: data.dynamic_config,
          silence_minutes: data.silence_minutes,
          db_types: data.db_types === undefined ? (metricDef?.db_types ?? null) : data.db_types,
          instance_ids: instanceIds,
          template_id: data.template_id ?? null,
          target_type: data.target_type || 'instance',
          server_id: data.server_id ?? null,
          network_device_id: data.network_device_id ?? null,
          created_by: (request as any).user?.userId,
        });
        if (result.success) {
          reply.send({ id: result.ruleId, message: '创建成功' });
        } else {
          reply.code(400).send({ error: result.error });
        }
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 更新告警规则
  fastify.put('/api/alert-rules/:id', {
    preHandler: [verifyToken, requirePermission('alert:manage')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const data = request.body as any;
        const existingRule = await requireAlertRuleAccess(request, reply, Number(id));
        if (!existingRule) return;
        let instanceIds: number[] | null | undefined;
        if (data.instance_ids !== undefined) {
          instanceIds = validateAlertRuleInstanceIds(request, reply, data.instance_ids);
          if (instanceIds === undefined) return;
        }
        // D-14: 验证 metric_name 存在于旧注册表或已审核语义指标目录，且可采集
        if (data.metric_name || data.target_type !== undefined) {
          const metricName = data.metric_name ?? existingRule.metric_name;
          const def = findAlertMetric(metricName, data.target_type ?? existingRule.target_type ?? 'instance');
          if (!def) {
            reply.code(400).send({ error: `指标 "${metricName}" 不存在` });
            return;
          }
          if (!def.is_collected) {
            reply.code(400).send({ error: `指标 "${metricName}" 未启用采集，无法更新告警规则` });
            return;
          }
        }
        // #256: re-check unit semantics whenever a threshold-bearing field is written.
        if (data.metric_name !== undefined || data.target_type !== undefined
          || data.threshold !== undefined || data.threshold_template !== undefined) {
          const metricName = data.metric_name ?? existingRule.metric_name;
          const thresholdMetric = findAlertMetric(metricName, data.target_type ?? existingRule.target_type ?? 'instance');
          const thresholdViolation = validateAlertThresholdUnits({
            metricId: metricName,
            unit: thresholdMetric?.unit,
            threshold: data.threshold !== undefined ? data.threshold : existingRule.threshold,
            threshold_template: data.threshold_template !== undefined ? data.threshold_template : existingRule.threshold_template,
          });
          if (thresholdViolation) {
            reply.code(400).send({ error: thresholdViolation.message, code: thresholdViolation.code });
            return;
          }
        }
        // 只传请求体中实际存在的字段，避免 Number(undefined) → NaN 污染数据库
        const updateData: Record<string, any> = {};
        if (data.name !== undefined) updateData.name = data.name;
        if (data.description !== undefined) updateData.description = data.description;
        if (data.metric_name !== undefined) updateData.metric_name = data.metric_name;
        if (data.operator !== undefined) updateData.operator = data.operator;
        if (data.threshold !== undefined) updateData.threshold = Number(data.threshold);
        if (data.duration_seconds !== undefined) updateData.duration_seconds = data.duration_seconds;
        if (data.severity !== undefined) updateData.severity = data.severity;
        if (data.enabled !== undefined) updateData.enabled = data.enabled;
        if (data.notification_channels !== undefined) updateData.notification_channels = data.notification_channels;
        if (data.threshold_type !== undefined) updateData.threshold_type = data.threshold_type;
        if (data.threshold_template !== undefined) updateData.threshold_template = data.threshold_template;
        if (data.dynamic_config !== undefined) updateData.dynamic_config = data.dynamic_config;
        if (data.silence_minutes !== undefined) updateData.silence_minutes = data.silence_minutes;
        if (data.db_types !== undefined) updateData.db_types = data.db_types;
        if (data.instance_ids !== undefined) updateData.instance_ids = instanceIds;
        if (data.template_id !== undefined) updateData.template_id = data.template_id;
        if (data.target_type !== undefined) updateData.target_type = data.target_type;
        if (data.server_id !== undefined) updateData.server_id = data.server_id;
        if (data.network_device_id !== undefined) updateData.network_device_id = data.network_device_id;

        const result = await alertDatabaseService.updateAlertRule(Number(id), updateData);
        if (result.success) {
          reply.send({ message: '更新成功' });
        } else {
          reply.code(400).send({ error: result.error });
        }
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 删除告警规则
  fastify.delete('/api/alert-rules/:id', {
    preHandler: [verifyToken, requirePermission('alert:manage')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        if (!await requireAlertRuleAccess(request, reply, Number(id))) return;
        const result = await alertDatabaseService.deleteAlertRule(Number(id));
        if (result.success) {
          reply.send({ message: '删除成功' });
        } else {
          reply.code(400).send({ error: result.error });
        }
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // ========== 告警模板 API ==========

  // 获取告警模板列表
  fastify.get('/api/alert-rule-templates', {
    preHandler: [verifyToken, requirePermission('alert:view')],
    handler: async (request, reply) => {
      try {
        const { target_type, enabled } = request.query as { target_type?: string; enabled?: 'true' | 'false' };
        const templates = await alertRuleTemplateService.listTemplates({
          target_type: target_type || undefined,
          enabled: enabled === 'true' || enabled === 'false' ? enabled === 'true' : undefined,
        });
        reply.send(templates);
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 获取单个告警模板
  fastify.get('/api/alert-rule-templates/:id', {
    preHandler: [verifyToken, requirePermission('alert:view')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const template = await alertRuleTemplateService.getTemplate(Number(id));
        if (!template) {
          return reply.code(404).send({ error: '模板不存在' });
        }
        reply.send(template);
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 创建告警模板
  fastify.post('/api/alert-rule-templates', {
    preHandler: [verifyToken, requirePermission('alert:manage')],
    handler: async (request, reply) => {
      try {
        if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
          return reply.code(400).send({ error: '模板必须是对象' });
        }
        const data = request.body as any;
        const check = strictBody(request.body as Record<string, unknown>,
          ['name', 'description', 'target_type', 'metric_name', 'operator', 'threshold_template',
           'duration_seconds', 'severity', 'silence_minutes', 'enabled'], 'POST /api/alert-rule-templates');
        if (check.error) return reply.code(400).send(check.error);
        const result = await alertRuleTemplateService.createTemplate({
          name: data.name,
          description: data.description,
          target_type: data.target_type,
          metric_name: data.metric_name,
          operator: data.operator,
          threshold_template: data.threshold_template,
          duration_seconds: data.duration_seconds,
          severity: data.severity,
          silence_minutes: data.silence_minutes ?? 5,
          enabled: data.enabled !== undefined ? data.enabled : true,
          created_by: (request as any).user?.userId,
        });
        if (result.success) {
          reply.send({ id: result.id, message: '创建成功' });
        } else {
          reply.code(400).send({ error: result.error });
        }
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 更新告警模板
  fastify.put('/api/alert-rule-templates/:id', {
    preHandler: [verifyToken, requirePermission('alert:manage')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
          return reply.code(400).send({ error: '模板必须是对象' });
        }
        const data = request.body as any;
        const updateData: Record<string, any> = {};
        if (data.name !== undefined) updateData.name = data.name;
        if (data.description !== undefined) updateData.description = data.description;
        if (data.target_type !== undefined) updateData.target_type = data.target_type;
        if (data.metric_name !== undefined) updateData.metric_name = data.metric_name;
        if (data.operator !== undefined) updateData.operator = data.operator;
        if (data.threshold_template !== undefined) updateData.threshold_template = data.threshold_template;
        if (data.duration_seconds !== undefined) updateData.duration_seconds = data.duration_seconds;
        if (data.severity !== undefined) updateData.severity = data.severity;
        if (data.silence_minutes !== undefined) updateData.silence_minutes = data.silence_minutes;
        if (data.enabled !== undefined) updateData.enabled = data.enabled;

        const result = await alertRuleTemplateService.updateTemplate(Number(id), updateData);
        if (result.success) {
          reply.send({ message: '更新成功' });
        } else {
          reply.code(400).send({ error: result.error });
        }
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 删除告警模板
  fastify.delete('/api/alert-rule-templates/:id', {
    preHandler: [verifyToken, requirePermission('alert:manage')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const result = await alertRuleTemplateService.deleteTemplate(Number(id));
        if (result.success) {
          reply.send({ message: '删除成功' });
        } else {
          reply.code(400).send({ error: result.error });
        }
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 告警引擎状态
  fastify.get('/api/alert-engine/status', {
    preHandler: [verifyToken, requirePermission('alert:view')],
    handler: async (request, reply) => {
      try {
        return reply.send(alertEngine.getEvaluationStatus());
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 手动触发告警评估
  fastify.post('/api/alert-engine/evaluate', {
    preHandler: [verifyToken, requirePermission('alert:manage'), requireUnrestrictedInstanceAccess()],
    handler: async (request, reply) => {
      try {
        if (hertzBeatMonitoringCutover) return reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER });
        const result = await alertEngine.triggerEvaluation();
        reply.send(result);
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // SSRF 防护：验证 webhook URL 是否指向内部/私有 IP
  function validateWebhookUrl(url: string): boolean {
    try {
      const parsed = new URL(url);
      const hostname = parsed.hostname.toLowerCase();

      // 拒绝 localhost / 环回地址
      if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '0.0.0.0' || hostname === '[::1]') {
        return false;
      }

      // 拒绝 RFC 1918 私有 IP 段
      if (/^10\./.test(hostname) ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(hostname) ||
          /^192\.168\./.test(hostname)) {
        return false;
      }

      // 拒绝链路本地地址（含云元数据端点）
      if (/^169\.254\./.test(hostname)) {
        return false;
      }

      return true;
    } catch {
      return false;
    }
  }

  function notificationConfigError(reply: any, result: { valid: false; code: string; field?: string; message: string }) {
    return reply.code(400).send({
      error: result.message,
      reasonCode: result.code,
      ...(result.field ? { field: result.field } : {}),
    });
  }

  // ========== 通知渠道管理 API ==========

  // 获取通知渠道列表
  fastify.get('/api/notification/channels', {
    preHandler: [verifyToken, requirePermission('notification:view')],
    handler: async (request, reply) => {
      try {
        const { enabled } = request.query as { enabled?: 'true' | 'false' };
        const enabledFilter = enabled === 'true' ? true : enabled === 'false' ? false : undefined;
        const actor = (request as any).user;
        const canManage = actor.username?.toLowerCase?.() === 'admin' || actor.roles?.includes?.('admin') === true
          || hasPermission(new Set<string>(Array.isArray(actor.permissions) ? actor.permissions : []), 'admin:*');
        if (!canManage && enabledFilter !== true) return reply.code(403).send({ error: '权限不足' });
        const channels = await notificationDatabaseService.getChannels(enabledFilter);
        if (!canManage) {
          return reply.send(channels.map(({ id, name, type, enabled }) => ({ id, name, type, enabled })));
        }
        return reply.send(channels.map((channel) => publicNotificationDto(channel as unknown as Record<string, unknown>)));
      } catch {
        return reply.code(500).send({ error: 'INTERNAL_ERROR' });
      }
    }
  });

  // 创建通知渠道
  fastify.post('/api/notification/channels', {
    preHandler: [verifyToken, requirePermission('admin:*')],
    handler: async (request, reply) => {
      try {
        const data = request.body as any;
        if (!data.name || !data.type || !data.config) {
          return reply.code(400).send({ error: '缺少必要参数：name, type, config' });
        }
        const configValidation = validateNotificationChannelConfig(data.type, data.config, {
          allowEncryptedCredentials: false,
        });
        if (configValidation.valid === false) return notificationConfigError(reply, configValidation);
        const config = configValidation.config;
        // 验证 webhook_url 格式与 SSRF 防护（T-04-01）
        if (typeof config.webhook_url === 'string' && config.webhook_url) {
          if (!config.webhook_url.startsWith('http://') && !config.webhook_url.startsWith('https://')) {
            return reply.code(400).send({ error: 'webhook_url 必须以 http:// 或 https:// 开头' });
          }
          if (!validateWebhookUrl(config.webhook_url)) {
            return reply.code(400).send({ error: 'webhook_url 不允许指向内部/私有网络地址' });
          }
        }
        const result = await notificationDatabaseService.createChannel({
          name: data.name,
          type: data.type,
          config,
          enabled: data.enabled !== undefined ? data.enabled : true,
        });
        if (result.success) {
          return reply.send({ id: result.channelId, message: '创建成功' });
        }
        return reply.code(400).send({ error: result.error });
      } catch {
        return reply.code(500).send({ error: 'INTERNAL_ERROR' });
      }
    }
  });

  // 更新通知渠道
  fastify.put('/api/notification/channels/:id', {
    preHandler: [verifyToken, requirePermission('admin:*')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const data = request.body as any;
        if (data.type !== undefined && !isNotificationChannelType(data.type)) {
          return reply.code(400).send({
            error: '不支持的通知渠道类型',
            reasonCode: 'NOTIFICATION_CHANNEL_TYPE_INVALID',
            field: 'type',
          });
        }
        const existing = data.config !== undefined || data.type !== undefined
          ? await notificationDatabaseService.getChannelById(Number(id)) : null;
        const validationType = data.type ?? existing?.type;
        let config = data.config;
        if (data.config !== undefined && validationType !== undefined) {
          const configValidation = validateNotificationChannelConfig(validationType, data.config, {
            partial: data.type === undefined || data.type === existing?.type,
            allowEncryptedCredentials: false,
          });
          if (configValidation.valid === false) return notificationConfigError(reply, configValidation);
          config = configValidation.config;
        }
        // 验证 webhook_url 格式与 SSRF 防护（T-04-01）
        if (typeof config?.webhook_url === 'string' && config.webhook_url) {
          if (!config.webhook_url.startsWith('http://') && !config.webhook_url.startsWith('https://')) {
            return reply.code(400).send({ error: 'webhook_url 必须以 http:// 或 https:// 开头' });
          }
          if (!validateWebhookUrl(config.webhook_url)) {
            return reply.code(400).send({ error: 'webhook_url 不允许指向内部/私有网络地址' });
          }
        }
        const result = await notificationDatabaseService.updateChannel(Number(id), {
          name: data.name,
          type: data.type,
          config,
          enabled: data.enabled,
        });
        if (result.success) {
          return reply.send({ message: '更新成功' });
        }
        return reply.code(400).send({ error: result.error });
      } catch {
        return reply.code(500).send({ error: 'INTERNAL_ERROR' });
      }
    }
  });

  // 删除通知渠道
  fastify.delete('/api/notification/channels/:id', {
    preHandler: [verifyToken, requirePermission('admin:*')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const result = await notificationDatabaseService.deleteChannel(Number(id));
        if (result.success) {
          return reply.send({ message: '删除成功' });
        }
        return reply.code(400).send({ error: result.error });
      } catch {
        return reply.code(500).send({ error: 'INTERNAL_ERROR' });
      }
    }
  });

  // 测试通知渠道
  fastify.post('/api/notification/channels/:id/test', {
    preHandler: [verifyToken, requirePermission('admin:*')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const channel = await notificationDatabaseService.getChannelById(Number(id));
        if (!channel) {
          return reply.code(404).send({ error: '通知渠道不存在' });
        }
        const testAlert = {
          id: 0,
          instance_id: null,
          alert_type: 'performance' as const,
          level: 'info' as const,
          title: '测试告警',
          message: '这是一条测试通知消息，请忽略。',
          metric_name: null,
          metric_value: null,
          threshold_value: null,
          tags: null,
          created_at: new Date(),
          instance_name: '测试实例',
          instance_host: null,
        };
        const message = notificationService.buildMessage(channel.type, testAlert, testAlert.instance_name);
        const result = await notificationService.send(channel, message);
        if (result.success) {
          return reply.send({ success: true, message: '测试消息发送成功' });
        }
        return reply.code(500).send({ success: false, error: result.error });
      } catch {
        return reply.code(500).send({ success: false, error: 'INTERNAL_ERROR' });
      }
    }
  });

  registerDeliveryRoutes(fastify, { verifyToken, requirePermission });

  // 获取通知记录
  fastify.get('/api/notification/records', {
    preHandler: [verifyToken, requirePermission('notification:view')],
    handler: async (request, reply) => {
      try {
        const { alert_id, channel_id, status, limit = '50', offset = '0' } = request.query as any;
        if (status !== undefined && !['pending', 'sent', 'failed', 'suppressed'].includes(status)) {
          return reply.code(400).send({ error: 'status 必须为 pending、sent、failed 或 suppressed' });
        }
        const filters = {
          alert_id: alert_id ? Number(alert_id) : undefined,
          channel_id: channel_id ? Number(channel_id) : undefined,
          status: status || undefined,
          limit: Number(limit),
          offset: Number(offset),
        };
        const records = await notificationDatabaseService.getRecords(filters,(request as any).user);
        return reply.send(records);
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  fastify.get('/api/notification/dead-letters', {
    preHandler: [verifyToken, requirePermission('notification:view')],
    handler: async (request, reply) => {
      if (!notificationWorkflowStore) return reply.code(503).send({ error: '通知工作流尚未就绪' });
      const { limit = '50' } = request.query as { limit?: string };
      try {
        const jobs = await notificationWorkflowStore.listDeadLetters(Number(limit));
        const visible = await deliveryStore.filterDeadLetters(jobs, (request as any).user);
        return reply.send(visible);
      } catch (error: any) {
        if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'DELIVERY_AUTH' });
        if (error instanceof PolicyError) return reply.code(error.status).send({ error: error.code });
        return reply.code(500).send({ error: error.message });
      }
    },
  });

  // ========== AI 分析 API ==========

  // 提交 AI 分析请求
  fastify.post('/api/ai/analysis', {
    preHandler: [verifyToken, requirePermission('ai:manage')],
    handler: async (request, reply) => {
      try {
        const { analysis_type, instance_id, related_id } = request.body as {
          analysis_type: 'topsql_analysis' | 'alert_rca' | 'fault_diagnosis' | 'capacity_prediction';
          instance_id?: number;
          related_id?: number;
          trigger_type?: 'manual' | 'auto';
        };
        const faultInstanceId = analysis_type === 'fault_diagnosis'
          ? parseFaultDiagnosisInstanceId(instance_id)
          : null;

        // RCA resolves its sole subject from the referenced alert. A server
        // alert has no instance_id, so requiring one here made the browser
        // server-RCA action unreachable before AlertRCAService could validate
        // the server subject.
        if (!analysis_type || (analysis_type !== 'alert_rca' && !instance_id)) {
          return reply.code(400).send({ error: '缺少必要参数：analysis_type, instance_id' });
        }
        if (analysis_type === 'fault_diagnosis' && faultInstanceId === null) {
          return reply.code(400).send({ error: 'instance_id 必须为正整数' });
        }
        if (instance_id && !hasInstanceAccess((request as any).user, Number(instance_id), 'read-only')) {
          return reply.code(403).send({ error: '无权访问该实例' });
        }
        if (analysis_type === 'alert_rca' && related_id) {
          const alert = await notificationDatabaseService.getAlertById(Number(related_id));
          if (!alert) return reply.code(404).send({ error: '告警不存在' });
          if (alert.instance_id && !hasInstanceAccess((request as any).user, Number(alert.instance_id), 'read-only')) {
            return reply.code(404).send({ error: '告警不存在' });
          }
        }

        let analysisId: number;
        let rcaSessionKey: string | undefined;

        switch (analysis_type) {
          case 'topsql_analysis':
            if (!related_id) {
              return reply.code(400).send({ error: 'TopSQL 分析需要 related_id (slow_query_id)' });
            }
            analysisId = await topsqlAnalysisService.analyzeSlowQuery(related_id, instance_id, 'manual', (request as any).user);
            break;

          case 'alert_rca':
            if (!related_id) {
              return reply.code(400).send({ error: '告警 RCA 需要 related_id (alert_id)' });
            }
            const rcaResult = await alertRCAService.analyzeAlert(related_id, 'manual', (request as any).user);
            if (rcaResult.investigationId) {
              return reply.code(202).send({ id: rcaResult.investigationId, investigationId: rcaResult.investigationId,
                requestId: rcaResult.requestId, status: rcaResult.status ?? 'pending' });
            }
            if (!rcaResult.success) {
              return reply.code(500).send({ error: rcaResult.error });
            }
            analysisId = rcaResult.analysisId!;
            rcaSessionKey = rcaResult.sessionKey;
            break;

          case 'fault_diagnosis':
            const diagnosisResult = await faultDiagnosisService.diagnoseInstance((request as any).user, faultInstanceId);
            if (!diagnosisResult.success) {
              return reply.code(diagnosisResult.status === 'unknown' ? 409 : 500).send(diagnosisResult);
            }
            return reply.send({ id: diagnosisResult.analysisId, status: diagnosisResult.status, cached: diagnosisResult.cached,
              session_key: `diagnosis-${diagnosisResult.analysisId}` });

          case 'capacity_prediction': {
            const body = request.body as any;
            if (!body.metric) {
              return reply.code(400).send({ error: '容量预测需要 metric 参数' });
            }
            const { horizon = '30d' } = body;
            assertPredictionHorizon(horizon);
            const predictResult = await capacityPredictor.predict(instance_id, body.metric, horizon);
            return reply.send({ success: true, result: predictResult });
          }

          default:
            return reply.code(400).send({ error: `不支持的分析类型: ${analysis_type}` });
        }

        const sessionKeyPrefix: Record<string, string> = {
          fault_diagnosis: 'diagnosis',
          topsql_analysis: 'topsql',
        };
        const session_key = rcaSessionKey
          || (analysis_type in sessionKeyPrefix ? `${sessionKeyPrefix[analysis_type]}-${analysisId}` : undefined);
        return reply.send({ id: analysisId, status: "pending", session_key });
      } catch (error: any) {
        return reply.code(error instanceof PredictionHorizonError ? 400 : 500).send({ error: error.message });
      }
    }
  });

  // 轮询分析状态
  fastify.get('/api/ai/analysis/status/:id', {
    preHandler: [verifyToken, requirePermission('ai:view')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const record = await aiAnalysisDatabaseService.getAnalysisById(Number(id));
        if (!record) {
          return reply.code(404).send({ ok: false, error: '分析记录不存在' });
        }
        if (!canReadAnalysis((request as any).user, record)) {
          return reply.code(404).send({ ok: false, error: '分析记录不存在' });
        }
        return reply.send({
          ok: true,
          record: {
            id: record.id,
            analysis_type: record.analysis_type,
            instance_id: record.instance_id,
            status: record.status,
            created_at: record.created_at,
            updated_at: record.updated_at,
            result: record.result,
            error_message: record.error_message,
            duration_ms: record.duration_ms,
          }
        });
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 获取分析历史记录
  fastify.get('/api/ai/analysis/history', {
    preHandler: [verifyToken, requirePermission('ai:view')],
    handler: async (request, reply) => {
      try {
        const { instance_id, analysis_type, target_type, server_id, network_device_id, limit } = request.query as {
          instance_id?: string;
          analysis_type?: string;
          target_type?: string;
          server_id?: string;
          network_device_id?: string;
          limit?: string;
        };
        const filters: Record<string, any> = {};
        if (instance_id) filters.instance_id = parseInt(instance_id);
        if (analysis_type) filters.analysis_type = analysis_type;
        if (target_type) filters.target_type = target_type;
        if (server_id) filters.server_id = Number(server_id);
        if (network_device_id) filters.network_device_id = Number(network_device_id);
        if (limit) filters.limit = parseInt(limit);
        const records = await aiAnalysisDatabaseService.getAnalysisList(filters, (request as any).user);
        return { ok: true, records };
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 轮询分析状态（旧路径，保留兼容）
  fastify.get('/api/ai/analysis/:id/status', {
    preHandler: [verifyToken, requirePermission('ai:view')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const analysis = await aiAnalysisDatabaseService.getAnalysisById(Number(id));
        if (!analysis) {
          return reply.code(404).send({ error: '分析记录不存在' });
        }
        if (!canReadAnalysis((request as any).user, analysis)) {
          return reply.code(404).send({ error: '分析记录不存在' });
        }
        return reply.send({
          id: analysis.id,
          status: analysis.status,
          analysis_type: analysis.analysis_type,
          instance_id: analysis.instance_id,
          created_at: analysis.created_at,
          completed_at: analysis.completed_at,
          error_message: analysis.error_message,
        });
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 获取最近的已完成诊断（按 instance_id + analysis_type）
  fastify.get('/api/ai/analysis/recent', {
    preHandler: [verifyToken, requirePermission('ai:view')],
    handler: async (request, reply) => {
      try {
        const { instance_id, analysis_type, limit = '5' } = request.query as any;
        if (!instance_id || !analysis_type) {
          return reply.code(400).send({ error: '缺少必要参数：instance_id, analysis_type' });
        }
        if (!hasInstanceAccess((request as any).user, Number(instance_id), 'read-only')) {
          return reply.code(403).send({ error: '无权访问该实例' });
        }
        const analyses = await aiAnalysisDatabaseService.getAnalysisList({
          instance_id: Number(instance_id),
          analysis_type,
          status: 'completed',
          limit: Number(limit),
        }, (request as any).user);
        reply.send(analyses);
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // Frozen evidence requires the exact current actor/authorization scope.
  fastify.get('/api/ai/analysis/:id/evidence', {
    preHandler: [verifyToken, requirePermission('ai:view')],
    handler: async (request, reply) => {
      const snapshot = await aiAnalysisDatabaseService.getEvidenceSnapshot(Number((request.params as any).id), (request as any).user);
      if (!snapshot) return reply.code(404).send({ error: 'ANALYSIS_EVIDENCE_NOT_FOUND' });
      return reply.send(snapshot);
    },
  });

  // 获取完整分析结果
  fastify.get('/api/ai/analysis/:id', {
    preHandler: [verifyToken, requirePermission('ai:view')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const analysis = await aiAnalysisDatabaseService.getAnalysisById(Number(id));
        if (!analysis) {
          return reply.code(404).send({ error: '分析记录不存在' });
        }
        if (!canReadAnalysis((request as any).user, analysis)) {
          return reply.code(404).send({ error: '分析记录不存在' });
        }
        return reply.send(analysis);
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 获取分析列表（带过滤）
  fastify.get('/api/ai/analysis', {
    preHandler: [verifyToken, requirePermission('ai:view')],
    handler: async (request, reply) => {
      try {
        const { analysis_type, target_type, instance_id, server_id, network_device_id, status, related_id, page = '1', limit = '20' } = request.query as any;
        const analyses = await aiAnalysisDatabaseService.getAnalysisList({
          analysis_type: analysis_type || undefined,
          target_type: target_type || undefined,
          instance_id: instance_id ? Number(instance_id) : undefined,
          server_id: server_id ? Number(server_id) : undefined,
          network_device_id: network_device_id ? Number(network_device_id) : undefined,
          status: status || undefined,
          related_id: related_id ? Number(related_id) : undefined,
          limit: Number(limit),
          offset: (Number(page) - 1) * Number(limit),
        }, (request as any).user);
        return reply.send(analyses);
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 删除分析记录
  fastify.delete('/api/ai/analysis/:id', {
    preHandler: [verifyToken, requirePermission('ai:manage')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const existing = await aiAnalysisDatabaseService.getAnalysisById(Number(id));
        if (!existing || (existing.instance_id && !hasInstanceAccess((request as any).user, Number(existing.instance_id), 'read-only'))) {
          return reply.code(404).send({ error: '分析记录不存在' });
        }
        const result = await aiAnalysisDatabaseService.deleteAnalysis(Number(id));
        if (result.success) {
          reply.send({ message: '删除成功' });
        } else {
          reply.code(500).send({ error: result.error });
        }
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 重新分析
  fastify.post('/api/ai/analysis/:id/reanalyze', {
    preHandler: [verifyToken, requirePermission('ai:manage')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const existing = await aiAnalysisDatabaseService.getAnalysisById(Number(id));
        if (!existing) {
          return reply.code(404).send({ error: '分析记录不存在' });
        }
        const faultInstanceId = existing.analysis_type === 'fault_diagnosis'
          ? parseFaultDiagnosisInstanceId(existing.instance_id)
          : null;
        if (existing.analysis_type === 'fault_diagnosis' && faultInstanceId === null) {
          return reply.code(400).send({ error: 'instance_id 必须为正整数' });
        }
        if (existing.instance_id && !hasInstanceAccess((request as any).user, Number(existing.instance_id), 'read-only')) {
          return reply.code(404).send({ error: '分析记录不存在' });
        }

        const confirmUnknownRetry = (request.body as { confirmUnknownRetry?: unknown } | undefined)?.confirmUnknownRetry === true;
        if (existing.status === 'unknown' && !confirmUnknownRetry) {
          return reply.code(409).send({ error: 'ANALYSIS_RETRY_CONFIRMATION_REQUIRED', message: '供应商可能已经执行，重试可能再次计费，需要明确确认', analysisId: existing.id, status: 'unknown' });
        }

        if (existing.analysis_type === 'topsql_analysis' && existing.related_id) {
          const reanalyzeId = await topsqlAnalysisService.reanalyzeSlowQuery(existing.related_id, existing.instance_id!, 'manual', (request as any).user, existing.status === 'unknown' ? existing.id : undefined);
          reply.send({ id: reanalyzeId, status: 'pending', message: '重新分析任务已提交' });
        } else if (existing.analysis_type === 'alert_rca' && existing.related_id) {
          const rcaResult = await alertRCAService.analyzeAlert(existing.related_id, 'manual', (request as any).user, existing.status === 'unknown' ? existing.id : undefined);
          if (!rcaResult.success) {
            return reply.code(500).send({ error: rcaResult.error });
          }
          reply.send({ id: rcaResult.analysisId, status: 'pending', message: '重新分析任务已提交' });
        } else if (existing.analysis_type === 'fault_diagnosis') {
          const diagnosisResult = await faultDiagnosisService.diagnoseInstance((request as any).user, faultInstanceId, existing.status === 'unknown' ? existing.id : undefined);
          if (!diagnosisResult.success) {
            return reply.code(diagnosisResult.status === 'unknown' ? 409 : 500).send(diagnosisResult);
          }
          reply.send({ id: diagnosisResult.analysisId, status: diagnosisResult.status, cached: diagnosisResult.cached, message: diagnosisResult.cached ? '已复用完成的分析' : '重新分析任务已提交' });
        } else {
          return reply.code(400).send({ error: '不支持重新分析该类型' });
        }
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 获取自动分析配置
  fastify.get('/api/ai/config', {
    preHandler: [verifyToken, requirePermission('ai:view')],
    handler: async (request, reply) => {
      try {
        const config = await aiAnalysisConfigService.getConfig();
        return reply.send(config);
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 保存自动分析配置
  fastify.put('/api/ai/config', {
    preHandler: [verifyToken, requirePermission('ai:manage')],
    handler: async (request, reply) => {
      try {
        const body = request.body as any;
        const result = await aiAnalysisConfigService.saveConfig(body);
        if (result.success) {
          reply.send({ success: true, message: '配置已保存' });
        } else {
          reply.code(400).send({ error: result.error });
        }
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // ========== SQL 审核 API ==========

  // 提交 SQL 审核
  fastify.post('/api/sql/audit', {
    config: { rateLimit: expensiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('sql:audit')],
    handler: async (request, reply) => {
      try {
        const body = request.body as { sql_text: string; instance_id: number };
        const { sql_text, instance_id } = body;

        if (!sql_text || !sql_text.trim()) {
          return reply.code(400).send({ error: '缺少必要参数：sql_text' });
        }
        if (!instance_id || !Number.isInteger(instance_id) || instance_id <= 0) {
          return reply.code(400).send({ error: '缺少必要参数：instance_id（正整数）' });
        }
        if (sql_text.length > 50 * 1024) {
          return reply.code(400).send({ error: 'sql_text 超过最大长度（50KB）' });
        }
        if (!hasInstanceAccess((request as any).user, instance_id, 'read-only')) {
          return reply.code(403).send({ error: '无权访问该实例' });
        }

        const result = await sqlAuditService.submitAudit(sql_text.trim(), instance_id, (request as any).user);

        return reply.send({
          success: true,
          analysis_id: result.analysisId,
          record_id: result.recordId,
          pre_audit_results: result.preAuditResults,
        });
      } catch (error: any) {
        if (error instanceof LLMConfigurationError) {
          return reply.code(422).send({ error: 'SQL_AUDIT_MODEL_UNAVAILABLE' });
        }
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 查询单个审核结果
  fastify.get('/api/sql/audit/:id', {
    preHandler: [verifyToken, requirePermission('sql:view')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const result = await sqlAuditService.getAuditResult(Number(id));
        if (!result) {
          return reply.code(404).send({ error: '审核记录不存在' });
        }
        if (!hasInstanceAccess((request as any).user, Number(result.instance_id), 'read-only')) {
          return reply.code(404).send({ error: '审核记录不存在' });
        }
        return reply.send(result);
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 轮询审核状态
  fastify.get('/api/sql/audit/:id/status', {
    preHandler: [verifyToken, requirePermission('sql:view')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const analysis = await aiAnalysisDatabaseService.getAnalysisById(Number(id));
        if (!analysis) {
          return reply.code(404).send({ error: '审核记录不存在' });
        }
        if (!hasInstanceAccess((request as any).user, Number(analysis.instance_id), 'read-only')) {
          return reply.code(404).send({ error: '审核记录不存在' });
        }
        return reply.send({
          id: analysis.id,
          status: analysis.status,
          analysis_type: analysis.analysis_type,
          instance_id: analysis.instance_id,
          created_at: analysis.created_at,
          completed_at: analysis.completed_at,
          error_message: analysis.error_message,
        });
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 实例审核历史
  fastify.get('/api/sql/audit/instance/:instanceId', {
    preHandler: [verifyToken, requirePermission('sql:view'), requireInstanceAccess('read-only')],
    handler: async (request, reply) => {
      try {
        const { instanceId } = request.params as any;
        const { limit } = request.query as any;
        const history = await sqlAuditService.getAuditHistory(Number(instanceId), limit ? Number(limit) : 20);
        return reply.send(history);
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 批量审核慢查询
  fastify.post('/api/sql/audit/batch', {
    config: { rateLimit: expensiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('sql:audit')],
    handler: async (request, reply) => {
      try {
        const body = request.body as { slow_query_ids: number[]; instance_id: number };
        const { slow_query_ids, instance_id } = body;

        if (!slow_query_ids || !Array.isArray(slow_query_ids) || slow_query_ids.length === 0 || slow_query_ids.length > 50
          || !slow_query_ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
          return reply.code(400).send({ error: '缺少必要参数：slow_query_ids（非空数组）' });
        }
        if (!instance_id || !Number.isInteger(instance_id) || instance_id <= 0) {
          return reply.code(400).send({ error: '缺少必要参数：instance_id（正整数）' });
        }
        if (!hasInstanceAccess((request as any).user, instance_id, 'read-only')) {
          return reply.code(403).send({ error: '无权访问该实例' });
        }

        const results: Array<{ slow_query_id: number; analysis_id: number; pre_audit_results: any[] }> = [];
        const slowQueries = await metricsDatabaseService.getSlowQueries(instance_id, 1000);
        for (const sqId of slow_query_ids) {
          // 获取慢查询 SQL 文本
          const sq = slowQueries.find((q) => q.id === sqId);
          if (!sq) {
            results.push({ slow_query_id: sqId, analysis_id: 0, pre_audit_results: [] });
            continue;
          }

          const auditResult = await sqlAuditService.submitAudit(sq.sql_text, instance_id, (request as any).user);
          results.push({
            slow_query_id: sqId,
            analysis_id: auditResult.analysisId,
            pre_audit_results: auditResult.preAuditResults,
          });
        }

        reply.send({ success: true, results });
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 容量预测（单指标）
  fastify.get('/api/ai/capacity/predict', {
    preHandler: [verifyToken, requirePermission('capacity:view')],
    handler: async (request, reply) => {
      try {
        const { instance_id: raw_id, instanceId: raw_camel, metric, horizon = '30d' } = request.query as {
          instance_id?: string;
          instanceId?: string;
          metric: string;
          horizon?: '7d' | '30d' | '90d';
        };

        const instance_id = raw_id || raw_camel;
        if (!instance_id) {
          return reply.code(400).send({ error: '缺少必要参数：instance_id' });
        }
        if (!hasInstanceAccess((request as any).user, Number(instance_id), 'read-only')) {
          return reply.code(403).send({ error: '无权访问该实例' });
        }

        assertPredictionHorizon(horizon);

        const result = await capacityPredictor.predict(Number(instance_id), metric, horizon);
        reply.send(result);
      } catch (error: any) {
        reply.code(error instanceof PredictionHorizonError ? 400 : 500).send({ error: error.message });
      }
    }
  });

  // 容量预测（全指标）
  fastify.get('/api/ai/capacity/predict/all', {
    preHandler: [verifyToken, requirePermission('capacity:view')],
    handler: async (request, reply) => {
      try {
        const { instance_id: raw_id, instanceId: raw_camel, horizon = '30d' } = request.query as {
          instance_id?: string;
          instanceId?: string;
          horizon?: '7d' | '30d' | '90d';
        };

        const instance_id = raw_id || raw_camel;
        if (!instance_id) {
          return reply.code(400).send({ error: '缺少必要参数：instance_id' });
        }
        if (!hasInstanceAccess((request as any).user, Number(instance_id), 'read-only')) {
          return reply.code(403).send({ error: '无权访问该实例' });
        }

        assertPredictionHorizon(horizon);
        const results = await capacityPredictor.predictAll(Number(instance_id), horizon);
        reply.send(results);
      } catch (error: any) {
        reply.code(error instanceof PredictionHorizonError ? 400 : 500).send({ error: error.message });
      }
    }
  });

  // ========== 日志分析 API ==========

  fastify.get('/api/logs/availability', {
    preHandler: [verifyToken, requirePermission('log:view')],
    handler: async (request, reply) => {
      const query = request.query as Record<string, unknown>;
      const instanceId = typeof query.instanceId === 'string' && /^[1-9]\d*$/.test(query.instanceId) ? Number(query.instanceId) : 0;
      if (Object.keys(query).length !== 1 || !Number.isSafeInteger(instanceId) || instanceId <= 0) {
        return reply.code(400).send({ error: '缺少必要参数：instanceId（正整数）' });
      }
      if (!hasInstanceAccess((request as any).user, instanceId, 'read-only')) {
        return reply.code(403).send({ error: '无权访问该实例' });
      }
      try {
        const result = await databaseLogService.getAvailability(instanceId);
        const actor = await actorContextService.revalidateActor((request as any).user, String(request.id));
        if (!hasPermission(new Set(actor.permissions), 'log:view') || !hasInstanceAccess(actor, instanceId, 'read-only')) {
          return reply.code(403).send({ error: '无权访问该实例' });
        }
        void reply.header('Cache-Control', 'private, no-store');
        return reply.send(result);
      } catch (error) {
        if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: '请重新登录' });
        return reply.code(503).send({ error: 'LOG_AVAILABILITY_UNAVAILABLE' });
      }
    },
  });

  // 查询日志列表
  fastify.get('/api/logs', {
    preHandler: [verifyToken, requirePermission('log:view')],
    handler: async (request, reply) => {
      try {
        const { instanceId, level, startTime, endTime, limit, offset } = request.query as {
          instanceId: string;
          level?: string;
          startTime?: string;
          endTime?: string;
          limit?: string;
          offset?: string;
        };

        if (!instanceId || isNaN(Number(instanceId)) || Number(instanceId) <= 0) {
          return reply.code(400).send({ error: '缺少必要参数：instanceId（正整数）' });
        }
        if (!hasInstanceAccess((request as any).user, Number(instanceId), 'read-only')) {
          return reply.code(403).send({ error: '无权访问该实例' });
        }

        const result = await databaseLogService.getLogs(Number(instanceId), {
          level: level || undefined,
          startTime: startTime || undefined,
          endTime: endTime || undefined,
          limit: limit ? Number(limit) : 50,
          offset: offset ? Number(offset) : 0,
          strict: true,
        });
        return reply.send(result);
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 获取日志统计
  fastify.get('/api/logs/stats', {
    preHandler: [verifyToken, requirePermission('log:view')],
    handler: async (request, reply) => {
      try {
        const { instanceId, hours } = request.query as {
          instanceId: string;
          hours?: string;
        };

        if (!instanceId || isNaN(Number(instanceId)) || Number(instanceId) <= 0) {
          return reply.code(400).send({ error: '缺少必要参数：instanceId（正整数）' });
        }
        if (!hasInstanceAccess((request as any).user, Number(instanceId), 'read-only')) {
          return reply.code(403).send({ error: '无权访问该实例' });
        }

        const stats = await databaseLogService.getLogsStats(Number(instanceId), hours ? Number(hours) : 24);
        if (!stats) {
          return reply.code(500).send({ error: '获取日志统计失败' });
        }
        return reply.send(stats);
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 手动触发 AI 分析
  fastify.post('/api/logs/analyze', {
    preHandler: [verifyToken, requirePermission('log:manage')],
    handler: async (request, reply) => {
      try {
        const body = request.body as { logIds: number[]; instanceId: number };
        const { logIds, instanceId } = body;

        if (!Array.isArray(logIds) || logIds.length === 0 || logIds.length > 100
          || !logIds.every((id) => Number.isSafeInteger(id) && id > 0)) {
          return reply.code(400).send({ error: 'logIds 必须为最多 100 个正整数' });
        }
        if (!instanceId || !Number.isInteger(instanceId) || instanceId <= 0) {
          return reply.code(400).send({ error: '缺少必要参数：instanceId（正整数）' });
        }
        if (!hasInstanceAccess((request as any).user, instanceId, 'read-only')) {
          return reply.code(403).send({ error: '无权访问该实例' });
        }

        // 查询指定 logIds 的日志内容
        const pool = dbConnection.getPool();
        if (!pool) {
          return reply.code(500).send({ error: '数据库未连接' });
        }

        const uniqueLogIds = [...new Set(logIds)];
        const placeholders = uniqueLogIds.map(() => '?').join(', ');
        const [rows] = await pool.execute(
          `SELECT id, instance_id, log_level, source, message, raw_content,
                  detected_patterns, collected_at, created_at
           FROM database_logs WHERE instance_id = ? AND id IN (${placeholders})`,
          [instanceId, ...uniqueLogIds]
        ) as any;

        if (!Array.isArray(rows) || rows.length === 0) {
          return reply.code(404).send({ error: '未找到指定的日志记录' });
        }

        // 解析 detected_patterns JSON 字段
        const logs = rows.map((row: any) => {
          if (row.detected_patterns && typeof row.detected_patterns === 'string') {
            try { row.detected_patterns = JSON.parse(row.detected_patterns); } catch { row.detected_patterns = null; }
          }
          return row;
        });

        // 创建 AI 分析记录
        const createResult = await aiAnalysisDatabaseService.createAnalysis({
          analysis_type: 'log_analysis',
          instance_id: instanceId,
          trigger_type: 'manual',
          ttl_minutes: 1440,
        });

        if (!createResult.success || !createResult.analysisId) {
          return reply.code(500).send({ error: '创建分析记录失败' });
        }

        const analysisId = createResult.analysisId;

        // 后台执行分析（非阻塞，使用预创建的 analysisId）
        databaseLogService.triggerLogAnalysis(logs, instanceId, analysisId).catch((err) => {
          console.error(`[日志] 手动分析 #${analysisId} 失败:`, err);
        });

        return reply.send({ success: true, analysisId });
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // 查询 AI 分析结果
  fastify.get('/api/logs/analysis/:analysisId', {
    preHandler: [verifyToken, requirePermission('log:view')],
    handler: async (request, reply) => {
      try {
        const { analysisId } = request.params as any;
        const analysis = await aiAnalysisDatabaseService.getAnalysisById(Number(analysisId));
        if (!analysis) {
          return reply.code(404).send({ error: '分析记录不存在' });
        }
        if (analysis.instance_id && !hasInstanceAccess((request as any).user, Number(analysis.instance_id), 'read-only')) {
          return reply.code(404).send({ error: '分析记录不存在' });
        }
        return reply.send(analysis);
      } catch (error: any) {
        reply.code(500).send({ error: error.message });
      }
    }
  });

  // ========== 实例表结构直接查询（SHOW TABLES / DESCRIBE）==========

  // 获取实例所有表（SHOW TABLES）
  fastify.get('/api/database/instances/:id/tables', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    if (hertzBeatMonitoringCutover) return reply.code(503).send({ error: 'SOURCE_NOT_COLLECTED' });
    try {
      const { id } = request.params as any;
      const conn = databaseService.getConnection(Number(id));
      if (!conn) return reply.code(404).send({ error: '实例连接不存在' });
      if (conn.db_type === 'mysql') {
        if (!conn.pool) return reply.code(500).send({ error: 'MySQL 连接池未初始化' });
        const [rows] = await conn.pool.execute(
          `SELECT TABLE_NAME, TABLE_COMMENT, TABLE_ROWS, DATA_LENGTH, CREATE_TIME, UPDATE_TIME
           FROM information_schema.TABLES
           WHERE TABLE_SCHEMA = (SELECT DATABASE()) AND TABLE_TYPE = 'BASE TABLE'
           ORDER BY TABLE_NAME`
        );
        reply.send({ tables: rows });
      } else if (conn.db_type === 'postgresql') {
        const result = await conn.pgClient!.query(
          `SELECT tablename AS TABLE_NAME, obj_description(relfilenode, 'pg_class') AS TABLE_COMMENT
           FROM pg_catalog.pg_tables
           WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
           ORDER BY tablename`
        );
        reply.send({ tables: result.rows });
      } else {
        reply.code(400).send({ error: '不支持的数据库类型: ' + conn.db_type });
      }
    } catch (error: any) {
      reply.code(500).send({ error: '获取表列表失败：' + error.message });
    }
  });

  // 获取表结构详情（DESCRIBE）
  fastify.get('/api/database/instances/:id/tables/:tableName/describe', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    if (hertzBeatMonitoringCutover) return reply.code(503).send({ error: 'SOURCE_NOT_COLLECTED' });
    try {
      const { id, tableName } = request.params as any;
      const conn = databaseService.getConnection(Number(id));
      if (!conn) return reply.code(404).send({ error: '实例连接不存在' });
      if (conn.db_type === 'mysql') {
        if (!conn.pool) return reply.code(500).send({ error: 'MySQL 连接池未初始化' });
        const [rows] = await conn.pool.execute(
          `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA, COLUMN_COMMENT, ORDINAL_POSITION
           FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = (SELECT DATABASE()) AND TABLE_NAME = ?
           ORDER BY ORDINAL_POSITION`,
          [tableName]
        );
        reply.send({ columns: rows });
      } else if (conn.db_type === 'postgresql') {
        const result = await conn.pgClient!.query(
          `SELECT column_name, data_type, is_nullable, column_default, character_maximum_length, ordinal_position
           FROM information_schema.columns
           WHERE table_name = $1 AND table_schema NOT IN ('pg_catalog', 'information_schema')
           ORDER BY ordinal_position`,
          [tableName]
        );
        reply.send({ columns: result.rows });
      } else {
        reply.code(400).send({ error: '不支持的数据库类型: ' + conn.db_type });
      }
    } catch (error: any) {
      reply.code(500).send({ error: '获取表结构失败：' + error.message });
    }
  });

  // 获取表索引信息（SHOW INDEX）
  fastify.get('/api/database/instances/:id/tables/:tableName/indexes', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    if (hertzBeatMonitoringCutover) return reply.code(503).send({ error: 'SOURCE_NOT_COLLECTED' });
    try {
      const { id, tableName } = request.params as any;
      const conn = databaseService.getConnection(Number(id));
      if (!conn) return reply.code(404).send({ error: '实例连接不存在' });
      if (conn.db_type === 'mysql') {
        if (!conn.pool) return reply.code(500).send({ error: 'MySQL 连接池未初始化' });
        const [rows] = await conn.pool.execute(
          `SELECT TABLE_NAME, NON_UNIQUE, INDEX_NAME, SEQ_IN_INDEX, COLUMN_NAME, COLLATION,
                  CARDINALITY, SUB_PART, PACKED, NULLABLE, INDEX_TYPE, COMMENT, INDEX_COMMENT
           FROM information_schema.STATISTICS
           WHERE TABLE_SCHEMA = (SELECT DATABASE()) AND TABLE_NAME = ?
           ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
          [tableName]
        );
        reply.send({ indexes: rows });
      } else if (conn.db_type === 'postgresql') {
        const result = await conn.pgClient!.query(
          `SELECT schemaname, tablename, indexname, indexdef, tablespace
           FROM pg_catalog.pg_indexes
           WHERE tablename = $1 AND schemaname NOT IN ('pg_catalog', 'information_schema')
           ORDER BY indexname`,
          [tableName]
        );
        reply.send({ indexes: result.rows });
      } else {
        reply.code(400).send({ error: '不支持的数据库类型: ' + conn.db_type });
      }
    } catch (error: any) {
      reply.code(500).send({ error: '获取索引信息失败：' + error.message });
    }
  });

  // ========== 表结构管理 API ==========

  // 触发快照采集
  fastify.post('/api/schema/collect/:instanceId', {
    preHandler: [verifyToken, requirePermission('schema:manage'), requireInstanceAccess()],
    handler: async (request, reply) => {
      try {
        const { instanceId } = request.params as any;
        const result = await schemaService.collectSchema(Number(instanceId));
        if ('error' in result) {
          return reply.code(400).send({ success: false, error: result.error });
        }
        return reply.send({ success: true, data: result });
      } catch (error: any) {
        return reply.code(500).send({ error: error.message });
      }
    }
  });

  // 获取快照时间列表
  fastify.get('/api/schema/snapshots/:instanceId', {
    preHandler: [verifyToken, requirePermission('schema:view'), requireInstanceAccess()],
    handler: async (request, reply) => {
      try {
        const { instanceId } = request.params as any;
        const times = await schemaDatabaseService.getSnapshotTimes(Number(instanceId));
        return reply.send(times);
      } catch {
        return reply.code(500).send({ error: 'SCHEMA_READ_FAILED' });
      }
    }
  });

  // 获取最新快照详情（所有表列信息）
  fastify.get('/api/schema/snapshot/:instanceId', {
    preHandler: [verifyToken, requirePermission('schema:view'), requireInstanceAccess()],
    handler: async (request, reply) => {
      try {
        const { instanceId } = request.params as any;
        const tableList = await schemaDatabaseService.getTableList(Number(instanceId));
        return reply.send({ tables: tableList });
      } catch {
        return reply.code(500).send({ error: 'SCHEMA_READ_FAILED' });
      }
    }
  });

  // 获取变更检测列表
  fastify.get('/api/schema/changes/:instanceId', {
    preHandler: [verifyToken, requirePermission('schema:view'), requireInstanceAccess()],
    handler: async (request, reply) => {
      try {
        const { instanceId } = request.params as any;
        const result = await schemaService.detectChanges(Number(instanceId));
        if ('hint' in result) {
          return reply.send({ changes: [], hint: result.hint });
        }
        return reply.send({ changes: result });
      } catch {
        return reply.code(500).send({ error: 'SCHEMA_READ_FAILED' });
      }
    }
  });

  // 触发变更检测（POST）
  fastify.post('/api/schema/changes/:instanceId', {
    preHandler: [verifyToken, requirePermission('schema:manage'), requireInstanceAccess()],
    handler: async (request, reply) => {
      try {
        const { instanceId } = request.params as any;
        const result = await schemaService.detectChanges(Number(instanceId));
        if ('hint' in result) {
          return reply.send({ success: true, changes: [], hint: result.hint });
        }
        return reply.send({ success: true, changes: result });
      } catch {
        return reply.code(500).send({ error: 'SCHEMA_READ_FAILED' });
      }
    }
  });

  // 获取表详情
  fastify.get('/api/schema/table/:instanceId/:tableName', {
    preHandler: [verifyToken, requirePermission('schema:view'), requireInstanceAccess()],
    handler: async (request, reply) => {
      try {
        const { instanceId, tableName } = request.params as any;
        const detail = await schemaService.getTableDetail(Number(instanceId), tableName);
        if ('error' in detail) {
          return reply.code(404).send({ error: detail.error });
        }
        return reply.send(detail);
      } catch {
        return reply.code(500).send({ error: 'SCHEMA_READ_FAILED' });
      }
    }
  });

  registerIndexRoutes(fastify, {
    manage: [verifyToken, requirePermission('index:manage'), requireInstanceAccess()],
    view: [verifyToken, requirePermission('index:view'), requireInstanceAccess()],
  });

  // ========================================
  // Phase 06 新增 API 路由
  // ========================================

  // --- 指标注册表 (4 条) ---
  const metricTargetType = (value: unknown): MetricTargetType | null => {
    const normalized = value ?? 'instance';
    return normalized === 'instance' || normalized === 'server' || normalized === 'network_device'
      ? normalized
      : null;
  };

  fastify.get('/api/metrics/registry', { preHandler: [verifyToken, requirePermission('metric:view')] }, async (request, reply) => {
    try {
      const { target_type } = request.query as { target_type?: string };
      const metrics = target_type
        ? metricRegistry.getByTargetType(target_type)
        : metricRegistry.getAll();
      reply.send(metrics);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.get('/api/metrics/registry/:id', { preHandler: [verifyToken, requirePermission('metric:view')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const targetType = metricTargetType((request.query as { target_type?: string }).target_type);
      if (!targetType) return reply.code(400).send({ error: '无效的指标目标类型' });
      const metric = metricRegistry.getById(id, targetType);
      if (!metric) {
        reply.code(404).send({ error: `指标 ${id} 未找到` });
        return;
      }
      reply.send(metric);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.get('/api/metrics/registry/db-types/:type', { preHandler: [verifyToken, requirePermission('metric:view')] }, async (request, reply) => {
    try {
      const { type } = request.params as any;
      const metrics = metricRegistry.getByDbType(type);
      reply.send(metrics);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  // --- 指标注册表写操作 (3 条) ---
  fastify.post('/api/metrics/registry', { preHandler: [verifyToken, requirePermission('metric:write')] }, async (request, reply) => {
    try {
      const body = request.body as any;
      const targetType = metricTargetType(body.target_type);
      if (!targetType) {
        reply.code(400).send({ error: '无效的指标目标类型' });
        return;
      }
      // 验证必填字段
      if (!body.id || !body.name || !body.unit || !body.db_types || !body.aggregation || body.default_interval === undefined) {
        reply.code(400).send({ error: '缺少必填字段: id, name, unit, db_types, aggregation, default_interval' });
        return;
      }
      // SQL 白名单校验 (D-12) — validate each DB type's SQL in collection_sqls
      if (body.collection_sqls) {
        const { validateSqlIsSelectOnly } = await import('./src/sql-validator.js');
        for (const [dbType, sql] of Object.entries(body.collection_sqls as Record<string, string>)) {
          const validation = validateSqlIsSelectOnly(sql as string);
          if (!validation.valid) {
            reply.code(400).send({ error: `SQL 验证失败 [${dbType}]: ${validation.error}` });
            return;
          }
        }
      }
      const result = await metricDatabaseService.createMetric({ ...body, target_type: targetType });
      if (!result.success) {
        reply.code(400).send(result);
        return;
      }
      await metricRegistry.refreshFromDB();
      reply.code(201).send(result);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.put('/api/metrics/registry/:id', { preHandler: [verifyToken, requirePermission('metric:write')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const body = request.body as any;
      const targetType = metricTargetType((request.query as { target_type?: string }).target_type ?? body.target_type);
      if (!targetType) return reply.code(400).send({ error: '无效的指标目标类型' });
      // SQL 白名单校验 (D-12) — validate each DB type's SQL
      if (body.collection_sqls) {
        const { validateSqlIsSelectOnly } = await import('./src/sql-validator.js');
        for (const [dbType, sql] of Object.entries(body.collection_sqls as Record<string, string>)) {
          const validation = validateSqlIsSelectOnly(sql as string);
          if (!validation.valid) {
            reply.code(400).send({ error: `SQL 验证失败 [${dbType}]: ${validation.error}` });
            return;
          }
        }
      }
      const result = await metricDatabaseService.updateMetric(id, body, targetType);
      if (!result.success) {
        reply.code(result.reason === 'not_found' ? 404 : 400).send(result);
        return;
      }
      await metricRegistry.refreshFromDB();
      reply.send(result);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.delete('/api/metrics/registry/:id', { preHandler: [verifyToken, requirePermission('metric:write')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const targetType = metricTargetType((request.query as { target_type?: string }).target_type);
      if (!targetType) return reply.code(400).send({ error: '无效的指标目标类型' });
      const result = await metricDatabaseService.deleteMetricWithRefCheck(id, targetType);
      if (!result.success) {
        if (result.reason === 'builtin') {
          reply.code(403).send({ error: '预定义指标不可删除' });
          return;
        }
        if (result.reason === 'has_alerts') {
          reply.code(400).send({
            error: '该指标被告警规则引用，无法删除',
            referencedBy: result.referencedBy,
          });
          return;
        }
        if (result.reason === 'not_found') {
          reply.code(404).send({ error: '指标未找到' });
          return;
        }
        reply.code(400).send(result);
        return;
      }
      await metricRegistry.refreshFromDB();
      reply.send({ success: true });
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  // --- AI SQL 生成 (Phase 106, D-10) ---
  fastify.post('/api/metrics/generate-sql', {
    preHandler: [verifyToken, requirePermission('metric:write')],
  }, async (request, reply) => {
    try {
      const check = strictBody(request.body as Record<string, unknown>,
          ['db_type', 'description', 'instance_id'], 'POST /api/metrics/generate-sql');
        if (check.error) return reply.code(400).send(check.error);
        const { db_type, description, instance_id } = check.body as { db_type?: string; description?: string; instance_id?: number };
      if (!description) {
        reply.code(400).send({ error: '请提供指标描述' });
        return;
      }
      if (instance_id && !hasInstanceAccess((request as any).user, Number(instance_id), 'read-only')) {
        return reply.code(403).send({ error: '无权访问该实例' });
      }
      const { generateCollectionSql } = await import('./src/sql-generator.js');
      const result = await generateCollectionSql(db_type || 'mysql', description, instance_id ? Number(instance_id) : undefined);
      if (result.error) {
        return reply.code(400).send(result);
      }
      return reply.send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  // --- 基线计算 (2 条) ---
  fastify.post('/api/baseline/compute', { preHandler: [verifyToken, requirePermission('baseline:manage'), requireUnrestrictedInstanceAccess()] }, async (request, reply) => {
    try {
      const result = await baselineCalculator.computeAllBaselines();
      reply.send({ success: true, ...result });
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.get('/api/baseline/:instanceId/:metricName', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    try {
      const { instanceId, metricName } = request.params as any;
      const baseline = await baselineCalculator.getCachedBaseline(Number(instanceId), metricName);
      if (!baseline) {
        reply.code(404).send({ error: '基线未找到' });
        return;
      }
      reply.send(baseline);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  // 基线调度管理
  fastify.get('/api/baseline/schedule', { preHandler: [verifyToken, requirePermission('baseline:view')] }, async (request, reply) => {
    reply.send({
      computeCron: '0 2 * * *',
      cleanupCron: '0 3 * * 0',
      computeDescription: '每天凌晨 2 点自动计算所有实例 x 指标的基线',
      cleanupDescription: '每周日凌晨 3 点清理过期基线（保留 30 天）',
    });
  });

  // --- 升级规则 (5 条) ---
  fastify.get('/api/alerts/escalation/rules', { preHandler: [verifyToken, requirePermission('alert:view')] }, async (request, reply) => {
    try {
      const rules = await alertEscalationService.getEscalationRules();
      reply.send(rules);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.post('/api/alerts/escalation/rules', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const result = await alertEscalationService.createEscalationRule(request.body as any);
      reply.send(result);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.put('/api/alerts/escalation/rules/:id', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const result = await alertEscalationService.updateEscalationRule(Number(id), request.body as any);
      reply.send(result);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.delete('/api/alerts/escalation/rules/:id', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const result = await alertEscalationService.deleteEscalationRule(Number(id));
      reply.send(result);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.post('/api/alerts/escalation/check', { preHandler: [verifyToken, requirePermission('alert:manage'), requireUnrestrictedInstanceAccess()] }, async (request, reply) => {
    try {
      const result = await alertEscalationService.checkEscalations();
      reply.send(result);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  await registerAlertEscalationRoute(fastify, verifyToken);

  await registerAlertDependencyRoutes(fastify, verifyToken);
  await registerMaintenanceRoutes(fastify, verifyToken);
  await registerTemplateGovernanceRoutes(fastify, verifyToken);

  // --- 静默期 (4 条) ---
  fastify.get('/api/silence', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const silences = await alertSilenceService.getActiveSilences(
        undefined,
        getAccessibleInstanceIds((request as any).user),
      );
      return reply.send(silences);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  fastify.post('/api/silence', { preHandler: [verifyToken, requirePermission('silence:manage')] }, async (request, reply) => {
    try {
      const check = strictBody(request.body as Record<string, unknown>,
        ['instance_id', 'metric_name', 'duration_minutes'], 'POST /api/silence');
      if (check.error) return reply.code(400).send(check.error);
      const { instance_id: instance, metric_name: metricName, duration_minutes: duration } = check.body;
      const instanceId = typeof instance === 'number' || typeof instance === 'string' ? Number(instance) : NaN;
      const durationMinutes = typeof duration === 'number' || typeof duration === 'string' ? Number(duration) : NaN;
      if (!Number.isSafeInteger(instanceId) || instanceId <= 0 ||
          typeof metricName !== 'string' || !metricName.trim() || [...metricName].length > 100 ||
          !Number.isSafeInteger(durationMinutes) || durationMinutes <= 0 || durationMinutes > 2_147_483_647) {
        return reply.code(400).send({ success: false, error: '需要有效的实例、指标名称和正整数静默分钟数' });
      }
      if (!hasInstanceAccess((request as any).user, instanceId, 'read-write')) {
        return reply.code(403).send({ error: '无权以读写级别访问该实例' });
      }
      const result = await alertSilenceService.silence(instanceId, metricName, durationMinutes);
      if (!result.success) return reply.code(503).send({ success: false, error: '静默服务暂不可用' });
      return reply.send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  fastify.delete('/api/silence/:id', { preHandler: [verifyToken, requirePermission('silence:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const instanceId = await alertSilenceService.getSilenceInstanceId(Number(id));
      if (instanceId === null || !hasInstanceAccess((request as any).user, instanceId, 'read-write')) {
        return reply.code(404).send({ error: '静默记录不存在' });
      }
      const result = await alertSilenceService.clearSilence(Number(id));
      if (!result.success) {
        if (result.error === '静默记录不存在') return reply.code(404).send(result);
        return reply.code(503).send({ success: false, error: '静默服务暂不可用' });
      }
      return reply.send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  fastify.post('/api/silence/cleanup', { preHandler: [verifyToken, requirePermission('silence:manage')] }, async (request, reply) => {
    try {
      if (!hasUnrestrictedInstanceAccess((request as any).user)) {
        return reply.code(403).send({ error: '清理全局静默记录需要不受限的实例管理权限' });
      }
      const count = await alertSilenceService.cleanupExpiredSilences();
      return reply.send({ cleaned: count });
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  await registerEventReadRoutes(fastify,verifyToken);
  // --- 事件管理 (10 条) ---
  async function requireAlertEventAccess(request: any, reply: any, eventId: number, minLevel: 'read-only' | 'read-write' = 'read-only') {
    return requireEventAccess(request,reply,eventId,minLevel);
  }







  fastify.post('/api/alerts/events', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const body = request.body as any;
      const instanceId = Number(body?.instance_id);
      if (!Number.isSafeInteger(instanceId) || instanceId <= 0) {
        return reply.code(400).send({ error: 'instance_id 必须为正整数' });
      }
      if (!hasInstanceAccess((request as any).user, instanceId, 'read-write')) {
        return reply.code(403).send({ error: '无权以读写级别访问该实例' });
      }
      const result = await alertEventService.createEvent({ ...body, instance_id: instanceId });
      return reply.code(result.success ? 201 : 503).send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  fastify.put('/api/alerts/events/:id', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (!await requireAlertEventAccess(request, reply, Number(id), 'read-write')) return;
      const result = await alertEventService.updateEvent(Number(id), request.body as any);
      if (!result.success) {
        return reply.code(400).send({ error: result.error });
      }
      reply.send(result);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.delete('/api/alerts/events/:id', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (!await requireAlertEventAccess(request, reply, Number(id), 'read-write')) return;
      const result = await alertEventService.deleteEvent(Number(id));
      if (!result.success) {
        return reply.code(400).send({ error: result.error });
      }
      reply.send(result);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.post('/api/alerts/events/:id/assign', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (!await requireAlertEventAccess(request, reply, Number(id), 'read-write')) return;
      const check = strictBody(request.body as Record<string, unknown>,
          ['user_id'], 'POST /api/alerts/events/:id/assign');
        if (check.error) return reply.code(400).send(check.error);
        const { user_id } = check.body as { user_id: number };
      const result = await alertEventService.assignEvent(Number(id), user_id);
      reply.send(result);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.post('/api/alerts/events/:id/investigate', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (!await requireAlertEventAccess(request, reply, Number(id), 'read-write')) return;
      const result = await alertEventService.startInvestigation(Number(id), (request as any).user.userId);
      reply.code(result.success ? 200 : 409).send(result);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.post('/api/alerts/events/:id/note', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (!await requireAlertEventAccess(request, reply, Number(id), 'read-write')) return reply;
      const rawKey = request.headers['idempotency-key'];
      let idempotencyKey: string | undefined;
      if (rawKey !== undefined) {
        if (typeof rawKey !== 'string' || !rawKey.trim() || rawKey.length > 255) {
          return reply.code(400).send({ error: 'INVALID_IDEMPOTENCY_KEY' });
        }
        idempotencyKey = rawKey.trim();
      }
      const check = strictBody(request.body as Record<string, unknown>,
          ['note'], 'POST /api/alerts/events/:id/note');
        if (check.error) return reply.code(400).send(check.error);
        const { note } = check.body as { note: string };
      const result = await alertEventService.addHandlerNote(Number(id), note, (request as any).user.userId, idempotencyKey);
      if (!result.success && result.conflict) return reply.code(409).send(result);
      if (result.outcomeUnknown) return reply.code(503).send({ success: false, error: 'NOTE_OUTCOME_UNKNOWN' });
      return reply.send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  fastify.post('/api/alerts/events/:id/rca', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (!await requireAlertEventAccess(request, reply, Number(id), 'read-write')) return reply;
      const result = await alertEventService.triggerRCAForEvent(Number(id), (request as any).user.userId, (request as any).user);
      return reply.send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  fastify.post('/api/alerts/events/:id/resolve', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (!await requireAlertEventAccess(request, reply, Number(id), 'read-write')) return;
      const check = strictBody(request.body as Record<string, unknown>,
          ['resolution_notes'], 'POST /api/alerts/events/:id/resolve');
        if (check.error) return reply.code(400).send(check.error);
        const { resolution_notes } = check.body as { resolution_notes: string };
      const result = await alertEventService.resolveEvent(Number(id), resolution_notes, (request as any).user.userId);
      reply.code(result.success ? 200 : 409).send(result);
    } catch (error: any) {
      reply.code(500).send({ error: error.message });
    }
  });

  fastify.post('/api/alerts/events/:id/close', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (!await requireAlertEventAccess(request, reply, Number(id), 'read-write')) return reply;
      const result = await alertEventService.closeEvent(Number(id), (request as any).user.userId);
      return reply.code(result.success ? 200 : 409).send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  fastify.post('/api/alerts/events/:id/verify-recovery', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (!await requireAlertEventAccess(request, reply, Number(id), 'read-write')) return reply;
      const check = strictBody(request.body as Record<string, unknown>, ['reason'], 'POST /api/alerts/events/:id/verify-recovery');
      if (check.error) return reply.code(400).send(check.error);
      const rawReason = (check.body as { reason?: unknown }).reason;
      if (typeof rawReason !== 'string' || !rawReason.trim() || rawReason.length > 1024) {
        return reply.code(400).send({ error: '人工恢复确认依据须为 1–1024 字符' });
      }
      const reason = rawReason.trim();
      const result = await alertEventService.verifyRecovery(Number(id), reason, (request as any).user.userId);
      return reply.code(result.success ? 200 : 409).send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  fastify.post('/api/alerts/events/:id/postmortem', { preHandler: [verifyToken, requirePermission('alert:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (!await requireAlertEventAccess(request, reply, Number(id), 'read-write')) return reply;
      const check = strictBody(request.body as Record<string, unknown>,
          ['postmortem'], 'POST /api/alerts/events/:id/postmortem');
        if (check.error) return reply.code(400).send(check.error);
        const { postmortem } = check.body;
      const result = await alertEventService.addPostmortem(Number(id), postmortem, (request as any).user.userId);
      return reply.send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });







  // --- 事件聚合 (1 条) ---
  if (!hertzBeatMonitoringCutover) fastify.post('/api/alerts/aggregate', { preHandler: [verifyToken, requirePermission('alert:manage'), requireUnrestrictedInstanceAccess()] }, async (request, reply) => {
    try {
      const result = await eventAggregator.aggregate();
      return reply.send(result);
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  const startWorkers = async (startup: WorkerStartup) => {
  // A failed one-time API initialization must never publish a ready successor.
  if (!apiInitialized) throw new Error('API_INITIALIZATION_FAILED');
  stopWorkersPromise = undefined;
  stopWorkflow = undefined; metricLifecycle = undefined; cronManager = undefined; engine = undefined;
  dispatchAvailable = false;
  resumeAgentEngine();
  await initializeLeaderConnections(startup);
  await startup.assertOwned();
  if (process.env.PROMPT_HOT_RELOAD !== 'false') promptManager.startWatch();
  await startup.assertOwned();
  startSessionCleanup();
  // 初始化 Agent Engine 并启动 WS 传输层
  console.log('🚀 正在启动 Agent Engine...');
  engine = await startup.step(() => getAgentEngine(), resource => resource.dispose?.() ?? Promise.resolve());
  await startup.assertOwned();
  await startup.step(() => engine!.start(), () => engine!.dispose?.() ?? Promise.resolve());
  console.log('🔌 Agent Engine 已启动: DirectAdapter');

  const workflowStore = new MysqlWorkflowStore(() => dbConnection.getPool() as any);
  notificationWorkflowStore = workflowStore;
  const workflowRegistry = new JobRegistry();
  if (!systemComposition) throw new Error('SYSTEM_COMPOSITION_NOT_INITIALIZED');
  await startup.step(() => analysisDispatchStore.assertSchema());
  await startup.step(() => analysisDispatchStore.recoverLegacy());
  await startup.step(() => analysisDispatchStore.recover());
  registerAnalysisDispatchHandler(workflowRegistry, { store: analysisDispatchStore, engine: getAgentEngine,
    authorize: authorizeAnalysisRequest, configurationVersion: analysisConfigurationVersion });
  registerAnalysisRecoveryHandler(workflowRegistry, analysisDispatchStore, job => workflowStore.enqueue(job));
  metricLifecycle = createMetricSchedulerLifecycle(pool, hertzBeatMonitoringCutover);
  await startup.assertOwned();
  await startup.step(() => metricLifecycle!.start(workflowRegistry, async () => {
    await startup.step(() => assertMetricSchedulerSchema(pool));
    await startup.assertOwned();
  }));
  const notificationDispatchReconciler = new NotificationDispatchReconciler(workflowStore);
  const notificationScheduler = new NotificationDispatchScheduler(notificationDatabaseService, notificationService, workflowStore);
  const enqueueNotificationDispatch = async (availableAt = new Date()) => {
    await workflowStore.enqueue(createNotificationDispatchJob(availableAt));
  };
  const enqueueReportSchedule = async (availableAt = new Date()) => {
    await workflowStore.enqueue(createReportScheduleJob(availableAt));
  };
  const capacityConsistencyMonitor = new CapacityConsistencyMonitor(
    () => dbConnection.getPool() as any,
    consistencyChecker,
    alertDatabaseService,
  );
  engine!.configureInvestigationExecutor?.(new InvestigationExecutor({
    pool: () => dbConnection.getPool(), providerForPurpose: createLLMProvider, toolsForActor: createActorBoundToolRegistry,
    systemToolsForInvestigation: systemComposition.toolsForInvestigation,
    budget: investigationBudgetConfiguration(),
    runtimeContext: investigationRuntimeConfiguration(),
  }));
  registerWorkflowHandlers(workflowRegistry, {
    monitoringCutover: hertzBeatMonitoringCutover,
    ...(systemComposition.enabled ? { systemEventBridge: systemComposition.bridge } : {}),
    investigationEngine: getAgentEngine,
    databaseLogService,
    faultDiagnosisService, monitorCollector, baselineCalculator, alertEngine,
    workflowStore, capacityConsistencyMonitor, notificationScheduler, enqueueNotificationDispatch,
    reportSchedule: {
      reportConfigService, serverReportService, reportService,
      enqueueReportSchedule,
      createOccurrenceStore: () => new MysqlReportOccurrenceStore(() => dbConnection.getPool() as any),
    },
    notificationDatabaseService, notificationService, reportDatabaseService,
  });
  await startup.assertOwned();
  await startup.step(() => startMetricRetention(pool, workflowRegistry, job => workflowStore.enqueue(job)));
  const workflowRuntime = new BoundedWorkflowRuntime(excludeActionJobs(workflowStore), workflowWorkerId, workflowConcurrency(), (job, context) => workflowStore.resourcesFor(job, context));
  stopWorkflow = async () => await workflowRuntime.shutdown();
  await startup.assertOwned();
  if (!hertzBeatMonitoringCutover) await startup.step(() => notificationDispatchReconciler.ensure(startup.signal));
  await startup.assertOwned();
  await startup.step(() => enqueueReportSchedule());
  await startup.assertOwned();
  if (!hertzBeatMonitoringCutover) {
    const currentSlot = new Date();
    const nextSlot = new Date(currentSlot.getTime() + 300_000);
    // The current slot may already be terminal after a rollback from cutover.
    for (const slot of [currentSlot, nextSlot]) {
      await startup.step(() => workflowStore.enqueue(createCapacityConsistencyJob(slot)));
      await startup.step(() => workflowStore.enqueue(createSlowQueryCollectionJob(slot)));
    }
  }
  await startup.assertOwned();
  await startup.step(() => workflowStore.enqueue(createAnalysisRecoveryJob()));

  // MetricScheduler exclusively owns periodic metrics; config backups remain a separate workflow.
  await startup.assertOwned();
  configBackupScheduler.start();

  if (!hertzBeatMonitoringCutover) {
    await startup.step(() => alertEngine.syncRulesFromRegistry());
    await startup.assertOwned();
    alertEngine.startEvaluationLoop();

    await startup.step(() => alertEscalationService.createDefaultRules());
    await startup.assertOwned();
    alertEscalationService.start();
  }

  // ========== CronManager 初始化 ==========
  const cronProvider = await startup.step(createBootstrapLLMProvider);
  const cronRunner = new AgentRunner(cronProvider);
  const cronExecutor = new CronExecutor(cronRunner, createCronToolRegistry, cronProvider);
  cronManager = new CronManager(cronJobService, cronExecutor, workflowStore, async (type, payload, runId, context) => {
    return await workflowRegistry.executeWithResult({ id: runId, type, payload, attempts: 1, maxAttempts: 1, fencingToken: context?.fencingToken ?? 0 }, context) as import('./src/cron/cron-run-store.js').CronCompletion | undefined;
  }, () => startup.assertOwned(), hertzBeatMonitoringCutover);
  registerCronRunHandler(workflowRegistry, (runId, context) => cronManager!.executeRun(runId, context));
  instanceRemovalService.configure({
    stopTasks: id => cronManager!.stopInstance(id),
    stopCollection: id => monitorCollector.stopInstance(id),
    closeConnections: id => databaseService.removeConnection(id),
  });
  // D1 lease ownership is already acquired; replay only durable deletion intents.
  for (const id of await instanceRemovalStore.pendingIds()) {
    await startup.assertOwned();
    const result = await instanceRemovalService.remove(id);
    if (!result.success) console.warn('[InstanceRemoval]', id, result.error, result.reasons);
  }
  await startup.step(() => cronManager!.start());
  if (hertzBeatEventOptions && hertzBeatConnection) {
    const hertzBeatSync = createHertzBeatEventSync({
      ...hertzBeatEventOptions, signal: startup.signal, reader: createHertzBeatReader(hertzBeatConnection, fetch, startup.signal),
    });
    const poll = () => {
      if (hertzBeatRun) return;
      hertzBeatRun = startup.assertOwned().then(() => hertzBeatSync.run()).catch(() => {
        console.warn('HertzBeat event synchronization unavailable');
      }).finally(() => { hertzBeatRun = undefined; });
    };
    await startup.step(async () => {
      hertzBeatTimer = setInterval(poll, eventPollIntervalMs);
      hertzBeatTimer.unref();
      poll();
    }, async () => {
      if (hertzBeatTimer) clearInterval(hertzBeatTimer);
      hertzBeatTimer = undefined;
    });
  }
  await startup.assertOwned();
  let notificationRepair: Promise<void> | undefined;
  let workflowAdmission: Promise<void> | undefined;
  workflowTimer = setInterval(() => {
    if (startup.signal.aborted) return;
    // Repair cannot hold up runnable lanes or accumulate one waiter per tick.
    // startup.step retains the actual SQL until settlement, even after abort;
    // recovery drains it before admitting a replacement worker generation.
    if (!hertzBeatMonitoringCutover && !notificationRepair) {
      notificationRepair = startup.assertOwned()
        .then(() => startup.step(() => notificationDispatchReconciler.ensure(startup.signal)))
        .catch(() => { if (!startup.signal.aborted) console.error('[NotificationDispatch] RECONCILIATION_FAILED'); })
        .finally(() => { notificationRepair = undefined; });
    }
    if (workflowAdmission) return;
    workflowAdmission = startup.assertOwned()
      .then(() => {
        startup.signal.throwIfAborted();
        // Each runtime lane quarantines its own pending work. Do not wait for
        // all lanes here: one blocked lane must not prevent the others polling.
        void workflowRuntime.runOnce((job, context) => workflowRegistry.execute(job, context))
          .then(result => { if (!startup.signal.aborted && result !== 'running' && result !== 'cancelled') dispatchAvailable = true; })
          .catch(() => { dispatchAvailable = false; console.error('[WorkerRuntime] WORKFLOW_TICK_FAILED'); });
      })
      .catch(() => { dispatchAvailable = false; console.error('[WorkerRuntime] WORKFLOW_TICK_FAILED'); })
      .finally(() => { workflowAdmission = undefined; });
  }, 1_000);

  // Legacy logs have no provable owner/expiry; leave them for manual review.

  // 维护窗口缓存刷新 - 每 5 分钟
  await startup.assertOwned();
  maintenanceWindowService.startCacheRefresh(5);

  // 保留采集时的质量标记；历史修正须先证明公式/批次范围，再由独立迁移处理。

  };

  registerCronRoutes(fastify, verifyToken, () => recovery.ready && dispatchAvailable ? cronManager : undefined);

  // 启动 HTTP API 服务器。端口优先级：PORT、BACKEND_PORT、API_PORT，默认 3000。
  const port = await bindApiListener(fastify);
  try {
    // Acquire and renew the lease while one-time API dependencies initialize.
    await recovery.start(initializeApi, startWorkers);
  } catch (error) {
    await shutdown();
    throw error;
  }
  if (recovery.state === 'standby') console.warn('[WorkerStartup] WORKER_LEASE_UNAVAILABLE: API-only standby; D1 does not auto-promote');
  initializeOracleClient();
  const oracleStatus = getOracleClientStatus();
  console.log(
    `[Oracle] Runtime status: mode=${oracleStatus.mode}`
    + (oracleStatus.clientVersionString ? ` client=${oracleStatus.clientVersionString}` : '')
    + (oracleStatus.configurationError
      ? ' status=ORACLE_DRIVER_MODE_INVALID'
      : oracleStatus.initializationError
        ? ' status=ORACLE_THICK_MODE_UNAVAILABLE'
        : ''),
  );
  console.log(`🚀 服务器已启动：http://localhost:${port}`);
}

start().catch((err) => {
  console.error('服务器启动失败:', err);
  process.exit(1);
});
