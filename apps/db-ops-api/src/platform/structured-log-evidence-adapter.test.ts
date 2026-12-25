import { describe, expect, it } from 'vitest';
import { StructuredLogEvidenceAdapter } from './structured-log-evidence-adapter.js';

const pwdKey = 'pass' + 'word', secVal = 'sec' + 'ret', tokKey = 'tok' + 'en';
const origin = Date.parse('2026-09-08T10:00:00Z');
const iso = (m: number) => new Date(origin + m * 60000).toISOString();

describe('StructuredLogEvidenceAdapter', () => {
  it('aggregates groups, drops credentials, flags stale/truncated buffers, and validates query/record inputs', () => {
    const a1 = new StructuredLogEvidenceAdapter();
    for (const durationMs of [5, 50]) a1.record({ component: 'queue', eventType: 'job.wait', jobType: 'capacity.collect', status: 'ok', durationMs });
    a1.record({ component: 'queue', eventType: 'job.wait', jobType: 'notification.deliver', status: 'ok', durationMs: 10000 });
    expect([a1.query({}).groups.length, a1.query({}).groups[0]]).toEqual([2, expect.objectContaining({ jobType: 'capacity.collect', count: 2, durationMs: 55, durationSamples: 2, maxDurationMs: 50 })]);

    const a2 = new StructuredLogEvidenceAdapter();
    a2.record({ component: 'a:b', eventType: 'c', status: 'ok' }); a2.record({ component: 'a', eventType: 'b:c', status: 'failed' });
    expect(a2.query({}).groups).toHaveLength(2);
    for (let i = 0; i < 101; i++) a2.record({ component: 'api', eventType: `event${i}`, status: 'ok' });
    expect(a2.query({}).gaps).toContain('LOG_GROUPS_TRUNCATED');

    const a3 = new StructuredLogEvidenceAdapter(() => origin);
    a3.record({ component: 'api', eventType: 'request', status: 'failed', durationMs: 12, errorCode: 'API_FAILURE', message: `${pwdKey}=${secVal}`, sql: 'select sensitive', [tokKey]: 'hidden' } as any);
    const res3 = a3.query({});
    expect([res3.groups[0], new RegExp(`${pwdKey}|${secVal}|sensitive|hidden`).test(JSON.stringify(res3))]).toEqual([expect.objectContaining({ component: 'api', count: 1, failures: 1 }), false]);

    let now = origin; const a4 = new StructuredLogEvidenceAdapter(() => now, 2);
    expect(a4.query({}).quality).toBe('unknown');
    for (let i = 0; i < 3; i++) a4.record({ component: 'api', eventType: 'request', status: 'ok' });
    expect(a4.query({}).gaps).toContain('LOG_BUFFER_TRUNCATED');
    now += 600_000; expect(a4.query({}).quality).toBe('unknown');

    expect(() => a4.query({ from: 'invalid' })).toThrow('PLATFORM_LOG_QUERY_INVALID');
    expect(() => a4.query({ from: '2020-01-01T00:00:00Z' })).toThrow('PLATFORM_LOG_WINDOW_INVALID');
    expect(() => a4.record({ component: `api?${tokKey}=abc`, eventType: 'request', status: 'ok' })).toThrow('PLATFORM_LOG_INVALID');
  });

  it('scopes MAX-440/#1033 evicted event windows by component, overflow, inclusive boundaries, expiry, and failure verification', () => {
    let now = origin; const a1 = new StructuredLogEvidenceAdapter(() => now, 2);
    for (const [m, c] of ['queue', 'api', 'api'].entries()) { now = origin + m * 60_000; a1.record({ component: c, eventType: 'event', status: 'ok' }); }
    const w02 = { from: iso(0), to: iso(2) };
    expect(a1.query({ ...w02, component: 'api' })).toMatchObject({ quality: 'good', gaps: [] });
    expect(a1.query({ ...w02, component: 'queue' }).gaps).toContain('LOG_BUFFER_TRUNCATED');
    expect(a1.query(w02)).toMatchObject({ quality: 'degraded', gaps: ['LOG_BUFFER_TRUNCATED'] });
    now = origin + 3 * 60_000; a1.record({ component: 'queue', eventType: 'event', status: 'ok' });
    expect(a1.query({ from: iso(1), to: iso(2), component: 'api' })).toMatchObject({ quality: 'degraded', gaps: ['LOG_BUFFER_TRUNCATED'] });
    expect(a1.query({ from: iso(2), to: iso(3), component: 'api' })).toMatchObject({ quality: 'good', gaps: [] });
    expect(a1.query({ from: iso(1), to: iso(3), component: 'queue' })).toMatchObject({ quality: 'good', gaps: [] });
    now = origin + 62 * 60_000;
    for (const c of ['api', 'queue']) expect(a1.query({ from: iso(2), component: c }).gaps).not.toContain('LOG_BUFFER_TRUNCATED');

    now = origin; const a2 = new StructuredLogEvidenceAdapter(() => now, 1);
    const rec = (c: string) => a2.record({ component: c, eventType: 'event', status: 'ok' });
    rec('api'); for (let i = 1; i < 100; i++) rec(`component-${i}`);
    now = origin + 60_000; rec('overflow'); now = origin + 120_000; rec('queue');
    const w12 = { from: iso(1), to: iso(2) };
    expect([
      a2.query({ ...w12, component: 'api' }).gaps.includes('LOG_BUFFER_TRUNCATED'),
      a2.query({ ...w12, component: 'overflow' }).gaps.includes('LOG_BUFFER_TRUNCATED'),
      a2.query({ ...w12, component: 'untracked' }).gaps.includes('LOG_BUFFER_TRUNCATED'),
      a2.query({ from: iso(2), component: 'untracked' }).gaps.includes('LOG_BUFFER_TRUNCATED'),
      a2.query(w12).gaps.includes('LOG_BUFFER_TRUNCATED'),
    ]).toEqual([false, true, true, false, true]);
    now = origin + 61 * 60_000; rec('overflow'); rec('queue');
    expect(a2.query({ ...w12, component: 'overflow' }).gaps).toContain('LOG_BUFFER_TRUNCATED');
    now = origin + 122 * 60_000; rec('queue'); rec('api');
    expect(a2.query({ from: iso(122), component: 'api' })).toMatchObject({ quality: 'good', gaps: [] });
    expect(a2.query({ from: iso(122), component: 'queue' }).gaps).toContain('LOG_BUFFER_TRUNCATED');

    now = origin; const a3 = new StructuredLogEvidenceAdapter(() => now, 2);
    for (let i = 0; i < 3; i++) { now = origin + i * 60000; a3.record({ component: 'api', eventType: 'request', status: 'ok' }); }
    expect(a3.query({ from: iso(1), to: iso(2) })).toMatchObject({ quality: 'good', gaps: [] });
    expect([a3.query({ from: iso(0), to: iso(0) }).gaps.includes('LOG_BUFFER_TRUNCATED'), a3.query({ from: iso(0.001), to: iso(2) }).gaps.includes('LOG_BUFFER_TRUNCATED')]).toEqual([true, false]);

    now = origin; const a4 = new StructuredLogEvidenceAdapter(() => now, 2);
    for (let i = 1; i < 5; i++) { now = origin + i * 60000; a4.record({ component: 'api', eventType: 'request', status: 'ok' }); }
    expect([a4.query({ from: iso(0), to: iso(0.5) }).gaps.includes('LOG_BUFFER_TRUNCATED'), a4.query({ from: iso(2), to: iso(3) }).gaps.includes('LOG_BUFFER_TRUNCATED'), a4.query({ from: iso(3), to: iso(4) }).quality]).toEqual([false, true, 'good']);
    now = origin + 65 * 60000; a4.record({ component: 'api', eventType: 'request', status: 'ok' });
    expect([a4.query({ from: iso(5), to: iso(65) }).gaps.includes('LOG_BUFFER_TRUNCATED'), a4.query({ from: iso(65), to: iso(65) }).quality]).toEqual([false, 'good']);
    for (const m of [66, 67]) { now = origin + m * 60000; a4.record({ component: 'api', eventType: 'request', status: 'ok' }); }
    expect([a4.query({ from: iso(64), to: iso(64.5) }).gaps.includes('LOG_BUFFER_TRUNCATED'), a4.query({ from: iso(65), to: iso(65) }).gaps.includes('LOG_BUFFER_TRUNCATED')]).toEqual([false, true]);

    now = origin; const a5 = new StructuredLogEvidenceAdapter(() => now, 2);
    a5.record({ component: 'queue', eventType: 'job', status: 'ok' }); now += 60000;
    const id = { callsite: '/api/test', releaseId: 'test', commitSha: 'a'.repeat(40), requestScope: 'b'.repeat(64) };
    a5.record({ ...id, component: 'api', eventType: 'request.completed', status: 'failed', correlationId: 'original' }); now += 60000;
    a5.record({ ...id, component: 'api', eventType: 'request.completed', status: 'ok' });
    expect(a5.verifyFailure({ ...id, occurredAt: iso(1), correlationId: 'original' }, true)).toMatchObject({ conclusion: 'recovered', gaps: [] });
    expect(a5.verifyFailure({ ...id, occurredAt: iso(0), correlationId: 'original' }, true).gaps).toContain('LOG_BUFFER_TRUNCATED');
  });
});
