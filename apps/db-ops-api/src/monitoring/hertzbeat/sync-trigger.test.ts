import { randomBytes } from 'node:crypto';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerHttpSecurity } from '../../security/http-security.js';
import { createDeferred, createMockPool, createTempDirTracker } from '../../../tests/helpers/index.js';
import { createDynamicHertzBeatEventSync } from './events-sync.js';
import {
  createHertzBeatSyncTriggerScheduler,
  HERTZBEAT_SYNC_TRIGGER_BODY_LIMIT,
  HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV,
  HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV,
  hertzBeatSyncTriggerPath,
  readHertzBeatSyncTriggerConfig,
  registerHertzBeatSyncTriggerRoute,
  verifyHertzBeatSyncTriggerAuthHeader,
  type HertzBeatIntegrationConfigState,
} from './sync-trigger.js';

const mkHex = (seed?: string) => (seed ? seed.repeat(64).slice(0, 64) : randomBytes(32).toString('hex'));
const bearer = (value: string) => `Bearer ${value}`;
const flushMicrotasks = async () => { await Promise.resolve(); await Promise.resolve(); };

describe('HertzBeat sync-trigger config & auth', () => {
  const temps = createTempDirTracker('slide-sync-trigger-test-');
  afterEach(() => temps.cleanup());

  it('defaults to disabled when neither env var nor file var is set (or empty)', () => {
    expect(readHertzBeatSyncTriggerConfig({})).toEqual({ state: 'disabled' });
    expect(readHertzBeatSyncTriggerConfig({ [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: '', [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: '' })).toEqual({ state: 'disabled' });
  });

  it('loads and trims a valid 64-char lowercase hex token from env', () => {
    const tok = mkHex('a');
    const cfg = readHertzBeatSyncTriggerConfig({ [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: `  ${tok}\n` });
    expect(cfg.state).toBe('enabled');
    if (cfg.state !== 'enabled') throw new Error('expected enabled');
    expect(cfg.source).toBe('env');
    expect(cfg.envFallbackIgnored).toBe(false);
    expect(cfg.tokenBuffer.length).toBe(64);
    expect(verifyHertzBeatSyncTriggerAuthHeader(bearer(tok), cfg.tokenBuffer)).toBe(true);
  });

  it('loads and trims a valid token from file and follows symlinks (K8s secret mounts)', () => {
    const dir = temps.make();
    const tok = mkHex('b');
    const realFile = join(dir, 'secret.txt');
    const linkFile = join(dir, 'mounted.token');
    writeFileSync(realFile, `${tok}\r\n`, { mode: 0o600 });
    symlinkSync(realFile, linkFile);

    const cfg = readHertzBeatSyncTriggerConfig({ [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: linkFile });
    expect(cfg.state).toBe('enabled');
    if (cfg.state !== 'enabled') throw new Error('expected enabled');
    expect(cfg.source).toBe('file');
    expect(cfg.envFallbackIgnored).toBe(false);
    expect(verifyHertzBeatSyncTriggerAuthHeader(bearer(tok), cfg.tokenBuffer)).toBe(true);
  });

  it('gives _FILE strict precedence over env and fails closed without fallback when _FILE is invalid', () => {
    const dir = temps.make();
    const fileTok = mkHex('c');
    const envTok = mkHex('d');
    const validFile = join(dir, 'valid.token');
    const badContentFile = join(dir, 'bad.token');
    writeFileSync(validFile, `${fileTok}\n`, { mode: 0o600 });
    writeFileSync(badContentFile, 'not-a-valid-hex-token\n', { mode: 0o600 });

    const validOverride = readHertzBeatSyncTriggerConfig({ [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: validFile, [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: envTok });
    expect(validOverride.state).toBe('enabled');
    if (validOverride.state !== 'enabled') throw new Error('expected enabled');
    expect(validOverride.source).toBe('file');
    expect(validOverride.envFallbackIgnored).toBe(true);
    expect(verifyHertzBeatSyncTriggerAuthHeader(bearer(fileTok), validOverride.tokenBuffer)).toBe(true);
    expect(verifyHertzBeatSyncTriggerAuthHeader(bearer(envTok), validOverride.tokenBuffer)).toBe(false);

    for (const [filePath, reasonCode] of [
      [badContentFile, 'HERTZBEAT_SYNC_TRIGGER_TOKEN_INVALID'],
      [join(dir, 'missing.token'), 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_UNREADABLE'],
      ['./relative.token', 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_INVALID'],
    ] as const) {
      expect(readHertzBeatSyncTriggerConfig({ [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: filePath, [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: envTok }))
        .toEqual({ state: 'misconfigured', reasonCode });
    }
  });

  it('rejects malformed env tokens and invalid/unreadable/oversized token files fail-closed', () => {
    const dir = temps.make();
    const oversizedFile = join(dir, 'oversized.token');
    writeFileSync(oversizedFile, 'a'.repeat(5_000));

    for (const value of ['   ', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), `${'a'.repeat(32)}\n${'a'.repeat(32)}`, `${'a'.repeat(63)}\0`, 'short']) {
      expect(readHertzBeatSyncTriggerConfig({ [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: value }))
        .toEqual({ state: 'misconfigured', reasonCode: 'HERTZBEAT_SYNC_TRIGGER_TOKEN_INVALID' });
    }
    for (const [filePath, reasonCode] of [
      [` ${join(dir, 'x')} `, 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_INVALID'],
      [`${join(dir, 'x')}\0`, 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_INVALID'],
      [dir, 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_UNREADABLE'],
      [oversizedFile, 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_UNREADABLE'],
    ] as const) {
      expect(readHertzBeatSyncTriggerConfig({ [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: filePath }))
        .toEqual({ state: 'misconfigured', reasonCode });
    }
  });

  it('rejects all adversarial Authorization headers before or via timingSafeEqual', () => {
    const expected = mkHex('e');
    const other = mkHex('f');
    const expectedBuf = Buffer.from(expected, 'ascii');
    expect(verifyHertzBeatSyncTriggerAuthHeader(bearer(expected), expectedBuf)).toBe(true);

    const rejected: Array<string | string[] | undefined> = [
      undefined, '', [bearer(expected), bearer(expected)], `Basic ${expected}`, `Token ${expected}`,
      `bearer ${expected}`, `BEARER ${expected}`, `Bearer  ${expected}`, `Bearer${expected}`,
      ` Bearer ${expected}`, `Bearer ${expected} `, `Bearer ${expected}\n`, `Bearer ${expected}\r`,
      `Bearer ${expected}\t`, `Bearer ${expected}\0`, `Bearer ${expected.toUpperCase()}`,
      `Bearer ${expected.slice(0, 63)}`, `Bearer ${expected}0`, `Bearer ${'z'.repeat(64)}`,
      `Bearer ${expected.slice(0, 32)} ${expected.slice(32)}`, `Bearer ${other}`,
    ];
    for (const candidate of rejected) expect(verifyHertzBeatSyncTriggerAuthHeader(candidate, expectedBuf)).toBe(false);
  });
});

describe('HertzBeat sync-trigger scheduler', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('returns unavailable when not attached and immediately triggers when idle', async () => {
    const scheduler = createHertzBeatSyncTriggerScheduler({ cooldownMs: 3_000, now: () => 10_000 });
    expect(scheduler.isAttached()).toBe(false);
    expect(scheduler.trigger()).toEqual({ accepted: false, reason: 'unavailable' });
    expect(scheduler.poll(false)).toBe(false);

    const run = vi.fn(async () => undefined);
    scheduler.attach(run);
    expect(scheduler.isAttached()).toBe(true);
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'triggered' });
    expect(run).toHaveBeenCalledTimes(1);
    await scheduler.stop();
  });

  it('coalesces concurrent in-flight bursts into a single follow-up run after cooldown', async () => {
    let clock = 10_000;
    const scheduler = createHertzBeatSyncTriggerScheduler({ cooldownMs: 3_000, now: () => clock });
    const [first, second] = [createDeferred(), createDeferred()];
    let calls = 0;
    const run = vi.fn(() => (++calls === 1 ? first.promise : second.promise));
    scheduler.attach(run);

    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'triggered' });
    expect(run).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 10; i += 1) expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.snapshot()).toEqual({ attached: true, running: true, pendingRerun: true, cooldownScheduled: false });

    clock = 10_200;
    first.resolve();
    await flushMicrotasks();
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.snapshot()).toEqual({ attached: true, running: false, pendingRerun: true, cooldownScheduled: true });

    clock = 11_000;
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });
    expect(run).toHaveBeenCalledTimes(1);

    clock = 13_199;
    vi.advanceTimersByTime(2_999);
    expect(run).toHaveBeenCalledTimes(1);

    clock = 13_200;
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(2);
    expect(scheduler.snapshot()).toEqual({ attached: true, running: true, pendingRerun: false, cooldownScheduled: false });

    clock = 13_350;
    second.resolve();
    await flushMicrotasks();
    expect(scheduler.snapshot()).toEqual({ attached: true, running: false, pendingRerun: false, cooldownScheduled: false });

    vi.advanceTimersByTime(60_000);
    expect(run).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });

  it('debounces triggers inside the cooldown window after completion and recovers after cooldown expires', async () => {
    let clock = 20_000;
    const scheduler = createHertzBeatSyncTriggerScheduler({ cooldownMs: 3_000, now: () => clock });
    const run = vi.fn(async () => undefined);
    scheduler.attach(run);

    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'triggered' });
    await flushMicrotasks();
    expect(run).toHaveBeenCalledTimes(1);

    clock = 20_500;
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });
    expect(scheduler.snapshot().cooldownScheduled).toBe(true);

    clock = 21_000;
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });

    clock = 23_000;
    vi.advanceTimersByTime(2_500);
    await flushMicrotasks();
    expect(run).toHaveBeenCalledTimes(2);

    clock = 26_000;
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'triggered' });
    expect(run).toHaveBeenCalledTimes(3);
    await scheduler.stop();
  });

  it('still respects cooldown after a rejected runner and does not leak unhandled rejections', async () => {
    let clock = 30_000;
    const scheduler = createHertzBeatSyncTriggerScheduler({ cooldownMs: 3_000, now: () => clock });
    const run = vi.fn(async () => { throw new Error('upstream down'); });
    scheduler.attach(run);

    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'triggered' });
    await flushMicrotasks();
    expect(run).toHaveBeenCalledTimes(1);

    clock = 30_100;
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });
    expect(run).toHaveBeenCalledTimes(1);

    clock = 33_000;
    vi.advanceTimersByTime(2_900);
    await flushMicrotasks();
    expect(run).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });

  it('coordinates periodic poll and config-change repoll with webhook cooldown cleanly', async () => {
    let clock = 40_000;
    const scheduler = createHertzBeatSyncTriggerScheduler({ cooldownMs: 3_000, now: () => clock });
    const first = createDeferred();
    let calls = 0;
    const run = vi.fn(() => (++calls === 1 ? first.promise : Promise.resolve()));
    scheduler.attach(run);

    expect(scheduler.poll(false)).toBe(true);
    expect(scheduler.poll(false)).toBe(false);
    expect(scheduler.snapshot().pendingRerun).toBe(false);

    expect(scheduler.poll(true)).toBe(false);
    expect(scheduler.snapshot().pendingRerun).toBe(true);

    first.resolve();
    await flushMicrotasks();
    expect(run).toHaveBeenCalledTimes(2);
    await flushMicrotasks();

    clock = 40_500;
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });
    expect(scheduler.snapshot().cooldownScheduled).toBe(true);

    clock = 41_000;
    expect(scheduler.poll(false)).toBe(true);
    expect(run).toHaveBeenCalledTimes(3);
    expect(scheduler.snapshot().cooldownScheduled).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(run).toHaveBeenCalledTimes(3);
    await scheduler.stop();
  });

  it('clears cooldown timers and awaits in-flight runs cleanly on stop() and AbortSignal', async () => {
    let clock = 50_000;
    const controller = new AbortController();
    const scheduler = createHertzBeatSyncTriggerScheduler({ cooldownMs: 3_000, now: () => clock });
    const inFlight = createDeferred();
    let calls = 0;
    const run = vi.fn(() => (++calls === 1 ? inFlight.promise : Promise.resolve()));
    scheduler.attach(run, controller.signal);

    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'triggered' });
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });

    let drained = false;
    const stopPromise = scheduler.stop().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(scheduler.isAttached()).toBe(false);
    expect(scheduler.trigger()).toEqual({ accepted: false, reason: 'unavailable' });

    inFlight.resolve();
    await stopPromise;
    expect(drained).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.snapshot()).toEqual({ attached: false, running: false, pendingRerun: false, cooldownScheduled: false });

    const ac2 = new AbortController();
    const run2 = vi.fn(async () => undefined);
    scheduler.attach(run2, ac2.signal);
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'triggered' });
    await flushMicrotasks();
    clock = 50_500;
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });
    expect(scheduler.snapshot().cooldownScheduled).toBe(true);

    ac2.abort();
    expect(scheduler.snapshot()).toEqual({ attached: false, running: false, pendingRerun: false, cooldownScheduled: false });
    vi.advanceTimersByTime(60_000);
    expect(run2).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/monitoring/hertzbeat/events/sync-trigger route', () => {
  const temps = createTempDirTracker('slide-sync-trigger-route-');
  afterEach(() => { vi.restoreAllMocks(); temps.cleanup(); });

  type RouteOpts = {
    env?: NodeJS.ProcessEnv;
    runner?: () => Promise<unknown>;
    attached?: boolean;
    hasPool?: boolean;
    configState?: HertzBeatIntegrationConfigState | (() => Promise<HertzBeatIntegrationConfigState>);
    cooldownMs?: number;
    rateLimit?: { max: number; timeWindow: string | number };
    warn?: (code: string) => void;
  };

  async function withRouteApp<T>(opts: RouteOpts, fn: (ctx: { app: ReturnType<typeof Fastify>; scheduler: ReturnType<typeof createHertzBeatSyncTriggerScheduler>; runner: () => Promise<unknown>; warn: (code: string) => void }) => Promise<T>): Promise<T> {
    const app = Fastify();
    await registerHttpSecurity(app, { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
    const scheduler = createHertzBeatSyncTriggerScheduler({ cooldownMs: opts.cooldownMs ?? 3_000 });
    const runner = opts.runner ?? vi.fn(async () => undefined);
    if (opts.attached !== false) scheduler.attach(runner);
    const fixedState: HertzBeatIntegrationConfigState = typeof opts.configState === 'function' ? 'enabled' : (opts.configState ?? 'enabled');
    const inspectConfigState = typeof opts.configState === 'function' ? opts.configState : vi.fn(async () => fixedState);
    const warn = opts.warn ?? vi.fn();
    await registerHertzBeatSyncTriggerRoute(app, {
      scheduler, pool: () => (opts.hasPool === false ? null : ({} as any)), inspectConfigState,
      env: opts.env ?? {}, rateLimit: opts.rateLimit, warn,
    });
    await app.ready();
    try {
      return await fn({ app, scheduler, runner, warn });
    } finally {
      await scheduler.stop();
      await app.close();
    }
  }

  const post = (app: ReturnType<typeof Fastify>, opts: { url?: string; headers?: Record<string, string>; payload?: string | Buffer; remoteAddress?: string } = {}) =>
    app.inject({ method: 'POST', url: opts.url ?? hertzBeatSyncTriggerPath, headers: opts.headers, payload: opts.payload, remoteAddress: opts.remoteAddress });

  it('fails closed with 404 when unconfigured and never triggers sync', async () => {
    const runner = vi.fn(async () => undefined);
    await withRouteApp({ env: {}, runner }, async ({ app }) => {
      const res = await post(app, { headers: { authorization: bearer(mkHex('1')) } });
      expect(res.statusCode).toBe(404);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.json()).toEqual({ error: 'HERTZBEAT_SYNC_TRIGGER_DISABLED' });
      expect(runner).not.toHaveBeenCalled();
    });
  });

  it('fails closed with 503 and emits redacted diagnostic log when configured token or file is invalid', async () => {
    const badTok = 'NOT-A-VALID-TOKEN-SECRET-VALUE';
    const warn = vi.fn();
    const runner = vi.fn(async () => undefined);
    await withRouteApp({ env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: badTok }, runner, warn }, async ({ app }) => {
      expect(warn).toHaveBeenCalledWith('HERTZBEAT_SYNC_TRIGGER_TOKEN_INVALID');
      expect(JSON.stringify(warn.mock.calls)).not.toContain(badTok);

      const res = await post(app, { headers: { authorization: `Bearer ${badTok}` } });
      expect(res.statusCode).toBe(503);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.json()).toEqual({ error: 'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE' });
      expect(res.body).not.toContain(badTok);
      expect(runner).not.toHaveBeenCalled();
    });
  });

  it('uses _FILE precedence over direct env var and emits redacted precedence diagnostic', async () => {
    const dir = temps.make();
    const fileTok = mkHex('2');
    const envTok = mkHex('3');
    const tokPath = join(dir, 'sync.token');
    writeFileSync(tokPath, `${fileTok}\n`, { mode: 0o600 });

    const warn = vi.fn();
    const runner = vi.fn(async () => undefined);
    await withRouteApp({
      env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: tokPath, [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: envTok },
      runner, warn,
    }, async ({ app }) => {
      expect(warn).toHaveBeenCalledWith('HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_PRECEDENCE');
      for (const redacted of [fileTok, envTok, tokPath]) expect(JSON.stringify(warn.mock.calls)).not.toContain(redacted);

      expect((await post(app, { headers: { authorization: bearer(envTok) } })).statusCode).toBe(401);
      expect(runner).not.toHaveBeenCalled();

      const ok = await post(app, { headers: { authorization: bearer(fileTok) } });
      expect(ok.statusCode).toBe(202);
      expect(ok.json()).toEqual({ status: 'triggered' });
      expect(runner).toHaveBeenCalledTimes(1);
    });
  });

  it('rejects missing, wrong, case-mismatched, truncated, whitespace-padded, or control-char tokens with 401', async () => {
    const tok = mkHex('a4');
    const wrongTok = mkHex('b5');
    const runner = vi.fn(async () => undefined);
    await withRouteApp({ env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: tok }, runner, rateLimit: { max: 100, timeWindow: '1 minute' } }, async ({ app }) => {
      const badHeaders: Array<string | undefined> = [
        undefined, '', `Basic ${tok}`, `bearer ${tok}`, `BEARER ${tok}`, `Bearer  ${tok}`, `Bearer\t${tok}`,
        `Bearer ${tok.slice(0, 32)} ${tok.slice(32)}`, `Bearer ${tok.toUpperCase()}`, `Bearer ${tok.slice(0, 63)}`,
        `Bearer ${tok}a`, `Bearer ${wrongTok}`,
      ];
      for (const authorization of badHeaders) {
        const res = await post(app, {
          headers: authorization === undefined ? {} : { authorization },
          payload: 'x'.repeat(HERTZBEAT_SYNC_TRIGGER_BODY_LIMIT + 512),
        });
        expect(res.statusCode).toBe(401);
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.json()).toEqual({ error: 'HERTZBEAT_SYNC_TRIGGER_AUTH_REQUIRED' });
        expect(res.body).not.toContain(tok);
        expect(res.body).not.toContain(wrongTok);
      }
      expect(runner).not.toHaveBeenCalled();
    });
  });

  it('rejects unexpected query parameters with 400 and oversized bodies (>4096 bytes) with 413', async () => {
    const tok = mkHex('6');
    const runner = vi.fn(async () => undefined);
    await withRouteApp({ env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: tok }, runner, cooldownMs: 0, rateLimit: { max: 50, timeWindow: '1 minute' } }, async ({ app }) => {
      const queryRes = await post(app, { url: `${hertzBeatSyncTriggerPath}?token=leak`, headers: { authorization: bearer(tok) } });
      expect(queryRes.statusCode).toBe(400);
      expect(queryRes.headers['cache-control']).toBe('private, no-store');
      expect(queryRes.json()).toEqual({ error: 'HERTZBEAT_SYNC_TRIGGER_INVALID' });

      for (const headers of [
        { authorization: bearer(tok), 'content-type': 'application/json' },
        { authorization: bearer(tok), 'content-type': 'text/plain' },
        { authorization: bearer(tok) },
      ]) {
        const largeRes = await post(app, { headers, payload: Buffer.alloc(HERTZBEAT_SYNC_TRIGGER_BODY_LIMIT + 1, 'a') });
        expect(largeRes.statusCode).toBe(413);
        expect(largeRes.headers['cache-control']).toBe('private, no-store');
      }
      expect(runner).not.toHaveBeenCalled();

      for (const item of [
        { headers: { authorization: bearer(tok), 'content-type': 'application/json' }, payload: Buffer.alloc(HERTZBEAT_SYNC_TRIGGER_BODY_LIMIT, ' ') },
        { headers: { authorization: bearer(tok), 'content-type': 'application/json' }, payload: '' },
        { headers: { authorization: bearer(tok), 'content-type': 'application/json' }, payload: '{not-valid-json' },
        { headers: { authorization: bearer(tok), 'content-type': 'text/plain' }, payload: 'wake' },
        { headers: { authorization: bearer(tok) } },
      ]) {
        const res = await post(app, item);
        expect(res.statusCode).toBe(202);
        expect(res.headers['cache-control']).toBe('private, no-store');
      }
    });
  });

  it('ignores forged webhook alert payloads and persists ONLY records pulled through HertzBeatReader', async () => {
    const tok = mkHex('7');
    const mkLane = (lane: unknown, complete = false) => ({
      lane, generation: 1, next_page: 0,
      last_success_ms: complete ? 1700000000000 : null, last_failure_ms: null, last_complete_ms: complete ? 1700000000000 : null,
      head_hash: null, prior_page_hash: null, source_total: complete ? (lane === 'alert' ? 1 : 0) : null,
    });
    const mockDb = createMockPool([
      { match: 'SELECT * FROM hertzbeat_alert_sync WHERE source_id = ? AND lane = ?', reply: (_sql, vals) => [[mkLane(vals[1])], []] },
      { match: 'SELECT * FROM hertzbeat_alert_sync WHERE source_id = ?', reply: [[mkLane('alert', true), mkLane('group', true)], []] },
    ]);
    const reader = {
      read: vi.fn(async (op: string) => (op === 'alerts'
        ? {
          content: [{ id: 777, fingerprint: 'authoritative-fp-777', status: 'firing', labels: { severity: 'warning', alertname: 'Authoritative Pull Alert', __monitor_id__: '42', __app__: 'mysql' }, startAt: 1700000000000, activeAt: 1700000001000 }],
          size: 100, totalElements: 1, totalPages: 1, number: 0, last: true,
        }
        : { content: [], size: 100, totalElements: 0, totalPages: 0, number: 0, last: true })),
    };
    const eventSync = createDynamicHertzBeatEventSync(async () => ({
      sourceId: 'authoritative-hb', reader: reader as any, bindings: [], rules: [], pool: () => mockDb.pool, now: () => 1700000005000,
    }));

    await withRouteApp({ env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: tok }, runner: () => eventSync.run() }, async ({ app, scheduler }) => {
      const res = await post(app, {
        headers: { authorization: bearer(tok), 'content-type': 'application/json' },
        payload: JSON.stringify({
          sourceId: 'forged-evil-source',
          alerts: [{ id: 999999, fingerprint: 'forged-fp', status: 'firing', severity: 'critical', alertName: 'FORGED_INJECTED_ALERT', labels: { alertname: 'FORGED_INJECTED_ALERT', __monitor_id__: '999' } }],
        }),
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ status: 'triggered' });
      await scheduler.stop();

      expect(reader.read).toHaveBeenCalledWith('alerts', expect.objectContaining({ page: 0 }));
      expect(reader.read).toHaveBeenCalledWith('groups', expect.objectContaining({ page: 0 }));

      const alertInserts = mockDb.calls.filter((c) => c.sql.includes('INSERT INTO hertzbeat_alert_occurrences'));
      expect(alertInserts.length).toBeGreaterThanOrEqual(1);
      expect(alertInserts[0].values[0]).toBe('authoritative-hb');
      expect(alertInserts[0].values[1]).toBe(777);
      expect(alertInserts[0].values).toContain('Authoritative Pull Alert');

      const allParams = JSON.stringify(mockDb.calls.map((c) => c.values));
      for (const forged of ['FORGED_INJECTED_ALERT', 'forged-evil-source', '999999']) expect(allParams).not.toContain(forged);
    });
  });

  it('coalesces HTTP burst wake-ups into 1 immediate trigger plus 1 follow-up run', async () => {
    const tok = mkHex('8');
    const first = createDeferred();
    let calls = 0;
    const runner = vi.fn(() => (++calls === 1 ? first.promise : Promise.resolve()));
    await withRouteApp({ env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: tok }, runner, cooldownMs: 25, rateLimit: { max: 50, timeWindow: '1 minute' } }, async ({ app }) => {
      const responses = await Promise.all(Array.from({ length: 8 }, () => post(app, { headers: { authorization: bearer(tok) } })));
      expect(responses.every((r) => r.statusCode === 202)).toBe(true);
      const statuses = responses.map((r) => r.json().status);
      expect(statuses.filter((s) => s === 'triggered')).toHaveLength(1);
      expect(statuses.filter((s) => s === 'coalesced')).toHaveLength(7);
      expect(runner).toHaveBeenCalledTimes(1);

      first.resolve();
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(runner).toHaveBeenCalledTimes(2);
    });
  });

  it('enforces dedicated rate limiting on both unauthenticated brute-force and authenticated floods', async () => {
    const tok = mkHex('9');
    const runner = vi.fn(async () => undefined);
    await withRouteApp({ env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: tok }, runner, rateLimit: { max: 3, timeWindow: '1 minute' } }, async ({ app }) => {
      for (let i = 0; i < 4; i += 1) {
        const res = await post(app, { remoteAddress: '198.51.100.10', headers: { authorization: bearer(mkHex('0')) } });
        expect(res.statusCode).toBe(i < 3 ? 401 : 429);
        expect(res.headers['cache-control']).toBe('private, no-store');
      }
      expect(runner).not.toHaveBeenCalled();

      for (let i = 0; i < 4; i += 1) {
        const res = await post(app, { remoteAddress: '198.51.100.20', headers: { authorization: bearer(tok) } });
        expect(res.statusCode).toBe(i < 3 ? 202 : 429);
        expect(res.headers['cache-control']).toBe('private, no-store');
      }
    });
  });

  it('returns sanitized 409/503 when integration disabled, DB unavailable, standby, or config read fails', async () => {
    const tok = mkHex('a');
    const checkCase = async (opts: RouteOpts, statusCode: number, error: string, noLeak: string[] = [], checkCache = true) => {
      const runner = vi.fn(async () => undefined);
      await withRouteApp({ env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: tok }, runner, ...opts }, async ({ app }) => {
        const res = await post(app, { headers: { authorization: bearer(tok) } });
        expect(res.statusCode).toBe(statusCode);
        if (checkCache) expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.json()).toEqual({ error });
        for (const s of noLeak) expect(res.body).not.toContain(s);
        expect(runner).not.toHaveBeenCalled();
      });
    };

    for (const configState of ['disabled', 'absent'] as const) await checkCase({ configState }, 409, 'HERTZBEAT_NOT_ENABLED');
    await checkCase({ hasPool: false, configState: 'absent' }, 503, 'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE');
    await checkCase({ attached: false }, 503, 'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE', [], false);
    for (const configState of [
      'unusable' as const,
      'error' as const,
      async () => { throw new Error('ECONNREFUSED http://internal-hb.corp:1157 secret-cred-xyz'); },
    ]) {
      await checkCase({ configState }, 503, 'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE', ['internal-hb.corp', 'secret-cred-xyz']);
    }
  });
});
