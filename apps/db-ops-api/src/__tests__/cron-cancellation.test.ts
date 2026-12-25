import { afterEach, expect, it, vi } from 'vitest';
import { AgentRunner, ToolRegistry, type LLMProvider, type Tool } from '@slide/agent-core';
import { CronExecutor } from '../cron/cron-executor.js';
import { CronManager } from '../cron/cron-manager.js';

vi.mock('../db-connection', () => ({ dbConnection: { getPool: () => null } }));
vi.mock('../sql-executor', () => ({ sqlExecutor: {} }));
vi.mock('../cron/cron-authority.js', () => ({ cronAuthorityService: { authorize: async () => ({ audit: {}, refreshActor: async () => ({ userId: 7 }) }) }, CRON_MAINTENANCE_HANDLERS: new Set() }));

type ToolExecutionContext = NonNullable<Parameters<Tool['execute']>[1]>;
const done = { content: 'done', finishReason: 'stop', usage: {}, shouldExecuteTools: false, hasToolCalls: false, toolCalls: [] };
const gate = () => { let release!: () => void; return { promise: new Promise<void>(r => { release = r; }), release }; };

function setup(execute?: (_args: Record<string, unknown>, context?: ToolExecutionContext) => Promise<string>, chat?: LLMProvider['chat']) {
  const tools = new ToolRegistry();
  if (execute) tools.register({ name: 'probe', description: 'isolated counter', readOnly: true, concurrencySafe: false, exclusive: false, parameters: { type: 'object', properties: {} }, execute });
  const provider = {
    getDefaultModel: () => 'probe',
    chat: chat ?? vi.fn(async msgs => !execute || msgs.some(m => m.role === 'tool') ? done
      : { ...done, content: null, finishReason: 'tool_calls', shouldExecuteTools: true, hasToolCalls: true, toolCalls: [{ id: 'p', name: 'probe', arguments: {} }, { id: 'p2', name: 'probe', arguments: {} }] }),
  } as LLMProvider;
  const runner = new AgentRunner(provider), run = vi.spyOn(runner, 'run'), executor = new CronExecutor(runner, tools, provider);
  const config = { id: 1, name: 'probe', task_type: 'agent', task_description: 'probe', timeout_seconds: 1 } as any;
  const service = { startLog: vi.fn(async () => 1), completeLog: vi.fn(async () => {}), updateRunResult: vi.fn(async () => {}), getJobById: async () => config, recordExecutionAuthority: async () => true };
  return { executor, service, manager: new CronManager(service as any, executor), config, run };
}

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

it('retains ownership of an uncooperative tool after timeout and resumes only after settlement', async () => {
  vi.useFakeTimers();
  const blocked = gate(), contexts: ToolExecutionContext[] = []; let effects = 0;
  const { manager, config, run, service } = setup(async (_a, ctx) => { contexts.push(ctx!); await blocked.promise; effects++; return 'ok'; });
  const first = manager.executeJob(config); await vi.advanceTimersByTimeAsync(1001); await first;
  expect(service.updateRunResult).toHaveBeenLastCalledWith(1, 'timeout');
  const second = manager.executeJob(config); await vi.advanceTimersByTimeAsync(1001); await second;
  expect(run).toHaveBeenCalledTimes(1); expect(contexts).toHaveLength(1);
  expect(contexts[0].signal?.aborted).toBe(true); expect(vi.getTimerCount()).toBe(0);
  blocked.release(); await run.mock.results[0].value; await vi.advanceTimersByTimeAsync(0);
  expect(effects).toBe(1); expect(contexts).toHaveLength(1);
  await manager.executeJob(config);
  expect(run).toHaveBeenCalledTimes(2);
  expect(service.updateRunResult).toHaveBeenLastCalledWith(1, 'unknown');
  expect(vi.getTimerCount()).toBe(0);
});

it('aborts cooperative tools without starting the next tool', async () => {
  vi.useFakeTimers();
  const signals: AbortSignal[] = [];
  const { executor } = setup(async (_a, ctx) => {
    signals.push(ctx!.signal!);
    await new Promise<void>((_r, rej) => ctx?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
    return 'unreachable';
  });
  const pending = executor.execute(1, 'probe', 1);
  await vi.advanceTimersByTimeAsync(1001);
  expect(await pending).toMatchObject({ stopReason: 'timeout', structuredResult: null });
  expect(signals).toHaveLength(1); expect(signals[0].aborted).toBe(true); expect(vi.getTimerCount()).toBe(0);
});

it.each([false, true])('retains a non-cooperative provider until it settles (reject=%s)', async reject => {
  vi.useFakeTimers();
  const blocked = gate(); let signal: AbortSignal | undefined;
  const { manager, config, run } = setup(undefined, vi.fn(async (_m, _t, opts) => { signal = opts?.signal; await blocked.promise; if (reject) throw new Error('late failure'); return done; }));
  const p1 = manager.executeJob(config); await vi.advanceTimersByTimeAsync(1001); await p1;
  expect(signal?.aborted).toBe(true);
  const p2 = manager.executeJob(config); await vi.advanceTimersByTimeAsync(1001); await p2;
  expect(run).toHaveBeenCalledTimes(1);
  blocked.release(); await vi.advanceTimersByTimeAsync(0);
  await manager.executeJob(config);
  expect(run).toHaveBeenCalledTimes(2); expect(vi.getTimerCount()).toBe(0);
});

it.each(['success', 'failure', 'sync-failure'])('clears timers and ownership after %s', async mode => {
  vi.useFakeTimers();
  const { manager, config, run, service } = setup();
  if (mode === 'failure') run.mockRejectedValue(new Error('failure'));
  if (mode === 'sync-failure') run.mockImplementation(() => { throw new Error('failure'); });
  await manager.executeJob(config); await manager.executeJob(config);
  expect(run).toHaveBeenCalledTimes(2);
  expect(service.updateRunResult).toHaveBeenLastCalledWith(1, mode === 'success' ? 'unknown' : 'error');
  expect(vi.getTimerCount()).toBe(0);
});

it('retains ownership even when timeout log persistence fails', async () => {
  vi.useFakeTimers();
  const blocked = gate(), { manager, config, run, service } = setup(async () => { await blocked.promise; return 'ok'; });
  service.completeLog.mockRejectedValue(new Error('storage unavailable'));
  const p1 = manager.executeJob(config).catch(() => {}); await vi.advanceTimersByTimeAsync(1001); await p1;
  const p2 = manager.executeJob(config).catch(() => {}); await vi.advanceTimersByTimeAsync(1001); await p2;
  expect(run).toHaveBeenCalledTimes(1);
  blocked.release(); await vi.advanceTimersByTimeAsync(0);
});
