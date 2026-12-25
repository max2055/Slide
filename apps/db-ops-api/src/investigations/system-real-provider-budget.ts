import { createHash } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { existsSync, mkdirSync, realpathSync, renameSync, closeSync, fsyncSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

const PREVIOUS_AUTHORIZATION = '01a135cd-25dd-7ab7-aca4-f92d31398f37';
export const SYSTEM_REAL_AUTHORIZATION = '01a13794-14e8-7972-84d2-dceb59de6552';
export const SYSTEM_STANDING_AUTHORIZATION = '01a137d7-4d36-757f-a0ad-2d92cb91299b';
export const SYSTEM_PREVIOUS_SHA256 = '5469172ebc7d9135248ec93c357202e76d966c20fe1fe5fed9abab84e3c40377';
export const SYSTEM_REAL_LIMITS = Object.freeze({ requests: 3, tokens: 32_000, output: 2048 });
export const SYSTEM_BATCH = Object.freeze({ id: 'T09-System-V1', tokenLimit: 10_000_000 });
export const SYSTEM_BATCH_LEDGER = resolve(homedir(), '.slide/qualification/T09-System-V1.json');

type BatchBinding = typeof SYSTEM_BATCH & { ledger: string };
type Usage = { inputTokens: number; outputTokens: number; cachedInputTokens: number };
type RecordEntry = { kind: string; authorization: string; at: string; sequence?: number; inputUpperBound?: number; outputCeiling?: number; usage?: Usage; reason?: string };

const canonical = (p: string) => existsSync(p) ? realpathSync(p) : resolve(realpathSync(dirname(p)), basename(p));
const phase = (t: number) => t >= SYSTEM_BATCH.tokenLimit ? 'stop' : t >= SYSTEM_BATCH.tokenLimit * .8 ? 'converge' : t >= SYSTEM_BATCH.tokenLimit * .5 ? 'report' : 'normal';
const fail = (code: string): never => { throw new Error(code); };
const validInt = (n: number) => Number.isSafeInteger(n) && n >= 0;
const digest = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
const claimPath = (p: string, auth = SYSTEM_REAL_AUTHORIZATION) => `${p}.${auth}.claim`;
const entry = (authorization: string, v: Omit<RecordEntry, 'authorization' | 'at'>) => ({ ...v, authorization, at: new Date().toISOString() });
const syncWrite = (p: string, value: unknown, flag: 'wx' | 'a') => {
  const fd = openSync(p, flag, 0o600);
  try { writeFileSync(fd, `${JSON.stringify(value)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
};
function locked<T>(p: string, action: () => T): T {
  const lock = `${canonical(p)}.lock`, fd = openSync(lock, 'wx', 0o600);
  try { return action(); } finally { closeSync(fd); unlinkSync(lock); }
}

export function initializeSystemJournal(path: string, options: {
  authorization: string; previousJournal: string; historicalPaths?: Record<string, string>; batchLedger?: string;
}) {
  if (![SYSTEM_REAL_AUTHORIZATION, SYSTEM_STANDING_AUTHORIZATION].includes(options?.authorization)) fail('T09_EXPLICIT_AUTHORIZATION_REQUIRED');
  if (existsSync(path)) fail('T09_JOURNAL_EXISTS');
  const prevPath = resolve(options.previousJournal);
  if (options.authorization === SYSTEM_STANDING_AUTHORIZATION) {
    const ledgerPath = options.batchLedger ?? SYSTEM_BATCH_LEDGER;
    mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
    const ledger = canonical(ledgerPath);
    return locked(ledger, () => locked(prevPath, () => {
      const prev = readSystemJournal(prevPath, new Set(), options.historicalPaths);
      const paths = { ...(prev.entries[0] as any).historicalPaths, ...options.historicalPaths };
      if (!prev.stopped || prev.pending) fail('T09_BASELINE_INVALID');
      if (prev.cumulativeTokens >= SYSTEM_BATCH.tokenLimit) fail('T09_TOKEN_LIMIT');
      if (prev.batch && prev.batch.ledger !== ledger) fail('T09_BATCH_FORK');
      if (existsSync(ledger)) assertBatchOwner(ledger, prevPath, paths);
      else {
        if (prev.batch) fail('T09_BATCH_LEDGER_MISSING');
        if (!options.batchLedger && prev.cumulativeTokens < 12_536) fail('T09_BASELINE_INVALID');
        syncWrite(ledger, { ...SYSTEM_BATCH, activeJournal: canonical(prevPath), sha256: digest(prevPath) }, 'wx');
      }
      if (existsSync(claimPath(prevPath)) || existsSync(claimPath(prevPath, SYSTEM_STANDING_AUTHORIZATION))) fail('T09_AUTHORIZATION_ALREADY_CONSUMED');
      const baseline = { previousJournal: prevPath, sha256: digest(prevPath), requests: prev.cumulativeRequests, tokens: prev.cumulativeTokens };
      syncWrite(claimPath(prevPath, options.authorization), { authorization: options.authorization, journal: canonical(path), baseline }, 'wx');
      syncWrite(path, { kind: 'authorization', authorization: options.authorization, at: new Date().toISOString(),
        limits: null, batch: { ...SYSTEM_BATCH, ledger }, historicalRequests: 5, historicalStopped: true, baseline, historicalPaths: paths }, 'wx');
      writeBatchPointer(ledger, path);
    }));
  }
  const old = readSystemJournal(prevPath, new Set(), options.historicalPaths);
  if (!old.stopped || old.pending || old.requests !== 2 || old.totalTokens !== 3081
    || old.usage.inputTokens !== 2469 || old.usage.outputTokens !== 612 || old.usage.cachedInputTokens !== 640
    || old.entries[0].authorization !== PREVIOUS_AUTHORIZATION || digest(prevPath) !== SYSTEM_PREVIOUS_SHA256) fail('T09_BASELINE_INVALID');
  const baseline = { previousJournal: prevPath, sha256: SYSTEM_PREVIOUS_SHA256, requests: 2, tokens: 3081 };
  syncWrite(claimPath(prevPath), { authorization: SYSTEM_REAL_AUTHORIZATION, journal: resolve(path), baseline }, 'wx');
  syncWrite(path, { kind: 'authorization', authorization: SYSTEM_REAL_AUTHORIZATION, at: new Date().toISOString(),
    limits: SYSTEM_REAL_LIMITS, historicalRequests: 5, historicalStopped: true, baseline }, 'wx');
}

export function readSystemJournal(path: string, ancestors: Set<string> = new Set(), historicalPaths: Record<string, string> = {}) {
  if (ancestors.has(canonical(path))) fail('T09_BASELINE_INVALID');
  ancestors.add(canonical(path));
  const entries = readFileSync(path, 'utf8').trim().split('\n').map(l => JSON.parse(l)) as RecordEntry[];
  const head = entries[0] as any, authorization = head?.authorization, standing = authorization === SYSTEM_STANDING_AUTHORIZATION;
  const binding = head?.batch as BatchBinding | undefined;
  if (binding && (!standing || binding.id !== SYSTEM_BATCH.id || binding.tokenLimit !== SYSTEM_BATCH.tokenLimit
    || typeof binding.ledger !== 'string' || resolve(binding.ledger) !== binding.ledger)) fail('T09_JOURNAL_INVALID');
  if (standing) historicalPaths = { ...head.historicalPaths, ...historicalPaths };
  if (!historicalPaths || typeof historicalPaths !== 'object' || Array.isArray(historicalPaths)
    || Object.entries(historicalPaths).some(([from, to]) => typeof to !== 'string' || resolve(from) !== from || resolve(to) !== to)) fail('T09_BASELINE_INVALID');
  const relocated = (orig: string) => historicalPaths[orig] ?? orig;
  if (JSON.stringify(head?.limits) !== JSON.stringify(standing ? null : SYSTEM_REAL_LIMITS)
    || head?.historicalRequests !== 5 || !head?.historicalStopped || head?.kind !== 'authorization'
    || ![PREVIOUS_AUTHORIZATION, SYSTEM_REAL_AUTHORIZATION, SYSTEM_STANDING_AUTHORIZATION].includes(authorization)) fail('T09_JOURNAL_INVALID');
  const baseline = head.baseline;
  let baselineTokens = authorization === SYSTEM_REAL_AUTHORIZATION ? 3081 : 0, baselineRequests = baselineTokens ? 7 : 5;
  const verifyClaim = (prevPath: string, claimAuth?: string) => {
    const claim = JSON.parse(readFileSync(claimPath(prevPath, claimAuth), 'utf8'));
    if (claim.authorization !== authorization || canonical(relocated(claim.journal)) !== canonical(path)
      || JSON.stringify(claim.baseline) !== JSON.stringify(baseline)) fail('T09_AUTHORIZATION_ALREADY_CONSUMED');
  };
  if (standing) {
    if (!baseline || !validInt(baseline.tokens) || !validInt(baseline.requests) || typeof baseline.previousJournal !== 'string'
      || resolve(baseline.previousJournal) !== baseline.previousJournal || digest(relocated(baseline.previousJournal)) !== baseline.sha256) fail('T09_BASELINE_INVALID');
    const prev = readSystemJournal(relocated(baseline.previousJournal), ancestors, historicalPaths);
    if (!prev.stopped || prev.pending || prev.cumulativeTokens !== baseline.tokens || prev.cumulativeRequests !== baseline.requests) fail('T09_BASELINE_INVALID');
    baselineTokens = baseline.tokens; baselineRequests = baseline.requests;
    verifyClaim(relocated(baseline.previousJournal), authorization);
  } else if (baselineTokens) {
    if (!baseline || baseline.sha256 !== SYSTEM_PREVIOUS_SHA256 || baseline.requests !== 2 || baseline.tokens !== 3081
      || typeof baseline.previousJournal !== 'string' || resolve(baseline.previousJournal) !== baseline.previousJournal
      || digest(relocated(baseline.previousJournal)) !== SYSTEM_PREVIOUS_SHA256) fail('T09_BASELINE_INVALID');
    verifyClaim(relocated(baseline.previousJournal));
  } else if (baseline) fail('T09_JOURNAL_INVALID');

  let requests = 0, pending: RecordEntry | undefined, stopped = false;
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  const thresholds: Record<string, number> = { BATCH_50_REPORT: .5, BATCH_80_CONVERGE: .8, BATCH_100_STOP: 1 };
  for (const e of entries) {
    if (e.authorization !== authorization || !Number.isFinite(Date.parse(e.at))) fail('T09_JOURNAL_INVALID');
    if (e === entries[0]) continue;
    if (e.kind === 'stop') { stopped = true; continue; }
    if (e.kind === 'send') {
      if (stopped || pending || e.sequence !== requests + 1 || (++requests > SYSTEM_REAL_LIMITS.requests && !standing)
        || !validInt(e.inputUpperBound!) || !validInt(e.outputCeiling!) || !e.outputCeiling
        || (!standing && (e.outputCeiling > SYSTEM_REAL_LIMITS.output || baselineTokens + usage.inputTokens + usage.outputTokens + e.inputUpperBound! + e.outputCeiling! > SYSTEM_REAL_LIMITS.tokens)))
        fail('T09_JOURNAL_INVALID');
      pending = e;
    } else if (e.kind === 'receipt') {
      const u = e.usage;
      if (!pending || e.sequence !== pending.sequence || !u || ![u.inputTokens, u.outputTokens, u.cachedInputTokens].every(validInt) || u.cachedInputTokens > u.inputTokens) fail('T09_JOURNAL_INVALID');
      usage.inputTokens += u.inputTokens; usage.outputTokens += u.outputTokens; usage.cachedInputTokens += u.cachedInputTokens;
      pending = undefined;
    } else if (e.kind === 'checkpoint') {
      const threshold = thresholds[e.reason!];
      if (!binding || pending || !threshold || baselineTokens + usage.inputTokens + usage.outputTokens < SYSTEM_BATCH.tokenLimit * threshold) fail('T09_JOURNAL_INVALID');
    } else fail('T09_JOURNAL_INVALID');
  }
  const totalTokens = usage.inputTokens + usage.outputTokens, cumulativeTokens = baselineTokens + totalTokens;
  const reservedTokens = pending ? pending.inputUpperBound! + pending.outputCeiling! : 0;
  const batch = binding ? { ...binding, ledger: canonical(relocated(binding.ledger)), phase: phase(cumulativeTokens),
    reservedTokens, remainingTokens: Math.max(0, SYSTEM_BATCH.tokenLimit - cumulativeTokens - reservedTokens) } : undefined;
  return { entries, requests, pending, stopped, usage, batch, totalTokens, baselineTokens, cumulativeTokens,
    cumulativeRequests: baselineRequests + requests, historicalTokenUsage: 'unavailable; original stopped journal not reset' };
}

function writeBatchPointer(ledger: string, journal: string) {
  const next = `${ledger}.next`;
  syncWrite(next, { ...SYSTEM_BATCH, activeJournal: canonical(journal), sha256: digest(journal) }, 'wx');
  renameSync(next, ledger);
  const fd = openSync(dirname(ledger), 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function assertBatchOwner(ledger: string, journal: string, paths: Record<string, string> = {}) {
  const state = JSON.parse(readFileSync(ledger, 'utf8'));
  if (state.id !== SYSTEM_BATCH.id || state.tokenLimit !== SYSTEM_BATCH.tokenLimit || typeof state.activeJournal !== 'string' || resolve(state.activeJournal) !== state.activeJournal) fail('T09_BATCH_LEDGER_INVALID');
  const active = existsSync(state.activeJournal) ? state.activeJournal : paths[state.activeJournal] ?? state.activeJournal;
  if (!existsSync(active) || canonical(active) !== canonical(journal)) fail('T09_BATCH_FORK');
  if (state.sha256 !== digest(journal)) fail('T09_BATCH_JOURNAL_CHANGED');
}

function sceneLocked<T>(path: string, action: () => T): T {
  const s = readSystemJournal(path);
  if (s.entries[0].authorization !== SYSTEM_STANDING_AUTHORIZATION) return locked(path, action);
  if (!s.batch) fail('T09_BATCH_INITIALIZATION_REQUIRED');
  return locked(s.batch.ledger, () => {
    assertBatchOwner(s.batch!.ledger, path, (s.entries[0] as any).historicalPaths);
    return locked(path, () => {
      const before = digest(path);
      try { return action(); } finally { if (digest(path) !== before) writeBatchPointer(s.batch!.ledger, path); }
    });
  });
}

export function stopSystemSends(path: string, reason: string) {
  if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(reason)) fail('T09_STOP_REASON_INVALID');
  sceneLocked(path, () => { const s = readSystemJournal(path); if (!s.stopped) syncWrite(path, entry(s.entries[0].authorization, { kind: 'stop', reason }), 'a'); });
}

export function reserveSystemSend(path: string, inputUpperBound: number, outputCeiling: number) {
  return sceneLocked(path, () => {
    const s = readSystemJournal(path), auth = s.entries[0].authorization, standing = auth === SYSTEM_STANDING_AUTHORIZATION;
    if (!standing && auth !== SYSTEM_REAL_AUTHORIZATION) fail('T09_EXPLICIT_AUTHORIZATION_REQUIRED');
    if (s.stopped || s.pending) fail('T09_PROVIDER_DIAGNOSIS_REQUIRED');
    if (!standing && s.requests >= SYSTEM_REAL_LIMITS.requests) fail('T09_REQUEST_LIMIT');
    const limit = standing ? SYSTEM_BATCH.tokenLimit : SYSTEM_REAL_LIMITS.tokens;
    if (!validInt(inputUpperBound) || !validInt(outputCeiling) || !outputCeiling
      || (!standing && outputCeiling > SYSTEM_REAL_LIMITS.output) || s.cumulativeTokens + inputUpperBound + outputCeiling > limit) fail('T09_TOKEN_LIMIT');
    const send = entry(auth, { kind: 'send', sequence: s.requests + 1, inputUpperBound, outputCeiling });
    syncWrite(path, send, 'a');
    return send;
  });
}

export function receiveSystemUsage(path: string, sequence: number, usage: Usage) {
  return sceneLocked(path, () => {
    const s = readSystemJournal(path), pending = s.pending, auth = s.entries[0].authorization;
    if (!pending || pending.sequence !== sequence || s.stopped) fail('T09_RECEIPT_INVALID');
    if (![usage.inputTokens, usage.outputTokens, usage.cachedInputTokens].every(validInt) || usage.cachedInputTokens > usage.inputTokens) {
      syncWrite(path, entry(auth, { kind: 'stop', reason: 'USAGE_UNAVAILABLE' }), 'a');
      fail('T09_USAGE_UNAVAILABLE');
    }
    syncWrite(path, entry(auth, { kind: 'receipt', sequence, usage }), 'a');
    const total = s.cumulativeTokens + usage.inputTokens + usage.outputTokens;
    const limit = auth === SYSTEM_STANDING_AUTHORIZATION ? SYSTEM_BATCH.tokenLimit : SYSTEM_REAL_LIMITS.tokens;
    if (usage.inputTokens > pending.inputUpperBound! || usage.outputTokens > pending.outputCeiling! || total > limit) {
      syncWrite(path, entry(auth, { kind: 'stop', reason: 'USAGE_BOUND_EXCEEDED' }), 'a');
      fail('T09_USAGE_BOUND_EXCEEDED');
    }
    if (s.batch) {
      for (const [ratio, reason] of [[.5, 'BATCH_50_REPORT'], [.8, 'BATCH_80_CONVERGE'], [1, 'BATCH_100_STOP']] as const) {
        if (total >= SYSTEM_BATCH.tokenLimit * ratio && !s.entries.some(e => e.kind === 'checkpoint' && e.reason === reason))
          syncWrite(path, entry(auth, { kind: 'checkpoint', reason }), 'a');
      }
      if (total >= SYSTEM_BATCH.tokenLimit) syncWrite(path, entry(auth, { kind: 'stop', reason: 'BATCH_100_STOP' }), 'a');
    }
    return readSystemJournal(path);
  });
}
