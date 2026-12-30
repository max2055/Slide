import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import Fastify from 'fastify';
import { CronJob } from 'cron';
import { AgentRunner } from '@slide/agent-core';
import { drainWorkers } from './src/lifecycle/drain-workers.js';
import { registerIndexRoutes } from './src/index-routes.js';
import { createRegisteredInstanceLoader, probeInstanceOnDemand } from './src/on-demand-db.js';
import { evaluateSqlWritePolicy, isSqlWorkbenchWriteEnabled, approvalService } from './src/approval-service.js';
import { resolveEffectiveTargetDatabase } from './src/security/sql-target-binding.js';
import { recordSshTrustRequest } from './src/security/ssh-trust-audit.js';
import { effectiveKeySshTrustMode } from './src/security/ssh-host-key.js';
import { SystemEventWorkflow } from './src/investigations/system-event-workflow.js';
import { registerResourceIdentityRoutes } from './src/resources/resource-identity-routes.js';
import { registerServerCredentialRoutes } from './src/resources/server-credential-routes.js';
import { registerHertzBeatMetricRoutes } from './src/monitoring/hertzbeat/routes.js';
import { registerHertzBeatConfigRoutes } from './src/monitoring/hertzbeat/config-routes.js';
import { registerRuntimeSettingsRoutes } from './src/platform/runtime-settings-routes.js';
import { registerHertzBeatInventoryRoutes } from './src/monitoring/hertzbeat/inventory-routes.js';
import { managedInventoryService } from './src/monitoring/hertzbeat/inventory-service.js';
import { registerHertzBeatTier2Routes } from './src/monitoring/hertzbeat/tier2-routes.js';
import { inventoryMutations, shouldIncludeHertzBeatInHttpReply } from './src/monitoring/hertzbeat/inventory-mutations.js';
import { hertzBeatConfigService } from './src/monitoring/hertzbeat/config-service.js';
import { createHertzBeatIntegrationIncidentTracker } from './src/monitoring/hertzbeat/integration-incidents.js';
import { hertzBeatRuntime } from './src/monitoring/hertzbeat/runtime.js';
import { registerHertzBeatEventRoutes } from './src/monitoring/hertzbeat/events-routes.js';
import { readHertzBeatReceiptConfig, registerHertzBeatReceiptIngest } from './src/monitoring/hertzbeat/delivery-receipts.js';
import { createHertzBeatSyncTriggerScheduler, registerHertzBeatSyncTriggerRoute } from './src/monitoring/hertzbeat/sync-trigger.js';
import { SLIDE_MONITORING_CUTOVER } from './src/monitoring/hertzbeat/cutover.js';
import { createDynamicHertzBeatEventSync, type HertzBeatEventOptions } from './src/monitoring/hertzbeat/events-sync.js';
import { createTier2AlertTargetResolver } from './src/monitoring/hertzbeat/tier2-alert-resolver.js';
import { getCachedMonitorDetail } from './src/monitoring/hertzbeat/direct-reader.js';
import { eventPollIntervalMs } from './src/monitoring/hertzbeat/events-source.js';
import { resourceMetricRead } from './src/monitoring/hertzbeat/resource-metric-read.js';
import { deliveryStore } from './src/workflows/delivery-store.js';
import { createOperationsComposition } from './src/operations/composition.js';
import { investigationBudgetConfiguration } from './src/investigations/session-bridge.js';
import { investigationRuntimeConfiguration } from './src/investigations/runtime-configuration.js';
import { InvestigationExecutor } from './src/investigations/executor.js';
import { createSystemComposition, type SystemComposition } from './src/investigations/system-composition.js';
import { registerSystemEventRoutes, SystemEventReader } from './src/investigations/system-event-routes.js';
import { registerInvestigationFeedbackRoutes } from './src/investigations/feedback-routes.js';
import { registerInvestigationRoutes } from './src/investigations/routes.js';
import { registerInvestigationProfileRoutes } from './src/investigations/profile-routes.js';
import { registerInvestigationGovernanceRoutes } from './src/investigations/governance-routes.js';
import { instanceHistoryContext } from './src/resources/instance-history-context.js';
import { InstanceRemovalResponseSchema, AdapterCapabilitiesResponseSchema, ErrorResponseSchema, ServerDiagnosticsSchema, CollectServerDiagnosticsResponseSchema } from './src/contracts/public-api.js';
import { instanceRemovalStore, instanceRemovalService } from './src/resources/instance-removal-service.js';
import { instanceAccessLifecycle } from './src/resources/instance-access-lifecycle.js';
import { registerWorkflowHandlers, registerCronRunHandler } from './src/workflows/register-workflow-handlers.js';
import { registerHealthRoutes } from './src/health-routes.js';
import { registerLLMSceneRoutes } from './src/llm/scene-routes.js';
import { resolveSceneModel } from './src/llm/scene-routing.js';
import { registerModelDiscoveryRoutes } from './src/llm/model-discovery.js';
import { registerConnectionTestRoutes } from './src/llm/connection-test-routes.js';
import { publicChatModels, publicLLMProvider } from './src/llm/public-provider.js';
import { resolveModelReasoning } from './src/llm/reasoning-config.js';
import { resolveProviderFromBaseUrl, getProvider } from './src/llm/provider-catalog.js';
import { capacityInstanceIds } from './src/capacity-scope.js';
import { reportAttachmentDisposition } from './src/report-download.js';
import { createFatalProcessHandler } from './src/security/fatal-process.js';
import { installConsoleRedaction } from './src/security/log-redaction.js';
import { authDatabaseService } from './src/auth-database-service.js';
import { createVerifyToken } from './src/auth-middleware.js';
import { actorContextService, ActorAuthenticationError, signAccessToken } from './src/auth/actor-context.js';
import { hasPermission, requirePermission } from './src/auth/require-permission.js';
import { getAccessibleInstanceIds, hasInstanceAccess, requireInstanceAccess, requireUnrestrictedInstanceAccess } from './src/auth/require-instance-access.js';
import { RbacService } from './src/auth/rbac-service.js';
import { rbacApiRoutes } from './src/auth/rbac-api.js';
import { registerAuthSessionConfigRoutes } from './src/auth/session-config-routes.js';
import { authSessionConfigService } from './src/auth/session-config.js';
import { registerInstanceListRoutes } from './src/instance-list-routes.js';
import { handleInstanceDatabasesRequest, registerInstanceQueryRoutes } from './src/instance-query-routes.js';
import { registerQueryAnalysisRoutes } from './src/query-analysis-routes.js';
import { registerFeedbackRoutes } from './src/feedback-routes.js';
import { strictBody, warnUnknown } from './src/utils/strict-body.js';
import { instanceDatabaseService } from './src/instance-database-service.js';
import { llmDatabaseService } from './src/llm-database-service.js';
import { PolicyError } from './src/resources/policy-primitives.js';
import { databaseService } from './src/database-service.js';
import { getOracleClientStatus, initializeOracleClient } from './src/oracle-client.js';
import { llmService } from './src/llm-service.js';
import { dbConnection } from './src/db-connection.js';
import { bindApiListener } from './src/config/api-listen.js';
import { resolveApiProxyTrust } from './src/config/api-proxy.js';
import { loadSecurityConfig } from './src/config/security-config.js';
import { publicNotificationDto } from './src/security/public-dto.js';
import { isNotificationChannelType, validateNotificationChannelConfig } from './src/notification-channel-config.js';
import { requireBrandingWrite } from './src/security/branding-policy.js';
import { API_BODY_LIMIT, createLoginIpRateLimit, expensiveOperationRateLimitConfig, loginRateLimitConfig, registerHttpSecurity, sensitiveOperationRateLimitConfig } from './src/security/http-security.js';
import { chatDatabaseService } from './src/chat-database-service.js';
import { handleChatSend } from './src/chat-handler.js';
import { registerChatRoutes } from './src/chat-routes.js';
import { reportService } from './src/report-service.js';
import { getReportAccessScope } from './src/report-access.js';
import { reportDatabaseService } from './src/report-database-service.js';
import { reportConfigService, ReportConfigCreateOutcomeUnknownError, ReportConfigTargetConflictError, type UpdateReportConfigData } from './src/report-config-database-service.js';
import { InvalidReportCronError } from './src/report-cron.js';
import { reportExporter } from './src/report-exporter.js';
import { notificationDatabaseService } from './src/notification-database-service.js';
import { notificationService } from './src/notification-service.js';
import { getAgentGreeting } from './src/agent-service.js';
import { scoringConfigService } from './src/scoring-config-service.js';
import { brandingConfigService } from './src/branding-config-service.js';
import { userPreferenceService } from './src/user-preference-service.js';
import { assertReportTarget } from './src/report-target.js';
import { resourceService, canReadResource } from './src/resources/resource-service.js';
import { capabilityService } from './src/resources/capability-service.js';
import { instanceHostService } from './src/resources/instance-host-service.js';
import { registerInstanceHostRoutes } from './src/instance-host-routes.js';
import { instanceDiagnosticContextService } from './src/instance-diagnostic-context-service.js';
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
import { startupConfig } from './src/lifecycle/startup-config.js';
import { registerDeliveryRoutes } from './src/workflows/delivery-routes.js';
import { JobRegistry } from './src/workflows/job-registry.js';
import { MysqlWorkflowStore } from './src/workflows/worker-runtime.js';
import { BoundedWorkflowRuntime, workflowConcurrency } from './src/workflows/bounded-worker.js';
import { createReportScheduleJob, MysqlReportOccurrenceStore } from './src/report-scheduler.js';
import { assertCreatableDatabaseType, listAdapterCapabilities } from './src/adapters/capability-matrix.js';
import { databaseLogService } from './src/database-log-service.js';
import { cronJobService } from './src/cron/cron-job-service';
import { CronManager } from './src/cron/cron-manager';
import { CronExecutor } from './src/cron/cron-executor';
import { registerCronRoutes } from './src/cron/cron-routes.js';
import { createBootstrapLLMProvider, createLLMProvider, createActorBoundToolRegistry, getAgentEngine, createCronToolRegistry, resumeAgentEngine, disposeAgentEngine } from './src/adapter/get-agent-engine.js';
import { reloadOutcome } from './src/llm-config-reload.js';
import { DirectAdapter } from './src/adapter/direct-adapter.js';
import { agentManagementService } from './src/agent-management-service.js';
import { startSessionCleanup, stopSessionCleanup } from './src/session-cleanup.js';
import { startWorkflowJobCleanup, stopWorkflowJobCleanup } from './src/workflows/workflow-job-cleanup.js';
import { loadPredefinedSkills, skillRegistry } from './src/skills/loader.js';
import { SERVER_HAS_HISTORICAL_REPORTS, SERVER_HISTORICAL_REPORT_DELETE_ERROR, serverDatabaseService } from './src/server-database-service.js';
import { serverReportService } from './src/server-report-service.js';
import { serverDiagnosticService } from './src/server-diagnostic-service.js';
import sshSessionPool from './src/ssh-session-pool.js';
import { registerAgentToolApprovalRoutes } from './src/security/agent-tool-approval-routes.js';
import { registerAgentSecurityRoutes } from './src/security/agent-security-routes.js';
import { getAgentToolApprovalService } from './src/security/agent-tool-approval-service.js';
import { agentSecurityPolicyService } from './src/security/agent-security-policy-service.js';
import { registerNetworkDeviceRoutes } from './src/network-devices/network-device-routes.js';
import { configBackupScheduler } from './src/network-devices/config-backup-scheduler.js';
import { registerResourceRoutes } from './src/resources/resource-routes.js';
import { registerPlatformStatusRoutes } from './src/platform/platform-status-service.js';
import { installPlatformObservation } from './src/platform/platform-observation-service.js';
import { registerSourceRoutes } from './src/platform/source-routes.js';

installConsoleRedaction();
process.on('uncaughtException', createFatalProcessHandler('FATAL_UNCAUGHT_EXCEPTION'));
process.on('unhandledRejection', createFatalProcessHandler('FATAL_UNHANDLED_REJECTION'));

const fastify = Fastify({ logger: false, bodyLimit: API_BODY_LIMIT, trustProxy: resolveApiProxyTrust() });
const securityConfig = loadSecurityConfig();
const JWT_SECRET = securityConfig.jwtSecret || 'development-only-jwt-secret-not-for-production';
const rbacService = new RbacService();
const operationService = new PersistentOperationService(() => dbConnection.getPool() as any);
const workflowWorkerId = randomUUID();
let notificationWorkflowStore: MysqlWorkflowStore | undefined;

function approvalOperationLifecycle(actorId: number) {
  return {
    onClaimed: async (a: { operation_id: string | null; id: number }) => {
      if (a.operation_id) await operationService.transition(a.operation_id, 'claimed', 'APPROVAL_CLAIMED', actorId, { approvalRequestId: a.id });
    },
    onExecutionStarted: async (a: { operation_id: string | null }) => {
      if (a.operation_id) await operationService.transition(a.operation_id, 'running', 'APPROVAL_EXECUTION_STARTED', actorId);
    },
    onCompleted: async (a: { operation_id: string | null; id: number }, result: { success: boolean; error?: string; auditStatus?: 'failed'; auditError?: string }, executed: boolean) => {
      if (!a.operation_id) return;
      const reasonCode = result.success
        ? (result.auditStatus === 'failed' ? 'APPROVAL_EXECUTION_SUCCEEDED_AUDIT_FAILED' : executed ? 'APPROVAL_EXECUTION_SUCCEEDED' : 'APPROVAL_GRANTED')
        : 'APPROVAL_EXECUTION_FAILED';
      const meta = result.success
        ? { approvalRequestId: a.id, ...(result.auditStatus ? { auditStatus: result.auditStatus, auditError: result.auditError } : {}) }
        : { approvalRequestId: a.id, error: result.error ?? 'execution_failed' };
      await operationService.transition(a.operation_id, result.success ? 'succeeded' : 'failed', reasonCode, actorId, meta);
    },
    onRejected: async (requestId: number) => {
      const a = await approvalService.getRequestById(requestId);
      if (a?.operation_id) await operationService.transition(a.operation_id, 'cancelled', 'APPROVAL_REJECTED', actorId, { approvalRequestId: requestId });
    },
  };
}

const verifyToken = createVerifyToken(JWT_SECRET, actorContextService);

async function start() {
  console.info('[StartupConfig]', JSON.stringify(startupConfig()));
  console.log('🔄 正在初始化数据库连接...');
  if (!(await dbConnection.initialize())) { console.error('❌ 数据库连接失败'); throw new Error('数据库连接失败'); }
  console.log('✅ 数据库连接成功');

  const pool = dbConnection.getPool();
  if (!pool) throw new Error('数据库连接池不可用');
  await new MigrationRunner(pool as any).run();
  console.log('✅ Schema migration ledger is current');
  await migrateNotificationCredentials(pool);
  instanceAccessLifecycle.configure(id => instanceRemovalStore.available(id));
  auditLogManager.setPersistentStore(new DatabaseAuditLogStore(pool));
  console.log('✅ SQL 执行历史持久化存储已就绪');

  let cronManager: CronManager | undefined;
  let engine: Awaited<ReturnType<typeof getAgentEngine>> | undefined;
  let stopWorkflow: (() => Promise<boolean>) | undefined;
  let systemComposition: SystemComposition | undefined;
  let workflowTimer: ReturnType<typeof setInterval> | undefined;
  let dispatchAvailable = false;
  const controlPool: LeasePool = { query: <T = unknown>(sql: string, values?: unknown[]): Promise<[T, unknown?]> => boundedPoolQuery<T>(pool, sql, values) };
  const ledgerSql = 'SELECT migration_id, checksum, status FROM app_schema_migrations ORDER BY migration_id';
  const [ledger] = await controlPool.query(ledgerSql);
  const schemaFingerprint = JSON.stringify(ledger);
  const probeInfrastructure = async () => {
    const [current] = await controlPool.query(ledgerSql);
    if (JSON.stringify(current) !== schemaFingerprint) throw new Error('WORKER_SCHEMA_INCOMPATIBLE');
    await controlPool.query('SELECT id, state, lease_owner, lease_expires_at FROM workflow_jobs LIMIT 0');
    return true;
  };
  const resolveHertzBeatEventOptions = async (signal?: AbortSignal): Promise<HertzBeatEventOptions | undefined> => {
    const rt = await hertzBeatRuntime.resolve();
    if (!rt) return undefined;
    return {
      sourceId: rt.sourceId, sourceKey: `${rt.sourceId}|${rt.apiOrigin ?? ''}`, sourceUiOrigin: rt.uiOrigin,
      reader: rt.createReader(signal), bindings: await rt.bindings(), dynamicBindings: true, pool: () => dbConnection.getPool(), signal,
      resolveMonitorApp: rt.client ? async (monitorId: number) => {
        const res = rt.readCache ? await getCachedMonitorDetail(rt.client!, monitorId, { cache: rt.readCache, signal }) : await rt.client!.getMonitor(monitorId, signal);
        return res.kind === 'found' && typeof res.data.monitor?.app === 'string' ? res.data.monitor.app : null;
      } : undefined,
      resolveTier2Target: rt.client ? createTier2AlertTargetResolver({ client: rt.client, readCache: rt.readCache, signal }) : undefined,
      probeWarehouse: rt.client ? (probeSignal?: AbortSignal) => rt.client!.warehouseStatus(probeSignal) : undefined,
    };
  };
  let hertzBeatTimer: ReturnType<typeof setInterval> | undefined;
  let hertzBeatUnsubscribe: (() => void) | undefined;
  const hertzBeatSyncTrigger = createHertzBeatSyncTriggerScheduler();
  let stopWorkersPromise: Promise<void> | undefined;
  const waitForDrain = async (stop: () => Promise<boolean>) => { while (!(await stop())) { /* wait */ } };
  const stopWorkers = () => stopWorkersPromise ??= (async () => {
    dispatchAvailable = false; notificationWorkflowStore = undefined;
    if (workflowTimer) clearInterval(workflowTimer);
    hertzBeatUnsubscribe?.(); hertzBeatUnsubscribe = undefined;
    if (hertzBeatTimer) clearInterval(hertzBeatTimer);
    hertzBeatTimer = undefined;
    await drainWorkers([
      { name: 'hertzbeat-events', stop: () => hertzBeatSyncTrigger.stop() },
      { name: 'session-cleanup', stop: () => stopSessionCleanup() },
      { name: 'workflow-job-cleanup', stop: () => stopWorkflowJobCleanup() },
      { name: 'config-backup', stop: () => configBackupScheduler.stop() },
      { name: 'cron', stop: () => cronManager?.stop() },
      { name: 'agent-engine', stop: () => disposeAgentEngine() },
      { name: 'workflow', stop: () => stopWorkflow && waitForDrain(stopWorkflow) },
    ], ev => console.info('[WorkerDrain]', JSON.stringify(ev)));
  })();
  const recovery = new WorkerRecovery({
    lease: () => new WorkerLease(controlPool), probe: probeInfrastructure, close: stopWorkers,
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
      await recovery.stop(); await systemComposition?.close(); await fastify.close();
      sshSessionPool.closeAll();
      await Promise.all([databaseService.closeAllConnections(), dbConnection.close()]);
    } finally { clearTimeout(deadline); }
  })();
  process.once('SIGTERM', () => { void shutdown().catch(() => process.exit(1)); });
  process.once('SIGINT', () => { void shutdown().catch(() => process.exit(1)); });
  fastify.addHook('onClose', async () => { await recovery.stop(); });
  fastify.addHook('onRequest', async (request, reply) => {
    const p = request.url.split('?')[0];
    if (p === '/api/health' || p === '/api/health/ready') return;
    if (!recovery.ready && recovery.state !== 'standby') return reply.code(503).send(platformUnavailableResponse);
    if (recovery.ready) {
      try { await recovery.assertOwned({ allowCachedRead: request.method === 'GET' || request.method === 'HEAD' }); }
      catch { return reply.code(503).send(platformUnavailableResponse); }
    }
  });
  fastify.addHook('onSend', async (_request, reply, payload) => {
    if (reply.statusCode === 503 && typeof payload === 'string' && payload.includes('PLATFORM_UNAVAILABLE')) recovery.degrade();
    return payload;
  });

  let apiInitialized = false;
  const initializeApi = async () => {
    await agentSecurityPolicyService.initialize();
    systemComposition = await createSystemComposition(() => dbConnection.getPool());
    systemComposition.install();
    try {
      const skills = await loadPredefinedSkills();
      for (const entry of skills) skillRegistry.register(entry);
      if (skills.length > 0) console.log(`✅ 已加载 ${skills.length} 个 AI 技能`);
    } catch (err) { console.warn('⚠️ 加载技能失败:', (err as Error).message); }
    await llmService.initialize();
    databaseService.enableOnDemandConnections(createRegisteredInstanceLoader());
    apiInitialized = true;
  };

  const initializeLeaderConnections = async (startup: WorkerStartup) => {
    try {
      const deleted = await startup.step(() => rbacService.cleanupExpiredRefreshTokens());
      if (deleted > 0) console.log(`🧹 清理了 ${deleted} 个过期的 refresh token`);
    } catch (e: any) { startup.signal.throwIfAborted(); console.warn('⚠️ 清理过期 refresh token 失败:', e.message); }
  };

  await registerHttpSecurity(fastify);
  await registerSystemAuditRoutes(fastify, verifyToken);
  registerHealthRoutes(fastify, verifyToken, undefined, () => readiness.ready());
  const requireWorker = async (_request: unknown, reply: import('fastify').FastifyReply) => {
    if (!recovery.ready || !dispatchAvailable) return reply.code(503).send({ error: 'WORKFLOW_RUNTIME_UNAVAILABLE' });
    try { await recovery.assertOwned(); } catch { return reply.code(503).send({ error: 'WORKFLOW_RUNTIME_UNAVAILABLE' }); }
  };

  fastify.post('/api/monitor/collect-capacity', {
    config: { rateLimit: expensiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('collector:manage'), requireUnrestrictedInstanceAccess(), requireWorker],
  }, async (_request, reply) => {
    return reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER });
  });

  fastify.decorate('verifyToken', verifyToken);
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
  await registerAgentToolApprovalRoutes(fastify, verifyToken);
  await registerAgentSecurityRoutes(fastify, verifyToken);
  await registerNetworkDeviceRoutes(fastify, verifyToken);
  const readHertzBeatOverview = registerHertzBeatMetricRoutes(fastify, verifyToken, {
    connection: undefined, resolveRuntime: () => hertzBeatRuntime.resolve(),
    onConfigChange: l => hertzBeatRuntime.onChange(l), poolProvider: () => dbConnection.getPool(),
  });
  registerHertzBeatConfigRoutes(fastify, verifyToken);
  registerRuntimeSettingsRoutes(fastify, verifyToken);
  registerHertzBeatInventoryRoutes(fastify, verifyToken);
  registerHertzBeatTier2Routes(fastify, verifyToken);
  await registerResourceRoutes(fastify, verifyToken, undefined, readHertzBeatOverview);
  const hertzBeatReceiptConfig = readHertzBeatReceiptConfig();
  registerHertzBeatEventRoutes(fastify, verifyToken, () => resolveHertzBeatEventOptions(), undefined, hertzBeatReceiptConfig, process.env.SLIDE_HERTZBEAT_RECEIPTS_READ === 'true');
  if (hertzBeatReceiptConfig) {
    registerHertzBeatReceiptIngest(fastify, async () => (await hertzBeatRuntime.resolve())?.sourceId, () => dbConnection.getPool(), hertzBeatReceiptConfig);
  }
  await registerHertzBeatSyncTriggerRoute(fastify, {
    scheduler: hertzBeatSyncTrigger, pool: () => dbConnection.getPool(),
    inspectConfigState: () => hertzBeatRuntime.inspectConfigState(), env: process.env,
  });
  const observePlatformQueue = () => new MysqlWorkflowStore(() => dbConnection.getPool() as any).observeQueue();
  await installPlatformObservation(fastify, verifyToken, undefined, observePlatformQueue, () => systemComposition!.observation());
  registerPlatformStatusRoutes(fastify, verifyToken, observePlatformQueue, async () => {
    const rt = await hertzBeatRuntime.resolve();
    return rt ? { sourceId: rt.sourceId, reader: rt.reader, pool: () => dbConnection.getPool() } : undefined;
  }, () => ({
    agent: recovery.ready && engine ? 'running' : recovery.state === 'standby' ? 'standby' : 'unknown',
    websocket: engine instanceof DirectAdapter ? (engine.isWebSocketListening() ? 'listening' : 'not_listening') : recovery.state === 'standby' ? 'not_listening' : 'unknown',
  }));
  await registerSourceRoutes(fastify, verifyToken);
  await registerInstanceHostRoutes(fastify, { verifyToken, service: instanceHostService, serverLookup: serverDatabaseService, evidenceService: instanceDiagnosticContextService });

  fastify.get('/api/version', async (_request, reply) => {
    try {
      const [rows] = await dbConnection.getPool()!.query('SELECT config_key, config_value FROM system_config WHERE config_key = ?', ['slide_version']) as any;
      const cfg: Record<string, string> = {};
      for (const r of rows) cfg[r.config_key] = r.config_value;
      return reply.send({ version: cfg.slide_version || 'v0.10' });
    } catch { return reply.send({ version: 'v0.10' }); }
  });

  const DOC_TITLES: Record<string, string> = {
    'README.html': '项目概述', 'ARCHITECTURE.html': '系统架构', 'PROJECT_STRUCTURE.html': '项目结构', 'SECURITY.html': '安全机制',
    'USER-GUIDE.html': '用户手册', 'OPERATIONS.html': '运维部署', 'DEVELOPMENT-HISTORY.html': '开发历程', 'DB-OPS-AI.html': '数据库运维与 AI 交互',
  };
  const DOC_ORDER = Object.keys(DOC_TITLES);

  fastify.get('/api/docs/list', { preHandler: [verifyToken] }, async (_request, reply) => {
    try {
      const files = await fs.readdir(path.resolve(process.cwd(), '..', '..', 'docs', 'slide'));
      const htmlFiles = files.filter(f => f.endsWith('.html'))
        .map(f => ({ file: f, title: DOC_TITLES[f] || f.replace('.html', '').replace(/-/g, ' ').replace(/_/g, ' ') }))
        .sort((a, b) => DOC_ORDER.indexOf(a.file) - DOC_ORDER.indexOf(b.file));
      return reply.send({ docs: htmlFiles });
    } catch { return reply.code(500).send({ error: 'Failed to list docs' }); }
  });

  fastify.get('/api/docs/files/:file', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const { file } = request.params as { file: string };
      if (file.includes('..') || file.includes('/') || file.includes('\\')) return reply.code(400).send({ error: 'Invalid file name' });
      if (!file.endsWith('.html')) return reply.code(400).send({ error: 'Only .html files allowed' });
      try { return reply.send({ content: await fs.readFile(path.resolve(process.cwd(), '..', '..', 'docs', 'slide', file), 'utf-8') }); }
      catch { return reply.code(404).send({ error: 'Document not found' }); }
    } catch { return reply.code(500).send({ error: 'Failed to read doc' }); }
  });

  fastify.post('/api/auth/login', { onRequest: createLoginIpRateLimit(fastify), config: { rateLimit: loginRateLimitConfig } }, async (request, reply) => {
    const check = strictBody(request.body as Record<string, unknown>, ['username', 'password'], 'POST /api/auth/login');
    if (check.error) return reply.code(400).send(check.error);
    const { username, password } = check.body as { username: string; password: string };
    if (!username || !password) return reply.code(400).send({ error: '用户名和密码不能为空' });
    try {
      const user = await authDatabaseService.getUserByUsername(username);
      if (!user) {
        await auditLogManager.logLogin({ username, success: false, errorMessage: 'INVALID_CREDENTIALS', clientIp: request.ip, userAgent: request.headers['user-agent'] }).catch(err => console.error('记录登录审计失败:', err));
        return reply.code(401).send({ error: '用户名或密码错误' });
      }
      if (!(await authDatabaseService.verifyPassword(username, password))) {
        await auditLogManager.logLogin({ userId: String(user.id), username, success: false, errorMessage: 'INVALID_CREDENTIALS', clientIp: request.ip, userAgent: request.headers['user-agent'] }).catch(err => console.error('记录登录审计失败:', err));
        return reply.code(401).send({ error: '用户名或密码错误' });
      }
      const actor = await actorContextService.loadActiveActor(user.id, undefined, String(request.id));
      const sessionConfig = await authSessionConfigService.get();
      const expiresIn = authSessionConfigService.accessTokenSeconds(sessionConfig);
      const token = signAccessToken(actor, JWT_SECRET, expiresIn);
      const refreshToken = await actorContextService.issueRefreshToken(actor, authSessionConfigService.expiresAt(sessionConfig));
      await auditLogManager.logLogin({ userId: String(actor.userId), username: actor.username, success: true, clientIp: request.ip, userAgent: request.headers['user-agent'] }).catch(err => console.error('记录登录审计失败:', err));
      return reply.send({ token, refreshToken, expiresIn, user: { id: actor.userId, username: actor.username } });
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
      const rotated = await actorContextService.rotateRefreshToken(refreshToken, String(request.id), authSessionConfigService.expiresAt(sessionConfig));
      const expiresIn = authSessionConfigService.accessTokenSeconds(sessionConfig);
      return reply.send({ token: signAccessToken(rotated.actor, JWT_SECRET, expiresIn), refreshToken: rotated.refreshToken, expiresIn });
    } catch (error) {
      return !(error instanceof ActorAuthenticationError) ? reply.code(503).send(platformUnavailableResponse) : reply.code(401).send({ error: '无效的 refresh token' });
    }
  });

  // ========== 权限查询 API ==========
  fastify.get('/api/auth/permissions', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const user = (request as any).user;
      return !user ? reply.code(401).send({ error: '请先登录' }) : reply.send([...user.permissions]);
    } catch (error: any) { console.error('获取权限失败:', error); return reply.code(500).send({ error: '获取权限失败：' + error.message }); }
  });

  fastify.get('/api/users', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (_request, reply) => {
    try { return reply.send(await authDatabaseService.getAllUsers()); }
    catch (error: any) { return reply.code(500).send({ error: '获取用户列表失败：' + error.message }); }
  });

  fastify.post('/api/users', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    try {
      const check = strictBody(request.body as Record<string, unknown>, ['username', 'password', 'email'], 'POST /api/users', { role: '角色分配请使用 POST /api/v1/rbac/users/' + '{userId}/roles' });
      if (check.error) return reply.code(400).send(check.error);
      const { username, password, email } = check.body as { username: string; password: string; email?: string };
      if (!username || !password) return reply.code(400).send({ error: '用户名和密码不能为空' });
      if (password.length < 8) return reply.code(400).send({ error: '密码长度至少 8 位' });
      const result = await authDatabaseService.createUser(username, password, email);
      return reply.code(result.success ? 201 : 400).send(result);
    } catch (error: any) { return reply.code(500).send({ error: '创建用户失败：' + error.message }); }
  });

  fastify.put('/api/users/:id', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const check = strictBody(request.body as Record<string, unknown>, ['status', 'email'], 'PUT /api/users/:id', { role: '角色更新请使用 POST/DELETE /api/v1/rbac/users/' + '{userId}/roles' });
      if (check.error) return reply.code(400).send(check.error);
      const { status, email } = check.body as { status?: string; email?: string };
      if (status !== undefined && !['active', 'inactive', 'locked'].includes(status)) return reply.code(400).send({ error: '无效的状态' });
      if (email !== undefined && typeof email !== 'string') return reply.code(400).send({ error: '邮箱必须是字符串' });
      if (status === undefined && email === undefined) return reply.code(400).send({ error: '没有要更新的字段' });
      const result = await authDatabaseService.updateUserById(Number(id), { status, email });
      return result.success ? reply.send(result) : reply.code(400).send(result);
    } catch (error: any) { return reply.code(500).send({ error: '更新用户失败：' + error.message }); }
  });

  // 删除用户
  fastify.delete('/api/users/:id', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      if (Number(id) === (request as any).user?.userId) return reply.code(400).send({ error: '不能删除自己' });
      const result = await authDatabaseService.deleteUserById(Number(id));
      return result.success ? reply.send(result) : reply.code(result.code === 'USER_HAS_RETAINED_RECORDS' ? 409 : 400).send(result);
    } catch { return reply.code(500).send({ error: '删除用户失败，请稍后重试' }); }
  });

  // 重置密码
  fastify.post('/api/users/:id/password', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const { password } = request.body as { password: string };
      if (!password || password.length < 8) return reply.code(400).send({ error: '密码长度至少 8 位' });
      const result = await authDatabaseService.changePassword(Number(id), password);
      return result.success ? reply.send(result) : reply.code(400).send(result);
    } catch (error: any) { return reply.code(500).send({ error: '重置密码失败：' + error.message }); }
  });

  fastify.get('/api/user/preferences', { preHandler: [verifyToken] }, async (request, reply) => {
    try { return reply.send({ preferences: await userPreferenceService.getPreferences((request as any).user.userId) }); }
    catch (error: any) { return reply.code(500).send({ error: '获取偏好失败：' + error.message }); }
  });

  fastify.put('/api/user/preferences', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const body = request.body as { preferences?: unknown } | null | undefined;
      const prefs = body && typeof body === 'object' ? body.preferences : undefined;
      if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) return reply.code(400).send({ error: 'preferences 必须是对象' });
      const result = await userPreferenceService.savePreferences((request as any).user.userId, prefs as Record<string, unknown>);
      return result.success ? reply.send(result) : reply.code(400).send(result);
    } catch (error: any) { return reply.code(500).send({ error: '保存偏好失败：' + error.message }); }
  });

  await registerInstanceListRoutes(fastify, verifyToken);
  await registerInstanceQueryRoutes(fastify, verifyToken);
  await registerQueryAnalysisRoutes(fastify, verifyToken);
  await registerLLMSceneRoutes(fastify, verifyToken, requirePermission('llm:manage'));
  await registerModelDiscoveryRoutes(fastify, verifyToken, requirePermission('llm:manage'), llmDatabaseService);

  let providerReload = Promise.resolve();
  function reloadChatProvider(): Promise<void> {
    const reload = providerReload.then(async () => {
      const eng = await getAgentEngine();
      const provider = eng instanceof DirectAdapter ? await createLLMProvider() : undefined;
      await llmService.reloadConfig();
      if (eng instanceof DirectAdapter && provider) eng.setProvider(provider);
    });
    providerReload = reload.catch(() => undefined);
    return reload;
  }

  fastify.post('/api/llm/configs/reload', { preHandler: [verifyToken, requirePermission('llm:manage')] }, async (request, reply) => {
    return reply.send(await reloadOutcome(request.log, reloadChatProvider));
  });

  fastify.get('/api/llm/configs', { preHandler: [verifyToken, requirePermission('llm:view')] }, async (_request, reply) => {
    try { return reply.send((await llmDatabaseService.getAllProviders()).map(publicLLMProvider)); }
    catch (error: any) { return reply.code(500).send({ error: '获取 LLM 配置失败：' + error.message }); }
  });

  fastify.get('/api/llm/configs/:id', { preHandler: [verifyToken, requirePermission('llm:view')] }, async (request, reply) => {
    try {
      const config = await llmDatabaseService.getProviderById(Number((request.params as any).id));
      return config ? reply.send(publicLLMProvider(config)) : reply.code(404).send({ error: '提供商不存在' });
    } catch (error: any) { return reply.code(500).send({ error: '获取 LLM 配置失败：' + error.message }); }
  });

  const mutateLlmConfig = async (request: any, reply: any, errorPrefix: string, action: () => Promise<{ success: boolean; [k: string]: unknown } | null>) => {
    try {
      const result = await action();
      if (!result) return reply.code(404).send({ error: '提供商不存在' });
      return reply.send(result.success ? { ...result, ...(await reloadOutcome(request.log, reloadChatProvider)) } : result);
    } catch (error: any) { return reply.code(500).send({ error: `${errorPrefix}：${error.message}` }); }
  };

  fastify.post('/api/llm/configs', { preHandler: [verifyToken, requirePermission('llm:manage')] }, async (request, reply) => {
    const data = request.body as any;
    const bodyError = warnUnknown(data, ['name', 'displayName', 'deploymentType', 'apiKey', 'apiFormat', 'model', 'baseURL', 'modelsSupported', 'contextWindow', 'supportsFunctionCall', 'supportsVision', 'inputCostPer1k', 'outputCostPer1k', 'enabled', 'temperature', 'maxTokens', 'timeoutMs', 'rateLimitPerMinute', 'dailyQuota'], 'POST /api/llm/configs');
    if (bodyError) return reply.code(400).send(bodyError);
    return mutateLlmConfig(request, reply, '创建 LLM 配置失败', () => llmDatabaseService.configureProvider(data));
  });

  fastify.put('/api/llm/configs/:id', { preHandler: [verifyToken, requirePermission('llm:manage')] }, async (request, reply) => {
    const id = Number((request.params as any).id);
    return mutateLlmConfig(request, reply, '更新 LLM 配置失败', async () => {
      const existing = await llmDatabaseService.getProviderById(id);
      return existing ? llmDatabaseService.configureProvider({ ...existing, ...(request.body as any), id }) : null;
    });
  });

  fastify.delete('/api/llm/configs/:id', { preHandler: [verifyToken, requirePermission('llm:manage')] }, async (request, reply) => {
    return mutateLlmConfig(request, reply, '删除 LLM 配置失败', async () => {
      const p = await llmDatabaseService.getProviderById(Number((request.params as any).id));
      return p ? llmDatabaseService.deleteProvider(p.name) : null;
    });
  });

  fastify.post('/api/llm/configs/:id/toggle', { preHandler: [verifyToken, requirePermission('llm:manage')] }, async (request, reply) => {
    return mutateLlmConfig(request, reply, '切换状态失败', async () => {
      const p = await llmDatabaseService.getProviderById(Number((request.params as any).id));
      return p ? llmDatabaseService.toggleProvider(p.name, !p.enabled) : null;
    });
  });

  fastify.post('/api/llm/configs/:id/default', { preHandler: [verifyToken, requirePermission('llm:manage')] }, async (request, reply) => {
    return mutateLlmConfig(request, reply, '设置默认失败', async () => {
      const p = await llmDatabaseService.getProviderById(Number((request.params as any).id));
      return p ? llmDatabaseService.setDefaultProvider(p.name) : null;
    });
  });

  await registerConnectionTestRoutes(fastify, verifyToken, requirePermission('llm:manage'), llmDatabaseService, llmService);

  fastify.get('/api/models', { preHandler: [verifyToken] }, async (_request, reply) => {
    try {
      const providers = await llmDatabaseService.getEnabledProviders();
      return reply.send(publicChatModels(providers));
    } catch (err: any) { return reply.code(500).send({ error: '获取模型列表失败：' + err.message }); }
  });

  fastify.get('/api/llm/models', { preHandler: [verifyToken] }, async (request, reply) => {
    const { baseUrl } = request.query as { baseUrl?: string };
    const providerId = baseUrl ? resolveProviderFromBaseUrl(baseUrl) : null;
    const provider = providerId ? getProvider(providerId) : null;
    return reply.send({ models: provider ? provider.models.map(m => ({ id: m.id, name: m.name })) : [] });
  });

  fastify.get('/api/metrics/:instanceId', { preHandler: [verifyToken, requirePermission('metric:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    try {
      const metrics = await resourceMetricRead((request as any).user, { type: 'instance', id: Number((request.params as any).instanceId) });
      const live = await actorContextService.revalidateActor((request as any).user, request.id);
      if (!hasPermission(new Set(live.permissions), 'metric:view')) return reply.code(403).send({ error: 'POLICY_FORBIDDEN' });
      return reply.send(metrics);
    } catch (error: any) {
      if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      if (error instanceof PolicyError) return reply.code(error.status).send({ error: error.code });
      return reply.code(500).send({ error: '获取监控指标失败：' + error.message });
    }
  });

  await registerChatRoutes(fastify, {
    verifyToken, service: chatDatabaseService, handleChatSend, getGreeting: getAgentGreeting,
    compactSession: async (actor, sessionKey, instructions) => {
      const eng = await getAgentEngine();
      if (!(eng instanceof DirectAdapter)) throw Object.assign(new Error('Compaction unavailable'), { code: 'PLATFORM_UNAVAILABLE' });
      return eng.compactSession(actor, sessionKey, instructions);
    },
    getModelDefaults: async () => {
      const { provider, model } = await resolveSceneModel(llmDatabaseService, 'chat', { requiresFunctionCall: true });
      const reasoning = resolveModelReasoning(provider, model);
      const { configuredModelCapabilities } = await import('./src/adapter/llm-provider-factory.js');
      const caps = configuredModelCapabilities(provider, model);
      return {
        model,
        modelProvider: provider.name,
        supportsVision: caps.supportsVision === true,
        contextTokens: caps.contextWindowTokens,
        ...(reasoning && reasoning.protocol !== 'none' ? {
          reasoningProtocol: reasoning.protocol,
          ...(reasoning.levels?.length ? { thinkingLevels: reasoning.levels } : {}),
          ...(reasoning.defaultLevel ? { thinkingDefault: reasoning.defaultLevel } : {}),
        } : {}),
      };
    },
  });

  const RESOURCE_TYPES = new Set(['instance', 'server', 'network_device']);
  fastify.get('/api/resources/:type/:id', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const { type, id } = request.params as { type: 'instance' | 'server' | 'network_device'; id: string };
      if (!RESOURCE_TYPES.has(type) || !Number.isInteger(Number(id)) || Number(id) < 1) return reply.code(400).send({ error: 'Invalid resource reference' });
      return reply.send({ detail: await resourceService.detail((request as any).user, { type, id: Number(id) }) });
    } catch (error: any) {
      return reply.code(error?.message === 'RESOURCE_FORBIDDEN' || error?.message === 'RESOURCE_NOT_FOUND' ? 404 : 500).send({ error: error?.message || 'Resource lookup failed' });
    }
  });

  fastify.get('/api/resources/:type/:id/relations', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const { type, id } = request.params as { type: 'instance' | 'server' | 'network_device'; id: string };
      if (!RESOURCE_TYPES.has(type) || !Number.isInteger(Number(id)) || Number(id) < 1) return reply.code(400).send({ error: 'Invalid resource reference' });
      return reply.send({ relations: await resourceService.currentRelations((request as any).user, { type, id: Number(id) }) });
    } catch (error: any) {
      return reply.code(error?.message === 'RESOURCE_FORBIDDEN' ? 404 : 500).send({ error: error?.message || 'Resource lookup failed' });
    }
  });

  fastify.post('/api/resources/:type/:id/relations', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const { type, id } = request.params as { type: 'instance' | 'server' | 'network_device'; id: string };
      const body = request.body as Record<string, unknown>, target = body?.target as { type?: 'instance' | 'server' | 'network_device'; id?: number } | undefined;
      if (!RESOURCE_TYPES.has(type) || !target || !RESOURCE_TYPES.has(target.type ?? '') || !Number.isInteger(Number(id)) || !Number.isInteger(target.id)) return reply.code(400).send({ error: 'Invalid relation reference' });
      await resourceService.createRelation((request as any).user, {
        source: { type, id: Number(id) }, target: { type: target.type!, id: target.id! },
        relationType: body.relationType as any, provenance: typeof body.provenance === 'string' ? body.provenance : '',
        validFrom: body.validFrom ? new Date(String(body.validFrom)) : new Date(), validUntil: body.validUntil ? new Date(String(body.validUntil)) : null,
      });
      return reply.code(201).send({ ok: true });
    } catch (error: any) {
      return reply.code(error?.message === 'RESOURCE_FORBIDDEN' ? 404 : error?.message?.startsWith('RESOURCE_') ? 400 : 500).send({ error: error?.message || 'Resource relation failed' });
    }
  });

  fastify.get('/api/resources/:type/:id/capabilities/:key', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const { type, id, key } = request.params as { type: 'instance' | 'server' | 'network_device'; id: string; key: string };
      const parsedId = /^[1-9]\d*$/.test(id) ? Number(id) : NaN;
      if (!['instance', 'server', 'network_device'].includes(type) || !Number.isSafeInteger(parsedId) || !key) return reply.code(400).send({ error: 'Invalid capability reference' });
      return reply.send({ capability: await capabilityService.get((request as any).user, { type, id: parsedId }, key) });
    } catch (error: any) {
      return reply.code(error?.message === 'RESOURCE_FORBIDDEN' || error?.message === 'RESOURCE_NOT_FOUND' ? 404 : 500).send({ error: error?.message || 'Capability lookup failed' });
    }
  });

  fastify.put('/api/resources/:type/:id/capabilities/:key', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const { type, id, key } = request.params as { type: 'instance' | 'server' | 'network_device'; id: string; key: string };
      const body = request.body as Record<string, unknown>, parsedId = /^[1-9]\d*$/.test(id) ? Number(id) : NaN;
      if (!['instance', 'server', 'network_device'].includes(type) || !Number.isSafeInteger(parsedId) || !key || typeof body.state !== 'string') return reply.code(400).send({ error: 'Invalid capability payload' });
      await capabilityService.put((request as any).user, {
        resource: { type, id: parsedId }, key, state: body.state as any,
        evidence: body.evidence as Record<string, unknown> | undefined, reason: typeof body.reason === 'string' ? body.reason : undefined,
        checkedAt: body.checkedAt ? new Date(String(body.checkedAt)) : new Date(), validUntil: body.validUntil ? new Date(String(body.validUntil)) : null,
      });
      return reply.send({ ok: true });
    } catch (error: any) {
      return reply.code(error?.message === 'RESOURCE_FORBIDDEN' || error?.message === 'RESOURCE_NOT_FOUND' ? 404 : error?.message?.startsWith('CAPABILITY_') ? 400 : 500).send({ error: error?.message || 'Capability update failed' });
    }
  });

  // ========== Agent List API (DirectAdapter) ==========
  fastify.get('/api/agents', { preHandler: [verifyToken] }, async (_request, reply) => {
    const eng = await getAgentEngine();
    return reply.send({ defaultId: 'slide-db-ops', mainKey: 'main', scope: 'default', agents: [{ id: 'slide-db-ops', name: 'Slide', identity: { name: 'Slide', avatarUrl: '' } }], capabilities: eng.capabilities().features });
  });

  fastify.get('/api/agent/skills', { preHandler: [verifyToken, requirePermission('ai:view')] }, async (_request, reply) => {
    try { return { ok: true, skills: agentManagementService.listSkills() }; }
    catch (error: any) { return reply.code(500).send({ error: '获取技能列表失败：' + error.message }); }
  });

  fastify.post('/api/agent/skills/:name/toggle', { preHandler: [verifyToken, requirePermission('config:manage')] }, async (request, reply) => {
    try {
      const check = strictBody(request.body, ['enabled'], 'POST /api/agent/skills/:name/toggle');
      if (check.error) return reply.code(400).send(check.error);
      if (typeof check.body.enabled !== 'boolean') return reply.code(400).send({ error: 'enabled 必须为布尔值' });
      return agentManagementService.toggleSkill((request.params as { name: string }).name, check.body.enabled) ? { ok: true } : reply.code(404).send({ ok: false, error: 'Skill not found' });
    } catch (error: any) { return reply.code(500).send({ error: '切换技能状态失败：' + error.message }); }
  });

  fastify.get('/api/agent/extensions', { preHandler: [verifyToken, requirePermission('ai:view')] }, async (request, reply) => {
    const kind = (request.query as any)?.kind;
    if (kind !== undefined && kind !== 'tool' && kind !== 'skill') return reply.code(400).send({ reasonCode: 'AGENT_EXTENSION_KIND_INVALID' });
    try { return reply.send({ extensions: await agentManagementService.listExtensions(kind) }); }
    catch (err: any) { return reply.code(503).send({ reasonCode: err?.message === 'AGENT_EXTENSION_STORE_UNAVAILABLE' ? err.message : 'AGENT_EXTENSION_LIST_FAILED' }); }
  });

  fastify.post('/api/agent/extensions', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    try { return reply.code(201).send({ extension: await agentManagementService.createExtension(request.body as any, (request as any).user.userId) }); }
    catch (err: any) { const rc = /^[A-Z0-9_]+$/.test(err?.message || '') ? err.message : 'AGENT_EXTENSION_CREATE_FAILED'; return reply.code(rc === 'AGENT_EXTENSION_STORE_UNAVAILABLE' ? 503 : 400).send({ reasonCode: rc }); }
  });

  fastify.post('/api/agent/extensions/proposals', { preHandler: [verifyToken, requirePermission('ai:view')] }, async (request, reply) => {
    try { return reply.code(201).send({ extension: await agentManagementService.createExtension(request.body as any, (request as any).user.userId), requiresAdminPublish: true }); }
    catch (err: any) { const rc = /^[A-Z0-9_]+$/.test(err?.message || '') ? err.message : 'AGENT_EXTENSION_PROPOSAL_FAILED'; return reply.code(rc === 'AGENT_EXTENSION_STORE_UNAVAILABLE' ? 503 : 400).send({ reasonCode: rc }); }
  });

  fastify.put('/api/agent/extensions/:id', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    const id = Number((request.params as any)?.id);
    if (!Number.isSafeInteger(id) || id <= 0) return reply.code(400).send({ reasonCode: 'AGENT_EXTENSION_ID_INVALID' });
    try {
      const ext = await agentManagementService.updateExtension(id, request.body as any, (request as any).user.userId);
      return ext ? reply.send({ extension: ext }) : reply.code(404).send({ reasonCode: 'AGENT_EXTENSION_NOT_FOUND' });
    } catch (err: any) { const rc = /^[A-Z0-9_]+$/.test(err?.message || '') ? err.message : 'AGENT_EXTENSION_UPDATE_FAILED'; return reply.code(rc === 'AGENT_EXTENSION_STORE_UNAVAILABLE' ? 503 : 400).send({ reasonCode: rc }); }
  });

  fastify.post('/api/agent/extensions/:id/publish', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    const id = Number((request.params as any)?.id);
    if (!Number.isSafeInteger(id) || id <= 0) return reply.code(400).send({ reasonCode: 'AGENT_EXTENSION_ID_INVALID' });
    try {
      const ext = await agentManagementService.setExtensionStatus(id, 'published', (request as any).user.userId);
      return ext ? reply.send({ extension: ext }) : reply.code(409).send({ reasonCode: 'AGENT_EXTENSION_PUBLISH_NOT_ALLOWED' });
    } catch (err: any) { return reply.code(err?.message === 'AGENT_EXTENSION_STORE_UNAVAILABLE' ? 503 : 400).send({ reasonCode: err?.message || 'AGENT_EXTENSION_PUBLISH_FAILED' }); }
  });

  fastify.delete('/api/agent/extensions/:id', { preHandler: [verifyToken, requirePermission('admin:*')] }, async (request, reply) => {
    const id = Number((request.params as any)?.id);
    if (!Number.isSafeInteger(id) || id <= 0) return reply.code(400).send({ reasonCode: 'AGENT_EXTENSION_ID_INVALID' });
    try {
      const ext = await agentManagementService.setExtensionStatus(id, 'archived', (request as any).user.userId);
      return ext ? reply.send({ extension: ext }) : reply.code(404).send({ reasonCode: 'AGENT_EXTENSION_NOT_FOUND' });
    } catch (err: any) { return reply.code(err?.message === 'AGENT_EXTENSION_STORE_UNAVAILABLE' ? 503 : 400).send({ reasonCode: err?.message || 'AGENT_EXTENSION_DELETE_FAILED' }); }
  });

  // GET /api/agent/tools — 列出所有工具
  fastify.get('/api/agent/tools', { preHandler: [verifyToken, requirePermission('ai:view')] }, async (_request, reply) => {
    try { return { ok: true, tools: await agentManagementService.listTools() }; }
    catch (error: any) { return reply.code(500).send({ error: '获取工具列表失败：' + error.message }); }
  });

  fastify.get('/api/agent/status', { preHandler: [verifyToken] }, async (_request, reply) => {
    try {
      const caps = (await getAgentEngine()).capabilities();
      return { ok: true, status: { streaming: caps.streaming, toolCalling: caps.toolCalling, maxContextTokens: caps.maxContextTokens, supportsCustomSystemPrompt: caps.supportsCustomSystemPrompt } };
    } catch (error: any) { reply.code(500).send({ error: '获取 Agent 状态失败：' + error.message }); }
  });

  fastify.get('/api/adapters/capabilities', { preHandler: [verifyToken], schema: { response: { 200: AdapterCapabilitiesResponseSchema } } }, async (_request, reply) => {
    return reply.send({ adapters: listAdapterCapabilities() });
  });

  fastify.post('/api/database/instances', { preHandler: [verifyToken, requirePermission('instance:create')] }, async (request, reply) => {
    try {
      const data = request.body as any;
      const bodyError = warnUnknown(data, ['name', 'environment', 'db_type', 'host', 'port', 'username', 'password', 'database_name', 'max_connections', 'connection_timeout_ms', 'description', 'tags', 'created_by', 'hertzbeat_collection_interval', 'hertzbeat_monitor_host', 'hertzbeat_monitor_port'], 'POST /api/database/instances');
      if (bodyError) return reply.code(400).send(bodyError);
      const result = await inventoryMutations.createDatabaseInstance({ body: data });
      if (result.success) return reply.send({ id: result.instanceId, message: '创建成功', ...(shouldIncludeHertzBeatInHttpReply(result.hertzbeat) ? { hertzbeat: result.hertzbeat } : {}) });
      return reply.code(result.statusCode === 409 ? 400 : (result.statusCode ?? 400)).send({ error: result.error });
    } catch (error: any) { return reply.code(500).send({ error: '创建实例失败：' + error.message }); }
  });

  await registerResourceIdentityRoutes(fastify, verifyToken);
  await registerServerCredentialRoutes(fastify, verifyToken);

  fastify.put('/api/database/instances/:id', { preHandler: [verifyToken, requirePermission('instance:update'), requireInstanceAccess('read-write')] }, async (request, reply) => {
    try {
      const data = request.body as any;
      const bodyError = warnUnknown(data, ['name', 'environment', 'db_type', 'host', 'port', 'username', 'password', 'database_name', 'max_connections', 'connection_timeout_ms', 'description', 'tags', 'hertzbeat_collection_interval', 'hertzbeat_monitor_host', 'hertzbeat_monitor_port'], 'PUT /api/database/instances/:id');
      if (bodyError) return reply.code(400).send(bodyError);
      const result = await inventoryMutations.updateDatabaseInstance({ id: Number((request.params as any).id), body: data });
      if (result.success) return reply.send({ message: '更新成功', ...(shouldIncludeHertzBeatInHttpReply(result.hertzbeat, true) ? { hertzbeat: result.hertzbeat } : {}) });
      return reply.code(result.error === 'MANAGED_MONITOR_IDENTITY_LOCKED' ? 409 : (result.statusCode ?? 400)).send({ error: result.error });
    } catch (error: any) { return reply.code(500).send({ error: '更新实例失败：' + error.message }); }
  });

  fastify.delete('/api/database/instances/:id', { preHandler: [verifyToken, requirePermission('instance:delete'), requireInstanceAccess('admin')], schema: { response: { 200: InstanceRemovalResponseSchema, 400: InstanceRemovalResponseSchema, 404: InstanceRemovalResponseSchema, 409: InstanceRemovalResponseSchema, 503: ErrorResponseSchema } } }, async (request, reply) => {
    try {
      const instId = Number((request.params as any).id);
      const query = (request.query ?? {}) as { deleteRemote?: string; forceLocal?: string };
      const result = await managedInventoryService.deleteInstance(instId, { deleteRemote: query.deleteRemote !== 'false', forceLocal: query.forceLocal === 'true' }, targetId => instanceDatabaseService.deleteInstance(targetId));
      if (result.success) return reply.send({ message: '删除成功', lifecycle_state: result.state ?? 'deleted' });
      const code = result.statusCode === 400 || result.statusCode === 404 || result.statusCode === 409 || result.statusCode === 503 ? result.statusCode : 409;
      if (code === 503) return reply.code(503).send({ error: result.error || 'INSTANCE_REMOVAL_FAILED' });
      return reply.code(code).send({ error: result.error, lifecycle_state: result.state ?? 'deleting', reasons: result.reasons ?? [] });
    } catch { return reply.code(503).send({ error: 'INSTANCE_REMOVAL_FAILED' }); }
  });

  fastify.post('/api/database/instances/:id/reload', { preHandler: [verifyToken, requirePermission('instance:manage'), requireInstanceAccess('read-write')] }, async (request, reply) => {
    try {
      const id = Number((request.params as any).id);
      const inst = await instanceDatabaseService.getInstanceById(id);
      if (!inst) return reply.code(404).send({ error: '实例不存在' });
      if (inst.lifecycle_state && inst.lifecycle_state !== 'available') return reply.code(410).send({ error: 'INSTANCE_REMOVED', lifecycle_state: inst.lifecycle_state });
      const probe = await probeInstanceOnDemand(id);
      return probe.connected ? reply.send({ success: true, message: '按需连接探测成功', version: probe.version }) : reply.code(500).send({ success: false, error: '连接建立失败' });
    } catch (error: any) {
      if (error?.message === 'INSTANCE_PASSWORD_MISSING') return reply.code(400).send({ error: '实例未设置密码' });
      if (error?.message === 'INSTANCE_REMOVED') return reply.code(410).send({ error: 'INSTANCE_REMOVED' });
      return reply.code(500).send({ error: '重载连接失败：' + error.message });
    }
  });

  fastify.post('/api/database/instances/:id/test-connection', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('instance:manage'), requireInstanceAccess('read-only')],
  }, async (request, reply) => {
    const check = strictBody(request.body as Record<string, unknown>, ['password'], 'POST /api/database/instances/:id/test-connection');
    if (check.error) return reply.code(400).send(check.error);
    const { password } = check.body;
    if (typeof password !== 'string' || !password.trim()) return reply.code(400).send({ error: '请输入密码' });
    try {
      const res = await instanceDatabaseService.testRegisteredConnection(Number((request.params as { id: string }).id), password);
      return res ? reply.send(res) : reply.code(404).send({ error: '实例不存在' });
    } catch (err) {
      return err instanceof Error && err.message === 'INSTANCE_REMOVED' ? reply.code(410).send({ error: 'INSTANCE_REMOVED' }) : reply.code(500).send({ error: '测试连接失败' });
    }
  });

  fastify.post('/api/database/instances/test-connection', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('instance:manage')],
  }, async (request, reply) => {
    try {
      const check = strictBody(request.body as Record<string, unknown>, ['host', 'port', 'username', 'password', 'database_name', 'db_type'], 'POST /api/database/instances/test-connection');
      if (check.error) return reply.code(400).send(check.error);
      const { host, port, username, password, database_name, db_type } = check.body as { host: string; port: number; username: string; password: string; database_name?: string; db_type: string };
      try { assertCreatableDatabaseType(String(db_type)); } catch (err: any) { return reply.code(400).send({ error: err.message }); }
      return reply.send(await instanceDatabaseService.testConnection({ db_type, host, port: Number(port), username, password, database: database_name }));
    } catch (error: any) { return reply.code(500).send({ error: '测试连接失败：' + error.message }); }
  });

  fastify.post('/api/servers', { preHandler: [verifyToken, requirePermission('servers:manage')] }, async (request, reply) => {
    try {
      const data = request.body as any;
      const bodyError = warnUnknown(data, ['host', 'port', 'label', 'environment', 'os_type', 'credential_type', 'credential_username', 'credential_value', 'host_key_fingerprint', 'ssh_trust_mode', 'created_by', 'hertzbeat_collection_interval', 'hertzbeat_monitor_host', 'hertzbeat_monitor_port'], 'POST /api/servers');
      if (bodyError) return reply.code(400).send(bodyError);
      for (const reqField of ['host', 'os_type', 'credential_type', 'credential_username', 'credential_value']) {
        if (!data[reqField]) return reply.code(400).send({ error: `缺少必填字段：${reqField}` });
      }
      const result = await inventoryMutations.createServer({ body: data, actorUserId: Number((request as any).user?.userId) });
      if (result.success) return reply.send({ id: result.serverId, message: '创建成功', ...(shouldIncludeHertzBeatInHttpReply(result.hertzbeat) ? { hertzbeat: result.hertzbeat } : {}) });
      return reply.code(result.statusCode === 409 ? 400 : (result.statusCode ?? 400)).send({ error: result.error });
    } catch (error: any) { return reply.code(500).send({ error: '创建服务器失败：' + error.message }); }
  });

  fastify.put('/api/servers/:id', { preHandler: [verifyToken, requirePermission('servers:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const data = request.body as any;
      const bodyError = warnUnknown(data, ['host', 'port', 'label', 'environment', 'os_type', 'credential_type', 'credential_username', 'credential_value', 'host_key_fingerprint', 'ssh_trust_mode', 'collection_enabled', 'hertzbeat_collection_interval', 'hertzbeat_monitor_host', 'hertzbeat_monitor_port'], 'PUT /api/servers/:id');
      if (bodyError) return reply.code(400).send(bodyError);
      const result = await inventoryMutations.updateServer({ id: Number(id), body: data, actorUserId: Number((request as any).user?.userId) });
      if (result.success) return reply.send({ message: '更新成功', ...(shouldIncludeHertzBeatInHttpReply(result.hertzbeat, true) ? { hertzbeat: result.hertzbeat } : {}) });
      return reply.code(result.error === 'MANAGED_MONITOR_IDENTITY_LOCKED' ? 409 : (result.statusCode ?? 400)).send({ error: result.error });
    } catch (error: any) { return reply.code(500).send({ error: '更新服务器失败：' + error.message }); }
  });

  // 删除服务器
  fastify.delete('/api/servers/:id', { preHandler: [verifyToken, requirePermission('servers:manage')] }, async (request, reply) => {
    try {
      const serverId = Number((request.params as any).id);
      const query = (request.query ?? {}) as { deleteRemote?: string; forceLocal?: string };
      const removedBy = Number((request as any).user?.userId) || null;
      const result = await managedInventoryService.deleteServer(serverId, { deleteRemote: query.deleteRemote !== 'false', forceLocal: query.forceLocal === 'true' }, targetId => serverDatabaseService.deleteServer(targetId, removedBy));
      if (result.success) return reply.send({ message: '删除成功' });
      if (result.error === 'SERVER_HAS_INSTANCE_RELATIONS') return reply.code(409).send({ error: result.error });
      if (result.error === SERVER_HAS_HISTORICAL_REPORTS) return reply.code(409).send({ error: SERVER_HISTORICAL_REPORT_DELETE_ERROR, code: SERVER_HAS_HISTORICAL_REPORTS });
      return reply.code(result.statusCode ?? 400).send({ error: result.error, ...(result.forceLocalAllowed ? { forceLocalAllowed: true } : {}) });
    } catch (error: any) { return reply.code(500).send({ error: '删除服务器失败：' + error.message }); }
  });

  fastify.post('/api/servers/test-connection', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('servers:manage')],
  }, async (request, reply) => {
    try {
      const check = strictBody(request.body as Record<string, unknown>, ['host', 'port', 'credential_type', 'credential_username', 'credential_value', 'host_key_fingerprint', 'ssh_trust_mode'], 'POST /api/servers/test-connection');
      if (check.error) return reply.code(400).send(check.error);
      const { host, port, credential_type, credential_username, credential_value, host_key_fingerprint, ssh_trust_mode } = check.body as { host: string; port: number; credential_type: string; credential_username: string; credential_value: string; host_key_fingerprint?: string; ssh_trust_mode?: string };
      if (credential_type === 'key') await recordSshTrustRequest(Number((request as any).user?.userId), 'server_probe', String(host), effectiveKeySshTrustMode(ssh_trust_mode, host_key_fingerprint));
      return reply.send(await serverDatabaseService.testConnection(String(host), Number(port), String(credential_type), String(credential_value), String(credential_username), host_key_fingerprint, ssh_trust_mode));
    } catch (error: any) { return reply.code(500).send({ error: '测试连接失败：' + error.message }); }
  });

  fastify.post('/api/servers/:id/rotate-key', { preHandler: [verifyToken, requirePermission('servers:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any, data = request.body as any;
      const bodyError = warnUnknown(data, ['credential_type', 'credential_username', 'credential_value'], 'POST /api/servers/:id/rotate-key');
      if (bodyError) return reply.code(400).send(bodyError);
      for (const f of ['credential_type', 'credential_username', 'credential_value']) if (!data[f]) return reply.code(400).send({ error: `缺少必填字段：${f}` });
      const result = await serverDatabaseService.rotateKey(Number(id), data.credential_type, data.credential_username, data.credential_value);
      if (!result.success) return reply.code(400).send({ error: result.message || '密钥轮换失败' });
      await managedInventoryService.syncServerUpdate(Number(id), { credentialsChanged: true, monitorRelevantChanged: true }).catch(() => undefined);
      return reply.send(result);
    } catch (error: any) { return reply.code(500).send({ error: '密钥轮换失败：' + error.message }); }
  });

  const metricReadFailure = (reply: any, error: unknown) =>
    error instanceof ActorAuthenticationError ? reply.code(401).send({ error: 'AUTH_REQUIRED' })
      : error instanceof PolicyError ? reply.code(error.status).send({ error: error.code })
        : reply.code(503).send({ error: 'METRIC_QUERY_UNAVAILABLE' });

  fastify.get('/api/servers/metrics/summary', { preHandler: [verifyToken, requirePermission('servers:view')] }, async (request, reply) => {
    try {
      const servers: Record<number, Awaited<ReturnType<typeof resourceMetricRead>>> = {};
      for (const s of await serverDatabaseService.getAllServers({ strict: true })) servers[s.id] = await resourceMetricRead((request as any).user, { type: 'server', id: s.id });
      const recorded_at = Object.values(servers).reduce<string | null>((latest, e) => (e.recorded_at && (!latest || e.recorded_at > latest) ? e.recorded_at : latest), null);
      return reply.send({ source_contract: 'metrics', servers, recorded_at });
    } catch (error) { return metricReadFailure(reply, error); }
  });

  // 获取服务器最新指标
  fastify.get('/api/servers/:id/metrics', { preHandler: [verifyToken, requirePermission('servers:view')] }, async (request, reply) => {
    try {
      const id = Number((request.params as any).id);
      if (!Number.isSafeInteger(id) || id <= 0) return reply.code(400).send({ error: 'POLICY_RESOURCE' });
      if (!(await serverDatabaseService.getServerById(id))) return reply.code(404).send({ error: '服务器不存在' });
      return reply.send({ server_id: id, ...(await resourceMetricRead((request as any).user, { type: 'server', id })) });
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
      if (!(await serverDatabaseService.getServerById(id))) return reply.code(404).send({ error: '服务器不存在' });
      const to = new Date().toISOString(), from = new Date(Date.parse(to) - hours[range] * 3600_000).toISOString();
      const ids = metric?.split(',').map(m => m.trim()).filter(Boolean);
      if (ids && (ids.length > 32 || ids.some(m => !/^[a-z][a-z0-9_.]{0,127}$/.test(m)))) return reply.code(400).send({ error: 'UNKNOWN_METRIC' });
      return reply.send({ server_id: id, range, ...(await resourceMetricRead((request as any).user, { type: 'server', id }, { from, to, bucket_ms: Math.max(60_000, Math.ceil(hours[range] * 3600_000 / 1000)), ...(ids?.length ? { metric_ids: ids } : {}) })) });
    } catch (error) { return metricReadFailure(reply, error); }
  });

  const requireDiagnosticManagement = requirePermission('servers:manage');
  const publicDiagnosticError = (code: string) => (code === 'SSH_COMMAND_PROTOCOL_ERROR' ? 'SSH_COMMAND_FAILED' : code);
  const diagErrors = { 400: ErrorResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema, 404: ErrorResponseSchema, 422: ErrorResponseSchema, 503: ErrorResponseSchema };
  fastify.get('/api/servers/:id/diagnostics', {
    preHandler: [verifyToken, requirePermission('servers:view'), async (req, reply) => { if ((req.query as { refresh?: string })?.refresh === 'true') return requireDiagnosticManagement(req, reply); }],
    schema: { response: { 200: ServerDiagnosticsSchema, ...diagErrors } },
  }, async (request, reply) => {
    const id = Number((request.params as { id?: string }).id);
    if (!Number.isSafeInteger(id) || id <= 0) return reply.code(400).send({ error: 'SERVER_ID_INVALID' });
    try {
      if ((request.query as { refresh?: string })?.refresh !== 'true') return reply.send(await serverDiagnosticService.readDiagnosticsSnapshot(id));
      const d = await serverDiagnosticService.getDiagnostics(id, { refresh: true });
      return reply.send({ ...d, gaps: d.gaps.map(g => ({ ...g, reason: publicDiagnosticError(g.reason) })) });
    } catch (err: any) {
      const code = typeof err?.message === 'string' ? err.message : 'DIAGNOSTIC_COLLECTION_FAILED';
      return reply.code(code === 'SERVER_NOT_FOUND' || code === 'DIAGNOSTIC_SNAPSHOT_NOT_FOUND' ? 404 : code === 'HOST_OS_UNSUPPORTED' ? 422 : code === 'SERVER_ID_INVALID' ? 400 : 503).send({ error: publicDiagnosticError(code) });
    }
  });

  fastify.post('/api/servers/:id/collect-diagnostics', {
    preHandler: [verifyToken, requirePermission('servers:manage')],
    schema: { response: { 200: CollectServerDiagnosticsResponseSchema, ...diagErrors } },
  }, async (request, reply) => {
    const id = Number((request.params as { id?: string }).id);
    if (!Number.isSafeInteger(id) || id <= 0) return reply.code(400).send({ error: 'SERVER_ID_INVALID' });
    try { return reply.send({ success: true, diagnostics: await serverDiagnosticService.collectDiagnostics(id) }); }
    catch (err: any) {
      const code = typeof err?.message === 'string' ? err.message : 'DIAGNOSTIC_COLLECTION_FAILED';
      return reply.code(code === 'SERVER_NOT_FOUND' ? 404 : code === 'HOST_OS_UNSUPPORTED' || code === 'SSH_TRUST_CONFIRMATION_REQUIRED' ? 422 : code === 'SERVER_ID_INVALID' ? 400 : 503).send({ error: publicDiagnosticError(code) });
    }
  });

  fastify.post('/api/servers/reports/generate', { preHandler: [verifyToken, requirePermission('servers:manage')] }, async (request, reply) => {
    try {
      const { server_id } = (request.body ?? {}) as { server_id?: number | null };
      if (server_id != null && (!Number.isSafeInteger(server_id) || server_id <= 0)) return reply.code(400).send({ error: 'SERVER_ID_INVALID' });
      const res = await serverReportService.generateAndPersist(server_id == null ? undefined : [server_id], (request as any).user);
      return res.success ? reply.send({ reportId: res.reportId, message: '报告生成并持久化成功' }) : reply.code(500).send({ error: res.error || '生成服务器健康报告失败' });
    } catch (error: any) {
      if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      if (error instanceof PolicyError) return reply.code(error.status).send({ error: error.code });
      return reply.code(500).send({ error: '生成服务器健康报告失败：' + error.message });
    }
  });

  fastify.get('/api/servers/reports', { preHandler: [verifyToken, requirePermission('servers:view')] }, async (request, reply) => {
    try {
      const { format = 'html' } = request.query as { format?: string };
      const data = await serverReportService.generateReport(undefined, (request as any).user);
      return format === 'md' || format === 'markdown'
        ? reply.header('Content-Type', 'text/markdown; charset=utf-8').send(serverReportService.generateMarkdown(data))
        : reply.header('Content-Type', 'text/html; charset=utf-8').send(serverReportService.generateHtml(data));
    } catch (error: any) {
      if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      if (error instanceof PolicyError) return reply.code(error.status).send({ error: error.code });
      return reply.code(500).send({ error: '生成服务器健康报告失败：' + error.message });
    }
  });

  fastify.post('/api/database/instances/:id/execute', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('instance:query'), requireInstanceAccess('read-only')],
  }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const check = strictBody(request.body as Record<string, unknown>, ['sql', 'database', 'policy_write'], 'POST /api/database/instances/:id/execute');
      if (check.error) return reply.code(400).send(check.error);
      const { sql, database, policy_write } = check.body as { sql?: string; database?: string; policy_write?: boolean };
      if (!sql) return reply.code(400).send({ error: '缺少参数：sql' });
      const targetInstanceId = Number(id), instance = await instanceDatabaseService.getInstanceById(targetInstanceId);
      if (!instance) return reply.code(404).send({ error: '实例不存在' });
      const classification = classifySql(String(sql), instance.db_type), user = (request as any).user;
      const rawIdem = request.headers['idempotency-key'];
      const idempotencyKey = typeof rawIdem === 'string' && rawIdem.length <= 128 ? rawIdem : randomUUID();

      if (classification.commandType !== 'read') {
        if (classification.reasonCode === 'MULTI_STATEMENT' || ['transaction', 'session', 'procedure'].includes(classification.commandType) || classification.commandType === 'unknown') {
          return reply.code(400).send({ reasonCode: 'SQL_STATEMENT_NOT_ALLOWED', classification: classification.commandType, detail: classification.reasonCode, error: `不允许执行该类型 SQL（${classification.reasonCode === 'UNCLASSIFIED' ? classification.commandType : classification.reasonCode}）` });
        }
        const resolvedDb = resolveEffectiveTargetDatabase(instance.db_type, instance.database_name, instance.username, typeof database === 'string' ? database : undefined);
        const policy = evaluateSqlWritePolicy(String(sql), instance.db_type, resolvedDb);
        if (!isSqlWorkbenchWriteEnabled(instance.db_type)) {
          return reply.code(403).send({ reasonCode: 'SQL_WORKBENCH_WRITE_DISABLED', classification: classification.commandType, riskLevel: policy.deterministicRisk, error: `当前数据库类型（${instance.db_type}）尚未开放工作台写入，请仅使用只读查询或通过受控变更流程处理` });
        }
        if (policy_write === true) {
          if (!hasInstanceAccess(user, targetInstanceId, 'read-write')) return reply.code(403).send({ error: '无权以读写级别访问该实例' });
          if (policy.eligibleLowRiskPolicy && policy.deterministicRisk === 'low') {
            const operation = await operationService.create({ actorId: user.userId, origin: 'sql-console', resource: { type: 'database-instance', id: String(targetInstanceId) }, commandType: classification.commandType, risk: 'low', idempotencyKey, correlationId: user.requestId });
            if (operation.state !== 'queued') return reply.code(409).send({ reasonCode: 'OPERATION_ALREADY_EXISTS', operationId: operation.id, state: operation.state });
            await operationService.transition(operation.id, 'claimed', 'POLICY_WRITE_CLAIMED', user.userId, { policyVersion: policy.policyVersion });
            await operationService.transition(operation.id, 'running', 'POLICY_WRITE_STARTED', user.userId, { policyVersion: policy.policyVersion });
            const outcome = await approvalService.executePolicyAuthorizedWrite({ instance_id: targetInstanceId, db_type: instance.db_type, sql_text: String(sql), actor_id: user.userId, username: user.username, ip_address: request.ip, target_database: typeof database === 'string' ? database : undefined, operation_id: operation.id });
            if (outcome.request_id) await operationService.setApproval(operation.id, outcome.request_id).catch(() => undefined);
            if (outcome.execution_result?.executionState === 'unknown') {
              await operationService.transition(operation.id, 'unknown', 'POLICY_WRITE_OUTCOME_UNKNOWN', user.userId, { error: outcome.error }).catch(() => undefined);
              return reply.code(409).send({ ...outcome.execution_result, approvalRequestId: outcome.request_id, authorizationSource: 'policy_low_risk', policyVersion: policy.policyVersion, operationId: operation.id, correlationId: user.requestId });
            }
            const auditFailed = outcome.auditStatus === 'failed' || outcome.execution_result?.auditStatus === 'failed';
            const auditError = outcome.auditError ?? outcome.execution_result?.auditError;
            const auditExtra = auditFailed ? { auditStatus: 'failed' as const, auditError: auditError ?? 'AUDIT_LOG_FAILED', reconciliationRequired: true } : {};
            await operationService.transition(operation.id, outcome.success ? 'succeeded' : 'failed', outcome.success ? (auditFailed ? 'POLICY_WRITE_SUCCEEDED_AUDIT_FAILED' : 'POLICY_WRITE_SUCCEEDED') : 'POLICY_WRITE_FAILED', user.userId, {
              ...(outcome.success ? { rowCount: outcome.execution_result?.rowCount ?? 0, durationMs: outcome.execution_result?.duration_ms ?? 0 } : { error: outcome.error ?? 'execution_failed' }),
              ...(outcome.request_id ? { approvalRequestId: outcome.request_id } : {}), ...auditExtra,
            });
            const baseReply = { approvalRequestId: outcome.request_id, authorizationSource: 'policy_low_risk', policyVersion: policy.policyVersion, operationId: operation.id, ...auditExtra };
            if (!outcome.success) return reply.code(400).send({ ...(outcome.execution_result ?? { success: false, error: outcome.error }), ...baseReply });
            return reply.send({ ...(outcome.execution_result ?? { success: true }), ...baseReply, correlationId: user.requestId });
          }
        }
        return reply.code(409).send({ reasonCode: 'NEEDS_APPROVAL', classification: classification.commandType, detail: classification.reasonCode, riskLevel: policy.deterministicRisk, policyEligible: policy.eligibleLowRiskPolicy, policyReason: policy.reason, approvalUrl: '/api/approval/submit' });
      }

      const operation = await operationService.create({ actorId: user.userId, origin: 'sql-console', resource: { type: 'database-instance', id: String(targetInstanceId) }, commandType: classification.commandType, risk: 'low', idempotencyKey, correlationId: user.requestId });
      if (operation.state !== 'queued') return reply.code(409).send({ reasonCode: 'OPERATION_ALREADY_EXISTS', operationId: operation.id, state: operation.state });
      await operationService.transition(operation.id, 'claimed', 'READ_CLAIMED', user.userId);
      await operationService.transition(operation.id, 'running', 'READ_STARTED', user.userId);
      const result = await sqlExecutor.executeSql(targetInstanceId, String(sql), { userId: String(user.userId), username: user.username, ipAddress: request.ip, database: typeof database === 'string' ? database : undefined });
      await operationService.transition(operation.id, result.success ? 'succeeded' : 'failed', result.success ? 'READ_SUCCEEDED' : 'READ_FAILED', user.userId, result.success ? { rowCount: result.rowCount ?? 0, durationMs: result.duration_ms ?? 0 } : { error: result.error ?? 'execution_failed' });
      return result.success ? reply.send({ ...result, operationId: operation.id, correlationId: user.requestId }) : reply.code(400).send({ ...result, operationId: operation.id });
    } catch (error: any) { return reply.code(500).send({ error: 'SQL 执行失败：' + error.message }); }
  });

  fastify.post('/api/approval/submit', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('instance:query')],
  }, async (request, reply) => {
    try {
      const check = strictBody(request.body as Record<string, unknown>, ['instance_id', 'sql_text', 'database_name'], 'POST /api/approval/submit');
      if (check.error) return reply.code(400).send(check.error);
      const { instance_id, sql_text, database_name } = check.body;
      if (!instance_id || !sql_text) return reply.code(400).send({ error: '缺少参数' });
      const user = (request as any).user, targetInstanceId = Number(instance_id);
      if (!hasInstanceAccess(user, targetInstanceId, 'read-write')) return reply.code(403).send({ error: '无权以读写级别访问该实例' });
      const instance = await instanceDatabaseService.getInstanceById(targetInstanceId);
      if (!instance) return reply.code(404).send({ error: '实例不存在' });
      const classification = classifySql(String(sql_text), instance.db_type);
      if (classification.commandType === 'read') return reply.code(400).send({ reasonCode: 'READ_DOES_NOT_REQUIRE_APPROVAL', executeUrl: `/api/database/instances/${targetInstanceId}/execute` });
      if (classification.commandType !== 'write' && classification.commandType !== 'ddl') return reply.code(400).send({ reasonCode: 'SQL_STATEMENT_NOT_APPROVABLE', detail: classification.reasonCode });
      if (!isSqlWorkbenchWriteEnabled(instance.db_type)) return reply.code(403).send({ reasonCode: 'SQL_WORKBENCH_WRITE_DISABLED', classification: classification.commandType, error: `当前数据库类型（${instance.db_type}）尚未开放工作台写入，暂不可提交变更审批` });

      const rawIdem = request.headers['idempotency-key'];
      const operation = await operationService.create({
        actorId: user.userId, origin: 'sql-approval', resource: { type: 'database-instance', id: String(targetInstanceId) },
        commandType: classification.commandType, risk: classification.commandType === 'ddl' ? 'high' : 'medium',
        idempotencyKey: typeof rawIdem === 'string' && rawIdem.length <= 128 ? rawIdem : randomUUID(), correlationId: user.requestId,
      });
      if (operation.state !== 'queued') {
        if (operation.state === 'failed' && !operation.approvalId && operation.error && typeof (operation.error as any).reasonCode === 'string') {
          const prevReason = String((operation.error as any).reasonCode);
          const prevStatus = Number((operation.error as any).httpStatus) || (prevReason === 'SQL_TARGET_IDENTITY_UNAVAILABLE' ? 503 : prevReason === 'SQL_TARGET_IDENTITY_DRIFT' ? 409 : 400);
          return reply.code(prevStatus).send({ reasonCode: prevReason, error: String((operation.error as any).error || prevReason), operationId: operation.id, state: operation.state });
        }
        return reply.code(409).send({ reasonCode: 'OPERATION_ALREADY_EXISTS', operationId: operation.id, state: operation.state });
      }
      try { await operationService.transition(operation.id, 'claimed', 'APPROVAL_EVALUATING', user.userId); }
      catch { return reply.code(409).send({ reasonCode: 'OPERATION_ALREADY_EXISTS', operationId: operation.id }); }

      let result: Awaited<ReturnType<typeof approvalService.submitForApproval>>;
      try {
        result = await approvalService.submitForApproval({ instance_id: targetInstanceId, sql_text: String(sql_text), submitted_by: user.userId, target_database: typeof database_name === 'string' ? database_name : undefined, operation_id: operation.id, dialect: instance.db_type });
      } catch (submitError: any) {
        const errCode = String(submitError?.message || '');
        const spec = errCode === 'SQL_TARGET_IDENTITY_UNAVAILABLE' ? { httpStatus: 503, reasonCode: errCode, error: '无法核验目标实例元数据，未创建审批单' }
          : errCode === 'SQL_TARGET_IDENTITY_DRIFT' ? { httpStatus: 409, reasonCode: errCode, error: '风险评估期间目标实例默认库或连接目标已变更，请核实目标后重新提交' }
            : errCode === 'SQL_TARGET_DATABASE_MISMATCH' ? { httpStatus: 400, reasonCode: errCode, error: 'SQL 语句中显式指定的目标库与当前选择的目标数据库不一致，未创建审批单' } : null;
        await operationService.transition(operation.id, spec ? 'failed' : 'unknown', spec ? spec.reasonCode : 'APPROVAL_SUBMIT_FAILED', user.userId, spec ?? { error: errCode || 'APPROVAL_SUBMIT_FAILED' }).catch(() => undefined);
        if (spec) return reply.code(spec.httpStatus).send({ reasonCode: spec.reasonCode, error: spec.error, operationId: operation.id, state: 'failed' });
        throw submitError;
      }
      if (result.request_id) await operationService.setApproval(operation.id, result.request_id);
      await operationService.transition(operation.id, 'waiting_approval', 'NEEDS_APPROVAL', user.userId, { approvalRequestId: result.request_id ?? null, commandType: classification.commandType });
      return reply.send({ ...result, operationId: operation.id, correlationId: user.requestId });
    } catch (error: any) { return reply.code(500).send({ error: error.message }); }
  });

  async function requireApprovalAccess(request: any, reply: any, approvalId: number, minLevel: 'read-only' | 'read-write' = 'read-only') {
    const approval = await approvalService.getRequestById(approvalId);
    if (!approval || !hasInstanceAccess(request.user, Number(approval.instance_id), minLevel)) { reply.code(404).send({ error: '审批请求不存在' }); return null; }
    return approval;
  }

  fastify.post('/api/approval/batch-review', { preHandler: [verifyToken, requirePermission('approval:approve')] }, async (request, reply) => {
    try {
      const check = strictBody(request.body as Record<string, unknown>, ['ids', 'action', 'notes', 'execute_ids'], 'POST /api/approval/batch-review');
      if (check.error) return reply.code(400).send(check.error);
      const { ids, action, notes, execute_ids } = check.body as { ids: number[]; action: string; notes?: string; execute_ids?: number[] };
      if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every((i: any) => Number.isSafeInteger(i) && i > 0)) return reply.code(400).send({ error: 'ids 必须是最多 100 个正整数' });
      if (!action || !['approve', 'reject'].includes(String(action))) return reply.code(400).send({ error: 'action 必须是 approve 或 reject' });
      const user = (request as any).user, uniqueIds = [...new Set(ids as number[])], approvalsById = new Map<number, any>();
      for (const approvalId of uniqueIds) {
        const approval = await requireApprovalAccess(request, reply, approvalId, 'read-write');
        if (!approval) return reply;
        approvalsById.set(approvalId, approval);
      }
      if (execute_ids !== undefined && (!Array.isArray(execute_ids) || !execute_ids.every(id => uniqueIds.includes(id)))) return reply.code(400).send({ error: 'execute_ids 必须是 ids 的子集' });
      if (action === 'approve') {
        for (const approvalId of (execute_ids ?? uniqueIds)) {
          const approval = approvalsById.get(approvalId), inst = approval ? await instanceDatabaseService.getInstanceById(Number(approval.instance_id)) : null;
          if (!inst || !isSqlWorkbenchWriteEnabled(inst.db_type)) return reply.code(403).send({ reasonCode: 'SQL_WORKBENCH_WRITE_DISABLED', error: `当前数据库类型（${inst?.db_type ?? 'unknown'}）尚未开放工作台写入，拒绝执行审批单 #${approvalId}` });
        }
      }
      const results = await approvalService.batchReview({ items: uniqueIds.map(id => ({ id, action: String(action) as 'approve' | 'reject', execute_after_approve: execute_ids ? execute_ids.includes(id) : true })), reviewed_by: user?.userId, notes: String(notes || '') }, () => approvalOperationLifecycle(user.userId));
      for (const r of results) {
        if (!r.success) continue;
        try {
          const detail = await approvalService.getRequestById(r.id);
          if (!detail) continue;
          const inst = await instanceDatabaseService.getInstanceById(detail.instance_id);
          const channels = await notificationDatabaseService.getEnabledChannels();
          for (const ch of channels) {
            const msg = notificationService.buildApprovalMessage(ch.type, { action: String(action) as 'approve' | 'reject', notes: String(notes || ''), sqlSummary: detail.sql_text.substring(0, 100), instanceName: inst?.name || String(detail.instance_id), submitTime: detail.created_at, reviewerName: user?.username || '', riskLevel: detail.risk_level });
            notificationService.sendWithRetry(ch, msg).catch(e => console.error(`审批通知发送失败 (#${r.id}):`, e));
          }
          await approvalService.writeEvent(r.id, 'notified', { action: action as 'approve' | 'reject', channel_count: channels.length }, user?.userId).catch(e => console.error('写入通知事件失败:', e));
        } catch (e) { console.error(`审批通知准备失败 (#${r.id}):`, e); }
      }
      return reply.send(results);
    } catch (error: any) { return reply.code(500).send({ error: error.message }); }
  });

  fastify.post('/api/approval/:id/review', { preHandler: [verifyToken, requirePermission('approval:approve')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const approval = await requireApprovalAccess(request, reply, Number(id), 'read-write');
      if (!approval) return reply;
      const check = strictBody(request.body as Record<string, unknown>, ['action', 'notes', 'execute_after_approve'], 'POST /api/approval/:id/review');
      if (check.error) return reply.code(400).send(check.error);
      const { action, notes, execute_after_approve } = check.body as { action: string; notes?: string; execute_after_approve?: boolean };
      if (!action || !['approve', 'reject'].includes(String(action))) return reply.code(400).send({ error: 'action 必须是 approve 或 reject' });
      if (action === 'approve' && execute_after_approve !== false) {
        const inst = await instanceDatabaseService.getInstanceById(Number(approval.instance_id));
        if (!inst || !isSqlWorkbenchWriteEnabled(inst.db_type)) return reply.code(403).send({ reasonCode: 'SQL_WORKBENCH_WRITE_DISABLED', error: `当前数据库类型（${inst?.db_type ?? 'unknown'}）尚未开放工作台写入，拒绝执行该审批单` });
      }
      const user = (request as any).user;
      const result = await approvalService.reviewRequest(Number(id), { action: action as 'approve' | 'reject', reviewed_by: user?.userId, notes: typeof notes === 'string' ? notes : undefined, execute_after_approve: execute_after_approve !== false }, approvalOperationLifecycle(user.userId));
      if (result.success) {
        try {
          const detail = await approvalService.getRequestById(Number(id));
          if (detail) {
            const inst = await instanceDatabaseService.getInstanceById(detail.instance_id);
            const channels = await notificationDatabaseService.getEnabledChannels();
            for (const ch of channels) {
              const msg = notificationService.buildApprovalMessage(ch.type, { action: action as 'approve' | 'reject', notes: typeof notes === 'string' ? notes : '', sqlSummary: detail.sql_text.substring(0, 100), instanceName: inst?.name || String(detail.instance_id), submitTime: detail.created_at, reviewerName: user?.username || '', riskLevel: detail.risk_level });
              notificationService.sendWithRetry(ch, msg).catch(e => console.error(`审批通知发送失败 (#${id}):`, e));
            }
            await approvalService.writeEvent(Number(id), 'notified', { action, channel_count: channels.length }, user?.userId).catch(e => console.error('写入通知事件失败:', e));
          }
        } catch (e) { console.error(`审批通知准备失败 (#${id}):`, e); }
      }
      return reply.send(result);
    } catch (error: any) { return reply.code(500).send({ error: error.message }); }
  });

  fastify.get('/api/approval/pending', { preHandler: [verifyToken, requirePermission('approval:view')] }, async (request, reply) => {
    try { return reply.send(await approvalService.getPendingRequests(getAccessibleInstanceIds((request as any).user))); }
    catch (error: any) { return reply.code(500).send({ error: error.message }); }
  });

  fastify.get('/api/approval/unified', { preHandler: [verifyToken, requirePermission('approval:view')] }, async (request, reply) => {
    const query = request.query as { status?: unknown; limit?: unknown };
    const status = query.status === undefined ? 'pending' : String(query.status);
    if (status !== 'pending' && status !== 'processed') return reply.code(400).send({ reasonCode: 'APPROVAL_STATUS_INVALID' });
    const rawLimit = query.limit === undefined ? 100 : Number(query.limit);
    const limit = Number.isSafeInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : NaN;
    if (Number.isNaN(limit)) return reply.code(400).send({ reasonCode: 'APPROVAL_LIMIT_INVALID' });
    try {
      const scopeIds = getAccessibleInstanceIds((request as any).user);
      const [sql, agent] = await Promise.all([
        status === 'pending' ? approvalService.getPendingRequests(scopeIds) : approvalService.getProcessedRequests(limit, scopeIds),
        getAgentToolApprovalService().list(status, limit),
      ]);
      return reply.send({ items: [...(sql as any[]).map(i => ({ ...i, kind: 'sql' as const })), ...(agent as any[]).map(i => ({ ...i, kind: 'agent' as const }))].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))) });
    } catch (error: any) { return reply.code(503).send({ reasonCode: error?.message || 'APPROVAL_LIST_UNAVAILABLE' }); }
  });

  fastify.get('/api/operations', { preHandler: [verifyToken] }, async (request, reply) => {
    const q = request.query as any, rawLimit = Number(q?.limit ?? 50), key = typeof q?.idempotencyKey === 'string' ? q.idempotencyKey.trim() : '';
    return reply.send({ operations: await operationService.listForActor((request as any).user.userId, Number.isSafeInteger(rawLimit) ? rawLimit : 50, key || undefined) });
  });

  fastify.get('/api/operations/:id', { preHandler: [verifyToken] }, async (request, reply) => {
    const op = await operationService.getForActor(String((request.params as any).id), (request as any).user.userId);
    return op ? reply.send(op) : reply.code(404).send({ error: 'Operation not found' });
  });

  fastify.get('/api/operations/:id/events', { preHandler: [verifyToken] }, async (request, reply) => {
    const events = await operationService.eventsForActor(String((request.params as any).id), (request as any).user.userId);
    return events ? reply.send({ events }) : reply.code(404).send({ error: 'Operation not found' });
  });

  fastify.post('/api/operations/:id/cancel', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const op = await operationService.cancelForActor(String((request.params as any).id), (request as any).user.userId);
      return op ? reply.send({ operation: op }) : reply.code(404).send({ error: 'Operation not found' });
    } catch { return reply.code(409).send({ reasonCode: 'CANCEL_NOT_AVAILABLE' }); }
  });

  fastify.post('/api/operations/:id/retry', { preHandler: [verifyToken] }, async (request, reply) => {
    const user = (request as any).user, scopeDenied = new Error('Approval retry scope denied');
    try {
      const op = await operationService.retryForActor(String((request.params as any).id), user.userId, {
        authorize: async (conn, prev) => {
          const cur = await actorContextService.revalidateActorOn({ execute: conn.query.bind(conn) }, user, String(request.id), true);
          const instanceId = Number(prev.resource.id);
          if (prev.resource.type !== 'database-instance' || !Number.isSafeInteger(instanceId) || instanceId <= 0
            || !hasPermission(new Set(cur.permissions), 'instance:query') || !hasInstanceAccess(cur, instanceId, 'read-write')) throw scopeDenied;
        },
        create: (conn, prev, nextId) => approvalService.createRollbackRetry(conn, prev, nextId),
      });
      return op ? reply.code(202).send({ operation: op }) : reply.code(404).send({ error: 'Operation not found' });
    } catch (error) {
      if (error === scopeDenied) return reply.code(403).send({ reasonCode: 'RETRY_SCOPE_DENIED' });
      if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
      if (error instanceof PlatformUnavailableError) return reply.code(503).send(platformUnavailableResponse);
      if (error instanceof OperationRetryUnavailableError) return reply.code(409).send({ reasonCode: 'RETRY_NOT_AVAILABLE' });
      request.log.error({ code: typeof (error as any)?.code === 'string' ? (error as any).code : undefined }, 'Operation retry could not be confirmed');
      return reply.code(503).send({ reasonCode: 'RETRY_OUTCOME_UNCONFIRMED' });
    }
  });

  fastify.get('/api/approval/history', { preHandler: [verifyToken, requirePermission('approval:view')] }, async (request, reply) => {
    try {
      const rawLimit = parseInt((request.query as any).limit || '50', 10);
      return reply.send(await approvalService.getProcessedRequests(Number.isFinite(rawLimit) ? Math.min(rawLimit, 200) : 50, getAccessibleInstanceIds((request as any).user)));
    } catch (error: any) { return reply.code(500).send({ error: error.message }); }
  });

  fastify.get('/api/approval/:id', { preHandler: [verifyToken, requirePermission('approval:view')] }, async (request, reply) => {
    try {
      const req = await requireApprovalAccess(request, reply, Number((request.params as any).id));
      if (!req) return;
      const inst = await instanceDatabaseService.getInstanceById(req.instance_id);
      return reply.send({ ...req, instance_name: inst?.name || String(req.instance_id), db_type: inst?.db_type || 'mysql' });
    } catch (error: any) { return reply.code(500).send({ error: error.message }); }
  });

  fastify.get('/api/approval/:id/events', { preHandler: [verifyToken, requirePermission('approval:view')] }, async (request, reply) => {
    try {
      const id = Number((request.params as any).id);
      if (!(await requireApprovalAccess(request, reply, id))) return reply;
      return reply.send(await approvalService.getApprovalEvents(id));
    } catch (error: any) { return reply.code(500).send({ error: error.message }); }
  });

  fastify.get('/api/database/instances/:id/metrics', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (_request, reply) => {
    return reply.code(410).send({ error: SLIDE_MONITORING_CUTOVER });
  });

  // 获取实例历史指标
  fastify.get('/api/database/instances/:id/metrics/history', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only'), instanceHistoryContext] }, async (_request, reply) => {
    return reply.code(410).send({ error: SLIDE_MONITORING_CUTOVER });
  });

  fastify.get('/api/database/instances/:id/databases', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    return handleInstanceDatabasesRequest(request, reply);
  });

  fastify.get('/api/database/instances/:id/query-history', { preHandler: [verifyToken, requirePermission('instance:query'), requireInstanceAccess(), instanceHistoryContext] }, async (request, reply) => {
    try {
      const { id } = request.params as any, q = request.query as any;
      const rawLimit = parseInt(q.limit || '50', 10), limit = Number.isFinite(rawLimit) ? Math.min(rawLimit, 200) : 50, offset = parseInt(q.offset || '0');
      const search = (q.search || '').trim();
      const result = await queryAuditLogs({ eventType: 'sql_execution', limit, offset, ...(search ? { search } : {}), ...(id !== '0' && id !== 'all' ? { resourceId: String(id) } : {}) });
      return reply.send({
        items: result.entries.map(e => ({ id: e.id, sql: e.details?.sql || '', instanceName: e.details?.instanceName || '', instanceId: e.resourceId, durationMs: e.details?.durationMs || 0, rowCount: e.details?.rowCount || 0, status: e.result, timestamp: e.timestamp })),
        total: result.total, limit, offset,
      });
    } catch (error: any) { return reply.code(500).send({ error: '获取查询历史失败：' + error.message }); }
  });

  fastify.get('/api/database/instances/:id/capacity/history', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only'), instanceHistoryContext] }, async (_request, reply) => {
    return reply.code(410).send({ error: SLIDE_MONITORING_CUTOVER });
  });

  fastify.get('/api/database/instances/:id/health-history', {
    preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only'), instanceHistoryContext],
    handler: async (request, reply) => {
      try {
        const days = Math.min(Math.max(1, parseInt((request.query as any).days) || 7), 90);
        return reply.send(await instanceDatabaseService.getHealthScoreHistory(Number((request.params as any).id), days));
      } catch (error: any) { return reply.code(500).send({ error: error.message }); }
    },
  });

  // 获取最新一次健康检查
  fastify.get('/api/database/instances/:id/health-checks', {
    preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only'), instanceHistoryContext],
    handler: async (request, reply) => {
      try { return reply.send((await instanceDatabaseService.getLatestHealthChecks(Number((request.params as any).id))) ?? { checks: [], status: 'unknown' }); }
      catch (error: any) { return reply.code(500).send({ error: error.message }); }
    },
  });

  fastify.get('/api/database/instances/:id/collection-capabilities', {
    preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')],
    handler: async (_request, reply) => reply.code(410).send({ error: SLIDE_MONITORING_CUTOVER }),
  });

  fastify.get('/api/scoring/config', {
    preHandler: [verifyToken, requirePermission('metric:view')],
    handler: async (request, reply) => {
      try { return reply.send(await scoringConfigService.getConfiguredWeights()); }
      catch (error) { request.log.error({ err: error }, '读取评分权重失败'); return reply.code(500).send({ error: '无法读取有效的评分权重，请检查配置后重试' }); }
    },
  });

  fastify.put('/api/scoring/config', {
    preHandler: [verifyToken, requirePermission('metric:manage')],
    handler: async (request, reply) => {
      try {
        const result = await scoringConfigService.saveWeights(request.body);
        return result.success ? reply.send({ success: true }) : reply.code(result.statusCode ?? 400).send({ error: result.error });
      } catch (error) { request.log.error({ err: error }, '保存评分权重失败'); return reply.code(500).send({ error: '保存评分权重失败' }); }
    },
  });

  // 获取品牌配置
  fastify.get('/api/branding/config', {
    preHandler: [verifyToken],
    handler: async (_request, reply) => {
      try { return reply.send(await brandingConfigService.getBranding()); }
      catch (error: any) { return reply.code(500).send({ error: error.message }); }
    },
  });

  fastify.put('/api/branding/config', {
    preHandler: [verifyToken, requireBrandingWrite],
    handler: async (request, reply) => {
      try {
        const check = strictBody(request.body as Record<string, unknown>, ['cli_name', 'product_name', 'env_prefix', 'state_dir'], 'PUT /api/branding/config');
        if (check.error) return reply.code(400).send(check.error);
        const body = check.body as any, result = await brandingConfigService.saveBranding(body);
        if (!result.success) return reply.code(400).send({ error: result.error });
        const user = (request as any).user;
        await auditLogManager.logConfigChange({ userId: String(user.userId), username: user.username, configKey: 'system-branding', newValue: Object.keys(body).sort(), clientIp: request.ip });
        return reply.send({ success: true });
      } catch (error: any) { return reply.code(500).send({ error: error.message }); }
    },
  });

  fastify.get('/api/dashboard/capacity-trend', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const actor = (request as any).user, query = request.query as any;
      const hours = Number(query?.hours) || 168, instance_id = query?.instance_id ? Number(query.instance_id) : null;
      let allowedInstanceIds = getAccessibleInstanceIds(actor);
      if (instance_id !== null && (!Number.isSafeInteger(instance_id) || instance_id <= 0)) return reply.code(400).send({ error: 'instance_id 必须为正整数' });
      if (instance_id !== null && !hasInstanceAccess(actor, instance_id, 'read-only')) return reply.code(403).send({ error: '无权访问该实例' });
      if (query.instance_ids !== undefined) {
        if (instance_id !== null) return reply.code(400).send({ error: 'CAPACITY_SCOPE_INVALID' });
        try { allowedInstanceIds = capacityInstanceIds(query.instance_ids, id => hasInstanceAccess(actor, id, 'read-only')); }
        catch (err) { const c = (err as Error).message; return reply.code(c === 'CAPACITY_SCOPE_FORBIDDEN' ? 403 : 400).send({ error: c }); }
      }
      const start_date = query?.start_date || null, end_date = query?.end_date || null;
      const validDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
      if ((start_date || end_date) && (!validDate(start_date) || !validDate(end_date) || start_date > end_date || Date.parse(end_date) > Date.now())) return reply.code(400).send({ error: 'CAPACITY_DATE_RANGE_INVALID' });
      if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 366) return reply.code(400).send({ error: 'CAPACITY_HOURS_INVALID' });
      const pool = dbConnection.getPool();
      if (!pool) return reply.code(500).send({ error: '数据库未连接' });

      let targetIds: number[];
      if (instance_id !== null) targetIds = [instance_id];
      else if (allowedInstanceIds !== null) targetIds = [...new Set(allowedInstanceIds)];
      else {
        const [rows] = await pool.execute(`SELECT id FROM database_instances WHERE lifecycle_state = 'available' ORDER BY id ASC LIMIT 500`) as any;
        targetIds = rows.map((r: any) => Number(r.id)).filter((id: number) => Number.isSafeInteger(id) && id > 0);
      }
      if (!targetIds.length) return reply.send({ source: 'hertzbeat', status: 'empty', available: true, current_total_gb: null, sampled_instance_count: 0, expected_instance_count: 0, trend: [] });
      const runtime = await hertzBeatRuntime.resolve();
      if (!runtime) return reply.send({ source: 'hertzbeat', status: 'unavailable', available: false, reason: 'HERTZBEAT_NOT_CONFIGURED', current_total_gb: null, sampled_instance_count: 0, expected_instance_count: targetIds.length, trend: [] });

      const nowMs = Date.now();
      const windowStartMs = start_date && end_date ? Date.parse(`${start_date}T00:00:00.000Z`) : nowMs - hours * 3_600_000;
      const windowEndMs = start_date && end_date ? Math.min(nowMs, Date.parse(`${end_date}T00:00:00.000Z`) + 86_400_000 - 1) : nowMs;
      const formatHourBucket = (ms: number) => { const d = new Date(ms), p = (n: number) => String(n).padStart(2, '0'); return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:00:00`; };
      const rangeDurationMs = Math.max(0, nowMs - windowStartMs);
      const historyRangeOptions = [['30m', 1_800_000], ['1h', 3_600_000], ['6h', 21_600_000], ['1d', 86_400_000], ['1w', 604_800_000], ['4w', 2_419_200_000], ['12w', 7_257_600_000]] as const;
      const selectedRange = (historyRangeOptions.find(([, ms]) => ms >= rangeDurationMs) ?? historyRangeOptions[historyRangeOptions.length - 1])[0];

      const { readDatabaseSnapshot, projectDatabaseCapacity, databaseSnapshotError } = await import('./src/monitoring/hertzbeat/database-snapshots.js');
      const { openBoundMetrics } = await import('./src/monitoring/hertzbeat/bound-metrics.js');
      type InstanceCapacityResult = { liveGb: number | null; buckets: Map<string, { gb: number; observedAt: number }>; hasHistory: boolean; reason?: string };
      const results = new Array<InstanceCapacityResult>(targetIds.length);
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(4, targetIds.length) }, async () => {
        while (cursor < targetIds.length) {
          const idx = cursor++, id = targetIds[idx], buckets = new Map<string, { gb: number; observedAt: number }>();
          let liveGb: number | null = null, hasHistory = false;
          try {
            const snapshot = await readDatabaseSnapshot(id, 'capacity', actor);
            const projected = projectDatabaseCapacity(snapshot);
            if (!projected) { results[idx] = { liveGb: null, buckets, hasHistory: false, reason: 'SOURCE_UNAVAILABLE' }; continue; }
            liveGb = projected.total_size_gb;
            const oracle = snapshot.app === 'oracle', col = snapshot.group.columns.find(c => c.id === (oracle ? 'bytes' : 'size-bytes'));
            if (col?.historyMetricId) {
              try {
                const { binding, reader, reauthorize } = await openBoundMetrics({ type: 'instance', id }, actor);
                if (binding.historyFromMs !== undefined) {
                  const history = await reader.query(binding, { operation: 'history', metricId: col.historyMetricId, range: selectedRange }, reauthorize);
                  if (history && history.operation === 'history' && history.status === 'available' && history.series.length > 0) {
                    const divisor = oracle ? 1024 : 1024 ** 3, perBucketDim = new Map<string, Map<string, { value: number; time: number }>>();
                    for (const [sIdx, s] of history.series.entries()) {
                      const dimKey = s.dimension ?? `__series_${sIdx}`;
                      for (const pt of s.points) {
                        if (pt.value === null || !Number.isFinite(pt.value) || pt.value < 0 || pt.time < windowStartMs || pt.time > windowEndMs) continue;
                        const b = formatHourBucket(pt.time);
                        let dims = perBucketDim.get(b);
                        if (!dims) { dims = new Map(); perBucketDim.set(b, dims); }
                        const prev = dims.get(dimKey);
                        if (!prev || pt.time >= prev.time) dims.set(dimKey, { value: pt.value, time: pt.time });
                      }
                    }
                    for (const [b, dims] of perBucketDim) {
                      let sum = 0, maxTime = 0;
                      for (const e of dims.values()) { sum += e.value; if (e.time > maxTime) maxTime = e.time; }
                      buckets.set(b, { gb: sum / divisor, observedAt: maxTime });
                    }
                    if (buckets.size > 0) hasHistory = true;
                  }
                }
              } catch (hErr) { if (hErr instanceof ActorAuthenticationError) throw hErr; }
            }
            if (!hasHistory && snapshot.observedAt >= windowStartMs && snapshot.observedAt <= windowEndMs) buckets.set(formatHourBucket(snapshot.observedAt), { gb: liveGb, observedAt: snapshot.observedAt });
            results[idx] = { liveGb, buckets, hasHistory };
          } catch (err) {
            if (err instanceof ActorAuthenticationError) throw err;
            if (err instanceof Error && err.message === 'RESOURCE_FORBIDDEN' && instance_id !== null) throw err;
            results[idx] = { liveGb: null, buckets, hasHistory: false, reason: databaseSnapshotError(err) };
          }
        }
      }));

      let liveTotalGb = 0, liveSampledCount = 0, historyInstanceCount = 0, firstReason: string | undefined;
      const aggregated = new Map<string, { totalGb: number; instanceCount: number; observedAt: number }>();
      for (const item of results) {
        if (item.liveGb !== null) { liveTotalGb += item.liveGb; liveSampledCount += 1; }
        if (item.hasHistory) historyInstanceCount += 1;
        if (!firstReason && item.reason) firstReason = item.reason;
        for (const [b, pt] of item.buckets) {
          const ex = aggregated.get(b);
          if (!ex) aggregated.set(b, { totalGb: pt.gb, instanceCount: 1, observedAt: pt.observedAt });
          else { ex.totalGb += pt.gb; ex.instanceCount += 1; if (pt.observedAt > ex.observedAt) ex.observedAt = pt.observedAt; }
        }
      }
      const trend = [...aggregated.entries()].sort(([l], [r]) => l.localeCompare(r)).map(([time, e]) => ({ time, total_size_gb: e.totalGb, observed_at: new Date(e.observedAt).toISOString(), instance_count: e.instanceCount }));
      const available = liveSampledCount > 0 || trend.length > 0;
      const status = !available ? 'unavailable' : liveSampledCount === targetIds.length && historyInstanceCount === targetIds.length ? 'available' : 'partial';
      const reason = !available ? (firstReason ?? 'HERTZBEAT_CAPACITY_UNAVAILABLE') : historyInstanceCount < targetIds.length ? (firstReason ?? 'HERTZBEAT_HISTORY_UNAVAILABLE') : undefined;
      return reply.send({ source: 'hertzbeat', status, available, ...(reason ? { reason } : {}), current_total_gb: liveSampledCount > 0 ? liveTotalGb : null, sampled_instance_count: liveSampledCount, expected_instance_count: targetIds.length, trend });
    } catch (error: any) {
      if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'UNAUTHORIZED' });
      if (error instanceof Error && error.message === 'RESOURCE_FORBIDDEN') return reply.code(403).send({ error: '无权访问该实例' });
      return reply.code(500).send({ error: error.message });
    }
  });

  fastify.get('/api/dashboard/ai-stats', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const pool = dbConnection.getPool();
      if (!pool) return reply.code(500).send({ error: '数据库未连接' });
      const actor = (request as any).user;
      const breakdown: Record<string, number> = {}, by_profile: Record<string, number> = {}, by_lifecycle: Record<string, number> = {}, by_problem_status: Record<string, number> = {};
      let investigations_today_total = 0;
      const permSet = new Set<string>(Array.isArray(actor?.permissions) ? actor.permissions : []);
      const actorKind = actor?.principalKind ?? 'user';
      if (hasPermission(permSet, 'chat:view') && !(actorKind === 'service' && !actor?.resourceBoundary) && Number.isSafeInteger(actor?.userId)) {
        const [candidates] = await pool.execute(
          `SELECT i.id, i.profile_id, i.lifecycle, i.problem_status, i.external_source, i.scope_revision FROM investigations i
           WHERE i.created_at >= CURDATE() AND ((i.owner_kind = ? AND i.owner_id = ?) OR (? = 'user' AND EXISTS (
             SELECT 1 FROM investigation_members im WHERE im.investigation_id = i.id AND im.user_id = ? AND (im.expires_at IS NULL OR im.expires_at > NOW()))))`,
          [actorKind, actor.userId, actorKind, actor.userId],
        ) as any;
        const permitted = (candidates as any[]).filter(r => !(r.profile_id === 'system' && !hasPermission(permSet, 'config:view')) && !(r.external_source === 'hertzbeat' && !hasPermission(permSet, 'alert:view')));
        if (permitted.length > 0) {
          const ids = permitted.map(r => String(r.id));
          const refsByInv = new Map<string, Array<{ type: 'instance' | 'server' | 'network_device'; id: number }>>();
          const addRefs = (rows: any[]) => {
            for (const res of rows) {
              const id = String(res.investigation_id), list = refsByInv.get(id) ?? [];
              list.push({ type: res.resource_type, id: Number(res.resource_id) });
              refsByInv.set(id, list);
            }
          };
          addRefs(((await pool.execute(`SELECT investigation_id, resource_type, resource_id FROM investigation_resources WHERE investigation_id IN (${ids.map(() => '?').join(', ')})`, ids)) as any)[0]);
          const revised = permitted.filter(r => Number(r.scope_revision ?? 0) > 0).map(r => String(r.id));
          if (revised.length > 0) addRefs(((await pool.execute(`SELECT investigation_id, resource_type, resource_id FROM investigation_scope_resources WHERE investigation_id IN (${revised.map(() => '?').join(', ')})`, revised)) as any)[0]);
          const globalInst = !actor.resourceBoundary && hasPermission(permSet, 'instance:*');
          const canRead = (ref: { type: 'instance' | 'server' | 'network_device'; id: number }) => {
            if (!['instance', 'server', 'network_device'].includes(ref.type) || !Number.isSafeInteger(ref.id) || ref.id <= 0) return false;
            const reqPerm = ref.type === 'instance' ? 'instance:view' : ref.type === 'server' ? 'servers:view' : 'network_devices:view';
            return hasPermission(permSet, reqPerm) && canReadResource(actor, ref) && (ref.type !== 'instance' || Boolean(actor.instanceScopes?.[ref.id]) || globalInst);
          };
          for (const row of permitted) {
            if (!(refsByInv.get(String(row.id)) ?? []).every(canRead)) continue;
            investigations_today_total += 1;
            const p = String(row.profile_id || 'ops'), l = String(row.lifecycle || 'open'), ps = String(row.problem_status || 'unconfirmed');
            by_profile[p] = (by_profile[p] ?? 0) + 1; by_lifecycle[l] = (by_lifecycle[l] ?? 0) + 1;
            by_problem_status[ps] = (by_problem_status[ps] ?? 0) + 1; breakdown[`investigation_${p}`] = (breakdown[`investigation_${p}`] ?? 0) + 1;
          }
        }
      }
      return reply.send({ today_total: investigations_today_total, breakdown, investigations: { today_total: investigations_today_total, by_profile, by_lifecycle, by_problem_status }, legacy_analysis_today_total: 0, last_updated: new Date().toISOString() });
    } catch (error: any) { return reply.code(500).send({ error: error.message }); }
  });

  const retiredSource503 = async (_request: any, reply: any) => reply.code(503).send({ error: 'SOURCE_NOT_COLLECTED' });
  const retiredCutover409 = async (_request: any, reply: any) => reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER });

  fastify.get('/api/database/instances/:id/capacity/databases', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, retiredSource503);
  fastify.post('/api/database/instances/:id/capacity/collect', { preHandler: [verifyToken, requirePermission('instance:manage'), requireInstanceAccess('read-write')], handler: retiredCutover409 });
  fastify.post('/api/collector/start', { preHandler: [verifyToken, requirePermission('collector:manage'), requireUnrestrictedInstanceAccess(), requireWorker], handler: async (_req, reply) => reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER }) });
  fastify.post('/api/collector/stop', { preHandler: [verifyToken, requirePermission('collector:manage'), requireUnrestrictedInstanceAccess(), requireWorker], handler: async (_req, reply) => reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER }) });
  fastify.get('/api/collector/status', { preHandler: [verifyToken, requirePermission('collector:view')], handler: async (_request, reply) => reply.send({ source_contract: 'hertzbeat', enabled: false, running: false, tick_in_flight: false }) });

  fastify.get('/api/reports/stats', {
    preHandler: [verifyToken, requirePermission('report:view')],
    handler: async (request, reply) => {
      try { const { instanceIds, serverIds } = getReportAccessScope((request as any).user); return reply.send(await reportDatabaseService.getReportStats(instanceIds, serverIds)); }
      catch (error: any) { return reply.code(500).send({ error: error.message }); }
    },
  });

  fastify.get('/api/reports', {
    preHandler: [verifyToken, requirePermission('report:view')],
    handler: async (request, reply) => {
      try {
        const { type, instance_id, status, target_type, page = '1', limit = '20' } = request.query as any;
        return reply.send(await reportDatabaseService.getReportsByFilters({ type, instance_id: instance_id ? Number(instance_id) : undefined, status, target_type, limit: Number(limit), offset: (Number(page) - 1) * Number(limit) }, getReportAccessScope((request as any).user)));
      } catch { request.log.warn('REPORT_LIST_UNAVAILABLE'); return reply.code(503).send({ error: 'REPORT_LIST_UNAVAILABLE' }); }
    },
  });

  fastify.get('/api/reports/configs', {
    preHandler: [verifyToken, requirePermission('report:view')],
    handler: async (request, reply) => {
      try {
        const { target_type } = request.query as any;
        const configs = await reportConfigService.getConfigs(getReportAccessScope((request as any).user));
        const filtered = target_type === 'server' ? configs.filter((c: any) => c.server_id != null) : target_type === 'instance' ? configs.filter((c: any) => c.server_id == null) : configs;
        return reply.send(filtered.map((c: any) => {
          let next_run: string | null = null;
          try { next_run = new CronJob(c.cron, () => {}).nextDates(1)[0]?.toISO() ?? null; } catch { /* skip */ }
          return { ...c, next_run };
        }));
      } catch { return reply.code(503).send({ error: 'REPORT_CONFIG_LIST_UNAVAILABLE' }); }
    },
  });

  // 创建报表配置
  fastify.post('/api/reports/configs', {
    preHandler: [verifyToken, requirePermission('report:create')],
    handler: async (request, reply) => {
      try {
        const { name, cron, type, instance_id, server_id, format, enabled, notification_channel_ids } = request.body as any;
        if (!name || !cron || !type) return reply.code(400).send({ error: '缺少必要参数：name, cron, type' });
        if ((instance_id === undefined || instance_id === null) === (server_id === undefined || server_id === null)) return reply.code(400).send({ error: 'instance_id 或 server_id 必须且只能提供一个' });
        try { assertReportTarget({ type, instance_id, server_id }); } catch (err: any) { return reply.code(400).send({ error: err.message }); }
        if (server_id != null && !canReadResource((request as any).user, { type: 'server', id: server_id })) return reply.code(403).send({ error: '无权访问该服务器' });
        if (server_id != null && !(await serverDatabaseService.getServerById(Number(server_id)))) return reply.code(404).send({ error: '服务器不存在' });
        if (instance_id != null && !hasInstanceAccess((request as any).user, Number(instance_id), 'read-only')) return reply.code(403).send({ error: '无权访问该实例' });
        const validTypes = ['health', 'performance', 'slow_query', 'capacity', 'server_health'];
        if (!validTypes.includes(type)) return reply.code(400).send({ error: `无效的报表类型：${type}，有效值：${validTypes.join(', ')}` });
        const validFormats = ['html', 'pdf', 'md', 'json'];
        if (format && !validFormats.includes(format)) return reply.code(400).send({ error: `无效的输出格式：${format}，有效值：${validFormats.join(', ')}` });
        const channelIds = notification_channel_ids === undefined ? [] : notification_channel_ids;
        if (!Array.isArray(channelIds) || channelIds.length > 50 || !channelIds.every((id: unknown) => Number.isSafeInteger(id) && Number(id) > 0)) return reply.code(400).send({ error: 'notification_channel_ids 必须为最多 50 个正整数' });
        const uniqueChannelIds = [...new Set(channelIds.map(Number))];
        for (const chId of uniqueChannelIds) {
          const ch = await notificationDatabaseService.getChannelById(chId);
          if (!ch?.enabled) return reply.code(400).send({ error: `通知渠道不可用: ${chId}` });
        }
        const result = await reportConfigService.createConfig({ name, cron, type, instance_id: instance_id == null ? null : Number(instance_id), server_id: server_id == null ? undefined : Number(server_id), format: format || 'html', notification_channel_ids: uniqueChannelIds, enabled: enabled !== undefined ? enabled : true });
        return reply.send({ id: result.id, message: '创建成功' });
      } catch (error: any) {
        if (error instanceof ReportConfigCreateOutcomeUnknownError) return reply.code(409).send({ error: error.message, code: 'REPORT_CONFIG_CREATE_OUTCOME_UNKNOWN', retryable: false });
        if (error instanceof InvalidReportCronError) return reply.code(400).send({ error: error.message });
        return reply.code(500).send({ error: error.message });
      }
    },
  });

  // 更新报表配置
  fastify.put('/api/reports/configs/:id', {
    preHandler: [verifyToken, requirePermission('report:create')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) return reply.code(400).send({ error: '报表配置更新必须提供对象' });
        const body = request.body as UpdateReportConfigData, scope = getReportAccessScope((request as any).user);
        const existing = await reportConfigService.getConfigById(Number(id), scope);
        if (!existing) return reply.code(404).send({ error: '报表配置不存在' });
        const target = { type: body.type === undefined ? existing.type : body.type, instance_id: body.instance_id === undefined ? existing.instance_id : body.instance_id, server_id: body.server_id === undefined ? existing.server_id : body.server_id };
        if (body.enabled !== false || body.type !== undefined || body.instance_id !== undefined || body.server_id !== undefined) {
          try { assertReportTarget(target); } catch (err: any) { return reply.code(400).send({ error: err.message }); }
        }
        if (body.instance_id != null && !hasInstanceAccess((request as any).user, body.instance_id, 'read-only')) return reply.code(403).send({ error: '无权访问该实例' });
        if (target.server_id != null && !canReadResource((request as any).user, { type: 'server', id: target.server_id })) return reply.code(403).send({ error: '无权访问该服务器' });
        if (target.server_id != null && (body.server_id != null || body.enabled === true) && !(await serverDatabaseService.getServerById(Number(target.server_id)))) return reply.code(404).send({ error: '服务器不存在' });
        if (body.format) {
          const validFormats = ['html', 'pdf', 'md', 'json'];
          if (!validFormats.includes(body.format)) return reply.code(400).send({ error: `无效的输出格式：${body.format}，有效值：${validFormats.join(', ')}` });
        }
        let notificationChannelIds: number[] | undefined;
        if (body.notification_channel_ids !== undefined) {
          if (!Array.isArray(body.notification_channel_ids) || body.notification_channel_ids.length > 50 || !body.notification_channel_ids.every((c: unknown) => Number.isSafeInteger(c) && Number(c) > 0)) return reply.code(400).send({ error: 'notification_channel_ids 必须为最多 50 个正整数' });
          notificationChannelIds = [...new Set(body.notification_channel_ids.map((c: unknown) => Number(c)))] as number[];
          for (const chId of notificationChannelIds) {
            const ch = await notificationDatabaseService.getChannelById(chId);
            if (!ch?.enabled) return reply.code(400).send({ error: `通知渠道不可用: ${chId}` });
          }
        }
        const updated = await reportConfigService.updateConfig(Number(id), { name: body.name, cron: body.cron, type: body.type, instance_id: body.instance_id, server_id: body.server_id, format: body.format, notification_channel_ids: notificationChannelIds, enabled: body.enabled !== undefined ? body.enabled : undefined }, scope, existing);
        return updated ? reply.send({ message: '更新成功' }) : reply.code(400).send({ error: '没有可更新的字段' });
      } catch (error: any) {
        if (error instanceof ReportConfigTargetConflictError) return reply.code(409).send({ code: 'REPORT_CONFIG_TARGET_CONFLICT', error: error.message });
        if (error instanceof InvalidReportCronError) return reply.code(400).send({ error: error.message });
        return reply.code(500).send({ error: error.message });
      }
    },
  });

  fastify.delete('/api/reports/configs/:id', {
    preHandler: [verifyToken, requirePermission('report:create')],
    handler: async (request, reply) => {
      try {
        const configId = Number((request.params as any).id);
        const deleted = Number.isSafeInteger(configId) && configId > 0 && (await reportConfigService.deleteConfig(configId, getReportAccessScope((request as any).user)));
        return deleted ? reply.send({ message: '删除成功' }) : reply.code(404).send({ error: '报表配置不存在' });
      } catch (error: any) { return reply.code(500).send({ error: error.message }); }
    },
  });

  fastify.get('/api/reports/:id', {
    preHandler: [verifyToken, requirePermission('report:view')],
    handler: async (request, reply) => {
      const reportId = Number((request.params as { id: string }).id);
      if (!Number.isSafeInteger(reportId) || reportId <= 0) return reply.code(404).send({ error: '报表不存在' });
      try {
        const report = await reportDatabaseService.getReportById(reportId, getReportAccessScope((request as any).user));
        return report ? reply.send(report) : reply.code(404).send({ error: '报表不存在' });
      } catch { request.log.warn('REPORT_DETAIL_UNAVAILABLE'); return reply.code(503).send({ error: 'REPORT_DETAIL_UNAVAILABLE' }); }
    },
  });

  fastify.get('/api/reports/:id/notifications', {
    preHandler: [verifyToken, requirePermission('report:view')],
    handler: async (request, reply) => {
      const reportId = Number((request.params as { id: string }).id);
      if (!Number.isSafeInteger(reportId) || reportId <= 0) return reply.code(400).send({ error: '无效的报表 ID' });
      if (!(await reportDatabaseService.getReportById(reportId, getReportAccessScope((request as any).user)))) return reply.code(404).send({ error: '报表不存在' });
      return reply.send(await reportDatabaseService.getNotificationDeliveries(reportId));
    },
  });

  fastify.post('/api/reports/generate', {
    preHandler: [verifyToken, requirePermission('report:create')],
    handler: async (request, reply) => {
      try {
        const { type, instanceId: rawId, format = 'html' } = request.body as { type: string; instanceId: number | string; format?: string };
        const instanceId = typeof rawId === 'number' || (typeof rawId === 'string' && /^\d+$/.test(rawId)) ? Number(rawId) : NaN;
        if (!type || !Number.isSafeInteger(instanceId) || instanceId < 1) return reply.code(400).send({ error: '缺少必要参数：type, instanceId' });
        if (!hasInstanceAccess((request as any).user, instanceId, 'read-only')) return reply.code(403).send({ error: '无权访问该实例' });
        const validTypes = ['health', 'performance', 'slow_query', 'capacity'];
        if (!validTypes.includes(type)) return reply.code(400).send({ error: `无效的报表类型：${type}，有效值：${validTypes.join(', ')}` });
        const safeFormat = ['html', 'pdf', 'json', 'md', 'csv'].includes(format) ? format : 'html';
        const report = await reportService.generateReport(type as 'health' | 'performance' | 'slow_query' | 'capacity', instanceId, { format: safeFormat as 'pdf' | 'html' | 'json' | 'csv', actor: (request as any).user });
        return reply.send({ id: report.id, status: report.status, name: report.name });
      } catch (error: any) {
        if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
        if (error instanceof PolicyError) return reply.code(error.status).send({ error: error.code });
        if (error instanceof Error && error.message === 'METRIC_SOURCE_PENDING') return reply.code(422).send({ error: '当前指标来源尚未就绪，请等待正式指标发布后再生成。', reasonCode: 'METRIC_SOURCE_PENDING' });
        return reply.code(500).send({ error: error.message });
      }
    },
  });

  fastify.get('/api/reports/:id/download', {
    preHandler: [verifyToken, requirePermission('report:view')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any, { format } = request.query as { format?: 'pdf' | 'html' | 'json' | 'md' };
        const report = await reportDatabaseService.getReportById(Number(id), getReportAccessScope((request as any).user));
        if (!report) return reply.code(404).send({ error: '报表不存在' });
        const fmt = format || report.format;
        return reply.header('Content-Type', reportExporter.getFormatMimeType(fmt)).header('Content-Disposition', reportAttachmentDisposition(report.name, reportExporter.getExtension(fmt), Number(id))).send(await reportExporter.export(report, fmt));
      } catch { return reply.code(500).send({ error: 'INTERNAL_ERROR' }); }
    },
  });

  // 删除报表
  fastify.delete('/api/reports/:id', {
    preHandler: [verifyToken, requirePermission('report:create')],
    handler: async (request, reply) => {
      try {
        const reportId = Number((request.params as any).id);
        const deleted = Number.isSafeInteger(reportId) && reportId > 0 && (await reportDatabaseService.deleteReport(reportId, getReportAccessScope((request as any).user)));
        return deleted ? reply.send({ message: '删除成功' }) : reply.code(404).send({ error: '报表不存在' });
      } catch (error: any) { return reply.code(500).send({ error: error.message }); }
    },
  });

  fastify.get('/api/alert-engine/status', { preHandler: [verifyToken, requirePermission('alert:view')], handler: async (_req, reply) => reply.send({ running: false, enabled: false, source: 'hertzbeat' }) });
  fastify.post('/api/alert-engine/evaluate', {
    preHandler: [verifyToken, requirePermission('alert:manage'), requireUnrestrictedInstanceAccess()],
    handler: async (_req, reply) => { reply.header('Cache-Control', 'private, no-store'); return reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER }); },
  });

  function validateWebhookUrl(url: string): boolean {
    try {
      const h = new URL(url).hostname.toLowerCase();
      return !(h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h === '[::1]' || /^10\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h));
    } catch { return false; }
  }

  const notificationConfigError = (reply: any, res: { valid: false; code: string; field?: string; message: string }) =>
    reply.code(400).send({ error: res.message, reasonCode: res.code, ...(res.field ? { field: res.field } : {}) });

  fastify.get('/api/notification/channels', {
    preHandler: [verifyToken, requirePermission('notification:view')],
    handler: async (request, reply) => {
      try {
        const { enabled } = request.query as { enabled?: 'true' | 'false' };
        const enabledFilter = enabled === 'true' ? true : enabled === 'false' ? false : undefined;
        const actor = (request as any).user;
        const canManage = actor.username?.toLowerCase?.() === 'admin' || actor.roles?.includes?.('admin') === true || hasPermission(new Set<string>(Array.isArray(actor.permissions) ? actor.permissions : []), 'admin:*');
        if (!canManage && enabledFilter !== true) return reply.code(403).send({ error: '权限不足' });
        const channels = await notificationDatabaseService.getChannels(enabledFilter);
        return reply.send(canManage ? channels.map(ch => publicNotificationDto(ch as unknown as Record<string, unknown>)) : channels.map(({ id, name, type, enabled: en }) => ({ id, name, type, enabled: en })));
      } catch { return reply.code(500).send({ error: 'INTERNAL_ERROR' }); }
    },
  });

  fastify.post('/api/notification/channels', {
    preHandler: [verifyToken, requirePermission('admin:*')],
    handler: async (request, reply) => {
      try {
        const data = request.body as any;
        if (!data.name || !data.type || !data.config) return reply.code(400).send({ error: '缺少必要参数：name, type, config' });
        const val = validateNotificationChannelConfig(data.type, data.config, { allowEncryptedCredentials: false });
        if (val.valid === false) return notificationConfigError(reply, val);
        const config = val.config;
        if (typeof config.webhook_url === 'string' && config.webhook_url) {
          if (!config.webhook_url.startsWith('http://') && !config.webhook_url.startsWith('https://')) return reply.code(400).send({ error: 'webhook_url 必须以 http:// 或 https:// 开头' });
          if (!validateWebhookUrl(config.webhook_url)) return reply.code(400).send({ error: 'webhook_url 不允许指向内部/私有网络地址' });
        }
        const result = await notificationDatabaseService.createChannel({ name: data.name, type: data.type, config, enabled: data.enabled !== undefined ? data.enabled : true });
        return result.success ? reply.send({ id: result.channelId, message: '创建成功' }) : reply.code(400).send({ error: result.error });
      } catch { return reply.code(500).send({ error: 'INTERNAL_ERROR' }); }
    },
  });

  fastify.put('/api/notification/channels/:id', {
    preHandler: [verifyToken, requirePermission('admin:*')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any, data = request.body as any;
        if (data.type !== undefined && !isNotificationChannelType(data.type)) return reply.code(400).send({ error: '不支持的通知渠道类型', reasonCode: 'NOTIFICATION_CHANNEL_TYPE_INVALID', field: 'type' });
        const existing = data.config !== undefined || data.type !== undefined ? await notificationDatabaseService.getChannelById(Number(id)) : null;
        const valType = data.type ?? existing?.type;
        let config = data.config;
        if (data.config !== undefined && valType !== undefined) {
          const val = validateNotificationChannelConfig(valType, data.config, { partial: data.type === undefined || data.type === existing?.type, allowEncryptedCredentials: false });
          if (val.valid === false) return notificationConfigError(reply, val);
          config = val.config;
        }
        if (typeof config?.webhook_url === 'string' && config.webhook_url) {
          if (!config.webhook_url.startsWith('http://') && !config.webhook_url.startsWith('https://')) return reply.code(400).send({ error: 'webhook_url 必须以 http:// 或 https:// 开头' });
          if (!validateWebhookUrl(config.webhook_url)) return reply.code(400).send({ error: 'webhook_url 不允许指向内部/私有网络地址' });
        }
        const result = await notificationDatabaseService.updateChannel(Number(id), { name: data.name, type: data.type, config, enabled: data.enabled });
        return result.success ? reply.send({ message: '更新成功' }) : reply.code(400).send({ error: result.error });
      } catch { return reply.code(500).send({ error: 'INTERNAL_ERROR' }); }
    },
  });

  fastify.delete('/api/notification/channels/:id', {
    preHandler: [verifyToken, requirePermission('admin:*')],
    handler: async (request, reply) => {
      try {
        const res = await notificationDatabaseService.deleteChannel(Number((request.params as any).id));
        return res.success ? reply.send({ message: '删除成功' }) : reply.code(400).send({ error: res.error });
      } catch { return reply.code(500).send({ error: 'INTERNAL_ERROR' }); }
    },
  });

  fastify.post('/api/notification/channels/:id/test', {
    preHandler: [verifyToken, requirePermission('admin:*')],
    handler: async (request, reply) => {
      try {
        const ch = await notificationDatabaseService.getChannelById(Number((request.params as any).id));
        if (!ch) return reply.code(404).send({ error: '通知渠道不存在' });
        const testAlert = { id: 0, instance_id: null, alert_type: 'performance' as const, level: 'info' as const, title: '测试告警', message: '这是一条测试通知消息，请忽略。', metric_name: null, metric_value: null, threshold_value: null, tags: null, created_at: new Date(), instance_name: '测试实例', instance_host: null };
        const res = await notificationService.send(ch, notificationService.buildMessage(ch.type, testAlert, testAlert.instance_name));
        return res.success ? reply.send({ success: true, message: '测试消息发送成功' }) : reply.code(500).send({ success: false, error: res.error });
      } catch { return reply.code(500).send({ success: false, error: 'INTERNAL_ERROR' }); }
    },
  });

  registerDeliveryRoutes(fastify, { verifyToken, requirePermission });

  fastify.get('/api/notification/records', {
    preHandler: [verifyToken, requirePermission('notification:view')],
    handler: async (request, reply) => {
      try {
        const { alert_id, channel_id, status, limit = '50', offset = '0' } = request.query as any;
        if (status !== undefined && !['pending', 'sent', 'failed', 'suppressed'].includes(status)) return reply.code(400).send({ error: 'status 必须为 pending、sent、failed 或 suppressed' });
        return reply.send(await notificationDatabaseService.getRecords({ alert_id: alert_id ? Number(alert_id) : undefined, channel_id: channel_id ? Number(channel_id) : undefined, status: status || undefined, limit: Number(limit), offset: Number(offset) }, (request as any).user));
      } catch (error: any) { return reply.code(500).send({ error: error.message }); }
    },
  });

  fastify.get('/api/notification/dead-letters', {
    preHandler: [verifyToken, requirePermission('notification:view')],
    handler: async (request, reply) => {
      if (!notificationWorkflowStore) return reply.code(503).send({ error: '通知工作流尚未就绪' });
      try {
        const jobs = await notificationWorkflowStore.listDeadLetters(Number((request.query as { limit?: string }).limit ?? '50'));
        return reply.send(await deliveryStore.filterDeadLetters(jobs, (request as any).user));
      } catch (error: any) {
        if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'DELIVERY_AUTH' });
        if (error instanceof PolicyError) return reply.code(error.status).send({ error: error.code });
        return reply.code(500).send({ error: error.message });
      }
    },
  });

  fastify.get('/api/logs/availability', {
    preHandler: [verifyToken, requirePermission('log:view')],
    handler: async (request, reply) => {
      const q = request.query as Record<string, unknown>;
      const instanceId = typeof q.instanceId === 'string' && /^[1-9]\d*$/.test(q.instanceId) ? Number(q.instanceId) : 0;
      if (Object.keys(q).length !== 1 || !Number.isSafeInteger(instanceId) || instanceId <= 0) return reply.code(400).send({ error: '缺少必要参数：instanceId（正整数）' });
      if (!hasInstanceAccess((request as any).user, instanceId, 'read-only')) return reply.code(403).send({ error: '无权访问该实例' });
      try {
        const result = await databaseLogService.getAvailability(instanceId);
        const actor = await actorContextService.revalidateActor((request as any).user, String(request.id));
        if (!hasPermission(new Set(actor.permissions), 'log:view') || !hasInstanceAccess(actor, instanceId, 'read-only')) return reply.code(403).send({ error: '无权访问该实例' });
        void reply.header('Cache-Control', 'private, no-store');
        return reply.send(result);
      } catch (error) {
        return error instanceof ActorAuthenticationError ? reply.code(401).send({ error: '请重新登录' }) : reply.code(503).send({ error: 'LOG_AVAILABILITY_UNAVAILABLE' });
      }
    },
  });

  fastify.get('/api/logs', {
    preHandler: [verifyToken, requirePermission('log:view')],
    handler: async (request, reply) => {
      try {
        const { instanceId, level, startTime, endTime, limit, offset } = request.query as { instanceId: string; level?: string; startTime?: string; endTime?: string; limit?: string; offset?: string };
        if (!instanceId || isNaN(Number(instanceId)) || Number(instanceId) <= 0) return reply.code(400).send({ error: '缺少必要参数：instanceId（正整数）' });
        if (!hasInstanceAccess((request as any).user, Number(instanceId), 'read-only')) return reply.code(403).send({ error: '无权访问该实例' });
        return reply.send(await databaseLogService.getLogs(Number(instanceId), { level: level || undefined, startTime: startTime || undefined, endTime: endTime || undefined, limit: limit ? Number(limit) : 50, offset: offset ? Number(offset) : 0, strict: true }));
      } catch (error: any) { return reply.code(500).send({ error: error.message }); }
    },
  });

  fastify.get('/api/logs/stats', {
    preHandler: [verifyToken, requirePermission('log:view')],
    handler: async (request, reply) => {
      try {
        const { instanceId, hours } = request.query as { instanceId: string; hours?: string };
        if (!instanceId || isNaN(Number(instanceId)) || Number(instanceId) <= 0) return reply.code(400).send({ error: '缺少必要参数：instanceId（正整数）' });
        if (!hasInstanceAccess((request as any).user, Number(instanceId), 'read-only')) return reply.code(403).send({ error: '无权访问该实例' });
        const stats = await databaseLogService.getLogsStats(Number(instanceId), hours ? Number(hours) : 24);
        return stats ? reply.send(stats) : reply.code(500).send({ error: '获取日志统计失败' });
      } catch (error: any) { return reply.code(500).send({ error: error.message }); }
    },
  });

  fastify.get('/api/database/instances/:id/tables', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, retiredSource503);
  fastify.get('/api/database/instances/:id/tables/:tableName/describe', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, retiredSource503);
  fastify.get('/api/database/instances/:id/tables/:tableName/indexes', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, retiredSource503);

  registerIndexRoutes(fastify, {
    manage: [verifyToken, requirePermission('index:manage'), requireInstanceAccess()],
    view: [verifyToken, requirePermission('index:view'), requireInstanceAccess()],
  });

  const startWorkers = async (startup: WorkerStartup) => {
    if (!apiInitialized) throw new Error('API_INITIALIZATION_FAILED');
    stopWorkersPromise = undefined; stopWorkflow = undefined; cronManager = undefined; engine = undefined; dispatchAvailable = false;
    resumeAgentEngine();
    await initializeLeaderConnections(startup);
    await startup.assertOwned();
    startSessionCleanup();
    startWorkflowJobCleanup({ assertOwned: () => startup.assertOwned(), signal: startup.signal });
    console.log('🚀 正在启动 Agent Engine...');
    engine = await startup.step(() => getAgentEngine(), r => r.dispose?.() ?? Promise.resolve());
    await startup.assertOwned();
    await startup.step(() => engine!.start(), () => engine!.dispose?.() ?? Promise.resolve());
    console.log('🔌 Agent Engine 已启动: DirectAdapter');

    const workflowStore = new MysqlWorkflowStore(() => dbConnection.getPool() as any);
    notificationWorkflowStore = workflowStore;
    const workflowRegistry = new JobRegistry();
    if (!systemComposition) throw new Error('SYSTEM_COMPOSITION_NOT_INITIALIZED');
    const enqueueReportSchedule = async (availableAt = new Date()) => { await workflowStore.enqueue(createReportScheduleJob(availableAt)); };
    engine!.configureInvestigationExecutor?.(new InvestigationExecutor({
      pool: () => dbConnection.getPool(), providerForPurpose: createLLMProvider, toolsForActor: createActorBoundToolRegistry,
      systemToolsForInvestigation: systemComposition.toolsForInvestigation,
      budget: (b => ({ ...b, maxExecutionTokens: b.maxExecutionTokens ?? 128_000 }))(investigationBudgetConfiguration()),
      runtimeContext: investigationRuntimeConfiguration(),
    }));
    registerWorkflowHandlers(workflowRegistry, {
      ...(systemComposition.enabled ? { systemEventBridge: systemComposition.bridge } : {}),
      investigationEngine: getAgentEngine, databaseLogService,
      reportSchedule: { reportConfigService, serverReportService, reportService, enqueueReportSchedule, createOccurrenceStore: () => new MysqlReportOccurrenceStore(() => dbConnection.getPool() as any) },
      notificationDatabaseService, notificationService, reportDatabaseService,
    });
    const workflowRuntime = new BoundedWorkflowRuntime(workflowStore, workflowWorkerId, workflowConcurrency(), (job, ctx) => workflowStore.resourcesFor(job, ctx));
    stopWorkflow = async () => await workflowRuntime.shutdown();
    await startup.assertOwned();
    await startup.step(() => enqueueReportSchedule());
    await startup.assertOwned();
    configBackupScheduler.start();

    const cronProvider = await startup.step(createBootstrapLLMProvider);
    const cronExecutor = new CronExecutor(new AgentRunner(cronProvider), createCronToolRegistry, cronProvider);
    cronManager = new CronManager(cronJobService, cronExecutor, workflowStore, async (type, payload, runId, ctx) =>
      await workflowRegistry.executeWithResult({ id: runId, type, payload, attempts: 1, maxAttempts: 1, fencingToken: ctx?.fencingToken ?? 0 }, ctx) as import('./src/cron/cron-run-store.js').CronCompletion | undefined,
    () => startup.assertOwned());
    registerCronRunHandler(workflowRegistry, (runId, ctx) => cronManager!.executeRun(runId, ctx));
    instanceRemovalService.configure({ stopTasks: id => cronManager!.stopInstance(id), stopCollection: async () => undefined, closeConnections: id => databaseService.removeConnection(id) });
    for (const id of await instanceRemovalStore.pendingIds()) {
      await startup.assertOwned();
      const res = await instanceRemovalService.remove(id);
      if (!res.success) console.warn('[InstanceRemoval]', id, res.error, res.reasons);
    }
    await startup.step(() => cronManager!.start());

    const hertzBeatIncidentTracker = createHertzBeatIntegrationIncidentTracker();
    const hertzBeatSync = createDynamicHertzBeatEventSync(() => resolveHertzBeatEventOptions(startup.signal), startup.signal, {
      incidentTracker: hertzBeatIncidentTracker, pool: () => dbConnection.getPool(),
      inspectConfigState: () => hertzBeatRuntime.inspectConfigState(),
      readUnusableSourceId: async () => (await hertzBeatConfigService.loadStored().catch(() => null))?.sourceId ?? null,
    });
    const runHertzBeatSync = () => startup.assertOwned().then(() => hertzBeatSync.run()).catch(() => console.warn('HertzBeat event synchronization unavailable'));
    await startup.step(async () => {
      hertzBeatSyncTrigger.attach(runHertzBeatSync, startup.signal);
      hertzBeatTimer = setInterval(() => { hertzBeatSyncTrigger.poll(false); }, eventPollIntervalMs);
      hertzBeatTimer?.unref?.();
      hertzBeatUnsubscribe = hertzBeatRuntime.onChange(() => { hertzBeatSyncTrigger.poll(true); });
      hertzBeatSyncTrigger.poll(false);
    }, async () => {
      hertzBeatUnsubscribe?.(); hertzBeatUnsubscribe = undefined;
      if (hertzBeatTimer) clearInterval(hertzBeatTimer);
      hertzBeatTimer = undefined;
      await hertzBeatSyncTrigger.stop();
    });
    await startup.assertOwned();
  let workflowAdmission: Promise<void> | undefined;
  workflowTimer = setInterval(() => {
    if (startup.signal.aborted || workflowAdmission) return;
    workflowAdmission = startup.assertOwned()
      .then(() => {
        startup.signal.throwIfAborted();
        void workflowRuntime.runOnce((job, context) => workflowRegistry.execute(job, context))
          .then(result => { if (!startup.signal.aborted && result !== 'running' && result !== 'cancelled') dispatchAvailable = true; })
          .catch(() => { dispatchAvailable = false; console.error('[WorkerRuntime] WORKFLOW_TICK_FAILED'); });
      })
      .catch(() => { dispatchAvailable = false; console.error('[WorkerRuntime] WORKFLOW_TICK_FAILED'); })
      .finally(() => { workflowAdmission = undefined; });
  }, 1_000);
  };

  registerCronRoutes(fastify, verifyToken, () => (recovery.ready && dispatchAvailable ? cronManager : undefined));

  const port = await bindApiListener(fastify);
  try { await recovery.start(initializeApi, startWorkers); } catch (err) { await shutdown(); throw err; }
  if (recovery.state === 'standby') console.warn('[WorkerStartup] WORKER_LEASE_UNAVAILABLE: API-only standby; D1 does not auto-promote');
  initializeOracleClient();
  const os = getOracleClientStatus();
  console.log(`[Oracle] Runtime status: mode=${os.mode}${os.clientVersionString ? ` client=${os.clientVersionString}` : ''}${os.configurationError ? ' status=ORACLE_DRIVER_MODE_INVALID' : os.initializationError ? ' status=ORACLE_THICK_MODE_UNAVAILABLE' : ''}`);
  console.log(`🚀 服务器已启动：http://localhost:${port}`);
}

start().catch(err => { console.error('服务器启动失败:', err); process.exit(1); });
