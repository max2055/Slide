import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerChatRoutes } from '../chat-routes.js';
import { registerHttpSecurity } from '../security/http-security.js';
import { registerCronRoutes } from './cron-routes.js';
import { cronJobService } from './cron-job-service.js';
import { cronRunStore } from './cron-run-store.js';

const run = { runId: 'f8479ecf-2130-4c4b-bfa9-1e7369f397c2', jobId: 41, status: 'queued', triggeredBy: 7 };
const job = { id: 41, owner_user_id: 8, target_instance_id: 12 };
const endpoints = [
  { name: 'enqueue', method: 'POST', path: '/api/cron/jobs/41/run' },
  { name: 'runId', method: 'GET', path: `/api/cron/jobs/41/runs/${run.runId}` },
  { name: 'requestKey', method: 'GET', path: '/api/cron/jobs/41/runs?requestKey=socket-key' },
] as const;
const scenarios = ['success', 'missing-job', 'scope-denied', 'permission-denied', 'lookup-error', 'operation-error', 'invalid-input', 'missing-run', 'foreign-run'] as const;

const matrix = endpoints.flatMap(endpoint => scenarios.filter(s =>
  !(s === 'missing-run' && endpoint.name === 'enqueue') && !(s === 'invalid-input' && endpoint.name === 'runId') && !(s === 'foreign-run' && endpoint.name !== 'runId'),
).map(scenario => [endpoint, scenario] as const));

it.each(matrix)('MAX-684 socket %j %s keeps JSON and single-enqueue/noReplay semantics', async (endpoint, scenario) => {
  const app = Fastify();
  const actor = { userId: 7, roles: [], permissions: scenario === 'permission-denied' ? [] : ['cron:manage', 'cron:view'], instanceScopes: scenario === 'scope-denied' ? {} : { 12: 'read-write' } };
  const lookup = vi.spyOn(cronJobService, 'getJobById').mockResolvedValue(scenario === 'missing-job' ? null : job as any);
  if (scenario === 'lookup-error') lookup.mockRejectedValue(new Error('CRON_STORAGE_UNAVAILABLE'));
  const triggerJob = vi.fn(async () => run);
  const get = vi.spyOn(cronRunStore, 'get').mockResolvedValue(scenario === 'missing-run' ? null : scenario === 'foreign-run' ? { ...run, jobId: 42 } as any : run as any);
  const find = vi.spyOn(cronRunStore, 'findRequest').mockResolvedValue(scenario === 'missing-run' ? null : run as any);
  if (scenario === 'operation-error') {
    triggerJob.mockRejectedValue(new Error('CRON_IDEMPOTENCY_CONFLICT'));
    get.mockRejectedValue(new Error('CRON_RUN_STORE_UNAVAILABLE'));
    find.mockRejectedValue(new Error('CRON_RUN_STORE_UNAVAILABLE'));
  }
  const verifyToken = async (req: any) => { req.user = actor; };
  try {
    app.addHook('onSend', async (_req, _rep, payload) => payload);
    await registerHttpSecurity(app);
    await registerChatRoutes(app, { verifyToken, service: {} as any, handleChatSend: vi.fn() });
    registerCronRoutes(app, verifyToken, () => ({ triggerJob } as any));
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const path = scenario === 'invalid-input' && endpoint.name === 'requestKey' ? '/api/cron/jobs/41/runs' : endpoint.path;
    const response = await fetch(address + path, {
      method: endpoint.method, headers: { 'content-type': 'application/json', 'idempotency-key': 'socket-key' },
      ...(endpoint.method === 'POST' ? { body: JSON.stringify(scenario === 'invalid-input' ? { unexpected: true } : {}) } : {}),
    });
    const expectations: Record<typeof scenarios[number], [number, unknown]> = {
      success: endpoint.name === 'enqueue' ? [202, { runId: run.runId, jobId: 41, status: 'queued', message: '已接受执行，结果请按 runId 查询' }] : [200, run],
      'missing-job': [404, { error: '定时任务不存在' }], 'scope-denied': [404, { error: '定时任务不存在' }],
      'permission-denied': [403, { error: '权限不足' }], 'lookup-error': [503, { error: 'INTERNAL_ERROR' }],
      'operation-error': endpoint.name === 'enqueue' ? [409, { error: 'CRON_IDEMPOTENCY_CONFLICT' }] : [503, { error: 'INTERNAL_ERROR' }],
      'invalid-input': [400, { error: endpoint.name === 'enqueue' ? 'CRON_RUN_PARAMS_UNSUPPORTED' : 'CRON_IDEMPOTENCY_KEY_INVALID' }],
      'missing-run': [404, { error: 'CRON_RUN_NOT_FOUND' }], 'foreign-run': [404, { error: 'CRON_RUN_NOT_FOUND' }],
    };
    const [expectedStatus, expectedBody] = expectations[scenario];
    expect(response.status).toBe(expectedStatus);
    const reached = ['success', 'operation-error', 'missing-run', 'foreign-run'].includes(scenario);
    expect(triggerJob).toHaveBeenCalledTimes(endpoint.name === 'enqueue' && reached ? 1 : 0);
    expect(get).toHaveBeenCalledTimes(endpoint.name === 'runId' && reached ? 1 : 0);
    expect(find).toHaveBeenCalledTimes(endpoint.name === 'requestKey' && reached ? 1 : 0);
    if (endpoint.name === 'enqueue' && reached) expect(triggerJob).toHaveBeenCalledWith(job, actor, 'socket-key', {});
    if (endpoint.name === 'requestKey' && reached) expect(find).toHaveBeenCalledWith(41, 7, 'socket-key');
    if (endpoint.name === 'runId' && reached) expect(get).toHaveBeenCalledWith(run.runId);
    const body = await response.text();
    expect(Buffer.byteLength(body)).toBeGreaterThan(0);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(JSON.parse(body)).toEqual(expectedBody);
  } finally { await app.close(); vi.restoreAllMocks(); }
});
