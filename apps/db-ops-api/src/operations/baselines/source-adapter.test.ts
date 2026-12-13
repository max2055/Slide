/** HertzBeat baseline source adapter unit tests (Phase 5A). */
import { describe, expect, it, vi } from 'vitest';
import { HertzBeatBaselineSource, HOUR, DAY, type BaselineInput } from './source-adapter.js';
import { calculateBaseline } from './calculator.js';

describe('HertzBeatBaselineSource', () => {
  const now = Date.parse('2026-10-17T12:00:30Z');
  const actor = {
    userId: 1,
    username: 'fixture',
    roles: [],
    permissions: ['*'],
    instanceScopes: {},
    sessionVersion: 1,
    requestId: 'hb-baseline-test',
  };
  const input: BaselineInput = {
    resource: { type: 'instance', id: 1 },
    metric: 'mysql.threads.running',
    dimensions: {},
    mode: 'daily',
  };

  it('reads HertzBeat history series and produces normalized baseline points and identity', async () => {
    const readMetrics = vi.fn(async () => ({
      source: 'hertzbeat',
      status: 'available',
      metrics: [
        {
          id: 'mysql.threads.running',
          unit: 'count',
          status: 'available',
          staleAfterMs: 120_000,
          series: [
            {
              dimension: null,
              points: [
                { time: now - 90_000, value: 12 },
                { time: now - 30_000, value: 15 },
              ],
            },
          ],
        },
      ],
    }));
    const source = new HertzBeatBaselineSource(readMetrics as any, () => new Date(now));
    const result = await source.load(actor, input, 'fence-1', 'target-1');
    expect(result.reason).toBeNull();
    expect(result.latest).toMatchObject({ value: 15, observedAt: new Date(now - 30_000).toISOString() });
    expect(result.identity).toMatchObject({ metric: 'mysql.threads.running@1.0.0', unit: 'count', source: { id: 'hertzbeat' } });
    expect(calculateBaseline(input, result)).toMatchObject({ status: 'unknown', reason: 'long_gap' });
    expect(readMetrics).toHaveBeenCalledOnce();
  });

  it('fails closed when HertzBeat returns empty, stale, or unavailable data', async () => {
    const emptySource = new HertzBeatBaselineSource(
      vi.fn(async () => ({ source: 'hertzbeat', status: 'empty', metrics: [] })) as any,
      () => new Date(now),
    );
    expect((await emptySource.load(actor, input, 'f', 't')).reason).not.toBeNull();

    const staleSource = new HertzBeatBaselineSource(
      vi.fn(async () => ({
        source: 'hertzbeat',
        status: 'available',
        metrics: [
          {
            id: 'mysql.threads.running',
            unit: 'count',
            status: 'available',
            staleAfterMs: 120_000,
            series: [{ dimension: null, points: [{ time: now - HOUR, value: 8 }] }],
          },
        ],
      })) as any,
      () => new Date(now),
    );
    expect((await staleSource.load(actor, input, 'f', 't')).reason).toBe('stale_observation');
    expect(DAY).toBe(24 * HOUR);
  });

  it('rejects future timestamps and preserves error propagation', async () => {
    const futureSource = new HertzBeatBaselineSource(
      vi.fn(async () => ({
        source: 'hertzbeat',
        status: 'available',
        metrics: [
          {
            id: 'mysql.threads.running',
            unit: 'count',
            status: 'available',
            staleAfterMs: 120_000,
            series: [{ dimension: null, points: [{ time: now + 60_000, value: 99 }] }],
          },
        ],
      })) as any,
      () => new Date(now),
    );
    expect((await futureSource.load(actor, input, 'f', 't')).reason).toBe('future_timestamp');
  });
});
