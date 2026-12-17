/**
 * Slide - Database Operations API Server
 */
import 'dotenv/config';
import { drainWorkers } from './src/lifecycle/drain-workers.js';
import { registerIndexRoutes } from './src/index-routes.js';
import { createRegisteredInstanceLoader, listDatabasesOnDemand, probeInstanceOnDemand } from './src/on-demand-db.js';
import { evaluateSqlWritePolicy, isSqlWorkbenchWriteEnabled } from './src/approval-service.js';
import { resolveEffectiveTargetDatabase } from './src/security/sql-target-binding.js';
import { recordSshTrustRequest } from './src/security/ssh-trust-audit.js';
import { SystemEventWorkflow } from './src/investigations/system-event-workflow.js';
import { registerResourceIdentityRoutes } from './src/resources/resource-identity-routes.js';
import { managedDatabasesEnabled, managedPostgresEnabled, managedMysql84Enabled, isManagedMonitor } from './src/monitoring/hertzbeat/managed-bindings.js';
import { databaseMonitoringOnly } from './src/monitoring/hertzbeat/database-snapshots.js';
import { registerManagedDatabases } from './src/monitoring/hertzbeat/managed-routes.js';
import { registerHertzBeatMetricRoutes } from './src/monitoring/hertzbeat/routes.js';
import { registerHertzBeatConfigRoutes } from './src/monitoring/hertzbeat/config-routes.js';
import { registerHertzBeatInventoryRoutes } from './src/monitoring/hertzbeat/inventory-routes.js';
import {
  extractMonitorOverrides,
  InventoryActionError,
  managedInventoryService,
  type SyncOutcome,
} from './src/monitoring/hertzbeat/inventory-service.js';
import { hertzBeatRuntime } from './src/monitoring/hertzbeat/runtime.js';
import { readHertzBeatBindings } from './src/monitoring/hertzbeat/bindings.js';
import { registerHertzBeatEventRoutes } from './src/monitoring/hertzbeat/events-routes.js';
import { registerAlertListRoute } from './src/alert-list-route.js';
import { registerArchivedEventCutoverRoutes, registerEventReadRoutes } from './src/alert-event-access.js';
import { readHertzBeatReceiptConfig, registerHertzBeatReceiptIngest } from './src/monitoring/hertzbeat/delivery-receipts.js';
import { SLIDE_MONITORING_CUTOVER } from './src/monitoring/hertzbeat/cutover.js';
import { createDynamicHertzBeatEventSync, type HertzBeatEventOptions } from './src/monitoring/hertzbeat/events-sync.js';
import { createHertzBeatReader, readHertzBeatConnection, readOrigin } from './src/monitoring/hertzbeat/transport.js';
import { eventPollIntervalMs } from './src/monitoring/hertzbeat/events-source.js';
import { deliveryStore } from './src/workflows/delivery-store.js';
import { registerMaintenanceRoutes } from './src/maintenance-routes.js';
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
import { resourceMetricRead } from './src/monitoring/hertzbeat/resource-metric-read.js';
import { PolicyError } from './src/resources/policy-primitives.js';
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
import { notificationDatabaseService } from './src/notification-database-service.js';
import { notificationService } from './src/notification-service.js';
import { schemaService } from './src/schema-service.js';
import { schemaDatabaseService } from './src/schema-database-service.js';
import { analysisDispatchStore } from './src/analysis/analysis-runtime.js';
import { registerAnalysisDispatchHandler } from './src/analysis/analysis-dispatch-handler.js';
import { authorizeAnalysisRequest, analysisConfigurationVersion } from './src/analysis/analysis-identity.js';
import { createAnalysisRecoveryJob, registerAnalysisRecoveryHandler } from './src/analysis/analysis-recovery-schedule.js';
import { maintenanceWindowService } from './src/maintenance-window-service.js';
import { aiAnalysisDatabaseService } from './src/ai-analysis-database-service.js';
import { analysisAccessSql, canReadAnalysis } from './src/analysis/analysis-access.js';
import { aiAnalysisConfigService } from './src/ai-analysis-config-service.js';
import { getAgentGreeting } from './src/agent-service.js';
import { scoringConfigService } from './src/scoring-config-service.js';
import { brandingConfigService } from './src/branding-config-service.js';
import { consistencyChecker } from './src/consistency-checker.js';
import { userPreferenceService } from './src/user-preference-service.js';
import { assertReportTarget } from './src/report-target.js';
import { resourceService, canReadResource } from './src/resources/resource-service.js';
import { capabilityService } from './src/resources/capability-service.js';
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
import { agentSecurityPolicyService } from './src/security/agent-security-policy-service.js';
import { registerNetworkDeviceRoutes } from './src/network-devices/network-device-routes.js';
import { configBackupScheduler } from './src/network-devices/config-backup-scheduler.js';
import { registerResourceRoutes } from './src/resources/resource-routes.js';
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
    onCompleted: async (
      approval: { operation_id: string | null; id: number },
      result: { success: boolean; error?: string; auditStatus?: 'failed'; auditError?: string },
      executed: boolean,
    ) => {
      if (approval.operation_id) {
        const reasonCode = result.success
          ? result.auditStatus === 'failed'
            ? 'APPROVAL_EXECUTION_SUCCEEDED_AUDIT_FAILED'
            : executed
              ? 'APPROVAL_EXECUTION_SUCCEEDED'
              : 'APPROVAL_GRANTED'
          : 'APPROVAL_EXECUTION_FAILED';
        const metadata = result.success
          ? {
            approvalRequestId: approval.id,
            ...(result.auditStatus ? { auditStatus: result.auditStatus, auditError: result.auditError } : {}),
          }
          : { approvalRequestId: approval.id, error: result.error ?? 'execution_failed' };
        await operationService.transition(
          approval.operation_id,
          result.success ? 'succeeded' : 'failed',
          reasonCode,
          actorId,
          metadata,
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
  const hertzBeatConnection = readHertzBeatConnection();
  if (managedDatabasesEnabled() && !hertzBeatConnection && !(await hertzBeatRuntime.isDbSingleSourceActive())) throw new Error('HERTZBEAT_MONITORING_SOURCE_REQUIRED');
  const hertzBeatEventOptions = hertzBeatConnection && {
    sourceId: hertzBeatConnection.sourceId,
    reader: createHertzBeatReader(hertzBeatConnection),
    bindings: readHertzBeatBindings(),
    sourceUiOrigin: readOrigin(process.env.SLIDE_HERTZBEAT_ADMIN_UI_ORIGIN, false),
    pool: () => dbConnection.getPool(),
  };
  const resolveHertzBeatEventOptions = async (signal?: AbortSignal): Promise<HertzBeatEventOptions | undefined> => {
    const runtime = await hertzBeatRuntime.resolve();
    if (!runtime) return undefined;
    return {
      sourceId: runtime.sourceId,
      sourceKey: `${runtime.sourceId}|${runtime.apiOrigin ?? ''}`,
      sourceUiOrigin: runtime.uiOrigin,
      reader: runtime.createReader(signal),
      bindings: await runtime.bindings(),
      dynamicBindings: true,
      pool: () => dbConnection.getPool(),
      signal,
    };
  };
  let hertzBeatTimer: ReturnType<typeof setInterval> | undefined;
  let hertzBeatRun: Promise<unknown> | undefined;
  let hertzBeatUnsubscribe: (() => void) | undefined;
  let stopWorkersPromise: Promise<void> | undefined;
  const waitForDrain = async (stop: () => Promise<boolean>) => {
    // A bounded shutdown result of false is NOT permission to replace a worker.
    while (!await stop()) { /* wait for the same quarantined runtime */ }
  };
  const stopWorkers = () => stopWorkersPromise ??= (async () => {
    dispatchAvailable = false;
    notificationWorkflowStore = undefined;
    if (workflowTimer) clearInterval(workflowTimer);
    hertzBeatUnsubscribe?.();
    hertzBeatUnsubscribe = undefined;
    if (hertzBeatTimer) clearInterval(hertzBeatTimer);
    hertzBeatTimer = undefined;
    await drainWorkers([
      { name: 'hertzbeat-events', stop: () => hertzBeatRun },
      { name: 'session-cleanup', stop: () => stopSessionCleanup() },
      { name: 'prompt-watch', stop: () => promptManager.stopWatch() },
      { name: 'maintenance', stop: () => maintenanceWindowService.stopCacheRefresh() },
      { name: 'config-backup', stop: () => configBackupScheduler.stop() },
      { name: 'cron', stop: () => cronManager?.stop() },
      { name: 'agent-engine', stop: () => disposeAgentEngine() },
      { name: 'workflow', stop: () => stopWorkflow && waitForDrain(stopWorkflow) },
    ], event => console.info('[WorkerDrain]', JSON.stringify(event)));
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
      const allowCachedRead = request.method === 'GET' || request.method === 'HEAD';
      try { await recovery.assertOwned({ allowCachedRead }); }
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

  databaseService.enableOnDemandConnections(createRegisteredInstanceLoader());
  apiInitialized = true;
  };

  const initializeLeaderConnections = async (startup: WorkerStartup) => {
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

  // 手动触发容量采集（已退役：监控采集统一由 HertzBeat 承担）
  fastify.post('/api/monitor/collect-capacity', {
    config: { rateLimit: expensiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('collector:manage'), requireUnrestrictedInstanceAccess(), requireWorker],
  }, async (_request, reply) => {
    return reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER });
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
  await registerNetworkDeviceRoutes(fastify, verifyToken);
  const readHertzBeatOverview = registerHertzBeatMetricRoutes(fastify, verifyToken, {
    connection: hertzBeatConnection,
    eventOptions: hertzBeatEventOptions,
    resolveRuntime: () => hertzBeatRuntime.resolve(),
    onConfigChange: (listener) => hertzBeatRuntime.onChange(listener),
    poolProvider: () => dbConnection.getPool(),
  });
  registerHertzBeatConfigRoutes(fastify, verifyToken);
  registerHertzBeatInventoryRoutes(fastify, verifyToken);
  await registerResourceRoutes(fastify, verifyToken, undefined, undefined, readHertzBeatOverview);
  const hertzBeatReceiptConfig = readHertzBeatReceiptConfig();
  registerHertzBeatEventRoutes(fastify, verifyToken, () => resolveHertzBeatEventOptions(), undefined, hertzBeatReceiptConfig,
    process.env.SLIDE_HERTZBEAT_RECEIPTS_READ === 'true');
  await registerAlertListRoute(fastify, verifyToken);
  await registerEventReadRoutes(fastify, verifyToken);
  await registerArchivedEventCutoverRoutes(fastify, verifyToken);
  if (hertzBeatReceiptConfig) {
    registerHertzBeatReceiptIngest(
      fastify,
      async () => (await hertzBeatRuntime.resolve())?.sourceId,
      () => dbConnection.getPool(),
      hertzBeatReceiptConfig,
    );
  }
  const observePlatformQueue = () => new MysqlWorkflowStore(() => dbConnection.getPool() as any).observeQueue();
  await installPlatformObservation(fastify, verifyToken, undefined, observePlatformQueue, () => systemComposition!.observation());
  registerPlatformStatusRoutes(fastify, verifyToken, observePlatformQueue, async () => {
    const runtime = await hertzBeatRuntime.resolve();
    if (!runtime) return undefined;
    return { sourceId: runtime.sourceId, reader: runtime.reader, pool: () => dbConnection.getPool() };
  }, () => ({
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

  // 监控指标（统一由 HertzBeat 提供）
  fastify.get('/api/metrics/:instanceId', { preHandler: [verifyToken, requirePermission('metric:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    const { instanceId } = request.params as any;
    try {
      const metrics = await resourceMetricRead((request as any).user,{type:'instance',id:Number(instanceId)});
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
      const bodyError = warnUnknown(data, ['name','environment','db_type','host','port','username','password','database_name','max_connections','connection_timeout_ms','description','tags','created_by','hertzbeat_collection_interval','hertzbeat_monitor_host','hertzbeat_monitor_port'], 'POST /api/database/instances');
      if (bodyError) return reply.code(400).send(bodyError);
      const { stripped, overrides } = extractMonitorOverrides(data);
      const dbSingleSource = await hertzBeatRuntime.isDbSingleSourceActive().catch(() => false);
      if (!dbSingleSource) {
        if (managedPostgresEnabled() && stripped.db_type === 'postgresql') return reply.code(409).send({ error: 'MANAGED_POSTGRES_CREATE_REQUIRED' });
        if (managedMysql84Enabled() && stripped.db_type === 'mysql') return reply.code(409).send({ error: 'MANAGED_MONITOR_CREATE_REQUIRED' });
      }
      if (overrides.monitorHost) {
        const port = overrides.monitorPort ?? Number(stripped.port ?? 3306);
        await managedInventoryService.assertMonitorHostAllowed('instance', overrides.monitorHost, Number.isInteger(port) && port > 0 ? port : 3306, typeof stripped.db_type === 'string' ? stripped.db_type : undefined);
      }
      const result = await instanceDatabaseService.createInstance(stripped as any, undefined, { allowManagedMysql: dbSingleSource });
      if (result.success) {
        const sync = await managedInventoryService.syncInstanceCreate(result.instanceId!, overrides).catch((): SyncOutcome => ({ synced: false, syncStatus: 'none' }));
        return reply.send({ id: result.instanceId, message: '创建成功', ...(sync.syncStatus !== 'none' || sync.warning ? { hertzbeat: sync } : {}) });
      } else {
        return reply.code(400).send({ error: result.error });
      }
    } catch (error: any) {
      if (error instanceof InventoryActionError) return reply.code(error.status).send({ error: error.code });
      if (['MONITOR_HOST_INVALID', 'MONITOR_PORT_INVALID', 'MONITOR_INTERVAL_INVALID'].includes(error?.message)) {
        return reply.code(400).send({ error: error.message });
      }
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
      const bodyError = warnUnknown(data, ['name','environment','db_type','host','port','username','password','database_name','max_connections','connection_timeout_ms','description','tags','hertzbeat_collection_interval','hertzbeat_monitor_host','hertzbeat_monitor_port'], 'PUT /api/database/instances/:id');
      if (bodyError) return reply.code(400).send(bodyError);
      const { stripped, overrides } = extractMonitorOverrides(data);
      const instId = Number(id);
      if (await databaseMonitoringOnly(instId)) {
        const current = await instanceDatabaseService.getPublicConnectionMetadata(instId);
        if (!current || (['host', 'port', 'database_name', 'db_type'] as const).some(key =>
          stripped[key] !== undefined && String(stripped[key] ?? '') !== String(current[key] ?? ''))) {
          return reply.code(409).send({ error: 'MANAGED_MONITOR_IDENTITY_LOCKED' });
        }
      }
      if (overrides.monitorHost) {
        const current = await instanceDatabaseService.getInstanceById(instId);
        const fallbackPort = overrides.monitorPort === null
          ? Number(stripped.port ?? current?.port ?? 3306)
          : Number(stripped.port ?? current?.hertzbeat_monitor_port ?? current?.port ?? 3306);
        const port = overrides.monitorPort ?? fallbackPort;
        await managedInventoryService.assertMonitorHostAllowed('instance', overrides.monitorHost, Number.isInteger(port) && port > 0 ? port : 3306, typeof stripped.db_type === 'string' ? stripped.db_type : current?.db_type);
      }
      const result = await instanceDatabaseService.updateInstance(instId, stripped as any);
      if (result.success) {
        if (['host', 'port', 'username', 'password', 'database_name', 'db_type'].some(k => stripped && Object.prototype.hasOwnProperty.call(stripped, k))) {
          await databaseService.removeConnection(instId).catch(() => undefined);
        }
        const credentialsChanged = typeof stripped.password === 'string' && stripped.password.trim().length > 0;
        const monitorRelevantChanged = credentialsChanged || overrides.hasOverrideChange || ['host', 'port', 'username', 'database_name', 'db_type'].some(k => Object.prototype.hasOwnProperty.call(stripped, k));
        const sync = await managedInventoryService.syncInstanceUpdate(instId, { overrides, credentialsChanged, monitorRelevantChanged }).catch((): SyncOutcome => ({ synced: false, syncStatus: 'none' }));
        reply.send({ message: '更新成功', ...(sync.syncStatus !== 'none' || sync.warning || sync.bindingKeyRotated ? { hertzbeat: sync } : {}) });
      } else {
        reply.code(result.error === 'MANAGED_MONITOR_IDENTITY_LOCKED' ? 409 : 400).send({ error: result.error });
      }
    } catch (error: any) {
      if (error instanceof InventoryActionError) return reply.code(error.status).send({ error: error.code });
      if (['MONITOR_HOST_INVALID', 'MONITOR_PORT_INVALID', 'MONITOR_INTERVAL_INVALID'].includes(error?.message)) {
        return reply.code(400).send({ error: error.message });
      }
      reply.code(500).send({ error: '更新实例失败：' + error.message });
    }
  });

  // 删除实例
  fastify.delete('/api/database/instances/:id', { preHandler: [verifyToken, requirePermission('instance:delete'), requireInstanceAccess('admin')], schema: { response: { 200: InstanceRemovalResponseSchema, 400: InstanceRemovalResponseSchema, 404: InstanceRemovalResponseSchema, 409: InstanceRemovalResponseSchema, 503: InstanceRemovalResponseSchema } } }, async (request, reply) => {
    try {
      const instId = Number((request.params as any).id);
      const query = (request.query ?? {}) as { deleteRemote?: string; forceLocal?: string };
      const deleteRemote = query.deleteRemote !== 'false';
      const forceLocal = query.forceLocal === 'true';
      if (await isManagedMonitor(instId) && !(await hertzBeatRuntime.isDbSingleSourceActive().catch(() => false))) {
        return reply.code(409).send({ error: 'MANAGED_MONITOR_RETIRE_REQUIRED', lifecycle_state: 'deleting' });
      }
      const result = await managedInventoryService.deleteInstance(
        instId,
        { deleteRemote, forceLocal },
        (targetId) => instanceDatabaseService.deleteInstance(targetId),
      );
      if (result.success) {
        return reply.send({ message: '删除成功', lifecycle_state: result.state ?? 'deleted' });
      } else {
        const code = result.statusCode === 400 || result.statusCode === 404 || result.statusCode === 409 || result.statusCode === 503 ? result.statusCode : 409;
        return reply.code(code).send({ error: result.error, lifecycle_state: result.state ?? 'deleting', reasons: result.reasons ?? [] });
      }
    } catch (error: any) {
      return reply.code(503).send({ error: 'INSTANCE_REMOVAL_FAILED', lifecycle_state: 'deleting' });
    }
  });

  // 按需探测并刷新实例连通性与版本（执行完毕立即释放短连接，不建立常驻连接池）
  fastify.post('/api/database/instances/:id/reload', { preHandler: [verifyToken, requirePermission('instance:manage'), requireInstanceAccess('read-write')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const instance = await instanceDatabaseService.getInstanceById(Number(id));
      if (!instance) {
        return reply.code(404).send({ error: '实例不存在' });
      }
      if (instance.lifecycle_state && instance.lifecycle_state !== 'available') return reply.code(410).send({ error: 'INSTANCE_REMOVED', lifecycle_state: instance.lifecycle_state });
      const probe = await probeInstanceOnDemand(Number(id));
      if (probe.connected) {
        return reply.send({
          success: true,
          message: '按需连接探测成功',
          version: probe.version,
        });
      }
      return reply.code(500).send({ success: false, error: '连接建立失败' });
    } catch (error: any) {
      if (error?.message === 'INSTANCE_PASSWORD_MISSING') return reply.code(400).send({ error: '实例未设置密码' });
      if (error?.message === 'INSTANCE_REMOVED') return reply.code(410).send({ error: 'INSTANCE_REMOVED' });
      reply.code(500).send({ error: '重载连接失败：' + error.message });
    }
  });

  // Test a persisted target with the password supplied for this probe only.
  fastify.post('/api/database/instances/:id/test-connection', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('instance:manage'), requireInstanceAccess('read-only')],
  }, async (request, reply) => {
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
      const bodyError = warnUnknown(data, ['host','port','label','environment','os_type','credential_type','credential_username','credential_value','host_key_fingerprint','ssh_trust_mode','created_by','hertzbeat_collection_interval','hertzbeat_monitor_host','hertzbeat_monitor_port'], 'POST /api/servers');
      if (bodyError) return reply.code(400).send(bodyError);
      const { stripped, overrides } = extractMonitorOverrides(data);
      if (!stripped.host) return reply.code(400).send({ error: '缺少必填字段：host' });
      if (!stripped.os_type) return reply.code(400).send({ error: '缺少必填字段：os_type' });
      if (!stripped.credential_type) return reply.code(400).send({ error: '缺少必填字段：credential_type' });
      if (!stripped.credential_username) return reply.code(400).send({ error: '缺少必填字段：credential_username' });
      if (!stripped.credential_value) return reply.code(400).send({ error: '缺少必填字段：credential_value' });
      if (overrides.monitorHost) {
        const port = overrides.monitorPort ?? Number(stripped.port ?? 22);
        await managedInventoryService.assertMonitorHostAllowed('server', overrides.monitorHost, Number.isInteger(port) && port > 0 ? port : 22);
      }
      if (stripped.credential_type === 'key') await recordSshTrustRequest(Number((request as any).user?.userId), 'server', String(stripped.host), stripped.ssh_trust_mode as any);
      const result = await serverDatabaseService.createServer(stripped as any);
      if (result.success) {
        const sync = await managedInventoryService.syncServerCreate(result.serverId!, overrides).catch((): SyncOutcome => ({ synced: false, syncStatus: 'none' }));
        return reply.send({ id: result.serverId, message: '创建成功', ...(sync.syncStatus !== 'none' || sync.warning ? { hertzbeat: sync } : {}) });
      } else {
        return reply.code(400).send({ error: result.error });
      }
    } catch (error: any) {
      if (error?.name === 'InventoryActionError' && typeof error?.status === 'number') return reply.code(error.status).send({ error: error.code });
      if (['MONITOR_HOST_INVALID', 'MONITOR_PORT_INVALID', 'MONITOR_INTERVAL_INVALID'].includes(error?.message)) {
        return reply.code(400).send({ error: error.message });
      }
      return reply.code(500).send({ error: '创建服务器失败：' + error.message });
    }
  });

  // 更新服务器
  fastify.put('/api/servers/:id', { preHandler: [verifyToken, requirePermission('servers:manage')] }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const data = request.body as any;
      const bodyError = warnUnknown(data, ['host','port','label','environment','os_type','credential_type','credential_username','credential_value','host_key_fingerprint','ssh_trust_mode','collection_enabled','hertzbeat_collection_interval','hertzbeat_monitor_host','hertzbeat_monitor_port'], 'PUT /api/servers/:id');
      if (bodyError) return reply.code(400).send(bodyError);
      const { stripped, overrides } = extractMonitorOverrides(data);
      const serverId = Number(id);
      if (overrides.monitorHost) {
        const current = await serverDatabaseService.getServerById(serverId);
        const fallbackPort = overrides.monitorPort === null
          ? Number(stripped.port ?? current?.port ?? 22)
          : Number(stripped.port ?? current?.hertzbeat_monitor_port ?? current?.port ?? 22);
        const port = overrides.monitorPort ?? fallbackPort;
        await managedInventoryService.assertMonitorHostAllowed('server', overrides.monitorHost, Number.isInteger(port) && port > 0 ? port : 22);
      }
      if (stripped.ssh_trust_mode === 'insecure' && (stripped.credential_type ?? (await serverDatabaseService.getServerById(serverId))?.credential_type) === 'key') {
        await recordSshTrustRequest(Number((request as any).user?.userId), 'server', String(id), stripped.ssh_trust_mode as any);
      }
      const result = await serverDatabaseService.updateServer(serverId, stripped as any);
      if (result.success) {
        const credentialsChanged = typeof stripped.credential_value === 'string' && stripped.credential_value.length > 0;
        const monitorRelevantChanged = credentialsChanged || overrides.hasOverrideChange || ['host', 'port', 'os_type', 'credential_type', 'credential_username'].some(k => Object.prototype.hasOwnProperty.call(stripped, k));
        const sync = await managedInventoryService.syncServerUpdate(serverId, { overrides, credentialsChanged, monitorRelevantChanged }).catch((): SyncOutcome => ({ synced: false, syncStatus: 'none' }));
        return reply.send({ message: '更新成功', ...(sync.syncStatus !== 'none' || sync.warning || sync.bindingKeyRotated ? { hertzbeat: sync } : {}) });
      } else {
        return reply.code(result.error === 'MANAGED_MONITOR_IDENTITY_LOCKED' ? 409 : 400).send({ error: result.error });
      }
    } catch (error: any) {
      if (error?.name === 'InventoryActionError' && typeof error?.status === 'number') return reply.code(error.status).send({ error: error.code });
      if (['MONITOR_HOST_INVALID', 'MONITOR_PORT_INVALID', 'MONITOR_INTERVAL_INVALID'].includes(error?.message)) {
        return reply.code(400).send({ error: error.message });
      }
      reply.code(500).send({ error: '更新服务器失败：' + error.message });
    }
  });

  // 删除服务器
  fastify.delete('/api/servers/:id', { preHandler: [verifyToken, requirePermission('servers:manage')] }, async (request, reply) => {
    try {
      const serverId = Number((request.params as any).id);
      const query = (request.query ?? {}) as { deleteRemote?: string; forceLocal?: string };
      const result = await managedInventoryService.deleteServer(
        serverId,
        { deleteRemote: query.deleteRemote !== 'false', forceLocal: query.forceLocal === 'true' },
        (targetId) => serverDatabaseService.deleteServer(targetId),
      );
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
        reply.code(result.statusCode ?? 400).send({ error: result.error, ...(result.forceLocalAllowed ? { forceLocalAllowed: true } : {}) });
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
      await managedInventoryService.syncServerUpdate(Number(id), {
        credentialsChanged: true,
        monitorRelevantChanged: true,
      }).catch(() => undefined);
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

  // SQL 工作台按需执行（只读查询直接执行；受支持低风险写入需读写权限与策略授权；高危/DDL 强制确认审批）
  fastify.post('/api/database/instances/:id/execute', {
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('instance:query'), requireInstanceAccess('read-only')],
  }, async (request, reply) => {
    try {
      const { id } = request.params as any;
      const check = strictBody(request.body as Record<string, unknown>,
          ['sql', 'database', 'policy_write'], 'POST /api/database/instances/:id/execute');
      if (check.error) return reply.code(400).send(check.error);
      const { sql, database, policy_write } = check.body as { sql?: string; database?: string; policy_write?: boolean };
      if (!sql) return reply.code(400).send({ error: '缺少参数：sql' });

      const targetInstanceId = Number(id);
      const instance = await instanceDatabaseService.getInstanceById(targetInstanceId);
      if (!instance) return reply.code(404).send({ error: '实例不存在' });
      const classification = classifySql(String(sql), instance.db_type);
      const user = (request as any).user;
      const rawIdempotency = request.headers['idempotency-key'];
      const idempotencyKey = typeof rawIdempotency === 'string' && rawIdempotency.length <= 128
        ? rawIdempotency
        : randomUUID();

      if (classification.commandType !== 'read') {
        if (
          classification.reasonCode === 'MULTI_STATEMENT'
          || ['transaction', 'session', 'procedure'].includes(classification.commandType)
          || classification.commandType === 'unknown'
        ) {
          return reply.code(400).send({
            reasonCode: 'SQL_STATEMENT_NOT_ALLOWED',
            classification: classification.commandType,
            detail: classification.reasonCode,
            error: `不允许执行该类型 SQL（${classification.reasonCode === 'UNCLASSIFIED' ? classification.commandType : classification.reasonCode}）`,
          });
        }
        const resolvedTargetDatabase = resolveEffectiveTargetDatabase(
          instance.db_type,
          instance.database_name,
          instance.username,
          typeof database === 'string' ? database : undefined,
        );
        const policy = evaluateSqlWritePolicy(String(sql), instance.db_type, resolvedTargetDatabase);
        if (!isSqlWorkbenchWriteEnabled(instance.db_type)) {
          return reply.code(403).send({
            reasonCode: 'SQL_WORKBENCH_WRITE_DISABLED',
            classification: classification.commandType,
            riskLevel: policy.deterministicRisk,
            error: `当前数据库类型（${instance.db_type}）尚未开放工作台写入，请仅使用只读查询或通过受控变更流程处理`,
          });
        }
        if (policy_write === true) {
          if (!hasInstanceAccess(user, targetInstanceId, 'read-write')) {
            return reply.code(403).send({ error: '无权以读写级别访问该实例' });
          }
          if (policy.eligibleLowRiskPolicy && policy.deterministicRisk === 'low') {
            const operation = await operationService.create({
              actorId: user.userId,
              origin: 'sql-console',
              resource: { type: 'database-instance', id: String(targetInstanceId) },
              commandType: classification.commandType,
              risk: 'low',
              idempotencyKey,
              correlationId: user.requestId,
            });
            if (operation.state !== 'queued') {
              return reply.code(409).send({ reasonCode: 'OPERATION_ALREADY_EXISTS', operationId: operation.id, state: operation.state });
            }
            await operationService.transition(operation.id, 'claimed', 'POLICY_WRITE_CLAIMED', user.userId, { policyVersion: policy.policyVersion });
            await operationService.transition(operation.id, 'running', 'POLICY_WRITE_STARTED', user.userId, { policyVersion: policy.policyVersion });
            const outcome = await approvalService.executePolicyAuthorizedWrite({
              instance_id: targetInstanceId,
              db_type: instance.db_type,
              sql_text: String(sql),
              actor_id: user.userId,
              username: user.username,
              ip_address: request.ip,
              target_database: typeof database === 'string' ? database : undefined,
              operation_id: operation.id,
            });
            if (outcome.request_id) await operationService.setApproval(operation.id, outcome.request_id).catch(() => undefined);
            if (outcome.execution_result?.executionState === 'unknown') {
              await operationService.transition(operation.id, 'unknown', 'POLICY_WRITE_OUTCOME_UNKNOWN', user.userId, { error: outcome.error }).catch(() => undefined);
              return reply.code(409).send({
                ...outcome.execution_result,
                approvalRequestId: outcome.request_id,
                authorizationSource: 'policy_low_risk',
                policyVersion: policy.policyVersion,
                operationId: operation.id,
                correlationId: user.requestId,
              });
            }
            const auditFailed = outcome.auditStatus === 'failed' || outcome.execution_result?.auditStatus === 'failed';
            const auditError = outcome.auditError ?? outcome.execution_result?.auditError;
            await operationService.transition(
              operation.id,
              outcome.success ? 'succeeded' : 'failed',
              outcome.success
                ? (auditFailed ? 'POLICY_WRITE_SUCCEEDED_AUDIT_FAILED' : 'POLICY_WRITE_SUCCEEDED')
                : 'POLICY_WRITE_FAILED',
              user.userId,
              outcome.success
                ? {
                  rowCount: outcome.execution_result?.rowCount ?? 0,
                  durationMs: outcome.execution_result?.duration_ms ?? 0,
                  ...(outcome.request_id ? { approvalRequestId: outcome.request_id } : {}),
                  ...(auditFailed ? { auditStatus: 'failed', auditError: auditError ?? 'AUDIT_LOG_FAILED', reconciliationRequired: true } : {}),
                }
                : {
                  error: outcome.error ?? 'execution_failed',
                  ...(outcome.request_id ? { approvalRequestId: outcome.request_id } : {}),
                  ...(auditFailed ? { auditStatus: 'failed', auditError: auditError ?? 'AUDIT_LOG_FAILED', reconciliationRequired: true } : {}),
                },
            );
            if (!outcome.success) {
              return reply.code(400).send({
                ...(outcome.execution_result ?? { success: false, error: outcome.error }),
                ...(auditFailed ? { auditStatus: 'failed', auditError: auditError ?? 'AUDIT_LOG_FAILED', reconciliationRequired: true } : {}),
                approvalRequestId: outcome.request_id,
                authorizationSource: 'policy_low_risk',
                policyVersion: policy.policyVersion,
                operationId: operation.id,
              });
            }
            return reply.send({
              ...(outcome.execution_result ?? { success: true }),
              ...(auditFailed ? { auditStatus: 'failed', auditError: auditError ?? 'AUDIT_LOG_FAILED', reconciliationRequired: true } : {}),
              approvalRequestId: outcome.request_id,
              authorizationSource: 'policy_low_risk',
              policyVersion: policy.policyVersion,
              operationId: operation.id,
              correlationId: user.requestId,
            });
          }
        }
        return reply.code(409).send({
          reasonCode: 'NEEDS_APPROVAL',
          classification: classification.commandType,
          detail: classification.reasonCode,
          riskLevel: policy.deterministicRisk,
          policyEligible: policy.eligibleLowRiskPolicy,
          policyReason: policy.reason,
          approvalUrl: '/api/approval/submit',
        });
      }

      const operation = await operationService.create({
        actorId: user.userId,
        origin: 'sql-console',
        resource: { type: 'database-instance', id: String(targetInstanceId) },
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
      const result = await sqlExecutor.executeSql(targetInstanceId, String(sql), {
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

  // SQL 审批提交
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
      const instance = await instanceDatabaseService.getInstanceById(targetInstanceId);
      if (!instance) return reply.code(404).send({ error: '实例不存在' });
      const classification = classifySql(String(sql_text), instance.db_type);
      if (classification.commandType === 'read') {
        return reply.code(400).send({ reasonCode: 'READ_DOES_NOT_REQUIRE_APPROVAL', executeUrl: `/api/database/instances/${targetInstanceId}/execute` });
      }
      if (classification.commandType !== 'write' && classification.commandType !== 'ddl') {
        return reply.code(400).send({ reasonCode: 'SQL_STATEMENT_NOT_APPROVABLE', detail: classification.reasonCode });
      }
      if (!isSqlWorkbenchWriteEnabled(instance.db_type)) {
        return reply.code(403).send({
          reasonCode: 'SQL_WORKBENCH_WRITE_DISABLED',
          classification: classification.commandType,
          error: `当前数据库类型（${instance.db_type}）尚未开放工作台写入，暂不可提交变更审批`,
        });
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
      if (operation.state !== 'queued') {
        if (operation.state === 'failed' && !operation.approvalId && operation.error && typeof (operation.error as any).reasonCode === 'string') {
          const prevReason = String((operation.error as any).reasonCode);
          const prevStatus = Number((operation.error as any).httpStatus)
            || (prevReason === 'SQL_TARGET_IDENTITY_UNAVAILABLE' ? 503 : prevReason === 'SQL_TARGET_IDENTITY_DRIFT' ? 409 : 400);
          const prevError = String((operation.error as any).error || prevReason);
          return reply.code(prevStatus).send({
            reasonCode: prevReason,
            error: prevError,
            operationId: operation.id,
            state: operation.state,
          });
        }
        return reply.code(409).send({ reasonCode: 'OPERATION_ALREADY_EXISTS', operationId: operation.id, state: operation.state });
      }
      try {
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
          dialect: instance.db_type,
        });
      } catch (submitError: any) {
        const errCode = String(submitError?.message || '');
        const targetUnavailable = errCode === 'SQL_TARGET_IDENTITY_UNAVAILABLE';
        const targetDrift = errCode === 'SQL_TARGET_IDENTITY_DRIFT';
        const targetMismatch = errCode === 'SQL_TARGET_DATABASE_MISMATCH';
        const rejectionSpec = targetUnavailable
          ? { httpStatus: 503, reasonCode: 'SQL_TARGET_IDENTITY_UNAVAILABLE', error: '无法核验目标实例元数据，未创建审批单' }
          : targetDrift
            ? { httpStatus: 409, reasonCode: 'SQL_TARGET_IDENTITY_DRIFT', error: '风险评估期间目标实例默认库或连接目标已变更，请核实目标后重新提交' }
            : targetMismatch
              ? { httpStatus: 400, reasonCode: 'SQL_TARGET_DATABASE_MISMATCH', error: 'SQL 语句中显式指定的目标库与当前选择的目标数据库不一致，未创建审批单' }
              : null;
        await operationService.transition(
          operation.id,
          rejectionSpec ? 'failed' : 'unknown',
          rejectionSpec ? rejectionSpec.reasonCode : 'APPROVAL_SUBMIT_FAILED',
          user.userId,
          rejectionSpec ?? { error: errCode || 'APPROVAL_SUBMIT_FAILED' },
        ).catch(() => undefined);
        if (rejectionSpec) {
          return reply.code(rejectionSpec.httpStatus).send({
            reasonCode: rejectionSpec.reasonCode,
            error: rejectionSpec.error,
            operationId: operation.id,
            state: 'failed',
          });
        }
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
      const approvalsById = new Map<number, any>();
      for (const approvalId of uniqueIds) {
        const approval = await requireApprovalAccess(request, reply, approvalId, 'read-write');
        if (!approval) return reply;
        approvalsById.set(approvalId, approval);
      }
      if (execute_ids !== undefined && (!Array.isArray(execute_ids)
        || !execute_ids.every((id) => uniqueIds.includes(id)))) {
        return reply.code(400).send({ error: 'execute_ids 必须是 ids 的子集' });
      }
      if (action === 'approve') {
        const willExecute = execute_ids ? execute_ids : uniqueIds;
        for (const approvalId of willExecute) {
          const approval = approvalsById.get(approvalId);
          const inst = approval ? await instanceDatabaseService.getInstanceById(Number(approval.instance_id)) : null;
          if (!inst || !isSqlWorkbenchWriteEnabled(inst.db_type)) {
            return reply.code(403).send({
              reasonCode: 'SQL_WORKBENCH_WRITE_DISABLED',
              error: `当前数据库类型（${inst?.db_type ?? 'unknown'}）尚未开放工作台写入，拒绝执行审批单 #${approvalId}`,
            });
          }
        }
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
      const approval = await requireApprovalAccess(request, reply, Number(id), 'read-write');
      if (!approval) return reply;
      const check = strictBody(request.body as Record<string, unknown>,
          ['action', 'notes', 'execute_after_approve'], 'POST /api/approval/:id/review');
        if (check.error) return reply.code(400).send(check.error);
        const { action, notes, execute_after_approve } = check.body as { action: string; notes?: string; execute_after_approve?: boolean };
      if (!action || !['approve', 'reject'].includes(String(action))) {
        return reply.code(400).send({ error: 'action 必须是 approve 或 reject' });
      }
      if (action === 'approve' && execute_after_approve !== false) {
        const inst = await instanceDatabaseService.getInstanceById(Number(approval.instance_id));
        if (!inst || !isSqlWorkbenchWriteEnabled(inst.db_type)) {
          return reply.code(403).send({
            reasonCode: 'SQL_WORKBENCH_WRITE_DISABLED',
            error: `当前数据库类型（${inst?.db_type ?? 'unknown'}）尚未开放工作台写入，拒绝执行该审批单`,
          });
        }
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
    const rawIdempotencyKey = typeof (request.query as any)?.idempotencyKey === 'string'
      ? (request.query as any).idempotencyKey.trim()
      : '';
    const operations = await operationService.listForActor(
      user.userId,
      Number.isSafeInteger(rawLimit) ? rawLimit : 50,
      rawIdempotencyKey || undefined,
    );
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

  // 获取实例指标（已退役：使用 HertzBeat 指标接口）
  fastify.get('/api/database/instances/:id/metrics', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (_request, reply) => {
    return reply.code(410).send({ error: SLIDE_MONITORING_CUTOVER });
  });

  // 获取实例历史指标（已退役：使用 HertzBeat 指标接口）
  fastify.get('/api/database/instances/:id/metrics/history', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only'), instanceHistoryContext] }, async (_request, reply) => {
    return reply.code(410).send({ error: SLIDE_MONITORING_CUTOVER });
  });

  // 按需列出目标实例的数据库/Schema 列表（执行完毕立即释放短连接）
  fastify.get('/api/database/instances/:id/databases', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (request, reply) => {
    const { id } = request.params as any;
    try {
      const databases = await listDatabasesOnDemand(Number(id));
      if (!databases) return reply.code(503).send({ error: 'SOURCE_UNAVAILABLE' });
      return reply.send(databases);
    } catch {
      return reply.code(502).send({ error: 'SOURCE_READ_FAILED' });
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

  // 获取容量历史趋势（已随 HertzBeat 切换退役）
  fastify.get('/api/database/instances/:id/capacity/history', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only'), instanceHistoryContext] }, async (_request, reply) => {
    return reply.code(410).send({ error: SLIDE_MONITORING_CUTOVER });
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

  // 获取实例的采集能力状态（已随 HertzBeat 切换退役）
  fastify.get('/api/database/instances/:id/collection-capabilities', {
    preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')],
    handler: async (_request, reply) => {
      return reply.code(410).send({ error: SLIDE_MONITORING_CUTOVER });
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

  // Dashboard: database capacity trend backed by HertzBeat snapshots & history (DASH-02 / D-07)
  // Supports instance_id (D-06), instance_ids, and start_date/end_date (D-05) filtering
  fastify.get('/api/dashboard/capacity-trend', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const actor = (request as any).user;
      const query = request.query as any;
      const hours = Number(query?.hours) || 168;
      const instance_id = query?.instance_id ? Number(query.instance_id) : null;
      let allowedInstanceIds = getAccessibleInstanceIds(actor);
      if (instance_id !== null && (!Number.isSafeInteger(instance_id) || instance_id <= 0)) {
        return reply.code(400).send({ error: 'instance_id 必须为正整数' });
      }
      if (instance_id !== null && !hasInstanceAccess(actor, instance_id, 'read-only')) {
        return reply.code(403).send({ error: '无权访问该实例' });
      }
      if (query.instance_ids !== undefined) {
        if (instance_id !== null) return reply.code(400).send({ error: 'CAPACITY_SCOPE_INVALID' });
        try {
          allowedInstanceIds = capacityInstanceIds(query.instance_ids, id => hasInstanceAccess(actor, id, 'read-only'));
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

      let targetIds: number[];
      if (instance_id !== null) {
        targetIds = [instance_id];
      } else if (allowedInstanceIds !== null) {
        targetIds = [...new Set(allowedInstanceIds)];
      } else {
        const [rows] = await pool.execute(
          `SELECT id FROM database_instances WHERE lifecycle_state = 'available' ORDER BY id ASC LIMIT 500`,
        ) as any;
        targetIds = rows.map((row: any) => Number(row.id)).filter((id: number) => Number.isSafeInteger(id) && id > 0);
      }

      if (targetIds.length === 0) {
        return reply.send({
          source: 'hertzbeat',
          status: 'empty',
          available: true,
          current_total_gb: null,
          sampled_instance_count: 0,
          expected_instance_count: 0,
          trend: [],
        });
      }

      const runtime = await hertzBeatRuntime.resolve();
      if (!runtime) {
        return reply.send({
          source: 'hertzbeat',
          status: 'unavailable',
          available: false,
          reason: 'HERTZBEAT_NOT_CONFIGURED',
          current_total_gb: null,
          sampled_instance_count: 0,
          expected_instance_count: targetIds.length,
          trend: [],
        });
      }

      const nowMs = Date.now();
      const windowStartMs = start_date && end_date
        ? Date.parse(`${start_date}T00:00:00.000Z`)
        : nowMs - hours * 3_600_000;
      const windowEndMs = start_date && end_date
        ? Math.min(nowMs, Date.parse(`${end_date}T00:00:00.000Z`) + 24 * 3_600_000 - 1)
        : nowMs;

      const formatHourBucket = (ms: number) => {
        const d = new Date(ms);
        const pad = (n: number) => String(n).padStart(2, '0');
        return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:00:00`;
      };

      const rangeDurationMs = Math.max(0, nowMs - windowStartMs);
      const historyRangeOptions = [
        ['30m', 30 * 60_000],
        ['1h', 60 * 60_000],
        ['6h', 6 * 60 * 60_000],
        ['1d', 24 * 60 * 60_000],
        ['1w', 7 * 24 * 60 * 60_000],
        ['4w', 28 * 24 * 60 * 60_000],
        ['12w', 84 * 24 * 60 * 60_000],
      ] as const;
      const selectedRange = (historyRangeOptions.find(([, ms]) => ms >= rangeDurationMs) ?? historyRangeOptions[historyRangeOptions.length - 1])[0];

      const { readDatabaseSnapshot, projectDatabaseCapacity, databaseSnapshotError } = await import('./src/monitoring/hertzbeat/database-snapshots.js');
      const { openBoundMetrics } = await import('./src/monitoring/hertzbeat/bound-metrics.js');

      type InstanceCapacityResult = {
        liveGb: number | null;
        buckets: Map<string, { gb: number; observedAt: number }>;
        hasHistory: boolean;
        reason?: string;
      };

      const results = new Array<InstanceCapacityResult>(targetIds.length);
      let cursor = 0;
      const worker = async () => {
        while (cursor < targetIds.length) {
          const index = cursor++;
          const id = targetIds[index];
          const buckets = new Map<string, { gb: number; observedAt: number }>();
          let liveGb: number | null = null;
          let hasHistory = false;
          try {
            const snapshot = await readDatabaseSnapshot(id, 'capacity', actor);
            const projected = projectDatabaseCapacity(snapshot);
            if (!projected) {
              results[index] = { liveGb: null, buckets, hasHistory: false, reason: 'SOURCE_UNAVAILABLE' };
              continue;
            }
            liveGb = projected.total_size_gb;
            const oracle = snapshot.app === 'oracle';
            const columnId = oracle ? 'bytes' : 'size-bytes';
            const column = snapshot.group.columns.find(col => col.id === columnId);
            if (column?.historyMetricId) {
              try {
                const { binding, reader, reauthorize } = await openBoundMetrics({ type: 'instance', id }, actor);
                if (binding.historyFromMs !== undefined) {
                  const history = await reader.query(binding, {
                    operation: 'history',
                    metricId: column.historyMetricId,
                    range: selectedRange,
                  }, reauthorize);
                  if (history && history.operation === 'history' && history.status === 'available' && history.series.length > 0) {
                    const divisor = oracle ? 1024 : 1024 ** 3;
                    const perBucketDim = new Map<string, Map<string, { value: number; time: number }>>();
                    for (const [seriesIdx, series] of history.series.entries()) {
                      const dimKey = series.dimension ?? `__series_${seriesIdx}`;
                      for (const pt of series.points) {
                        if (pt.value === null || !Number.isFinite(pt.value) || pt.value < 0) continue;
                        if (pt.time < windowStartMs || pt.time > windowEndMs) continue;
                        const bucket = formatHourBucket(pt.time);
                        let dims = perBucketDim.get(bucket);
                        if (!dims) {
                          dims = new Map();
                          perBucketDim.set(bucket, dims);
                        }
                        const prev = dims.get(dimKey);
                        if (!prev || pt.time >= prev.time) dims.set(dimKey, { value: pt.value, time: pt.time });
                      }
                    }
                    for (const [bucket, dims] of perBucketDim) {
                      let sum = 0;
                      let maxTime = 0;
                      for (const entry of dims.values()) {
                        sum += entry.value;
                        if (entry.time > maxTime) maxTime = entry.time;
                      }
                      buckets.set(bucket, { gb: sum / divisor, observedAt: maxTime });
                    }
                    if (buckets.size > 0) hasHistory = true;
                  }
                }
              } catch (historyErr) {
                if (historyErr instanceof ActorAuthenticationError) throw historyErr;
              }
            }
            if (!hasHistory && snapshot.observedAt >= windowStartMs && snapshot.observedAt <= windowEndMs) {
              buckets.set(formatHourBucket(snapshot.observedAt), { gb: liveGb, observedAt: snapshot.observedAt });
            }
            results[index] = { liveGb, buckets, hasHistory };
          } catch (err) {
            if (err instanceof ActorAuthenticationError) throw err;
            if (err instanceof Error && err.message === 'RESOURCE_FORBIDDEN' && instance_id !== null) throw err;
            results[index] = { liveGb: null, buckets, hasHistory: false, reason: databaseSnapshotError(err) };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, targetIds.length) }, worker));

      let liveTotalGb = 0;
      let liveSampledCount = 0;
      let historyInstanceCount = 0;
      let firstReason: string | undefined;
      const aggregated = new Map<string, { totalGb: number; instanceCount: number; observedAt: number }>();

      for (const item of results) {
        if (item.liveGb !== null) {
          liveTotalGb += item.liveGb;
          liveSampledCount += 1;
        }
        if (item.hasHistory) historyInstanceCount += 1;
        if (!firstReason && item.reason) firstReason = item.reason;
        for (const [bucket, point] of item.buckets) {
          const existing = aggregated.get(bucket);
          if (!existing) {
            aggregated.set(bucket, { totalGb: point.gb, instanceCount: 1, observedAt: point.observedAt });
          } else {
            existing.totalGb += point.gb;
            existing.instanceCount += 1;
            if (point.observedAt > existing.observedAt) existing.observedAt = point.observedAt;
          }
        }
      }

      const trend = [...aggregated.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([time, entry]) => ({
          time,
          total_size_gb: entry.totalGb,
          observed_at: new Date(entry.observedAt).toISOString(),
          instance_count: entry.instanceCount,
        }));

      const available = liveSampledCount > 0 || trend.length > 0;
      const status = !available
        ? 'unavailable'
        : liveSampledCount === targetIds.length && historyInstanceCount === targetIds.length
          ? 'available'
          : 'partial';
      const reason = !available
        ? (firstReason ?? 'HERTZBEAT_CAPACITY_UNAVAILABLE')
        : historyInstanceCount < targetIds.length
          ? (firstReason ?? 'HERTZBEAT_HISTORY_UNAVAILABLE')
          : undefined;

      return reply.send({
        source: 'hertzbeat',
        status,
        available,
        ...(reason ? { reason } : {}),
        current_total_gb: liveSampledCount > 0 ? liveTotalGb : null,
        sampled_instance_count: liveSampledCount,
        expected_instance_count: targetIds.length,
        trend,
      });
    } catch (error: any) {
      if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'UNAUTHORIZED' });
      if (error instanceof Error && error.message === 'RESOURCE_FORBIDDEN') return reply.code(403).send({ error: '无权访问该实例' });
      return reply.code(500).send({ error: error.message });
    }
  });

  // Dashboard: AI analysis & formal investigation daily count (DASH-03 / D-15)
  fastify.get('/api/dashboard/ai-stats', { preHandler: [verifyToken] }, async (request, reply) => {
    try {
      const pool = dbConnection.getPool();
      if (!pool) return reply.code(500).send({ error: '数据库未连接' });

      const actor = (request as any).user;
      const access = analysisAccessSql(actor);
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

      let legacy_analysis_today_total = 0;
      const breakdown: Record<string, number> = {};

      for (const r of rows) {
        if (r.analysis_type === null) {
          legacy_analysis_today_total = Number(r.cnt);
        } else {
          const count = Number(r.cnt);
          if (count > 0) breakdown[r.analysis_type] = count;
        }
      }

      const by_profile: Record<string, number> = {};
      const by_lifecycle: Record<string, number> = {};
      const by_problem_status: Record<string, number> = {};
      let investigations_today_total = 0;

      const permSet = new Set<string>(Array.isArray(actor?.permissions) ? actor.permissions : []);
      const actorKind = actor?.principalKind ?? 'user';
      const canViewInvestigations = hasPermission(permSet, 'chat:view')
        && !(actorKind === 'service' && !actor?.resourceBoundary)
        && Number.isSafeInteger(actor?.userId);

      if (canViewInvestigations) {
        const [candidates] = await pool.execute(
          `SELECT i.id, i.profile_id, i.lifecycle, i.problem_status, i.external_source, i.scope_revision
           FROM investigations i
           WHERE i.created_at >= CURDATE()
             AND (
               (i.owner_kind = ? AND i.owner_id = ?)
               OR (? = 'user' AND EXISTS (
                 SELECT 1 FROM investigation_members im
                 WHERE im.investigation_id = i.id AND im.user_id = ?
                   AND (im.expires_at IS NULL OR im.expires_at > NOW())
               ))
             )
             AND NOT EXISTS (
               SELECT 1 FROM investigation_legacy_analysis_links il
               WHERE il.investigation_id = i.id
             )`,
          [actorKind, actor.userId, actorKind, actor.userId],
        ) as any;

        const permittedCandidates = (candidates as any[]).filter((row) => {
          if (row.profile_id === 'system' && !hasPermission(permSet, 'config:view')) return false;
          if (row.external_source === 'hertzbeat' && !hasPermission(permSet, 'alert:view')) return false;
          return true;
        });

        if (permittedCandidates.length > 0) {
          const ids = permittedCandidates.map(row => String(row.id));
          const placeholders = ids.map(() => '?').join(', ');
          const [resourceRows] = await pool.execute(
            `SELECT investigation_id, resource_type, resource_id
             FROM investigation_resources
             WHERE investigation_id IN (${placeholders})`,
            ids,
          ) as any;

          const refsByInvestigation = new Map<string, Array<{ type: 'instance' | 'server' | 'network_device'; id: number }>>();
          for (const res of resourceRows as any[]) {
            const invId = String(res.investigation_id);
            const list = refsByInvestigation.get(invId) ?? [];
            list.push({ type: res.resource_type, id: Number(res.resource_id) });
            refsByInvestigation.set(invId, list);
          }

          const revisedIds = permittedCandidates
            .filter(row => Number(row.scope_revision ?? 0) > 0)
            .map(row => String(row.id));
          if (revisedIds.length > 0) {
            const revPlaceholders = revisedIds.map(() => '?').join(', ');
            const [scopeRows] = await pool.execute(
              `SELECT investigation_id, resource_type, resource_id
               FROM investigation_scope_resources
               WHERE investigation_id IN (${revPlaceholders})`,
              revisedIds,
            ) as any;
            for (const res of scopeRows as any[]) {
              const invId = String(res.investigation_id);
              const list = refsByInvestigation.get(invId) ?? [];
              list.push({ type: res.resource_type, id: Number(res.resource_id) });
              refsByInvestigation.set(invId, list);
            }
          }

          const globalInstanceAccess = !actor.resourceBoundary && hasPermission(permSet, 'instance:*');
          const canReadInvestigationResource = (ref: { type: 'instance' | 'server' | 'network_device'; id: number }) => {
            if (!['instance', 'server', 'network_device'].includes(ref.type) || !Number.isSafeInteger(ref.id) || ref.id <= 0) return false;
            const required = ref.type === 'instance' ? 'instance:view' : ref.type === 'server' ? 'servers:view' : 'network_devices:view';
            if (!hasPermission(permSet, required) || !canReadResource(actor, ref)) return false;
            if (ref.type === 'instance' && !actor.instanceScopes?.[ref.id] && !globalInstanceAccess) return false;
            return true;
          };

          for (const row of permittedCandidates) {
            const refs = refsByInvestigation.get(String(row.id)) ?? [];
            if (!refs.every(canReadInvestigationResource)) continue;
            investigations_today_total += 1;
            const profileId = String(row.profile_id || 'ops');
            const lifecycle = String(row.lifecycle || 'open');
            const problemStatus = String(row.problem_status || 'unconfirmed');
            by_profile[profileId] = (by_profile[profileId] ?? 0) + 1;
            by_lifecycle[lifecycle] = (by_lifecycle[lifecycle] ?? 0) + 1;
            by_problem_status[problemStatus] = (by_problem_status[problemStatus] ?? 0) + 1;
            const breakdownKey = `investigation_${profileId}`;
            breakdown[breakdownKey] = (breakdown[breakdownKey] ?? 0) + 1;
          }
        }
      }

      return reply.send({
        today_total: legacy_analysis_today_total + investigations_today_total,
        breakdown,
        investigations: {
          today_total: investigations_today_total,
          by_profile,
          by_lifecycle,
          by_problem_status,
        },
        legacy_analysis_today_total,
        last_updated: new Date().toISOString(),
      });
    } catch (error: any) {
      return reply.code(500).send({ error: error.message });
    }
  });

  // 获取容量数据库明细（已退役：使用 HertzBeat 容量采样）
  fastify.get('/api/database/instances/:id/capacity/databases', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (_request, reply) => {
    return reply.code(503).send({ error: 'SOURCE_NOT_COLLECTED' });
  });

  // 手动触发容量采集（已退役：监控采集统一由 HertzBeat 承担）
  fastify.post('/api/database/instances/:id/capacity/collect', {
    preHandler: [verifyToken, requirePermission('instance:manage'), requireInstanceAccess('read-write')],
    handler: async (_request, reply) => {
      return reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER });
    }
  });

  // ========== 采集任务管理 API（已退役：常态采集统一由 HertzBeat 承担）==========

  // 启动采集任务
  fastify.post('/api/collector/start', {
    preHandler: [verifyToken, requirePermission('collector:manage'), requireUnrestrictedInstanceAccess(), requireWorker],
    handler: async (_request, reply) => {
      return reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER });
    }
  });

  // 停止采集任务
  fastify.post('/api/collector/stop', {
    preHandler: [verifyToken, requirePermission('collector:manage'), requireUnrestrictedInstanceAccess(), requireWorker],
    handler: async (_request, reply) => {
      return reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER });
    }
  });

  // 获取采集状态
  fastify.get('/api/collector/status', {
    preHandler: [verifyToken, requirePermission('collector:view')],
    handler: async (_request, reply) => {
      return reply.send({ source_contract: 'hertzbeat', enabled: false, running: false, tick_in_flight: false });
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

  // 告警规则管理、模板与引擎已统一迁移至 HertzBeat
  fastify.get('/api/alert-engine/status', {
    preHandler: [verifyToken, requirePermission('alert:view')],
    handler: async (_request, reply) => {
      return reply.send({ running: false, enabled: false, source: 'hertzbeat' });
    }
  });

  // 手动触发告警评估（已退役）
  fastify.post('/api/alert-engine/evaluate', {
    preHandler: [verifyToken, requirePermission('alert:manage'), requireUnrestrictedInstanceAccess()],
    handler: async (_request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER });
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

  // 提交 AI 分析请求（旧版故障诊断/TopSQL/RCA/容量预测编排已并入正式调查 investigations/）
  fastify.post('/api/ai/analysis', {
    preHandler: [verifyToken, requirePermission('ai:manage')],
    handler: async (_request, reply) => reply.code(410).send({
      error: 'LEGACY_AI_ANALYSIS_RETIRED',
      message: '旧版 AI 分析派发已并入正式调查体系，请通过 /api/investigations 发起调查；SQL 审核请使用 /api/sql/audit；历史记录仍可只读查看。',
    }),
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

  // 删除分析记录（旧版 AI 分析写路径已退役，历史记录保持只读兼容）
  fastify.delete('/api/ai/analysis/:id', {
    preHandler: [verifyToken, requirePermission('ai:manage')],
    handler: async (_request, reply) => reply.code(410).send({
      error: 'LEGACY_AI_ANALYSIS_RETIRED',
      message: '旧版 AI 分析写与删除入口已退役，历史分析记录保持只读可查，请使用 /api/investigations。',
    }),
  });

  // 重新分析（旧版 AI 分析派发已退役，请使用 /api/investigations）
  fastify.post('/api/ai/analysis/:id/reanalyze', {
    preHandler: [verifyToken, requirePermission('ai:manage')],
    handler: async (_request, reply) => reply.code(410).send({
      error: 'LEGACY_AI_ANALYSIS_RETIRED',
      message: '旧版重新分析入口已并入正式调查体系，请通过 /api/investigations 发起或继续调查。',
    }),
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

  // 保存自动分析配置（旧版自动分析配置写路径已退役，请使用 /api/investigations 与告警策略）
  fastify.put('/api/ai/config', {
    preHandler: [verifyToken, requirePermission('ai:manage')],
    handler: async (_request, reply) => reply.code(410).send({
      error: 'LEGACY_AI_ANALYSIS_RETIRED',
      message: '旧版自动 AI 分析配置写入已退役，历史配置仍可只读查看，请通过正式调查与告警策略管理。',
    }),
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

  // 批量审核慢查询（已随旧版内置慢查询采集退役，单条 SQL 审核请使用 POST /api/sql/audit）
  fastify.post('/api/sql/audit/batch', {
    config: { rateLimit: expensiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('sql:audit')],
    handler: async (_request, reply) => reply.code(410).send({
      error: SLIDE_MONITORING_CUTOVER,
      message: '旧版慢查询批量审核已随内置慢查询采集退役，请通过 /api/sql/audit 或 SQL 工作台提交单条 SQL 审核。',
    }),
  });

  // 容量预测（已随 HertzBeat 监控切换退役）
  fastify.get('/api/ai/capacity/predict', {
    preHandler: [verifyToken, requirePermission('capacity:view')],
    handler: async (_request, reply) => reply.code(410).send({ error: SLIDE_MONITORING_CUTOVER }),
  });

  fastify.get('/api/ai/capacity/predict/all', {
    preHandler: [verifyToken, requirePermission('capacity:view')],
    handler: async (_request, reply) => reply.code(410).send({ error: SLIDE_MONITORING_CUTOVER }),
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

  // 手动触发日志 AI 分析（旧版日志分析写入 ai_analysis 已退役，请通过 /api/investigations 发起调查）
  fastify.post('/api/logs/analyze', {
    preHandler: [verifyToken, requirePermission('log:manage')],
    handler: async (request, reply) => {
      const body = (request.body ?? {}) as { logIds?: unknown; instanceId?: unknown };
      const { logIds, instanceId } = body;
      if (!Array.isArray(logIds) || logIds.length === 0 || logIds.length > 100
        || !logIds.every((id) => Number.isSafeInteger(id) && (id as number) > 0)) {
        return reply.code(400).send({ error: 'logIds 必须为最多 100 个正整数' });
      }
      if (!instanceId || !Number.isInteger(instanceId) || (instanceId as number) <= 0) {
        return reply.code(400).send({ error: '缺少必要参数：instanceId（正整数）' });
      }
      if (!hasInstanceAccess((request as any).user, instanceId as number, 'read-only')) {
        return reply.code(403).send({ error: '无权访问该实例' });
      }
      return reply.code(410).send({
        error: 'LEGACY_AI_ANALYSIS_RETIRED',
        message: '旧版日志 AI 分析派发已并入正式调查体系，请通过 /api/investigations 发起调查；历史分析结果仍可只读查看。',
      });
    },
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

  // ========== 实例表结构直接查询（已退役：数据库直连仅在 AI 调查中提供）==========

  fastify.get('/api/database/instances/:id/tables', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (_request, reply) => {
    return reply.code(503).send({ error: 'SOURCE_NOT_COLLECTED' });
  });

  fastify.get('/api/database/instances/:id/tables/:tableName/describe', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (_request, reply) => {
    return reply.code(503).send({ error: 'SOURCE_NOT_COLLECTED' });
  });

  fastify.get('/api/database/instances/:id/tables/:tableName/indexes', { preHandler: [verifyToken, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async (_request, reply) => {
    return reply.code(503).send({ error: 'SOURCE_NOT_COLLECTED' });
  });

  // ========== 表结构管理 API ==========

  // 触发快照采集（持续 schema_snapshots 采集与历史 diff 写入已退役，按需使用实时表结构接口）
  fastify.post('/api/schema/collect/:instanceId', {
    preHandler: [verifyToken, requirePermission('schema:manage'), requireInstanceAccess()],
    handler: async (_request, reply) => reply.code(410).send({
      success: false,
      error: 'SCHEMA_SNAPSHOT_COLLECTION_RETIRED',
      message: '持续表结构快照采集已退役，请按需使用实时表结构接口（/api/database/instances/:id/schema-objects）；已有历史快照仍可只读查看。',
    }),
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

  // 触发变更检测（POST — 历史表结构 diff 写入已退役）
  fastify.post('/api/schema/changes/:instanceId', {
    preHandler: [verifyToken, requirePermission('schema:manage'), requireInstanceAccess()],
    handler: async (_request, reply) => reply.code(410).send({
      success: false,
      error: 'SCHEMA_SNAPSHOT_COLLECTION_RETIRED',
      message: '表结构历史快照变更检测触发已退役，请按需使用实时表结构接口；历史快照与已有变更记录仍可只读查看。',
    }),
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

  await registerMaintenanceRoutes(fastify, verifyToken);







  const startWorkers = async (startup: WorkerStartup) => {
  // A failed one-time API initialization must never publish a ready successor.
  if (!apiInitialized) throw new Error('API_INITIALIZATION_FAILED');
  stopWorkersPromise = undefined;
  stopWorkflow = undefined; cronManager = undefined; engine = undefined;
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
  const enqueueReportSchedule = async (availableAt = new Date()) => {
    await workflowStore.enqueue(createReportScheduleJob(availableAt));
  };
  engine!.configureInvestigationExecutor?.(new InvestigationExecutor({
    pool: () => dbConnection.getPool(), providerForPurpose: createLLMProvider, toolsForActor: createActorBoundToolRegistry,
    systemToolsForInvestigation: systemComposition.toolsForInvestigation,
    budget: ((b) => ({ ...b, maxExecutionTokens: b.maxExecutionTokens ?? 128_000 }))(investigationBudgetConfiguration()),
    runtimeContext: investigationRuntimeConfiguration(),
  }));
  registerWorkflowHandlers(workflowRegistry, {
    ...(systemComposition.enabled ? { systemEventBridge: systemComposition.bridge } : {}),
    investigationEngine: getAgentEngine,
    databaseLogService,
    reportSchedule: {
      reportConfigService, serverReportService, reportService,
      enqueueReportSchedule,
      createOccurrenceStore: () => new MysqlReportOccurrenceStore(() => dbConnection.getPool() as any),
    },
    notificationDatabaseService, notificationService, reportDatabaseService,
  });
  const workflowRuntime = new BoundedWorkflowRuntime(excludeActionJobs(workflowStore), workflowWorkerId, workflowConcurrency(), (job, context) => workflowStore.resourcesFor(job, context));
  stopWorkflow = async () => await workflowRuntime.shutdown();
  await startup.assertOwned();
  await startup.step(() => enqueueReportSchedule());
  await startup.assertOwned();
  await startup.step(() => workflowStore.enqueue(createAnalysisRecoveryJob()));

  // Config backups remain a separate workflow.
  await startup.assertOwned();
  configBackupScheduler.start();

  // ========== CronManager 初始化 ==========
  const cronProvider = await startup.step(createBootstrapLLMProvider);
  const cronRunner = new AgentRunner(cronProvider);
  const cronExecutor = new CronExecutor(cronRunner, createCronToolRegistry, cronProvider);
  cronManager = new CronManager(cronJobService, cronExecutor, workflowStore, async (type, payload, runId, context) => {
    return await workflowRegistry.executeWithResult({ id: runId, type, payload, attempts: 1, maxAttempts: 1, fencingToken: context?.fencingToken ?? 0 }, context) as import('./src/cron/cron-run-store.js').CronCompletion | undefined;
  }, () => startup.assertOwned());
  registerCronRunHandler(workflowRegistry, (runId, context) => cronManager!.executeRun(runId, context));
  instanceRemovalService.configure({
    stopTasks: id => cronManager!.stopInstance(id),
    stopCollection: async () => undefined,
    closeConnections: id => databaseService.removeConnection(id),
  });
  // D1 lease ownership is already acquired; replay only durable deletion intents.
  for (const id of await instanceRemovalStore.pendingIds()) {
    await startup.assertOwned();
    const result = await instanceRemovalService.remove(id);
    if (!result.success) console.warn('[InstanceRemoval]', id, result.error, result.reasons);
  }
  await startup.step(() => cronManager!.start());
  const hertzBeatSync = createDynamicHertzBeatEventSync(
    () => resolveHertzBeatEventOptions(startup.signal),
    startup.signal,
  );
  let hertzBeatRepoll = false;
  const pollHertzBeat = (queueIfRunning = false) => {
    if (stopWorkersPromise || startup.signal.aborted) return;
    if (hertzBeatRun) {
      if (queueIfRunning) hertzBeatRepoll = true;
      return;
    }
    hertzBeatRepoll = false;
    hertzBeatRun = startup.assertOwned().then(() => hertzBeatSync.run()).catch(() => {
      console.warn('HertzBeat event synchronization unavailable');
    }).finally(() => {
      hertzBeatRun = undefined;
      if (hertzBeatRepoll && !stopWorkersPromise && !startup.signal.aborted) {
        hertzBeatRepoll = false;
        pollHertzBeat(false);
      }
    });
  };
  await startup.step(async () => {
    hertzBeatTimer = setInterval(() => pollHertzBeat(false), eventPollIntervalMs);
    hertzBeatTimer?.unref?.();
    hertzBeatUnsubscribe = hertzBeatRuntime.onChange(() => { pollHertzBeat(true); });
    pollHertzBeat(false);
  }, async () => {
    hertzBeatUnsubscribe?.();
    hertzBeatUnsubscribe = undefined;
    if (hertzBeatTimer) clearInterval(hertzBeatTimer);
    hertzBeatTimer = undefined;
  });
  await startup.assertOwned();
  let workflowAdmission: Promise<void> | undefined;
  workflowTimer = setInterval(() => {
    if (startup.signal.aborted) return;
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
