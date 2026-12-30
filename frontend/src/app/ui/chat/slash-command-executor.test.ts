import { describe, it, expect, vi } from 'vitest';
import { executeSlashCommand } from './slash-command-executor.ts';
import { CATEGORY_LABELS, SLASH_COMMANDS } from './slash-commands.ts';
import type { DirectGatewayClient } from '../direct-gateway.ts';

const run = async (name: string, row: Record<string, unknown> = {}, args = '') => {
  const request = vi.fn().mockResolvedValue({ sessions: [{ key: 'main', ...row }] });
  const result = await executeSlashCommand({ request } as unknown as DirectGatewayClient, 'main', name, args);
  return { result, request };
};

describe('MAX-626 /usage trustworthy statistics (#413)', () => {
  it('does not substitute message count or zero for missing token fields', async () => {
    const { result } = await run('usage', { message_count: 100 });
    expect(result.content).toContain('Input: 不可用');
    expect(result.content).toContain('Output: 不可用');
    expect(result.content).toContain('Total: 不可用');
    expect(result.content).toContain('Context: 不可用');
    expect(result.content).not.toContain('**0**');
  });
  it('preserves actual zero and nonzero measurements', async () => {
    expect((await run('usage', { inputTokens: 0, outputTokens: 0, totalTokens: 0 })).result.content).toContain('Total: **0** tokens');
    const { result } = await run('usage', { inputTokens: 1200, outputTokens: 300 });
    expect(result.content).toContain('Total: **1.5k** tokens');
    expect(result.content).toContain('Context: 不可用');
  });
  it.each([null, -1, NaN, Infinity, '10'])('rejects untrusted numeric value %s', async value => {
    expect((await run('usage', { inputTokens: value, outputTokens: 2 })).result.content).toContain('Total: 不可用');
  });
  it('displays real contextTokens and cachedTokens with hit rate when present', async () => {
    const { result } = await run('usage', { inputTokens: 1200, outputTokens: 300, cachedTokens: 800, contextTokens: 128000 });
    expect(result.content).toContain('Cached: **800** tokens (67% 命中)');
    expect(result.content).toContain('Context: **128k** tokens');
  });
});

it('MAX-644 /help groups all commands under one heading per category (#712)', async () => {
  const { result } = await run('help');
  const categories = [...new Set(SLASH_COMMANDS.map(c => c.category ?? 'session'))];
  for (const cat of categories) {
    const title = `**${CATEGORY_LABELS[cat] ?? cat}**`;
    expect(result.content.split(title)).toHaveLength(2);
    const block = result.content.split(title)[1].split('\n**')[0];
    for (const cmd of SLASH_COMMANDS.filter(c => (c.category ?? 'session') === cat)) expect(block).toContain(`/${cmd.name}`);
  }
});

it('MAX-628 steer delegates active-run authority and MAX-641 suggests only available actions (#414/#644)', async () => {
  const request = vi.fn().mockResolvedValue({ status: 'no_active_run' });
  const result = await executeSlashCommand({ request } as unknown as DirectGatewayClient, 'main', 'steer', 'hello');
  expect(request).toHaveBeenCalledWith('chat.steer', { sessionKey: 'main', message: 'hello' });
  expect(result.content).not.toContain('/redirect');
  expect(result.content).toContain('聊天输入框');
  expect(request).not.toHaveBeenCalledWith('chat.send', expect.anything());
});

it('steer marks unknown side effects without replay and ignores cached running status', async () => {
  const request = vi.fn().mockRejectedValue(new Error('lost acknowledgement'));
  const result = await executeSlashCommand({ request } as unknown as DirectGatewayClient, 'B', 'steer', 'hello', {
    sessionsResult: { sessions: [{ key: 'A', status: 'running' }] } as never,
  });
  expect(request).toHaveBeenCalledExactlyOnceWith('chat.steer', { sessionKey: 'B', message: 'hello' });
  expect(result.failure).toBe('unknown');
});

it('steer resolves an ended descendant explicitly without falling back to its parent', async () => {
  const request = vi.fn().mockResolvedValue({ status: 'no_active_run' });
  const result = await executeSlashCommand({ request } as unknown as DirectGatewayClient, 'agent:main:parent', 'steer', 'child hello', {
    sessionsResult: { sessions: [{ key: 'agent:main:subagent:child', spawnedBy: 'agent:main:parent', endedAt: 1 }] } as never,
  });
  expect(request).toHaveBeenCalledWith('chat.steer', { sessionKey: 'agent:main:subagent:child', message: 'hello' });
  expect(result.content).not.toContain('/redirect');
});

it('/compact triggers chat.compact, reports before/after tokens, handles too_short and 409 busy, and /usage shows current context occupancy separately from total', async () => {
  const compactReq = vi.fn().mockResolvedValueOnce({
    ok: true, compacted: true, kind: 'llm', generation: 2, tokensBefore: 820_000, tokensAfter: 90_000, summaryPreview: '已保留核心结论',
  }).mockResolvedValueOnce({ ok: true, compacted: false, reason: 'too_short' })
    .mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 409, code: 'SESSION_BUSY' }));
  const client = { request: compactReq } as unknown as DirectGatewayClient;

  const ok = await executeSlashCommand(client, 'sess-1', 'compact', '聚焦慢查询');
  expect(compactReq).toHaveBeenCalledWith('chat.compact', { sessionKey: 'sess-1', instructions: '聚焦慢查询' });
  expect(ok.action).toBe('refresh');
  expect(ok.content).toContain('第 2 次');
  expect(ok.content).toContain('820k');
  expect(ok.content).toContain('90k');

  const short = await executeSlashCommand(client, 'sess-1', 'compact', '');
  expect(short.content).toContain('暂无需压缩');

  const busy = await executeSlashCommand(client, 'sess-1', 'compact', '');
  expect(busy.failure).toBe('retryable');
  expect(busy.content).toContain('正在执行任务');

  const { result: usage } = await run('usage', {
    inputTokens: 1_500_000, outputTokens: 300_000, totalTokens: 1_800_000,
    lastPromptTokens: 320_000, contextTokens: 1_000_000, compactionCheckpointCount: 2,
  });
  expect(usage.content).toContain('Total: **1.8M** tokens');
  expect(usage.content).toContain('当前上下文占用: **320k** / **1M** tokens (32%)');
  expect(usage.content).toContain('已压缩: 第 **2** 次');
});
