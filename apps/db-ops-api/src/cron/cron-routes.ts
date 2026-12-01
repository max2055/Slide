import { validateCronPagination } from './cron-storage-error.js';
import { cronRunStore } from './cron-run-store.js';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { CronJob } from 'cron';
import { cronJobService } from './cron-job-service.js';
import { scriptService } from './script-service.js';
import type { CronManager } from './cron-manager.js';
import { bindScript, readScriptTargetDatabase, rebindScriptDatabase, validateBinding } from './script-policy.js';
import type { CronJobConfig } from './types.js';
import { sqlExecutor } from '../sql-executor.js';
import { requirePermission } from '../auth/require-permission.js';
import { getAccessibleInstanceIds, hasInstanceAccess, hasUnrestrictedInstanceAccess } from '../auth/require-instance-access.js';
import { actorContextService } from '../auth/actor-context.js';
import { dbConnection } from '../db-connection.js';
import { assertCronActorAccess, assertCronMysqlTarget } from './cron-authority.js';
import { expensiveOperationRateLimitConfig } from '../security/http-security.js';
import { validateCronTimeoutSeconds } from '../adapter/runtime-policy.js';

function cronErrorStatus(error: Error): number {
  if (error.message?.startsWith('Invalid cron timeout:')) return 400;
  if (error.message === 'CRON_STORAGE_UNAVAILABLE') return 503;
  if (error.message?.startsWith('WORKER_LEASE') || error.message === 'WORKER_STOPPED') return 503;
  if (error.message === 'CRON_IDEMPOTENCY_CONFLICT' || error.message === 'CRON_JOB_NAME_CONFLICT') return 409;
  if (['CRON_RUN_STORE_UNAVAILABLE', 'CRON_AUDIT_UNAVAILABLE', 'CRON_AUTHORITY_UNAVAILABLE', 'WORKFLOW_RUNTIME_UNAVAILABLE'].includes(error.message)) return 503;
  if (['CRON_SCRIPT_ACCESS_DENIED', 'CRON_TRIGGER_SCOPE_DENIED', 'CRON_TARGET_ACCESS_REVOKED',
    'CRON_OWNER_PERMISSION_REVOKED', 'CRON_OWNER_REBIND_DENIED', 'CRON_OWNER_UNAVAILABLE'].includes(error.message)) return 403;
  return error.message?.startsWith('CRON_') ? 400 : 500;
}

export function registerCronRoutes(fastify: FastifyInstance, verifyToken: preHandlerHookHandler, getCronManager: () => CronManager | undefined) {
  const jobResponse = (job: CronJobConfig) => {
    const targetDatabase = readScriptTargetDatabase(job.script_binding);
    return targetDatabase === undefined ? job : { ...job, target_database: targetDatabase };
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
    // Only server-authorized actor identity is persisted; request bindings are ignored.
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
    const job = { ...existing, target_instance_id: target, task_type: body.task_type ?? existing?.task_type ?? 'agent' };
    await assertCronActorAccess(owner, job);
    let scope = existing?.resource_scope;
    if (!scope || rebinding || body.target_instance_id !== undefined) {
      const pool = dbConnection.getPool();
      if (!pool) throw new Error('CRON_AUTHORITY_UNAVAILABLE');
      const [rows] = target === null
        ? await pool.execute('SELECT id FROM database_instances')
        : await pool.execute('SELECT id FROM database_instances WHERE id = ?', [target]);
      const ids = (rows as Array<{ id: number }>).map(row => Number(row.id));
      if (target !== null && !ids.includes(target)) throw new Error('CRON_TARGET_DELETED');
      scope = { version: 1, targetInstanceId: target, instanceIds: ids.filter(id => hasInstanceAccess(owner, id)), serverIds: [], networkDeviceIds: [] };
    }
    return { owner_user_id: ownerId, principal_type: 'user' as const, identity_status: 'bound' as const,
      resource_scope: scope, identity_audit: { bound_by: request.user.userId, owner_user_id: ownerId,
        bound_at: new Date().toISOString(), source: rebinding ? 'admin-rebind' : 'authenticated-route' } };
  }

  // ========== Cron 任务管理 API ==========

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

  // 获取所有定时任务
  fastify.get('/api/cron/jobs', {
    preHandler: [verifyToken, requirePermission('cron:view')],
    handler: async (request, reply) => {
      try {
        const jobs = await cronJobService.getJobs(getAccessibleInstanceIds((request as any).user));
        return reply.send(jobs.map(jobResponse));
      } catch (error: any) {
        return reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    }
  });

  // 获取单个定时任务
  fastify.get('/api/cron/jobs/:id', {
    preHandler: [verifyToken, requirePermission('cron:view')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const job = await requireCronJobAccess(request, reply, Number(id));
        if (!job) return reply;
        return reply.send(jobResponse(job));
      } catch (error: any) {
        return reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    }
  });

  // 新建定时任务
  fastify.post('/api/cron/jobs', {
    preHandler: [verifyToken, requirePermission('cron:manage')],
    handler: async (request, reply) => {
      try {
        const body = request.body as any;

        // Validate required fields
        if (!body.name || !body.task_description || !body.cron_expr) {
          return reply.code(400).send({ error: '缺少必要参数：name, task_description, cron_expr' });
        }
        if (body.target_instance_id == null) {
          if (!hasUnrestrictedInstanceAccess((request as any).user)) {
            return reply.code(403).send({ error: '创建全局定时任务需要不受限的实例管理权限' });
          }
        } else if (!hasInstanceAccess((request as any).user, Number(body.target_instance_id), 'read-write')) {
          return reply.code(403).send({ error: '无权以读写级别访问目标实例' });
        }

        // Validate cron expression and timezone
        try {
          new CronJob(body.cron_expr, () => {}, null, false, body.timezone || 'Asia/Shanghai');
        } catch {
          return reply.code(400).send({ error: '无效的 cron 表达式或时区' });
        }

        if (body.timeout_seconds !== undefined) validateCronTimeoutSeconds(body.timeout_seconds);
        const identity = await bindJobIdentity(request, body);
        const scriptBinding = await bindJobScript(request, body);
        const id = await cronJobService.createJob({
          ...identity,
          name: body.name,
          task_description: body.task_description,
          cron_expr: body.cron_expr,
          task_type: body.task_type,
          script_id: body.script_id,
          script_binding: scriptBinding,
          target_instance_id: body.target_instance_id,
          timezone: body.timezone,
          description: body.description,
          timeout_seconds: body.timeout_seconds,
          retry_count: body.retry_count,
        });

        await getCronManager()?.reload();
        return reply.code(201).send({ id, message: '创建成功' });
      } catch (error: any) {
        return reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    }
  });

  // 更新定时任务
  fastify.put('/api/cron/jobs/:id', {
    preHandler: [verifyToken, requirePermission('cron:manage')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const body = request.body as any;

        const existing = await requireCronJobAccess(request, reply, Number(id), 'read-write');
        if (!existing) return reply;
        if (body.target_instance_id !== undefined) {
          if (body.target_instance_id == null) {
            if (!hasUnrestrictedInstanceAccess((request as any).user)) {
              return reply.code(403).send({ error: '创建全局定时任务需要不受限的实例管理权限' });
            }
          } else if (!hasInstanceAccess((request as any).user, Number(body.target_instance_id), 'read-write')) {
            return reply.code(403).send({ error: '无权以读写级别访问目标实例' });
          }
        }

        // Validate cron expression / timezone if provided
        if (body.cron_expr || body.timezone !== undefined) {
          try {
            new CronJob(body.cron_expr || existing.cron_expr, () => {}, null, false, body.timezone || existing.timezone || 'Asia/Shanghai');
          } catch {
            return reply.code(400).send({ error: '无效的 cron 表达式或时区' });
          }
        }

        if (body.timeout_seconds !== undefined) validateCronTimeoutSeconds(body.timeout_seconds);
        const identity = await bindJobIdentity(request, body, existing);
        const scriptBinding = await bindJobScript(request, body, existing);
        const updated = await cronJobService.updateJob(Number(id), {
          ...identity,
          name: body.name,
          task_description: body.task_description,
          cron_expr: body.cron_expr,
          enabled: body.enabled,
          task_type: body.task_type,
          script_id: body.script_id,
          script_binding: scriptBinding,
          target_instance_id: body.target_instance_id,
          timezone: body.timezone,
          description: body.description,
          timeout_seconds: body.timeout_seconds,
          retry_count: body.retry_count,
        });

        if (!updated) {
          return reply.code(400).send({ error: '没有可更新的字段' });
        }

        // Reload CronManager to apply changes
        await getCronManager()?.reload();

        return reply.send({ message: '更新成功' });
      } catch (error: any) {
        return reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    }
  });

  // 启停定时任务
  fastify.post('/api/cron/jobs/:id/toggle', {
    preHandler: [verifyToken, requirePermission('cron:manage')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const body = request.body as any;

        if (body.enabled === undefined) {
          return reply.code(400).send({ error: '缺少 enabled 参数' });
        }

        const existing = await requireCronJobAccess(request, reply, Number(id), 'read-write');
        if (!existing) return reply;

        if (body.enabled && existing.identity_status !== 'bound') throw new Error('CRON_OWNER_REQUIRED');
        await cronJobService.toggleJob(Number(id), body.enabled);

        // Reload CronManager to apply changes
        await getCronManager()?.reload();

        return reply.send({ message: body.enabled ? '已启用' : '已停用' });
      } catch (error: any) {
        return reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    }
  });

  // 手动触发定时任务（通过 CronManager.executeJob 处理 script/agent 分支）
  fastify.post('/api/cron/jobs/:id/run', {
    preHandler: [verifyToken, requirePermission('cron:manage')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const config = await requireCronJobAccess(request, reply, Number(id), 'read-write');
        if (!config) return;

        // Route through CronManager.executeJob() which handles task_type branching:
        // script jobs → executeScriptJob() (SqlExecutor), agent jobs → cronExecutor.execute()
        const body = request.body ?? {};
        if (!body || typeof body !== 'object' || Object.keys(body).length) return reply.code(400).send({ error: 'CRON_RUN_PARAMS_UNSUPPORTED' });
        const key = request.headers['idempotency-key'];
        if (key !== undefined && (typeof key !== 'string' || !key || key.length > 200)) return reply.code(400).send({ error: 'CRON_IDEMPOTENCY_KEY_INVALID' });
        const manager = getCronManager();
        if (!manager) return reply.code(503).send({ error: 'WORKFLOW_RUNTIME_UNAVAILABLE' });
        const run = await manager.triggerJob(config, (request as any).user, key as string | undefined, body);
        return reply.code(202).send({ runId: run.runId, jobId: run.jobId, status: run.status, message: '已接受执行，结果请按 runId 查询' });
      } catch (error: any) {
        return reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    }
  });

  fastify.get('/api/cron/jobs/:id/runs', {
    preHandler: [verifyToken, requirePermission('cron:view')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as { id: string };
        if (!await requireCronJobAccess(request, reply, Number(id))) return;
        const { requestKey } = request.query as { requestKey?: string };
        if (!requestKey || requestKey.length > 200) return reply.code(400).send({ error: 'CRON_IDEMPOTENCY_KEY_INVALID' });
        const run = await cronRunStore.findRequest(Number(id), (request as any).user.userId, requestKey);
        if (!run) return reply.code(404).send({ error: 'CRON_RUN_NOT_FOUND' });
        return reply.send(run);
      } catch (error: any) { return reply.code(cronErrorStatus(error)).send({ error: error.message }); }
    },
  });

  fastify.get('/api/cron/jobs/:id/runs/:runId', {
    preHandler: [verifyToken, requirePermission('cron:view')],
    handler: async (request, reply) => {
      try {
        const { id, runId } = request.params as { id: string; runId: string };
        if (!await requireCronJobAccess(request, reply, Number(id))) return;
        const run = await cronRunStore.get(runId);
        if (!run || run.jobId !== Number(id)) return reply.code(404).send({ error: 'CRON_RUN_NOT_FOUND' });
        return reply.send(run);
      } catch (error: any) { return reply.code(cronErrorStatus(error)).send({ error: error.message }); }
    },
  });

  // 删除定时任务
  fastify.delete('/api/cron/jobs/:id', {
    preHandler: [verifyToken, requirePermission('cron:manage')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;

        const existing = await requireCronJobAccess(request, reply, Number(id), 'read-write');
        if (!existing) return reply;

        const deleted = await cronJobService.deleteJob(Number(id));
        if (!deleted) {
          return reply.code(500).send({ error: '删除失败，数据库操作未生效' });
        }
        await getCronManager()?.reload();
        return reply.send({ message: '删除成功' });
      } catch (error: any) {
        return reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    }
  });

  // Cron 表达式预览：返回接下来 5 次执行时间
  fastify.get('/api/cron/jobs/preview', {
    preHandler: [verifyToken, requirePermission('cron:view')],
    handler: async (request, reply) => {
      try {
        const { expr } = request.query as { expr?: string };
        if (!expr) {
          return reply.code(400).send({ error: '缺少 expr 参数', dates: [] });
        }
        const job = new CronJob(expr, () => {});
        const dates = job.nextDates(5).map((d: any) => d.toISOString?.() ?? d);
        reply.send({ dates });
      } catch {
        reply.code(400).send({ error: '无效的 cron 表达式', dates: [] });
      }
    }
  });

  // 获取定时任务执行日志
  fastify.get('/api/cron/jobs/:id/logs', {
    preHandler: [verifyToken, requirePermission('cron:view')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        if (!await requireCronJobAccess(request, reply, Number(id))) return reply;
        const query = request.query as any;
        if (query.limit === '' || query.offset === '') throw new Error('CRON_INVALID_PAGINATION');
        const limit = query.limit === undefined ? 20 : Number(query.limit);
        const offset = query.offset === undefined ? 0 : Number(query.offset);
        validateCronPagination(limit, offset);

        const result = await cronJobService.getLogs(Number(id), limit, offset);
        return reply.send(result);
      } catch (error: any) {
        return reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    }
  });

  // ========== Script管理 API ==========

  // 获取所有脚本
  fastify.get('/api/cron/scripts', {
    preHandler: [verifyToken, requirePermission('cron:view')],
    handler: async (request, reply) => {
      try {
        const scripts = await scriptService.getAllScripts();
        return reply.send(scripts);
      } catch (error: any) {
        return reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    }
  });

  // 获取单个脚本详情
  fastify.get('/api/cron/scripts/:id', {
    preHandler: [verifyToken, requirePermission('cron:view')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const script = await scriptService.getScriptById(Number(id));
        if (!script) return reply.code(404).send({ error: '脚本不存在' });
        return reply.send(script);
      } catch (error: any) {
        return reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    }
  });

  // 新建脚本
  fastify.post('/api/cron/scripts', {
    preHandler: [verifyToken, requirePermission('cron:manage')],
    handler: async (request, reply) => {
      try {
        const body = request.body as any;

        if (!body.name || typeof body.name !== 'string') {
          return reply.code(400).send({ error: '缺少必要参数：name' });
        }
        if (!body.content || typeof body.content !== 'string' || !body.content.trim()) {
          return reply.code(400).send({ error: '缺少必要参数：content' });
        }
        const validDbTypes = ['mysql', 'postgresql', 'oracle', 'dameng', 'mongodb', 'redis', 'elasticsearch'];
        if (!body.target_db_type || !validDbTypes.includes(body.target_db_type)) {
          return reply.code(400).send({ error: `无效的 target_db_type，可选值：${validDbTypes.join(', ')}` });
        }

        const id = await scriptService.createScript({
          name: body.name,
          description: body.description,
          content: body.content,
          target_db_type: body.target_db_type,
          script_type: body.script_type || 'sql',
        });

        return reply.code(201).send({ id, message: '创建成功' });
      } catch (error: any) {
        return reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    }
  });

  // 更新脚本
  fastify.put('/api/cron/scripts/:id', {
    preHandler: [verifyToken, requirePermission('cron:manage')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const body = request.body as any;

        const existing = await scriptService.getScriptById(Number(id));
        if (!existing) return reply.code(404).send({ error: '脚本不存在' });

        const updated = await scriptService.updateScript(Number(id), {
          name: body.name,
          description: body.description,
          content: body.content,
          target_db_type: body.target_db_type,
          script_type: body.script_type,
        }, (request as any).user);

        if (!updated) {
          return reply.code(400).send({ error: '没有可更新的字段' });
        }

        reply.send({ message: '更新成功' });
      } catch (error: any) {
        reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    }
  });

  // 删除脚本
  fastify.delete('/api/cron/scripts/:id', {
    preHandler: [verifyToken, requirePermission('cron:manage')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;

        const existing = await scriptService.getScriptById(Number(id));
        if (!existing) return reply.code(404).send({ error: '脚本不存在' });

        const deleted = await scriptService.deleteScript(Number(id), (request as any).user);
        if (!deleted) return reply.code(404).send({ error: '脚本不存在' });
        reply.send({ message: '删除成功' });
      } catch (error: any) {
        reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    }
  });

  // 草稿测试不创建脚本，关闭表单或请求失败也不会在脚本库留下记录。
  fastify.post('/api/cron/scripts/test', {
    config: { rateLimit: expensiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('cron:manage')],
    handler: async (request, reply) => {
      const body = request.body as { instance_id?: unknown; content?: unknown; database?: unknown } | null;
      if (!Number.isSafeInteger(body?.instance_id) || Number(body?.instance_id) <= 0) {
        return reply.code(400).send({ error: '缺少必要参数：instance_id（正整数）' });
      }
      if (typeof body?.content !== 'string' || !body.content.trim()) {
        return reply.code(400).send({ error: '缺少必要参数：content' });
      }
      if (body.database != null && typeof body.database !== 'string') {
        return reply.code(400).send({ error: '无效的 database' });
      }
      const instanceId = Number(body.instance_id);
      if (!hasInstanceAccess((request as any).user, instanceId, 'read-only')) {
        return reply.code(403).send({ error: '无权访问该实例' });
      }
      try {
        const result = await sqlExecutor.executeSql(instanceId, body.content, {
          database: typeof body.database === 'string' ? body.database : undefined,
          userId: String((request as any).user.userId),
          username: (request as any).user.username,
          ipAddress: request.ip,
        });
        if (result.rows && result.rows.length > 100) {
          result.rows = result.rows.slice(0, 100);
          result.rowCount = result.rows.length;
        }
        return reply.send(result);
      } catch (error: any) {
        return reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    },
  });

  // 测试执行脚本（dry-run，结果限制100行）
  fastify.post('/api/cron/scripts/:id/test', {
    config: { rateLimit: expensiveOperationRateLimitConfig },
    preHandler: [verifyToken, requirePermission('cron:manage')],
    handler: async (request, reply) => {
      try {
        const { id } = request.params as any;
        const body = request.body as any;

        if (!body.instance_id || typeof body.instance_id !== 'number') {
          return reply.code(400).send({ error: '缺少必要参数：instance_id（数字类型）' });
        }
        if (!hasInstanceAccess((request as any).user, Number(body.instance_id), 'read-only')) {
          return reply.code(403).send({ error: '无权访问该实例' });
        }

        const script = await scriptService.getScriptById(Number(id));
        if (!script) return reply.code(404).send({ error: '脚本不存在' });

        const result = await sqlExecutor.executeSql(body.instance_id, script.content, {
          database: body.database || undefined,
        });

        // Limit rows returned to 100 to avoid large payloads
        if (result.rows && result.rows.length > 100) {
          result.rows = result.rows.slice(0, 100);
          result.rowCount = result.rows.length;
        }

        reply.send(result);
      } catch (error: any) {
        reply.code(cronErrorStatus(error)).send({ error: error.message });
      }
    }
  });

}
