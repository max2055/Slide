import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { CronJob } from 'cron';
import { validateCronPagination } from './cron-storage-error.js';
import { cronRunStore } from './cron-run-store.js';
import { cronJobService } from './cron-job-service.js';
import { scriptService } from './script-service.js';
import type { CronManager } from './cron-manager.js';
import { bindScript, readScriptTargetDatabase, rebindScriptDatabase, validateBinding } from './script-policy.js';
import type { CronJobConfig } from './types.js';
import { requirePermission } from '../auth/require-permission.js';
import { getAccessibleInstanceIds, hasInstanceAccess, hasUnrestrictedInstanceAccess } from '../auth/require-instance-access.js';
import { actorContextService } from '../auth/actor-context.js';
import { dbConnection } from '../db-connection.js';
import { assertCronActorAccess, assertCronMysqlTarget } from './cron-authority.js';
import { expensiveOperationRateLimitConfig } from '../security/http-security.js';
import { validateCronTimeoutSeconds } from '../adapter/runtime-policy.js';
import {
  cronJobRetirementReason,
  DATABASE_INVESTIGATION_ONLY,
  isRetiredTargetSqlCronJob,
  SLIDE_MONITORING_CUTOVER,
} from '../monitoring/hertzbeat/cutover.js';

const VALID_SCRIPT_DB_TYPES = ['mysql', 'postgresql', 'oracle', 'dameng'];

function cronErrorStatus(error: Error): number {
  const msg = error.message ?? '';
  if (msg.startsWith('Invalid cron timeout:')) return 400;
  if (msg === 'CRON_STORAGE_UNAVAILABLE' || msg.startsWith('WORKER_LEASE') || msg === 'WORKER_STOPPED'
    || ['CRON_RUN_STORE_UNAVAILABLE', 'CRON_AUDIT_UNAVAILABLE', 'CRON_AUTHORITY_UNAVAILABLE', 'WORKFLOW_RUNTIME_UNAVAILABLE'].includes(msg)) return 503;
  if (['CRON_IDEMPOTENCY_CONFLICT', 'CRON_JOB_NAME_CONFLICT', 'INSTANCE_REMOVED', SLIDE_MONITORING_CUTOVER, DATABASE_INVESTIGATION_ONLY].includes(msg)) return 409;
  if (['CRON_SCRIPT_ACCESS_DENIED', 'CRON_TRIGGER_SCOPE_DENIED', 'CRON_TARGET_ACCESS_REVOKED',
    'CRON_OWNER_PERMISSION_REVOKED', 'CRON_OWNER_REBIND_DENIED', 'CRON_OWNER_UNAVAILABLE'].includes(msg)) return 403;
  return msg.startsWith('CRON_') ? 400 : 500;
}

function sendRetired(reply: FastifyReply, reason: string) {
  reply.header('Cache-Control', 'private, no-store');
  return reply.code(409).send({ error: reason });
}

function checkTargetWriteAccess(user: any, targetInstanceId: unknown, reply: FastifyReply): boolean {
  if (targetInstanceId == null) {
    if (!hasUnrestrictedInstanceAccess(user)) {
      reply.code(403).send({ error: '创建全局定时任务需要不受限的实例管理权限' });
      return false;
    }
  } else if (!hasInstanceAccess(user, Number(targetInstanceId), 'read-write')) {
    reply.code(403).send({ error: '无权以读写级别访问目标实例' });
    return false;
  }
  return true;
}

function isValidCronSchedule(expr: string, timezone = 'Asia/Shanghai'): boolean {
  try {
    new CronJob(expr, () => {}, null, false, timezone);
    return true;
  } catch {
    return false;
  }
}

export function registerCronRoutes(fastify: FastifyInstance, verifyToken: preHandlerHookHandler, getCronManager: () => CronManager | undefined) {
  const jobResponse = (job: CronJobConfig) => {
    const targetDatabase = readScriptTargetDatabase(job.script_binding);
    const withDatabase = targetDatabase === undefined ? job : { ...job, target_database: targetDatabase };
    const retiredReason = cronJobRetirementReason(job);
    return retiredReason
      ? { ...withDatabase, enabled: false, next_run_at: null, retired: true, retired_reason: retiredReason }
      : withDatabase;
  };

  async function bindJobScript(request: any, body: any, existing?: CronJobConfig) {
    const target = body.target_instance_id === undefined ? existing?.target_instance_id ?? null : body.target_instance_id;
    if (target !== null && (!Number.isSafeInteger(target) || target <= 0)) throw new Error('CRON_INVALID_TARGET');
    const taskType = body.task_type ?? existing?.task_type ?? 'agent';
    if (!['agent', 'script'].includes(taskType)) throw new Error('CRON_INVALID_TASK_TYPE');
    if (taskType !== 'script') {
      if (body.target_database != null) throw new Error('CRON_TARGET_DATABASE_UNSUPPORTED');
      return null;
    }
    const actorId = String(request.user.userId ?? request.user.id ?? request.user.username);
    if (existing?.script_binding && body.script_id === undefined && body.target_instance_id === undefined &&
        body.task_type === undefined && body.control_sql_capability === undefined) {
      if (body.target_database === undefined) return undefined;
      const binding = rebindScriptDatabase(validateBinding(existing.script_binding, existing.script_id, target), body.target_database, actorId);
      if (binding.targetDatabase !== undefined && target !== null) await assertCronMysqlTarget(target);
      return binding;
    }
    const scriptId = body.script_id === undefined ? existing?.script_id : body.script_id;
    if (!Number.isSafeInteger(scriptId) || scriptId <= 0) throw new Error('CRON_SCRIPT_REQUIRED');
    const script = await scriptService.getScriptById(scriptId);
    if (!script) throw new Error('CRON_SCRIPT_NOT_FOUND');
    const requestedDatabase = body.target_database === undefined && existing && existing.target_instance_id === target
      ? readScriptTargetDatabase(existing.script_binding) : body.target_database;
    const binding = bindScript(script, target, body.control_sql_capability, actorId, requestedDatabase);
    if (binding.targetDatabase !== undefined && target !== null) await assertCronMysqlTarget(target);
    return binding;
  }

  async function bindJobIdentity(request: any, body: any, existing?: any) {
    if (body.principal_type !== undefined || body.handler_key !== undefined || body.resource_scope !== undefined
      || body.identity_status !== undefined || body.identity_audit !== undefined) throw new Error('CRON_IDENTITY_SERVER_OWNED');
    const rebinding = body.owner_user_id !== undefined;
    if (rebinding && !(request.user.permissions?.includes('*') || request.user.roles?.includes('admin'))) throw new Error('CRON_OWNER_REBIND_DENIED');
    if (existing?.principal_type === 'system-maintenance') {
      if (rebinding || ['task_type', 'task_description', 'target_instance_id', 'target_database', 'script_id'].some(key => body[key] !== undefined)) throw new Error('CRON_MAINTENANCE_IMMUTABLE');
      return {};
    }
    const ownerId = rebinding ? body.owner_user_id : existing?.owner_user_id ?? request.user.userId;
    if (existing && !existing.owner_user_id && !rebinding) throw new Error('CRON_OWNER_REQUIRED');
    if (!Number.isSafeInteger(ownerId) || ownerId <= 0) throw new Error('CRON_OWNER_REQUIRED');
    const owner = await actorContextService.loadActiveActor(ownerId);
    const target = body.target_instance_id === undefined ? existing?.target_instance_id ?? null : body.target_instance_id;
    const taskType = body.task_type ?? existing?.task_type ?? 'agent';
    await assertCronActorAccess(owner, { ...existing, target_instance_id: target, task_type: taskType });
    let scope = existing?.resource_scope;
    const taskTypeChanged = existing !== undefined && taskType !== (existing.task_type ?? 'agent');
    if (!scope || rebinding || body.target_instance_id !== undefined || taskTypeChanged) {
      if (taskType === 'script' && target === null) {
        scope = { version: 1, targetInstanceId: null, instanceIds: [], serverIds: [], networkDeviceIds: [] };
      } else {
        const pool = dbConnection.getPool();
        if (!pool) throw new Error('CRON_AUTHORITY_UNAVAILABLE');
        const [rows] = target === null
          ? await pool.execute("SELECT id FROM database_instances WHERE lifecycle_state = 'available'")
          : await pool.execute("SELECT id FROM database_instances WHERE id = ? AND lifecycle_state = 'available'", [target]);
        const ids = (rows as Array<{ id: number }>).map(row => Number(row.id));
        if (target !== null && !ids.includes(target)) throw new Error('CRON_TARGET_DELETED');
        scope = { version: 1, targetInstanceId: target, instanceIds: ids.filter(id => hasInstanceAccess(owner, id)), serverIds: [], networkDeviceIds: [] };
      }
    }
    return {
      owner_user_id: ownerId, principal_type: 'user' as const, identity_status: 'bound' as const, resource_scope: scope,
      identity_audit: { bound_by: request.user.userId, owner_user_id: ownerId, bound_at: new Date().toISOString(), source: rebinding ? 'admin-rebind' : 'authenticated-route' },
    };
  }

  async function requireCronJobAccess(request: any, reply: any, jobId: number, minLevel: 'read-only' | 'read-write' = 'read-only') {
    const job = await cronJobService.getJobById(jobId);
    const allowed = job && (job.target_instance_id == null
      ? hasUnrestrictedInstanceAccess(request.user)
      : hasInstanceAccess(request.user, Number(job.target_instance_id), minLevel));
    if (!allowed) {
      reply.code(404).send({ error: '定时任务不存在' });
      return null;
    }
    return job;
  }

  const viewOpts = { preHandler: [verifyToken, requirePermission('cron:view')] };
  const manageOpts = { preHandler: [verifyToken, requirePermission('cron:manage')] };
  const manageRateOpts = { config: { rateLimit: expensiveOperationRateLimitConfig }, preHandler: [verifyToken, requirePermission('cron:manage')] };
  const handleCron = (handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try { return await handler(request, reply); }
      catch (error: any) { return reply.code(cronErrorStatus(error)).send({ error: error.message }); }
    };

  // ========== Cron 任务管理 API ==========

  fastify.get('/api/cron/jobs', viewOpts, handleCron(async (request, reply) =>
    reply.send((await cronJobService.getJobs(getAccessibleInstanceIds((request as any).user))).map(jobResponse))));

  fastify.get('/api/cron/jobs/:id', viewOpts, handleCron(async (request, reply) => {
    const job = await requireCronJobAccess(request, reply, Number((request.params as any).id));
    return job ? reply.send(jobResponse(job)) : reply;
  }));

  fastify.post('/api/cron/jobs', manageOpts, handleCron(async (request, reply) => {
    const body = request.body as any;
    if (typeof body.name !== 'string' || !body.name.trim()
      || typeof body.task_description !== 'string' || !body.task_description.trim()
      || typeof body.cron_expr !== 'string' || !body.cron_expr.trim()) {
      return reply.code(400).send({ error: '缺少必要参数：name, task_description, cron_expr' });
    }
    if (body.timezone !== undefined && (typeof body.timezone !== 'string' || !body.timezone.trim())) {
      return reply.code(400).send({ error: '无效的 cron 表达式或时区' });
    }
    const trimmedCronExpr = body.cron_expr.trim();
    const trimmedTimezone = body.timezone !== undefined ? body.timezone.trim() : undefined;
    if (!checkTargetWriteAccess((request as any).user, body.target_instance_id, reply)) return reply;
    if (isRetiredTargetSqlCronJob({ task_type: body.task_type ?? 'agent', target_instance_id: body.target_instance_id ?? null })) {
      return sendRetired(reply, DATABASE_INVESTIGATION_ONLY);
    }
    if (!isValidCronSchedule(trimmedCronExpr, trimmedTimezone || 'Asia/Shanghai')) {
      return reply.code(400).send({ error: '无效的 cron 表达式或时区' });
    }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return reply.code(400).send({ error: 'CRON_INVALID_ENABLED' });
    if (body.timeout_seconds !== undefined) validateCronTimeoutSeconds(body.timeout_seconds);
    const identity = await bindJobIdentity(request, body);
    const scriptBinding = await bindJobScript(request, body);
    const id = await cronJobService.createJob({
      ...identity, name: body.name, task_description: body.task_description, cron_expr: trimmedCronExpr,
      enabled: body.enabled, task_type: body.task_type, script_id: body.script_id, script_binding: scriptBinding,
      target_instance_id: body.target_instance_id, timezone: trimmedTimezone, description: body.description,
      timeout_seconds: body.timeout_seconds, retry_count: body.retry_count,
    });
    await getCronManager()?.reload();
    return reply.code(201).send({ id, message: '创建成功' });
  }));

  fastify.put('/api/cron/jobs/:id', manageOpts, handleCron(async (request, reply) => {
    const jobId = Number((request.params as any).id);
    const body = request.body as any;
    const existing = await requireCronJobAccess(request, reply, jobId, 'read-write');
    if (!existing) return reply;
    if (body.target_instance_id !== undefined && !checkTargetWriteAccess((request as any).user, body.target_instance_id, reply)) return reply;

    const existingRetired = cronJobRetirementReason(existing);
    if (existingRetired) {
      const disablingOnly = Boolean(body) && typeof body === 'object' && !Array.isArray(body)
        && body.enabled === false && Object.keys(body).every(key => key === 'enabled');
      if (!disablingOnly) return sendRetired(reply, existingRetired);
      await cronJobService.toggleJob(jobId, false);
      await cronJobService.updateNextRun?.(jobId, null).catch(() => {});
      await getCronManager()?.reload({ invalidatedJobIds: [jobId] });
      return reply.send({ message: '更新成功' });
    }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return reply.code(400).send({ error: 'CRON_INVALID_ENABLED' });
    const nextTaskType = body.task_type ?? existing.task_type ?? 'agent';
    const nextTarget = body.target_instance_id === undefined ? existing.target_instance_id ?? null : body.target_instance_id;
    if (isRetiredTargetSqlCronJob({ task_type: nextTaskType, target_instance_id: nextTarget })) {
      return sendRetired(reply, DATABASE_INVESTIGATION_ONLY);
    }
    if ((body.cron_expr !== undefined && (typeof body.cron_expr !== 'string' || !body.cron_expr.trim()))
      || (body.timezone !== undefined && (typeof body.timezone !== 'string' || !body.timezone.trim()))) {
      return reply.code(400).send({ error: '无效的 cron 表达式或时区' });
    }
    const submittedCronExpr = body.cron_expr !== undefined ? body.cron_expr.trim() : undefined;
    const submittedTimezone = body.timezone !== undefined ? body.timezone.trim() : undefined;
    if ((submittedCronExpr !== undefined || submittedTimezone !== undefined)
      && !isValidCronSchedule(submittedCronExpr ?? existing.cron_expr, submittedTimezone ?? existing.timezone ?? 'Asia/Shanghai')) {
      return reply.code(400).send({ error: '无效的 cron 表达式或时区' });
    }
    if (body.timeout_seconds !== undefined) validateCronTimeoutSeconds(body.timeout_seconds);
    const identity = await bindJobIdentity(request, body, existing);
    const scriptBinding = await bindJobScript(request, body, existing);
    const switchingToAgent = nextTaskType === 'agent' && (existing.task_type === 'script' || body.task_type === 'agent');
    const updated = await cronJobService.updateJob(jobId, {
      ...identity, name: body.name, task_description: body.task_description, cron_expr: submittedCronExpr,
      enabled: body.enabled, task_type: body.task_type, script_id: switchingToAgent ? null : body.script_id,
      script_binding: scriptBinding, target_instance_id: body.target_instance_id, timezone: submittedTimezone,
      description: body.description, timeout_seconds: body.timeout_seconds, retry_count: body.retry_count,
    });
    if (!updated) return reply.code(400).send({ error: '没有可更新的字段' });

    const scheduleMutated = (submittedCronExpr ?? existing.cron_expr) !== existing.cron_expr
      || (submittedTimezone ?? (existing.timezone || 'Asia/Shanghai')) !== (existing.timezone || 'Asia/Shanghai')
      || (body.enabled !== undefined && body.enabled !== existing.enabled)
      || nextTaskType !== (existing.task_type ?? 'agent')
      || nextTarget !== (existing.target_instance_id ?? null);
    await getCronManager()?.reload(scheduleMutated ? { invalidatedJobIds: [jobId] } : undefined);
    return reply.send({ message: '更新成功' });
  }));

  fastify.post('/api/cron/jobs/:id/toggle', manageOpts, handleCron(async (request, reply) => {
    const jobId = Number((request.params as any).id);
    const body = request.body as any;
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.enabled === undefined) {
      return reply.code(400).send({ error: '缺少 enabled 参数' });
    }
    if (typeof body.enabled !== 'boolean') return reply.code(400).send({ error: 'CRON_INVALID_ENABLED' });
    const existing = await requireCronJobAccess(request, reply, jobId, 'read-write');
    if (!existing) return reply;
    const retiredReason = cronJobRetirementReason(existing);
    if (retiredReason && body.enabled) return sendRetired(reply, retiredReason);
    if (body.enabled && existing.identity_status !== 'bound') throw new Error('CRON_OWNER_REQUIRED');
    await cronJobService.toggleJob(jobId, body.enabled);
    if (!body.enabled) await cronJobService.updateNextRun?.(jobId, null).catch(() => {});
    await getCronManager()?.reload({ invalidatedJobIds: [jobId] });
    return reply.send({ message: body.enabled ? '已启用' : '已停用' });
  }));

  fastify.post('/api/cron/jobs/:id/run', manageOpts, handleCron(async (request, reply) => {
    const config = await requireCronJobAccess(request, reply, Number((request.params as any).id), 'read-write');
    if (!config) return;
    const body = request.body ?? {};
    if (!body || typeof body !== 'object' || Object.keys(body).length) return reply.code(400).send({ error: 'CRON_RUN_PARAMS_UNSUPPORTED' });
    const key = request.headers['idempotency-key'];
    if (key !== undefined && (typeof key !== 'string' || !key || key.length > 200)) return reply.code(400).send({ error: 'CRON_IDEMPOTENCY_KEY_INVALID' });
    const retiredReason = cronJobRetirementReason(config);
    if (retiredReason) return sendRetired(reply, retiredReason);
    const manager = getCronManager();
    if (!manager) return reply.code(503).send({ error: 'WORKFLOW_RUNTIME_UNAVAILABLE' });
    const run = await manager.triggerJob(config, (request as any).user, key as string | undefined, body);
    return reply.code(202).send({ runId: run.runId, jobId: run.jobId, status: run.status, message: '已接受执行，结果请按 runId 查询' });
  }));

  fastify.get('/api/cron/jobs/:id/runs', viewOpts, handleCron(async (request, reply) => {
    const jobId = Number((request.params as { id: string }).id);
    if (!await requireCronJobAccess(request, reply, jobId)) return;
    const { requestKey } = request.query as { requestKey?: string };
    if (!requestKey || requestKey.length > 200) return reply.code(400).send({ error: 'CRON_IDEMPOTENCY_KEY_INVALID' });
    const run = await cronRunStore.findRequest(jobId, (request as any).user.userId, requestKey);
    return run ? reply.send(run) : reply.code(404).send({ error: 'CRON_RUN_NOT_FOUND' });
  }));

  fastify.get('/api/cron/jobs/:id/runs/:runId', viewOpts, handleCron(async (request, reply) => {
    const { id, runId } = request.params as { id: string; runId: string };
    if (!await requireCronJobAccess(request, reply, Number(id))) return;
    const run = await cronRunStore.get(runId);
    return run && run.jobId === Number(id) ? reply.send(run) : reply.code(404).send({ error: 'CRON_RUN_NOT_FOUND' });
  }));

  fastify.delete('/api/cron/jobs/:id', manageOpts, handleCron(async (request, reply) => {
    const jobId = Number((request.params as any).id);
    const existing = await requireCronJobAccess(request, reply, jobId, 'read-write');
    if (!existing) return reply;
    const retiredReason = cronJobRetirementReason(existing);
    if (retiredReason) return sendRetired(reply, retiredReason);
    if (!await cronJobService.deleteJob(jobId)) return reply.code(500).send({ error: '删除失败，数据库操作未生效' });
    await getCronManager()?.reload({ invalidatedJobIds: [jobId] });
    return reply.send({ message: '删除成功' });
  }));

  fastify.get('/api/cron/jobs/preview', viewOpts, async (request, reply) => {
    try {
      const { expr } = request.query as { expr?: string };
      if (!expr) return reply.code(400).send({ error: '缺少 expr 参数', dates: [] });
      const dates = new CronJob(expr, () => {}).nextDates(5).map((d: any) => d.toISOString?.() ?? d);
      return reply.send({ dates });
    } catch {
      return reply.code(400).send({ error: '无效的 cron 表达式', dates: [] });
    }
  });

  fastify.get('/api/cron/jobs/:id/logs', viewOpts, handleCron(async (request, reply) => {
    const jobId = Number((request.params as any).id);
    if (!await requireCronJobAccess(request, reply, jobId)) return reply;
    const query = request.query as any;
    if (query.limit === '' || query.offset === '') throw new Error('CRON_INVALID_PAGINATION');
    const limit = query.limit === undefined ? 20 : Number(query.limit);
    const offset = query.offset === undefined ? 0 : Number(query.offset);
    validateCronPagination(limit, offset);
    return reply.send(await cronJobService.getLogs(jobId, limit, offset));
  }));

  // ========== Script管理 API ==========

  fastify.get('/api/cron/scripts', viewOpts, handleCron(async (_req, reply) => reply.send(await scriptService.getAllScripts())));

  fastify.get('/api/cron/scripts/:id', viewOpts, handleCron(async (request, reply) => {
    const script = await scriptService.getScriptById(Number((request.params as any).id));
    return script ? reply.send(script) : reply.code(404).send({ error: '脚本不存在' });
  }));

  fastify.post('/api/cron/scripts', manageOpts, handleCron(async (request, reply) => {
    const body = request.body as any;
    if (!body.name || typeof body.name !== 'string') return reply.code(400).send({ error: '缺少必要参数：name' });
    if (!body.content || typeof body.content !== 'string' || !body.content.trim()) return reply.code(400).send({ error: '缺少必要参数：content' });
    if (!body.target_db_type || !VALID_SCRIPT_DB_TYPES.includes(body.target_db_type)) {
      return reply.code(400).send({ error: `无效的 target_db_type，可选值：${VALID_SCRIPT_DB_TYPES.join(', ')}` });
    }
    const id = await scriptService.createScript({
      name: body.name, description: body.description, content: body.content,
      target_db_type: body.target_db_type, script_type: body.script_type || 'sql',
    });
    return reply.code(201).send({ id, message: '创建成功' });
  }));

  fastify.put('/api/cron/scripts/:id', manageOpts, handleCron(async (request, reply) => {
    const scriptId = Number((request.params as any).id);
    const body = request.body as any;
    if (body.target_db_type !== undefined && (typeof body.target_db_type !== 'string' || !VALID_SCRIPT_DB_TYPES.includes(body.target_db_type))) {
      return reply.code(400).send({ error: `无效的 target_db_type，可选值：${VALID_SCRIPT_DB_TYPES.join(', ')}` });
    }
    if (!await scriptService.getScriptById(scriptId)) return reply.code(404).send({ error: '脚本不存在' });
    const updated = await scriptService.updateScript(scriptId, {
      name: body.name, description: body.description, content: body.content,
      target_db_type: body.target_db_type, script_type: body.script_type,
    }, (request as any).user);
    return updated ? reply.send({ message: '更新成功' }) : reply.code(400).send({ error: '没有可更新的字段' });
  }));

  fastify.delete('/api/cron/scripts/:id', manageOpts, handleCron(async (request, reply) => {
    const scriptId = Number((request.params as any).id);
    if (!await scriptService.getScriptById(scriptId) || !await scriptService.deleteScript(scriptId, (request as any).user)) {
      return reply.code(404).send({ error: '脚本不存在' });
    }
    return reply.send({ message: '删除成功' });
  }));

  fastify.post('/api/cron/scripts/test', manageRateOpts, handleCron(async (request, reply) => {
    const body = request.body as { instance_id?: unknown; content?: unknown; database?: unknown } | null;
    if (!Number.isSafeInteger(body?.instance_id) || Number(body?.instance_id) <= 0) {
      return reply.code(400).send({ error: '缺少必要参数：instance_id（正整数）' });
    }
    if (typeof body?.content !== 'string' || !body.content.trim()) return reply.code(400).send({ error: '缺少必要参数：content' });
    if (body.database != null && typeof body.database !== 'string') return reply.code(400).send({ error: '无效的 database' });
    if (!hasInstanceAccess((request as any).user, Number(body.instance_id), 'read-only')) return reply.code(403).send({ error: '无权访问该实例' });
    return sendRetired(reply, DATABASE_INVESTIGATION_ONLY);
  }));

  fastify.post('/api/cron/scripts/:id/test', manageRateOpts, handleCron(async (request, reply) => {
    const body = request.body as any;
    if (!body.instance_id || typeof body.instance_id !== 'number') return reply.code(400).send({ error: '缺少必要参数：instance_id（数字类型）' });
    if (!hasInstanceAccess((request as any).user, Number(body.instance_id), 'read-only')) return reply.code(403).send({ error: '无权访问该实例' });
    if (!await scriptService.getScriptById(Number((request.params as any).id))) return reply.code(404).send({ error: '脚本不存在' });
    return sendRetired(reply, DATABASE_INVESTIGATION_ONLY);
  }));
}
