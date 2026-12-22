import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerHttpSecurity } from '../../security/http-security.js';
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

function makeHexToken(seed?: string): string {
  if (seed) return seed.repeat(64).slice(0, 64);
  return randomBytes(32).toString('hex');
}

function bearerHeader(value: string): string {
  return `Bearer ${value}`;
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('HertzBeat sync-trigger config & auth', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'slide-sync-trigger-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('defaults to disabled when neither env var nor file var is set (or empty)', () => {
    expect(readHertzBeatSyncTriggerConfig({})).toEqual({ state: 'disabled' });
    expect(readHertzBeatSyncTriggerConfig({
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: '',
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: '',
    })).toEqual({ state: 'disabled' });
  });

  it('loads and trims a valid 64-char lowercase hex token from env', () => {
    const token = makeHexToken('a');
    const cfg = readHertzBeatSyncTriggerConfig({
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: `  ${token}\n`,
    });
    expect(cfg.state).toBe('enabled');
    if (cfg.state !== 'enabled') throw new Error('expected enabled');
    expect(cfg.source).toBe('env');
    expect(cfg.envFallbackIgnored).toBe(false);
    expect(cfg.tokenBuffer.length).toBe(64);
    expect(verifyHertzBeatSyncTriggerAuthHeader(bearerHeader(token), cfg.tokenBuffer)).toBe(true);
  });

  it('loads and trims a valid token from file and follows symlinks (K8s secret mounts)', () => {
    const dir = makeTempDir();
    const token = makeHexToken('b');
    const realFile = join(dir, 'secret.txt');
    const linkFile = join(dir, 'mounted.token');
    writeFileSync(realFile, `${token}\r\n`, { mode: 0o600 });
    symlinkSync(realFile, linkFile);

    const cfg = readHertzBeatSyncTriggerConfig({
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: linkFile,
    });
    expect(cfg.state).toBe('enabled');
    if (cfg.state !== 'enabled') throw new Error('expected enabled');
    expect(cfg.source).toBe('file');
    expect(cfg.envFallbackIgnored).toBe(false);
    expect(verifyHertzBeatSyncTriggerAuthHeader(bearerHeader(token), cfg.tokenBuffer)).toBe(true);
  });

  it('gives _FILE strict precedence over env and fails closed without fallback when _FILE is invalid', () => {
    const dir = makeTempDir();
    const fileToken = makeHexToken('c');
    const envToken = makeHexToken('d');
    const validFile = join(dir, 'valid.token');
    const badContentFile = join(dir, 'bad.token');
    writeFileSync(validFile, `${fileToken}\n`, { mode: 0o600 });
    writeFileSync(badContentFile, 'not-a-valid-hex-token\n', { mode: 0o600 });

    const validOverride = readHertzBeatSyncTriggerConfig({
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: validFile,
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: envToken,
    });
    expect(validOverride.state).toBe('enabled');
    if (validOverride.state !== 'enabled') throw new Error('expected enabled');
    expect(validOverride.source).toBe('file');
    expect(validOverride.envFallbackIgnored).toBe(true);
    expect(verifyHertzBeatSyncTriggerAuthHeader(bearerHeader(fileToken), validOverride.tokenBuffer)).toBe(true);
    expect(verifyHertzBeatSyncTriggerAuthHeader(bearerHeader(envToken), validOverride.tokenBuffer)).toBe(false);

    // Invalid _FILE MUST fail closed and NEVER fall back to valid env var.
    expect(readHertzBeatSyncTriggerConfig({
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: badContentFile,
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: envToken,
    })).toEqual({ state: 'misconfigured', reasonCode: 'HERTZBEAT_SYNC_TRIGGER_TOKEN_INVALID' });

    expect(readHertzBeatSyncTriggerConfig({
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: join(dir, 'missing.token'),
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: envToken,
    })).toEqual({ state: 'misconfigured', reasonCode: 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_UNREADABLE' });

    expect(readHertzBeatSyncTriggerConfig({
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: './relative.token',
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: envToken,
    })).toEqual({ state: 'misconfigured', reasonCode: 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_INVALID' });
  });

  it('rejects malformed env tokens and invalid/unreadable/oversized token files fail-closed', () => {
    const dir = makeTempDir();
    const oversizedFile = join(dir, 'oversized.token');
    writeFileSync(oversizedFile, 'a'.repeat(5_000));

    const badEnvValues = [
      '   ',
      'a'.repeat(63),
      'a'.repeat(65),
      'A'.repeat(64),
      'g'.repeat(64),
      `${'a'.repeat(32)}\n${'a'.repeat(32)}`,
      `${'a'.repeat(63)}\0`,
      'short',
    ];
    for (const value of badEnvValues) {
      expect(readHertzBeatSyncTriggerConfig({ [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: value }))
        .toEqual({ state: 'misconfigured', reasonCode: 'HERTZBEAT_SYNC_TRIGGER_TOKEN_INVALID' });
    }

    expect(readHertzBeatSyncTriggerConfig({
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: ` ${join(dir, 'x')} `,
    })).toEqual({ state: 'misconfigured', reasonCode: 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_INVALID' });

    expect(readHertzBeatSyncTriggerConfig({
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: `${join(dir, 'x')}\0`,
    })).toEqual({ state: 'misconfigured', reasonCode: 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_INVALID' });

    expect(readHertzBeatSyncTriggerConfig({
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: dir,
    })).toEqual({ state: 'misconfigured', reasonCode: 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_UNREADABLE' });

    expect(readHertzBeatSyncTriggerConfig({
      [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: oversizedFile,
    })).toEqual({ state: 'misconfigured', reasonCode: 'HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_UNREADABLE' });
  });

  it('rejects all adversarial Authorization headers before or via timingSafeEqual', () => {
    const expected = makeHexToken('e');
    const other = makeHexToken('f');
    const expectedBuf = Buffer.from(expected, 'ascii');

    expect(verifyHertzBeatSyncTriggerAuthHeader(bearerHeader(expected), expectedBuf)).toBe(true);

    const rejected: Array<string | string[] | undefined> = [
      undefined,
      '',
      [bearerHeader(expected), bearerHeader(expected)],
      `Basic ${expected}`,
      `Token ${expected}`,
      `bearer ${expected}`,
      `BEARER ${expected}`,
      `Bearer  ${expected}`,
      `Bearer${expected}`,
      ` Bearer ${expected}`,
      `Bearer ${expected} `,
      `Bearer ${expected}\n`,
      `Bearer ${expected}\r`,
      `Bearer ${expected}\t`,
      `Bearer ${expected}\0`,
      `Bearer ${expected.toUpperCase()}`,
      `Bearer ${expected.slice(0, 63)}`,
      `Bearer ${expected}0`,
      `Bearer ${'z'.repeat(64)}`,
      `Bearer ${expected.slice(0, 32)} ${expected.slice(32)}`,
      `Bearer ${other}`,
    ];

    for (const candidate of rejected) {
      expect(verifyHertzBeatSyncTriggerAuthHeader(candidate, expectedBuf)).toBe(false);
    }
  });
});

describe('HertzBeat sync-trigger scheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns unavailable when not attached and immediately triggers when idle', async () => {
    const now = 10_000;
    const scheduler = createHertzBeatSyncTriggerScheduler({ cooldownMs: 3_000, now: () => now });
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
    const first = createDeferred();
    const second = createDeferred();
    let calls = 0;
    const run = vi.fn(() => {
      calls += 1;
      return calls === 1 ? first.promise : second.promise;
    });
    scheduler.attach(run);

    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'triggered' });
    expect(run).toHaveBeenCalledTimes(1);

    // 10 burst wake-ups while run #1 is in flight all coalesce cleanly.
    for (let i = 0; i < 10; i += 1) {
      expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });
    }
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.snapshot()).toEqual({
      attached: true,
      running: true,
      pendingRerun: true,
      cooldownScheduled: false,
    });

    // Finish run #1 -> schedules exactly one cooldown timer, does not immediately hammer upstream.
    clock = 10_200;
    first.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.snapshot()).toEqual({
      attached: true,
      running: false,
      pendingRerun: true,
      cooldownScheduled: true,
    });

    // More bursts during cooldown also coalesce without creating extra runs.
    clock = 11_000;
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });
    expect(run).toHaveBeenCalledTimes(1);

    // Advance just before cooldown expiry -> still waiting.
    clock = 13_199;
    vi.advanceTimersByTime(2_999);
    expect(run).toHaveBeenCalledTimes(1);

    // Cooldown expires -> launches follow-up run #2 once.
    clock = 13_200;
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(2);
    expect(scheduler.snapshot()).toEqual({
      attached: true,
      running: true,
      pendingRerun: false,
      cooldownScheduled: false,
    });

    // Finish run #2 with no new wake-ups -> completely idle, no timers left.
    clock = 13_350;
    second.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(scheduler.snapshot()).toEqual({
      attached: true,
      running: false,
      pendingRerun: false,
      cooldownScheduled: false,
    });

    vi.advanceTimersByTime(60_000);
    expect(run).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });

  it('debounces triggers inside the cooldown window after completion and recovers after cooldown expires', async () => {
    let clock = 20_000;
    const scheduler = createHertzBeatSyncTriggerScheduler({ cooldownMs: 3_000, now: () => clock });
    const run = vi.fn(async () => undefined);
    scheduler.attach(run);

    // Run #1 completes immediately at t=20_000.
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'triggered' });
    await Promise.resolve();
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);

    // Trigger at t=20_500 (2500ms left in cooldown) -> coalesced.
    clock = 20_500;
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });
    expect(scheduler.snapshot().cooldownScheduled).toBe(true);

    // Trigger at t=21_000 -> still coalesced, timer not duplicated.
    clock = 21_000;
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });

    // Advance 2500ms -> run #2 fires once.
    clock = 23_000;
    vi.advanceTimersByTime(2_500);
    await Promise.resolve();
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(2);

    // After full cooldown passes, next trigger fires immediately.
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
    await Promise.resolve();
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);

    clock = 30_100;
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });
    expect(run).toHaveBeenCalledTimes(1);

    clock = 33_000;
    vi.advanceTimersByTime(2_900);
    await Promise.resolve();
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });

  it('coordinates periodic poll and config-change repoll with webhook cooldown cleanly', async () => {
    let clock = 40_000;
    const scheduler = createHertzBeatSyncTriggerScheduler({ cooldownMs: 3_000, now: () => clock });
    const first = createDeferred();
    let calls = 0;
    const run = vi.fn(() => {
      calls += 1;
      return calls === 1 ? first.promise : Promise.resolve();
    });
    scheduler.attach(run);

    // Periodic poll starts run #1.
    expect(scheduler.poll(false)).toBe(true);
    // Routine periodic poll while running is skipped.
    expect(scheduler.poll(false)).toBe(false);
    expect(scheduler.snapshot().pendingRerun).toBe(false);

    // Config change (queueIfRunning=true) while running queues an immediate follow-up.
    expect(scheduler.poll(true)).toBe(false);
    expect(scheduler.snapshot().pendingRerun).toBe(true);

    first.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // Bypassed cooldown and launched run #2 immediately.
    expect(run).toHaveBeenCalledTimes(2);
    // Let run #2 finish so we enter the post-completion cooldown window.
    await Promise.resolve();
    await Promise.resolve();

    // Webhook during cooldown schedules timer, then periodic poll arrives and fulfills it without duplicate run.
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
    const run = vi.fn(() => {
      calls += 1;
      return calls === 1 ? inFlight.promise : Promise.resolve();
    });
    scheduler.attach(run, controller.signal);

    // Start run #1 and queue a pending rerun.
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
    // Pending rerun must NEVER execute after stop().
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.snapshot()).toEqual({
      attached: false,
      running: false,
      pendingRerun: false,
      cooldownScheduled: false,
    });

    // Also verify AbortSignal alone clears a scheduled cooldown timer immediately.
    const abortController2 = new AbortController();
    const run2 = vi.fn(async () => undefined);
    scheduler.attach(run2, abortController2.signal);
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'triggered' });
    await Promise.resolve();
    await Promise.resolve();
    clock = 50_500;
    expect(scheduler.trigger()).toEqual({ accepted: true, status: 'coalesced' });
    expect(scheduler.snapshot().cooldownScheduled).toBe(true);

    abortController2.abort();
    expect(scheduler.snapshot()).toEqual({
      attached: false,
      running: false,
      pendingRerun: false,
      cooldownScheduled: false,
    });
    vi.advanceTimersByTime(60_000);
    expect(run2).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/monitoring/hertzbeat/events/sync-trigger route', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'slide-sync-trigger-route-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function buildRouteApp(options: {
    env?: NodeJS.ProcessEnv;
    runner?: () => Promise<unknown>;
    attached?: boolean;
    hasPool?: boolean;
    configState?: HertzBeatIntegrationConfigState | (() => Promise<HertzBeatIntegrationConfigState>);
    cooldownMs?: number;
    rateLimit?: { max: number; timeWindow: string | number };
    warn?: (code: string) => void;
  } = {}) {
    const app = Fastify();
    await registerHttpSecurity(app, { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
    const scheduler = createHertzBeatSyncTriggerScheduler({ cooldownMs: options.cooldownMs ?? 3_000 });
    const runner = options.runner ?? vi.fn(async () => undefined);
    if (options.attached !== false) {
      scheduler.attach(runner);
    }
    const fixedConfigState: HertzBeatIntegrationConfigState =
      typeof options.configState === 'function' ? 'enabled' : (options.configState ?? 'enabled');
    const inspectConfigState: () => Promise<HertzBeatIntegrationConfigState> =
      typeof options.configState === 'function'
        ? options.configState
        : vi.fn(async () => fixedConfigState);
    const warn = options.warn ?? vi.fn();
    const config = await registerHertzBeatSyncTriggerRoute(app, {
      scheduler,
      pool: () => (options.hasPool === false ? null : ({} as any)),
      inspectConfigState,
      env: options.env ?? {},
      rateLimit: options.rateLimit,
      warn,
    });
    await app.ready();
    return { app, scheduler, runner, inspectConfigState, warn, config };
  }

  it('fails closed with 404 when unconfigured and never triggers sync', async () => {
    const runner = vi.fn(async () => undefined);
    const { app, scheduler } = await buildRouteApp({ env: {}, runner });
    try {
      const response = await app.inject({
        method: 'POST',
        url: hertzBeatSyncTriggerPath,
        headers: { authorization: bearerHeader(makeHexToken('1')) },
      });
      expect(response.statusCode).toBe(404);
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.json()).toEqual({ error: 'HERTZBEAT_SYNC_TRIGGER_DISABLED' });
      expect(runner).not.toHaveBeenCalled();
    } finally {
      await scheduler.stop();
      await app.close();
    }
  });

  it('fails closed with 503 and emits redacted diagnostic log when configured token or file is invalid', async () => {
    const badToken = 'NOT-A-VALID-TOKEN-SECRET-VALUE';
    const warn = vi.fn();
    const runner = vi.fn(async () => undefined);
    const { app, scheduler } = await buildRouteApp({
      env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: badToken },
      runner,
      warn,
    });
    try {
      expect(warn).toHaveBeenCalledWith('HERTZBEAT_SYNC_TRIGGER_TOKEN_INVALID');
      expect(JSON.stringify(warn.mock.calls)).not.toContain(badToken);

      const response = await app.inject({
        method: 'POST',
        url: hertzBeatSyncTriggerPath,
        headers: { authorization: `Bearer ${badToken}` },
      });
      expect(response.statusCode).toBe(503);
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.json()).toEqual({ error: 'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE' });
      expect(response.body).not.toContain(badToken);
      expect(runner).not.toHaveBeenCalled();
    } finally {
      await scheduler.stop();
      await app.close();
    }
  });

  it('uses _FILE precedence over direct env var and emits redacted precedence diagnostic', async () => {
    const dir = makeTempDir();
    const fileToken = makeHexToken('2');
    const envToken = makeHexToken('3');
    const tokenPath = join(dir, 'sync.token');
    writeFileSync(tokenPath, `${fileToken}\n`, { mode: 0o600 });

    const warn = vi.fn();
    const runner = vi.fn(async () => undefined);
    const { app, scheduler } = await buildRouteApp({
      env: {
        [HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_ENV]: tokenPath,
        [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: envToken,
      },
      runner,
      warn,
    });
    try {
      expect(warn).toHaveBeenCalledWith('HERTZBEAT_SYNC_TRIGGER_TOKEN_FILE_PRECEDENCE');
      expect(JSON.stringify(warn.mock.calls)).not.toContain(fileToken);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(envToken);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(tokenPath);

      const envRejected = await app.inject({
        method: 'POST',
        url: hertzBeatSyncTriggerPath,
        headers: { authorization: bearerHeader(envToken) },
      });
      expect(envRejected.statusCode).toBe(401);
      expect(runner).not.toHaveBeenCalled();

      const fileAccepted = await app.inject({
        method: 'POST',
        url: hertzBeatSyncTriggerPath,
        headers: { authorization: bearerHeader(fileToken) },
      });
      expect(fileAccepted.statusCode).toBe(202);
      expect(fileAccepted.json()).toEqual({ status: 'triggered' });
      expect(runner).toHaveBeenCalledTimes(1);
    } finally {
      await scheduler.stop();
      await app.close();
    }
  });

  it('rejects missing, wrong, case-mismatched, truncated, whitespace-padded, or control-char tokens with 401', async () => {
    const token = makeHexToken('a4');
    const wrongToken = makeHexToken('b5');
    const runner = vi.fn(async () => undefined);
    const { app, scheduler } = await buildRouteApp({
      env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: token },
      runner,
      rateLimit: { max: 100, timeWindow: '1 minute' },
    });
    try {
      const badHeaders: Array<string | undefined> = [
        undefined,
        '',
        `Basic ${token}`,
        `bearer ${token}`,
        `BEARER ${token}`,
        `Bearer  ${token}`,
        `Bearer\t${token}`,
        `Bearer ${token.slice(0, 32)} ${token.slice(32)}`,
        `Bearer ${token.toUpperCase()}`,
        `Bearer ${token.slice(0, 63)}`,
        `Bearer ${token}a`,
        `Bearer ${wrongToken}`,
      ];
      for (const authorization of badHeaders) {
        const response = await app.inject({
          method: 'POST',
          url: hertzBeatSyncTriggerPath,
          headers: authorization === undefined ? {} : { authorization },
          // Even an oversized payload from an unauthenticated caller is rejected at 401 before body parsing.
          payload: 'x'.repeat(HERTZBEAT_SYNC_TRIGGER_BODY_LIMIT + 512),
        });
        expect(response.statusCode).toBe(401);
        expect(response.headers['cache-control']).toBe('private, no-store');
        expect(response.json()).toEqual({ error: 'HERTZBEAT_SYNC_TRIGGER_AUTH_REQUIRED' });
        expect(response.body).not.toContain(token);
        expect(response.body).not.toContain(wrongToken);
      }
      expect(runner).not.toHaveBeenCalled();
    } finally {
      await scheduler.stop();
      await app.close();
    }
  });

  it('rejects unexpected query parameters with 400 and oversized bodies (>4096 bytes) with 413', async () => {
    const token = makeHexToken('6');
    const runner = vi.fn(async () => undefined);
    const { app, scheduler } = await buildRouteApp({
      env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: token },
      runner,
      cooldownMs: 0,
      rateLimit: { max: 50, timeWindow: '1 minute' },
    });
    try {
      const queryRes = await app.inject({
        method: 'POST',
        url: `${hertzBeatSyncTriggerPath}?token=leak`,
        headers: { authorization: bearerHeader(token) },
      });
      expect(queryRes.statusCode).toBe(400);
      expect(queryRes.headers['cache-control']).toBe('private, no-store');
      expect(queryRes.json()).toEqual({ error: 'HERTZBEAT_SYNC_TRIGGER_INVALID' });

      for (const headers of [
        { authorization: bearerHeader(token), 'content-type': 'application/json' },
        { authorization: bearerHeader(token), 'content-type': 'text/plain' },
        { authorization: bearerHeader(token) },
      ]) {
        const largeRes = await app.inject({
          method: 'POST',
          url: hertzBeatSyncTriggerPath,
          headers,
          payload: Buffer.alloc(HERTZBEAT_SYNC_TRIGGER_BODY_LIMIT + 1, 'a'),
        });
        expect(largeRes.statusCode).toBe(413);
        expect(largeRes.headers['cache-control']).toBe('private, no-store');
      }
      expect(runner).not.toHaveBeenCalled();

      // Exact boundary (4096 bytes), empty JSON, malformed JSON, plain text, and empty body all succeed without parsing.
      const acceptedPayloads: Array<{ headers: Record<string, string>; payload?: string | Buffer }> = [
        { headers: { authorization: bearerHeader(token), 'content-type': 'application/json' }, payload: Buffer.alloc(HERTZBEAT_SYNC_TRIGGER_BODY_LIMIT, ' ') },
        { headers: { authorization: bearerHeader(token), 'content-type': 'application/json' }, payload: '' },
        { headers: { authorization: bearerHeader(token), 'content-type': 'application/json' }, payload: '{not-valid-json' },
        { headers: { authorization: bearerHeader(token), 'content-type': 'text/plain' }, payload: 'wake' },
        { headers: { authorization: bearerHeader(token) } },
      ];
      for (const item of acceptedPayloads) {
        const res = await app.inject({
          method: 'POST',
          url: hertzBeatSyncTriggerPath,
          headers: item.headers,
          payload: item.payload,
        });
        expect(res.statusCode).toBe(202);
        expect(res.headers['cache-control']).toBe('private, no-store');
      }
    } finally {
      await scheduler.stop();
      await app.close();
    }
  });

  it('ignores forged webhook alert payloads and persists ONLY records pulled through HertzBeatReader', async () => {
    const token = makeHexToken('7');
    const executedSql: Array<{ sql: string; params: unknown[] }> = [];

    const mockConnection = {
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(() => undefined),
      execute: vi.fn(async (sql: string, params: unknown[] = []) => {
        executedSql.push({ sql, params });
        if (sql.includes('SELECT * FROM hertzbeat_alert_sync WHERE source_id = ? AND lane = ? FOR UPDATE')) {
          return [[{
            lane: params[1],
            generation: 1,
            next_page: 0,
            last_success_ms: null,
            last_failure_ms: null,
            last_complete_ms: null,
            head_hash: null,
            prior_page_hash: null,
            source_total: null,
          }], []];
        }
        return [[], []];
      }),
    };

    const mockPool = {
      getConnection: vi.fn(async () => mockConnection),
      execute: vi.fn(async (sql: string, params: unknown[] = []) => {
        executedSql.push({ sql, params });
        if (sql.includes('SELECT * FROM hertzbeat_alert_sync WHERE source_id = ? AND lane = ?')) {
          return [[{
            lane: params[1],
            generation: 1,
            next_page: 0,
            last_success_ms: null,
            last_failure_ms: null,
            last_complete_ms: null,
            head_hash: null,
            prior_page_hash: null,
            source_total: null,
          }], []];
        }
        if (sql.includes('SELECT * FROM hertzbeat_alert_sync WHERE source_id = ?')) {
          return [[
            { lane: 'alert', generation: 1, next_page: 0, last_success_ms: 1700000000000, last_failure_ms: null, last_complete_ms: 1700000000000, head_hash: null, prior_page_hash: null, source_total: 1 },
            { lane: 'group', generation: 1, next_page: 0, last_success_ms: 1700000000000, last_failure_ms: null, last_complete_ms: 1700000000000, head_hash: null, prior_page_hash: null, source_total: 0 },
          ], []];
        }
        return [[], []];
      }),
    };

    const authoritativeAlert = {
      id: 777,
      fingerprint: 'authoritative-fp-777',
      status: 'firing',
      labels: {
        severity: 'warning',
        alertname: 'Authoritative Pull Alert',
        __monitor_id__: '42',
        __app__: 'mysql',
      },
      startAt: 1700000000000,
      activeAt: 1700000001000,
    };

    const reader = {
      read: vi.fn(async (operation: string) => {
        if (operation === 'alerts') {
          return { content: [authoritativeAlert], size: 100, totalElements: 1, totalPages: 1, number: 0, last: true };
        }
        return { content: [], size: 100, totalElements: 0, totalPages: 0, number: 0, last: true };
      }),
    };

    const eventSync = createDynamicHertzBeatEventSync(async () => ({
      sourceId: 'authoritative-hb',
      reader: reader as any,
      bindings: [],
      rules: [],
      pool: () => mockPool as any,
      now: () => 1700000005000,
    }));

    const { app, scheduler } = await buildRouteApp({
      env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: token },
      runner: () => eventSync.run(),
    });

    try {
      const response = await app.inject({
        method: 'POST',
        url: hertzBeatSyncTriggerPath,
        headers: {
          authorization: bearerHeader(token),
          'content-type': 'application/json',
        },
        payload: JSON.stringify({
          sourceId: 'forged-evil-source',
          alerts: [
            {
              id: 999999,
              fingerprint: 'forged-fp',
              status: 'firing',
              severity: 'critical',
              alertName: 'FORGED_INJECTED_ALERT',
              labels: { alertname: 'FORGED_INJECTED_ALERT', __monitor_id__: '999' },
            },
          ],
        }),
      });
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual({ status: 'triggered' });

      // Wait for the triggered sync to finish cleanly via graceful stop/drain.
      await scheduler.stop();

      expect(reader.read).toHaveBeenCalledWith('alerts', expect.objectContaining({ page: 0 }));
      expect(reader.read).toHaveBeenCalledWith('groups', expect.objectContaining({ page: 0 }));

      const alertInserts = executedSql.filter(entry => entry.sql.includes('INSERT INTO hertzbeat_alert_occurrences'));
      expect(alertInserts.length).toBeGreaterThanOrEqual(1);
      expect(alertInserts[0].params[0]).toBe('authoritative-hb');
      expect(alertInserts[0].params[1]).toBe(777);
      expect(alertInserts[0].params).toContain('Authoritative Pull Alert');

      const allSerializedParams = JSON.stringify(executedSql.map(entry => entry.params));
      expect(allSerializedParams).not.toContain('FORGED_INJECTED_ALERT');
      expect(allSerializedParams).not.toContain('forged-evil-source');
      expect(allSerializedParams).not.toContain('999999');
    } finally {
      await scheduler.stop();
      await app.close();
    }
  });

  it('coalesces HTTP burst wake-ups into 1 immediate trigger plus 1 follow-up run', async () => {
    const token = makeHexToken('8');
    const first = createDeferred();
    let calls = 0;
    const runner = vi.fn(() => {
      calls += 1;
      return calls === 1 ? first.promise : Promise.resolve();
    });
    const { app, scheduler } = await buildRouteApp({
      env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: token },
      runner,
      cooldownMs: 25,
      rateLimit: { max: 50, timeWindow: '1 minute' },
    });
    try {
      const responses = await Promise.all(
        Array.from({ length: 8 }, () =>
          app.inject({
            method: 'POST',
            url: hertzBeatSyncTriggerPath,
            headers: { authorization: bearerHeader(token) },
          }),
        ),
      );
      expect(responses.every(r => r.statusCode === 202)).toBe(true);
      const statuses = responses.map(r => r.json().status);
      expect(statuses.filter(s => s === 'triggered')).toHaveLength(1);
      expect(statuses.filter(s => s === 'coalesced')).toHaveLength(7);
      expect(runner).toHaveBeenCalledTimes(1);

      first.resolve();
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(runner).toHaveBeenCalledTimes(2);
    } finally {
      await scheduler.stop();
      await app.close();
    }
  });

  it('enforces dedicated rate limiting on both unauthenticated brute-force and authenticated floods', async () => {
    const token = makeHexToken('9');
    const runner = vi.fn(async () => undefined);
    const { app, scheduler } = await buildRouteApp({
      env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: token },
      runner,
      rateLimit: { max: 3, timeWindow: '1 minute' },
    });
    try {
      // Unauthenticated brute-force from IP A hits 429 on 4th attempt (proves rate limit runs before auth).
      for (let i = 0; i < 4; i += 1) {
        const res = await app.inject({
          method: 'POST',
          url: hertzBeatSyncTriggerPath,
          remoteAddress: '198.51.100.10',
          headers: { authorization: bearerHeader(makeHexToken('0')) },
        });
        expect(res.statusCode).toBe(i < 3 ? 401 : 429);
        expect(res.headers['cache-control']).toBe('private, no-store');
      }
      expect(runner).not.toHaveBeenCalled();

      // Authenticated flood from IP B hits 429 on 4th attempt.
      for (let i = 0; i < 4; i += 1) {
        const res = await app.inject({
          method: 'POST',
          url: hertzBeatSyncTriggerPath,
          remoteAddress: '198.51.100.20',
          headers: { authorization: bearerHeader(token) },
        });
        expect(res.statusCode).toBe(i < 3 ? 202 : 429);
        expect(res.headers['cache-control']).toBe('private, no-store');
      }
    } finally {
      await scheduler.stop();
      await app.close();
    }
  });

  it('returns sanitized 409/503 when integration disabled, DB unavailable, standby, or config read fails', async () => {
    const token = makeHexToken('a');

    // Integration disabled -> 409 HERTZBEAT_NOT_ENABLED
    for (const state of ['disabled', 'absent'] as const) {
      const runner = vi.fn(async () => undefined);
      const { app, scheduler } = await buildRouteApp({
        env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: token },
        runner,
        configState: state,
      });
      try {
        const res = await app.inject({
          method: 'POST',
          url: hertzBeatSyncTriggerPath,
          headers: { authorization: bearerHeader(token) },
        });
        expect(res.statusCode).toBe(409);
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.json()).toEqual({ error: 'HERTZBEAT_NOT_ENABLED' });
        expect(runner).not.toHaveBeenCalled();
      } finally {
        await scheduler.stop();
        await app.close();
      }
    }

    // DB unavailable (pool === null) -> 503 HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE (even if inspectConfigState would say absent)
    {
      const runner = vi.fn(async () => undefined);
      const { app, scheduler } = await buildRouteApp({
        env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: token },
        runner,
        hasPool: false,
        configState: 'absent',
      });
      try {
        const res = await app.inject({
          method: 'POST',
          url: hertzBeatSyncTriggerPath,
          headers: { authorization: bearerHeader(token) },
        });
        expect(res.statusCode).toBe(503);
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.json()).toEqual({ error: 'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE' });
        expect(runner).not.toHaveBeenCalled();
      } finally {
        await scheduler.stop();
        await app.close();
      }
    }

    // Standby / unattached worker -> 503 HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE
    {
      const runner = vi.fn(async () => undefined);
      const { app, scheduler } = await buildRouteApp({
        env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: token },
        runner,
        attached: false,
      });
      try {
        const res = await app.inject({
          method: 'POST',
          url: hertzBeatSyncTriggerPath,
          headers: { authorization: bearerHeader(token) },
        });
        expect(res.statusCode).toBe(503);
        expect(res.json()).toEqual({ error: 'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE' });
        expect(runner).not.toHaveBeenCalled();
      } finally {
        await scheduler.stop();
        await app.close();
      }
    }

    // Unusable credentials or thrown config error with sensitive host/credential -> sanitized 503 without leaking details
    for (const configState of [
      'unusable' as const,
      'error' as const,
      async () => { throw new Error('ECONNREFUSED http://internal-hb.corp:1157 secret-cred-xyz'); },
    ]) {
      const runner = vi.fn(async () => undefined);
      const { app, scheduler } = await buildRouteApp({
        env: { [HERTZBEAT_SYNC_TRIGGER_TOKEN_ENV]: token },
        runner,
        configState,
      });
      try {
        const res = await app.inject({
          method: 'POST',
          url: hertzBeatSyncTriggerPath,
          headers: { authorization: bearerHeader(token) },
        });
        expect(res.statusCode).toBe(503);
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.json()).toEqual({ error: 'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE' });
        expect(res.body).not.toContain('internal-hb.corp');
        expect(res.body).not.toContain('secret-cred-xyz');
        expect(runner).not.toHaveBeenCalled();
      } finally {
        await scheduler.stop();
        await app.close();
      }
    }
  });
});
