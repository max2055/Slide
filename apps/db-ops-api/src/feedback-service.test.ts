import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from './auth/actor-context.js';
import { FeedbackService } from './feedback-service.js';

const actor = (overrides: Partial<ActorContext> = {}): ActorContext => ({ userId: 7, username: 'alice', roles: [], permissions: [], sessionVersion: 1, instanceScopes: {}, requestId: 'feedback-test', ...overrides });
const row = (id = 3) => ({ id, title: '连接页报错', description: '用户在连接页保存配置时看到错误提示。', source: 'manual', status: 'pending', created_by: 7, created_by_username: 'alice', created_at: new Date('2026-09-04T00:00:00Z'), updated_at: new Date('2026-09-04T01:00:00Z') });

describe('FeedbackService', () => {
  it('enforces list scoping, trimmed create, visibility-checked update/delete, payload validation, #517 status omission, and concurrent delete', async () => {
    const listExec = vi.fn().mockResolvedValue([[row()], []]);
    const listSvc = new FeedbackService(() => ({ execute: listExec } as any));
    await listSvc.list(actor());
    await listSvc.list(actor({ username: 'admin', roles: ['admin'] }));
    expect([listExec.mock.calls[0][0].includes('WHERE f.created_by = ?'), listExec.mock.calls[0][1], listExec.mock.calls[1][0].includes('WHERE f.created_by = ?'), listExec.mock.calls[1][1]]).toEqual([true, [7], false, []]);

    const createExec = vi.fn().mockResolvedValueOnce([{ insertId: 3 }, []]).mockResolvedValueOnce([[row()], []]);
    const created = await new FeedbackService(() => ({ execute: createExec } as any)).create(actor(), { title: ' 连接页报错 ', description: ' 用户在连接页保存配置时看到错误提示。 ', source: 'manual' });
    expect([created.id, createExec.mock.calls[0][1], createExec.mock.calls[1][1]]).toEqual([3, ['连接页报错', '用户在连接页保存配置时看到错误提示。', 'manual', 7, 7, null], [3, 7]]);

    const mutExec = vi.fn().mockResolvedValueOnce([[row()], []]).mockResolvedValueOnce([{ affectedRows: 1 }, []]).mockResolvedValueOnce([[{ ...row(), title: '更新后的标题', status: 'accepted' }], []]).mockResolvedValueOnce([[row()], []]).mockResolvedValueOnce([{ affectedRows: 1 }, []]);
    const mutSvc = new FeedbackService(() => ({ execute: mutExec } as any));
    await expect(mutSvc.update(actor(), 3, { title: '更新后的标题', description: '用户在连接页保存配置时仍然看到错误提示。', status: 'accepted' })).resolves.toMatchObject({ title: '更新后的标题', status: 'accepted' });
    await expect(mutSvc.delete(actor(), 3)).resolves.toBeUndefined();
    expect([mutExec.mock.calls[0][1], mutExec.mock.calls[1][1], mutExec.mock.calls[3][1]]).toEqual([[3, 7], ['更新后的标题', '用户在连接页保存配置时仍然看到错误提示。', 'accepted', 7, 3, 7], [3, 7]]);

    const badExec = vi.fn(), badSvc = new FeedbackService(() => ({ execute: badExec } as any));
    await expect(badSvc.create(actor(), { title: '', description: '描述', source: 'manual' })).rejects.toThrow('FEEDBACK_PAYLOAD_INVALID');
    await expect(badSvc.create(actor(), { title: '标题', description: 'x'.repeat(5001), source: 'manual' })).rejects.toThrow('FEEDBACK_PAYLOAD_INVALID');
    await expect(badSvc.update(actor(), 3, { title: '标题', description: '描述', status: 'unknown' as any })).rejects.toThrow('FEEDBACK_PAYLOAD_INVALID');
    expect(badExec).not.toHaveBeenCalled();

    for (const cur of [actor(), actor({ roles: ['admin'] })]) {
      const exec = vi.fn().mockResolvedValueOnce([[row()], []]).mockResolvedValueOnce([{ affectedRows: 1 }, []]).mockResolvedValueOnce([[{ ...row(), status: 'resolved' }], []]);
      await expect(new FeedbackService(() => ({ execute: exec } as any)).update(cur, 3, { title: '新标题', description: '新描述' })).resolves.toMatchObject({ status: 'resolved' });
      expect([exec.mock.calls[1][0].includes('status ='), exec.mock.calls[1][1].includes('pending')]).toEqual([false, false]);
    }

    const invExec = vi.fn().mockResolvedValue([[], []]);
    await expect(new FeedbackService(() => ({ execute: invExec } as any)).update(actor(), 3, { title: '标题', description: '描述' })).rejects.toThrow('FEEDBACK_NOT_FOUND');
    expect(invExec).toHaveBeenCalledTimes(1);

    const raceExec = vi.fn().mockResolvedValueOnce([[row()], []]).mockResolvedValueOnce([{ affectedRows: 0 }, []]).mockResolvedValueOnce([[], []]);
    await expect(new FeedbackService(() => ({ execute: raceExec } as any)).update(actor(), 3, { title: '标题', description: '描述' })).rejects.toThrow('FEEDBACK_NOT_FOUND');
  });
});
