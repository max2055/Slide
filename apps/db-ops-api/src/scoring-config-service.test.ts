import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_WEIGHTS, scoringConfigService } from './scoring-config-service.js';

vi.mock('./db-connection.js', () => ({ dbConnection: { getPool: vi.fn(), isConnected: vi.fn() } }));
import { dbConnection } from './db-connection.js';

describe('ScoringConfigService', () => {
  beforeEach(() => vi.clearAllMocks());

  it('loads defaults/partial overrides and validates weight objects, ranges, sums, and types on save (#369)', async () => {
    const emptyPool = { execute: vi.fn().mockResolvedValue([[]]) };
    (dbConnection.getPool as any).mockReturnValue(emptyPool);
    expect(await scoringConfigService.getWeights()).toEqual(DEFAULT_WEIGHTS);
    expect(emptyPool.execute).toHaveBeenCalledWith(expect.stringContaining('SELECT'), ['scoring.weights']);

    (dbConnection.getPool as any).mockReturnValue({ execute: vi.fn().mockResolvedValue([[{ config_key: 'scoring.weights', config_value: JSON.stringify({ availability: 0.50, performance: 0.30 }) }]]) });
    expect(await scoringConfigService.getWeights()).toEqual({ availability: 0.50, performance: 0.30, capacity: DEFAULT_WEIGHTS.capacity, security: DEFAULT_WEIGHTS.security });

    (dbConnection.getPool as any).mockReturnValue(null);
    expect(await scoringConfigService.getWeights()).toEqual(DEFAULT_WEIGHTS);

    vi.mocked(dbConnection.getPool).mockClear();
    for (const bad of [null, undefined, false, 0, 'weights', [], Object.create(DEFAULT_WEIGHTS)]) {
      expect((await scoringConfigService.saveWeights(bad)).success).toBe(false);
    }
    expect(dbConnection.getPool).not.toHaveBeenCalled();

    for (const badVal of [NaN, Infinity, -Infinity]) expect((await scoringConfigService.saveWeights({ ...DEFAULT_WEIGHTS, security: badVal })).success).toBe(false);
    for (const [input, msg] of [
      [{ availability: 1.50, performance: 0.20, capacity: 0.20, security: 0.10 }, '0.0 到 1.0'],
      [{ availability: 0.80, performance: 0.10, capacity: 0.05, security: 0.02 }, '约等于 1.0'],
      [{ availability: 0.35, performance: 0.35, capacity: 0.30 } as any, 'security'],
      [{ availability: 'abc' as any, performance: 0.35, capacity: 0.20, security: 0.10 }, '数字'],
    ] as const) {
      const res = await scoringConfigService.saveWeights(input);
      expect([res.success, res.error?.includes(msg)]).toEqual([false, true]);
    }

    (dbConnection.getPool as any).mockReturnValue({ execute: vi.fn().mockResolvedValue([{}]) });
    expect(await scoringConfigService.saveWeights({ availability: 0.40, performance: 0.30, capacity: 0.20, security: 0.10 })).toEqual({ success: true });
  });
});
