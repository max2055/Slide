import { describe, expect, it, vi } from 'vitest';
import { AgentCodeExecutionService } from './agent-code-execution-service.js';

const cfg = (enabled: boolean, reasonCode = enabled ? 'SANDBOX_ENABLED' : 'SANDBOX_DISABLED') => ({ get: vi.fn().mockResolvedValue({ enabled, reasonCode }) });
const execCfg = (overrides: Record<string, unknown> = {}) => ({ get: vi.fn().mockResolvedValue({ approvalEnabled: true, restrictedNetworkEnabled: false, reasonCode: 'EXECUTION_CONFIG_READY', ...overrides }) });
const ctrl = (overrides: Record<string, unknown> = {}) => ({
  configured: vi.fn().mockReturnValue(true),
  status: vi.fn().mockResolvedValue({ status: 'ok', daemon: { reachable: true, rootless: true }, policy: { runtimes: ['shell', 'python', 'node'] } }),
  execute: vi.fn().mockResolvedValue({ jobId: 'job-1', exitCode: 0, signal: null, timedOut: false, stdout: 'ok\n', stderr: '', outputTruncated: false }),
  ...overrides,
});

describe('AgentCodeExecutionService', () => {
  it('fails closed on status/config/input/readiness/network/controller/malformed/cancellation errors and executes valid code once', async () => {
    // MAX-474 / #560: status timeout/abort/error must never dispatch execution
    for (const name of ['TimeoutError', 'AbortError', 'Error']) {
      const sb = ctrl({ status: vi.fn().mockRejectedValue(new DOMException('private probe detail', name)) });
      await expect(new AgentCodeExecutionService(cfg(true), sb).execute({ runtime: 'node', code: 'console.log(1)' }))
        .resolves.toEqual({ success: false, errorCode: 'SANDBOX_UNAVAILABLE', error: 'Sandbox code execution denied' });
      expect(sb.execute).not.toHaveBeenCalled();
    }
    for (const name of ['TimeoutError', 'AbortError']) {
      const sb = ctrl({ execute: vi.fn().mockRejectedValue(new DOMException('private execution detail', name)) });
      await expect(new AgentCodeExecutionService(cfg(true), sb).execute({ runtime: 'node', code: 'console.log(1)' }))
        .resolves.toEqual({ success: false, errorCode: 'SANDBOX_TIMEOUT', error: 'Sandbox code execution denied' });
      expect([sb.status.mock.calls.length, sb.execute.mock.calls.length]).toEqual([1, 1]);
    }
    for (const reasonCode of ['SANDBOX_DISABLED', 'SANDBOX_CONFIG_UNAVAILABLE']) {
      const sb = ctrl();
      expect(await new AgentCodeExecutionService(cfg(false, reasonCode) as any, sb as any).execute({ runtime: 'node', code: 'console.log("no")' }))
        .toEqual(expect.objectContaining({ success: false, errorCode: reasonCode }));
      expect([sb.status.mock.calls.length, sb.execute.mock.calls.length]).toEqual([0, 0]);
    }

    // Invalid inputs & non-rootless readiness
    const sbInv = ctrl();
    const svcInv = new AgentCodeExecutionService(cfg(true) as any, sbInv as any);
    await expect(svcInv.execute({ runtime: 'ruby', code: 'puts 1' })).resolves.toMatchObject({ success: false, errorCode: 'SANDBOX_RUNTIME_UNAVAILABLE' });
    await expect(svcInv.execute({ runtime: 'node', code: 'x'.repeat(1024 * 1024 + 1) })).resolves.toMatchObject({ success: false, errorCode: 'SANDBOX_INPUT_INVALID' });
    await expect(svcInv.execute({ runtime: 'node', code: 'ok', files: [{ path: '../sec' + 'ret', content: 'x' }] })).resolves.toMatchObject({ success: false, errorCode: 'SANDBOX_INPUT_INVALID' });
    expect(sbInv.execute).not.toHaveBeenCalled();

    const sbRoot = ctrl({ status: vi.fn().mockResolvedValue({ status: 'ok', daemon: { reachable: true, rootless: false }, policy: { runtimes: ['node'] } }) });
    await expect(new AgentCodeExecutionService(cfg(true) as any, sbRoot as any).execute({ runtime: 'node', code: 'console.log(1)' })).resolves.toMatchObject({ success: false, errorCode: 'SANDBOX_UNAVAILABLE' });
    expect(sbRoot.execute).not.toHaveBeenCalled();

    const sbVm = ctrl({ status: vi.fn().mockResolvedValue({ status: 'ok', daemon: { reachable: true, rootless: false, vmIsolated: true, isolationMode: 'vm-isolated' }, policy: { runtimes: ['node'] } }) });
    await expect(new AgentCodeExecutionService(cfg(true) as any, sbVm as any).execute({ runtime: 'node', code: 'console.log(1)' })).resolves.toMatchObject({ success: true });
    expect(sbVm.execute).toHaveBeenCalledTimes(1);

    // Restricted network gate
    const sbNetOff = ctrl();
    await expect(new AgentCodeExecutionService(cfg(true) as any, sbNetOff as any, execCfg() as any).execute({ runtime: 'shell', code: 'nmap -p 3306 10.17.12.0/24' })).resolves.toMatchObject({ success: false, errorCode: 'SANDBOX_NETWORK_DISABLED' });
    expect(sbNetOff.status).not.toHaveBeenCalled();

    const sbNetOn = ctrl({ status: vi.fn().mockResolvedValue({ status: 'ok', daemon: { reachable: true, rootless: true }, policy: { runtimes: ['shell'], network: 'restricted' } }) });
    await expect(new AgentCodeExecutionService(cfg(true) as any, sbNetOn as any, execCfg({ restrictedNetworkEnabled: true }) as any).execute({ runtime: 'shell', code: 'nmap -p 3306 10.17.12.0/24' })).resolves.toMatchObject({ success: true });
    expect(sbNetOn.execute.mock.calls[0][0]).toMatchObject({ networkMode: 'restricted' });

    // Valid execution exact payload & no env
    const sbOk = ctrl();
    expect(await new AgentCodeExecutionService(cfg(true) as any, sbOk as any).execute({
      runtime: 'node', code: 'console.log("ok")', files: [{ path: 'data/input.txt', content: 'input' }], timeoutMs: 5000,
    })).toEqual({ success: true, data: expect.objectContaining({ jobId: 'job-1', exitCode: 0, stdout: 'ok\n' }) });
    expect(sbOk.execute).toHaveBeenCalledTimes(1);
    expect(sbOk.execute).toHaveBeenCalledWith({
      runtime: 'node', command: ['node', 'main.mjs'],
      files: [{ path: 'main.mjs', contentBase64: Buffer.from('console.log("ok")').toString('base64') }, { path: 'data/input.txt', contentBase64: Buffer.from('input').toString('base64') }],
      timeoutMs: 5000,
    }, expect.any(AbortSignal));
    expect(sbOk.execute.mock.calls[0][0]).not.toHaveProperty('env');

    // Controller failures & malformed response
    for (const err of [new Error('SANDBOX_CLIENT_NOT_CONFIGURED'), new DOMException('timed out', 'TimeoutError')]) {
      const sbErr = ctrl({ execute: vi.fn().mockRejectedValue(err) });
      const res = await new AgentCodeExecutionService(cfg(true) as any, sbErr as any).execute({ runtime: 'node', code: 'console.log(1)' });
      expect([res.success, ['SANDBOX_UNAVAILABLE', 'SANDBOX_TIMEOUT'].includes(res.errorCode ?? ''), JSON.stringify(res).includes(err.message), sbErr.execute.mock.calls.length]).toEqual([false, true, false, 1]);
    }
    const sbBad = ctrl({ execute: vi.fn().mockResolvedValue({ stdout: 'missing fields' }) });
    await expect(new AgentCodeExecutionService(cfg(true) as any, sbBad as any).execute({ runtime: 'node', code: 'console.log(1)' })).resolves.toMatchObject({ success: false, errorCode: 'SANDBOX_EXECUTION_FAILED' });

    // Caller AbortSignal: pre-aborted & mid-status
    const sbAbort = ctrl();
    const pre = new AbortController(); pre.abort(new Error('cancelled'));
    await expect(new AgentCodeExecutionService(cfg(true) as any, sbAbort as any).execute({ runtime: 'node', code: 'console.log(1)', signal: pre.signal })).resolves.toMatchObject({ success: false, errorCode: 'SANDBOX_CANCELLED' });
    expect([sbAbort.status.mock.calls.length, sbAbort.execute.mock.calls.length]).toEqual([0, 0]);

    const mid = new AbortController();
    const sbMid = ctrl({ status: vi.fn(async (sig?: AbortSignal) => { mid.abort(new Error('abort-during-status')); expect(sig?.aborted).toBe(true); throw new DOMException('aborted', 'AbortError'); }) });
    await expect(new AgentCodeExecutionService(cfg(true) as any, sbMid as any).execute({ runtime: 'node', code: 'console.log(1)', signal: mid.signal })).resolves.toMatchObject({ success: false, errorCode: 'SANDBOX_CANCELLED' });
    expect([sbMid.status.mock.calls.length, sbMid.execute.mock.calls.length]).toEqual([1, 0]);
  });
});
