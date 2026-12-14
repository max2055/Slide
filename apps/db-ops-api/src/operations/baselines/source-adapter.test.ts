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
    // 14 daily chunks + trailing partial hour chunk, each strictly <= 24h (HertzBeat 1d evidence window limit)
    expect(readMetrics).toHaveBeenCalledTimes(15);
    for (const [, , selection] of readMetrics.mock.calls as any[]) {
      expect(selection.window.to - selection.window.from).toBeLessThanOrEqual(DAY);
      expect(selection.limit).toBeGreaterThanOrEqual(288);
    }
  });

  it('qualifies full 14-day daily and 28-day weekly baselines via <= 24h chunks and degrades partial outages honestly', async () => {
    for (const mode of ['daily', 'weekly'] as const) {
      const days = mode === 'daily' ? 14 : 28;
      const readMetrics = vi.fn(async (_actor: any, _ref: any, selection: any) => {
        const points: Array<{ time: number; value: number }> = [];
        for (let t = selection.window.from; t < selection.window.to; t += 15 * 60_000) {
          points.push({ time: t, value: 10 + (new Date(t).getUTCHours() % 4) });
        }
        if (selection.window.to >= now - 60_000) {
          points.push({ time: now - 30_000, value: 12 });
        }
        return {
          source: 'hertzbeat',
          status: 'available',
          truncated: false,
          metrics: [{
            id: 'mysql.threads.running',
            unit: 'count',
            status: 'available',
            coverage: 'observed',
            staleAfterMs: 120_000,
            series: [{ dimension: null, points }],
          }],
        };
      });
      const source = new HertzBeatBaselineSource(readMetrics as any, () => new Date(now));
      const modeInput: BaselineInput = { ...input, mode };
      const windowData = await source.load(actor, modeInput, 'fence-ok', 'target-ok');
      expect(windowData.reason).toBeNull();
      expect(windowData.buckets).toHaveLength(days * 24);
      const calc = calculateBaseline(modeInput, windowData);
      expect(calc.state).toBe('qualified');
      expect(calc.status).toBe('known');
      expect(calc.quality.validDays).toBe(days);
      for (const [, , selection] of readMetrics.mock.calls as any[]) {
        expect(selection.window.to - selection.window.from).toBeLessThanOrEqual(DAY);
      }
    }

    // Partial chunk with only 1 sparse sample per hour cannot fake 0.9 coverage
    const sparseReader = vi.fn(async (_actor: any, _ref: any, selection: any) => {
      const points: Array<{ time: number; value: number }> = [];
      for (let t = selection.window.from; t < selection.window.to; t += HOUR) {
        points.push({ time: t + 60_000, value: 10 });
      }
      if (selection.window.to >= now - 60_000) points.push({ time: now - 30_000, value: 10 });
      return {
        source: 'hertzbeat',
        status: 'partial',
        truncated: false,
        metrics: [{
          id: 'mysql.threads.running',
          unit: 'count',
          status: 'partial',
          coverage: 'partial',
          staleAfterMs: 120_000,
          series: [{ dimension: null, points }],
        }],
      };
    });
    const sparseWin = await new HertzBeatBaselineSource(sparseReader as any, () => new Date(now)).load(actor, input, 'f-sparse', 't-sparse');
    expect(sparseWin.buckets.every(b => b.coverage < 0.9)).toBe(true);
    expect(calculateBaseline(input, sparseWin).state).toBe('not_qualified');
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

  it('preserves exact hourly means for 30-second high-frequency series and never marks truncated chunks exact (P1 #08)', async () => {
    const readHighFreq = vi.fn(async (_actor: any, _ref: any, selection: any) => {
      const points: Array<{ time: number; value: number }> = [];
      let index = 0;
      for (let t = selection.window.from; t < selection.window.to; t += 30_000) {
        points.push({ time: t, value: index % 2 === 0 ? 10 : 20 });
        index += 1;
      }
      if (selection.window.to >= now - 60_000) {
        points.push({ time: now - 30_000, value: 15 });
      }
      return {
        source: 'hertzbeat',
        status: 'available',
        truncated: false,
        metrics: [{
          id: 'mysql.threads.running',
          unit: 'count',
          status: 'available',
          coverage: 'observed',
          staleAfterMs: 120_000,
          series: [{ dimension: null, points }],
        }],
      };
    });
    const highFreqWin = await new HertzBeatBaselineSource(readHighFreq as any, () => new Date(now)).load(actor, input, 'f-30s', 't-30s');
    expect(highFreqWin.reason).toBeNull();
    expect(highFreqWin.buckets).toHaveLength(14 * 24);
    expect(highFreqWin.buckets.every(b => b.accuracy === 'exact' && Math.abs(b.value.value - 15) < 1e-6)).toBe(true);
    expect(calculateBaseline(input, highFreqWin)).toMatchObject({ state: 'qualified', status: 'known' });

    // Even at 1h granularity, if the upstream remains truncated, buckets MUST stay estimated/partial and never exact
    const truncatedReader = vi.fn(async (_actor: any, _ref: any, selection: any) => {
      const points: Array<{ time: number; value: number }> = [];
      for (let t = selection.window.from; t < selection.window.to; t += 60_000) {
        points.push({ time: t, value: 10 });
      }
      if (selection.window.to >= now - 60_000) points.push({ time: now - 30_000, value: 10 });
      return {
        source: 'hertzbeat',
        status: 'available',
        truncated: true,
        metrics: [{
          id: 'mysql.threads.running',
          unit: 'count',
          status: 'available',
          coverage: 'observed',
          staleAfterMs: 120_000,
          series: [{ dimension: null, points }],
        }],
      };
    });
    const truncWin = await new HertzBeatBaselineSource(truncatedReader as any, () => new Date(now)).load(actor, input, 'f-trunc', 't-trunc');
    expect(truncWin.buckets.length).toBeGreaterThan(0);
    expect(truncWin.buckets.every(b => b.accuracy === 'estimated' && b.quality.status === 'partial')).toBe(true);
    const truncCalc = calculateBaseline(input, truncWin);
    expect(truncCalc.state).not.toBe('qualified');
    expect(truncCalc.state).toBe('invalidated');
  });
});
