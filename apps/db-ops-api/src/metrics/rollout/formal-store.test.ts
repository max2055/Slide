import type { Pool } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import { MysqlFormalMetricStore } from './formal-store.js';

describe('PR #1111 latest observation read transaction', () => {
  it.each(['start', 'read', 'commit'] as const)('discards the connection and preserves the %s error', async stage => {
    const failure = new Error(stage);
    const connection = {
      query: vi.fn().mockResolvedValue([]),
      execute: vi.fn().mockResolvedValue([[]]),
      commit: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn(),
      release: vi.fn(),
    };
    if (stage === 'start') connection.query.mockResolvedValueOnce([]).mockRejectedValueOnce(failure);
    if (stage === 'read') connection.execute.mockRejectedValueOnce(failure);
    if (stage === 'commit') connection.commit.mockRejectedValueOnce(failure);
    const pool = { getConnection: async () => connection } as unknown as Pool;
    const store = new MysqlFormalMetricStore(pool);
    await expect(store.latestObservations({ type: 'instance', id: 1 }, '2026-12-01T00:00:00Z')).rejects.toBe(failure);
    expect(connection.destroy).toHaveBeenCalledOnce();
    expect(connection.release).not.toHaveBeenCalled();
  });
});
