import { describe, expect, it } from 'vitest';
import { computeAlertPulse12h } from './events-read.js';

const HOUR = 3_600_000;

describe('computeAlertPulse12h', () => {
  const now = Date.parse('2026-12-30T14:00:00.000Z');

  it('returns quiet all-zero pulse when no alerts exist', () => {
    expect(computeAlertPulse12h([], now)).toEqual({
      buckets: Array(12).fill(0),
      peak: 0,
      trend: 'quiet',
      criticalCount: 0,
      warningCount: 0,
      openTotal: 0,
    });
  });

  it('computes steady pulse and severity counts for long-running open alerts', () => {
    const pulse = computeAlertPulse12h([
      { started_ms: now - 72 * HOUR, ended_ms: null, severity: 'critical' },
      { started_ms: now - 48 * HOUR, ended_ms: null, severity: 'emergency' },
      { started_ms: now - 24 * HOUR, ended_ms: null, severity: 'warning' },
      { started_ms: now - 20 * HOUR, ended_ms: now - 15 * HOUR, severity: 'critical' }, // ended before 12h window
    ], now);
    expect(pulse.buckets).toEqual(Array(12).fill(3));
    expect(pulse.peak).toBe(3);
    expect(pulse.trend).toBe('steady');
    expect(pulse.criticalCount).toBe(2);
    expect(pulse.warningCount).toBe(1);
    expect(pulse.openTotal).toBe(3);
  });

  it('detects rising trend when alerts surge in the last 2 hours', () => {
    const pulse = computeAlertPulse12h([
      { started_ms: now - 10 * HOUR, ended_ms: null, severity: 'warning' },
      { started_ms: now - 90 * 60_000, ended_ms: null, severity: 'critical' },
      { started_ms: now - 30 * 60_000, ended_ms: null, severity: 'critical' },
    ], now);
    expect(pulse.buckets[0]).toBe(0);
    expect(pulse.buckets[10]).toBe(2);
    expect(pulse.buckets[11]).toBe(3);
    expect(pulse.peak).toBe(3);
    expect(pulse.trend).toBe('rising');
    expect(pulse.criticalCount).toBe(2);
    expect(pulse.warningCount).toBe(1);
  });

  it('detects falling trend when earlier storm alerts resolved before the last 2 hours', () => {
    const pulse = computeAlertPulse12h([
      { started_ms: now - 11 * HOUR, ended_ms: now - 3 * HOUR, severity: 'critical' },
      { started_ms: now - 11 * HOUR, ended_ms: now - 3 * HOUR, severity: 'critical' },
      { started_ms: now - 11 * HOUR, ended_ms: now - 3 * HOUR, severity: 'warning' },
      { started_ms: now - 12 * HOUR, ended_ms: null, severity: 'warning' },
    ], now);
    expect(pulse.buckets[2]).toBe(4);
    expect(pulse.buckets[10]).toBe(1);
    expect(pulse.buckets[11]).toBe(1);
    expect(pulse.peak).toBe(4);
    expect(pulse.trend).toBe('falling');
    expect(pulse.openTotal).toBe(1);
    expect(pulse.warningCount).toBe(1);
  });
});
