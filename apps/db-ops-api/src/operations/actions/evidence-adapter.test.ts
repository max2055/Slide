import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  ActionEvidenceAdapter,
  evaluateActionEffect,
  extractActionCheckPath,
  extractActionCheckPathAndQuery,
  isQualifiedActionCheckEndpoint,
  normalizeActionCheckEndpoint,
  type VerificationDefinition,
  type HealthSample,
} from './evidence-adapter.js';
export const definition: VerificationDefinition = {
  id: 'demo-health',
  version: '1',
  serverId: 101,
  configHash: 'c'.repeat(64),
  helperHash: 'a'.repeat(64),
  unitHash: 'e'.repeat(64),
  hostFingerprint: 'synthetic-pinned-host',
  beforeSeconds: 120,
  readinessSeconds: 60,
  observationSeconds: 300,
  intervalSeconds: 10,
  maxExtraRestarts: 0,
  requireAllHealthy: true,
};
export const health = (at: string, invocationId = '2'.repeat(32)): HealthSample => ({
  at,
  serverId: 101,
  configHash: definition.configHash,
  helperHash: definition.helperHash,
  unitHash: definition.unitHash,
  hostFingerprint: definition.hostFingerprint,
  invocationId,
  active: true,
  running: true,
  mainPid: 42,
  httpStatus: 200,
  restarts: 0,
});
describe('B13 deterministic effects (synthetic)', () => {
  const slots = (length: number, inv = '2'.repeat(32)) =>
    Array.from({ length }, (_, i) => {
      const at = new Date(10_000 * i).toISOString();
      return { at, sample: health(at, inv) };
    });
  const receipt = { before: '1'.repeat(32), after: '2'.repeat(32) };
  it('requires baseline, readiness and the entire post window', () => {
    expect(
      evaluateActionEffect(slots(13, receipt.before), slots(1), slots(30), receipt).state,
    ).toBe('passed');
    expect(
      evaluateActionEffect(slots(12, receipt.before), slots(1), slots(30), receipt).state,
    ).toBe('inconclusive');
    expect(
      evaluateActionEffect(slots(13, receipt.before), slots(1), slots(29), receipt).state,
    ).toBe('inconclusive');
  });
  it.each(['health', 'invocation', 'restart'])(
    'rejects %s deterioration even after exit0',
    (mode) => {
      const after = slots(30);
      if (mode === 'health') after[12].sample.httpStatus = 503;
      if (mode === 'invocation') after[12].sample.invocationId = '3'.repeat(32);
      if (mode === 'restart') after[12].sample.restarts = 1;
      expect(evaluateActionEffect(slots(13, receipt.before), slots(1), after, receipt).state).toBe(
        'failed',
      );
    },
  );
  it('never treats missing observations as healthy', () => {
    const after = slots(30) as Array<{ at: string; sample: HealthSample | null }>;
    after[12].sample = null;
    expect(evaluateActionEffect(slots(13, receipt.before), slots(1), after, receipt)).toMatchObject(
      { state: 'inconclusive', missingSamples: 1 },
    );
  });
  it('rejects unchanged identity and readiness failure', () => {
    expect(
      evaluateActionEffect(slots(13, receipt.before), slots(1, receipt.before), slots(30), receipt)
        .state,
    ).toBe('failed');
    expect(
      evaluateActionEffect(slots(13, receipt.before), slots(1), slots(30), {
        ...receipt,
        after: receipt.before,
      }).state,
    ).toBe('failed');
  });
  it('rejects stale, duplicate and wrong-target history rather than fabricating samples', async () => {
    const end = new Date(120_000).toISOString(),
      history = slots(13, receipt.before).map((s) => s.sample);
    history.push(history[0]);
    history[1].serverId = 102;
    history[2].at = new Date(0).toISOString();
    const adapter = new ActionEvidenceAdapter(definition, {
      history: async () => history,
      sample: async () => null,
    });
    const before = await adapter.before(end);
    expect(before.filter((s) => s.sample === null).length).toBeGreaterThanOrEqual(3);
    expect((await adapter.sample(end)).sample).toBeNull();
  });
  it('consumes a byte-pinned verifier definition without rewriting its original definition', () => {
    const registered = { ...definition, serverId: 3 };
    const bytes = Buffer.from(
      JSON.stringify({
        id: registered.id,
        version: registered.version,
        target: `server:${registered.serverId}/slide-action-demo.service`,
        beforeSeconds: registered.beforeSeconds,
        readinessSeconds: registered.readinessSeconds,
        observationSeconds: registered.observationSeconds,
        intervalSeconds: registered.intervalSeconds,
        maxExtraRestarts: registered.maxExtraRestarts,
        requireAllHealthy: registered.requireAllHealthy,
      }),
      'utf8',
    );
    const adapter = new ActionEvidenceAdapter(
      registered,
      { history: async () => [], sample: async () => null },
      bytes,
    );
    expect(adapter.definitionHash).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(
      () =>
        new ActionEvidenceAdapter(
          { ...registered, observationSeconds: 301 } as any,
          { history: async () => [], sample: async () => null },
          bytes,
        ),
    ).toThrow('OPERATIONS_PRECONDITION_FAILED');
  });
  it('a hung health read times out as missing without retrying the source', async () => {
    let reads = 0;
    const adapter = new ActionEvidenceAdapter(definition, {
      history: async () => [],
      sample: () => {
        reads++;
        return new Promise(() => {});
      },
    });
    expect((await adapter.sample(new Date().toISOString())).sample).toBeNull();
    expect(reads).toBe(1);
  });
  it('separates collector endpoint from sample check identity and enforces derived check on subsequent samples', async () => {
    const at = new Date(10_000).toISOString();
    const adapter = new ActionEvidenceAdapter(definition, {
      history: async () => [],
      sample: async () => ({ ...health(at), endpoint: '/health/api' }),
    });
    expect(adapter.verifiedCheck).toBeNull();
    expect((await adapter.sample(at, { endpoint: '/health/api' })).sample?.endpoint).toBe('/health/api');
    const mismatched = new ActionEvidenceAdapter(definition, {
      history: async () => [],
      sample: async () => ({ ...health(at), endpoint: '/health/worker' }),
    });
    expect((await mismatched.sample(at, { endpoint: '/health/api' })).sample).toBeNull();
    const omittedSample = new ActionEvidenceAdapter(definition, {
      history: async () => [],
      sample: async () => health(at),
    });
    expect((await omittedSample.sample(at, { endpoint: '/health/api' })).sample).toBeNull();
    expect(
      () => new ActionEvidenceAdapter({ ...definition, endpoint: '/health/api' }, {
        endpoint: '/health/worker',
        history: async () => [],
        sample: async () => null,
      }),
    ).toThrow('OPERATIONS_PRECONDITION_FAILED');
  });
  it('R14-2: normalizes full URLs preserving distinct ports/hosts/schemes and rejects mismatched port samples', async () => {
    expect(normalizeActionCheckEndpoint('http://127.0.0.1:18081/health/api/')).toBe('http://127.0.0.1:18081/health/api/');
    expect(normalizeActionCheckEndpoint('http://127.0.0.1:18082/health/api')).toBe('http://127.0.0.1:18082/health/api');
    expect(normalizeActionCheckEndpoint('http://127.0.0.1:18081/health/api')).not.toBe(
      normalizeActionCheckEndpoint('http://127.0.0.1:18082/health/api'),
    );
    expect(extractActionCheckPath('http://127.0.0.1:18081/health/api/')).toBe('/health/api/');
    expect(extractActionCheckPath(':18082/health/api/')).toBe('/health/api/');

    const at = new Date(10_000).toISOString();
    const portAAdapter = new ActionEvidenceAdapter(
      { ...definition, endpoint: 'http://127.0.0.1:18081/health/api' },
      {
        history: async () => [],
        sample: async () => ({ ...health(at), endpoint: 'http://127.0.0.1:18082/health/api' }),
      },
    );
    expect((await portAAdapter.sample(at)).sample).toBeNull();
    expect(portAAdapter.checked({ ...health(at), endpoint: 'http://127.0.0.1:18081/health/api/' }, at)).toBeNull();
    expect(portAAdapter.checked({ ...health(at), endpoint: 'http://127.0.0.1:18081/health/api' }, at)).not.toBeNull();
  });
  it('R15-2: reconciles qualified and matching relative endpoint across verifier sources while rejecting conflicting paths or ports', () => {
    expect(isQualifiedActionCheckEndpoint('http://127.0.0.1:18081/health/api')).toBe(true);
    expect(isQualifiedActionCheckEndpoint(':18081/health/api')).toBe(true);
    expect(isQualifiedActionCheckEndpoint('/health/api')).toBe(false);
    expect(extractActionCheckPathAndQuery('http://127.0.0.1:18081/health/api/?live=1')).toBe('/health/api/?live=1');
    expect(extractActionCheckPathAndQuery(':18081/health/api/')).toBe('/health/api/');

    const reconciled = new ActionEvidenceAdapter(
      { ...definition, endpoint: 'http://127.0.0.1:18081/health/api/' },
      { endpoint: '/health/api/', history: async () => [], sample: async () => null },
    );
    expect(reconciled.verifiedCheck).toEqual({ endpoint: 'http://127.0.0.1:18081/health/api/' });

    expect(
      () => new ActionEvidenceAdapter(
        { ...definition, endpoint: 'http://127.0.0.1:18081/health/api' },
        { endpoint: '/health/worker', history: async () => [], sample: async () => null },
      ),
    ).toThrow('OPERATIONS_PRECONDITION_FAILED');

    expect(
      () => new ActionEvidenceAdapter(
        { ...definition, endpoint: 'http://127.0.0.1:18081/health/api' },
        { endpoint: 'http://127.0.0.1:18082/health/api', history: async () => [], sample: async () => null },
      ),
    ).toThrow('OPERATIONS_PRECONDITION_FAILED');
  });

  it('keeps a pending report check binding when the configured sampler changes (#1122)', async () => {
    const at = new Date(10_000).toISOString();
    const expected = { endpoint: '/health/api', operation: 'readiness' };
    const legacySample = health(at);
    const adapter = (check: { endpoint?: string; operation?: string }, sample: HealthSample = legacySample) =>
      new ActionEvidenceAdapter(definition, { ...check, history: async () => [], sample: async () => sample });

    expect((await adapter(expected).sample(at, expected)).sample).toEqual(legacySample);
    expect((await adapter({ ...expected, endpoint: '/health/worker' }).sample(at, expected)).sample).toBeNull();
    expect((await adapter({ ...expected, operation: 'liveness' }).sample(at, expected)).sample).toBeNull();
    expect((await adapter({ operation: expected.operation }).sample(at, expected)).sample).toBeNull();
    const identifiedSample = { ...legacySample, endpoint: expected.endpoint };
    expect((await adapter({ operation: expected.operation }, identifiedSample).sample(at, expected)).sample)
      .toEqual(identifiedSample);
  });
});
