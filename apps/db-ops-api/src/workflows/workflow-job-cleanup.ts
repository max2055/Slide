import { dbConnection } from '../db-connection.js';
import { platformLogs } from '../platform/structured-log-evidence-adapter.js';
import type { WorkflowState } from './worker-runtime.js';

export const TERMINAL_WORKFLOW_STATES = ['completed', 'cancelled', 'dead_letter'] as const;
export type TerminalWorkflowState = (typeof TERMINAL_WORKFLOW_STATES)[number];

const TERMINAL_STATE_SET = new Set<string>(TERMINAL_WORKFLOW_STATES);
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_WORKFLOW_JOB_RETENTION_DAYS = 30;
// Bound retention to 100 years, matching MAX_SESSION_RETENTION_DAYS and MySQL date arithmetic.
export const MAX_WORKFLOW_JOB_RETENTION_DAYS = 36_500;
export const DEFAULT_WORKFLOW_JOB_CLEANUP_BATCH_SIZE = 500;
export const MAX_WORKFLOW_JOB_CLEANUP_BATCH_SIZE = 5_000;
export const DEFAULT_WORKFLOW_JOB_CLEANUP_MAX_BATCHES = 20;
export const MAX_WORKFLOW_JOB_CLEANUP_MAX_BATCHES = 1_000;
export const DEFAULT_WORKFLOW_JOB_CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

export interface WorkflowJobRetentionConfig {
  retentionDays: number;
  deadLetterRetentionDays: number;
  purgeDeadLetter: boolean;
  batchSize: number;
  maxBatches: number;
}

export interface WorkflowJobCandidate {
  id: string;
  jobType: string;
  updatedAt: string;
}

export interface WorkflowJobCursor {
  updatedAt: string;
  id: string;
}

export interface WorkflowJobCleanupSummary {
  deleted: Record<TerminalWorkflowState, number>;
  retained: Record<TerminalWorkflowState, number>;
  totalDeleted: number;
  totalRetained: number;
  batchesExecuted: number;
  hasMore: boolean;
  cutoffs: {
    completed: string;
    cancelled: string;
    dead_letter: string | null;
  };
  durationMs: number;
}

export interface WorkflowJobRetentionStore {
  selectExpiredCandidates(
    state: TerminalWorkflowState,
    cutoff: Date,
    now: Date,
    limit: number,
    cursor?: WorkflowJobCursor,
  ): Promise<WorkflowJobCandidate[]>;
  findRetainedJobIds(candidates: readonly WorkflowJobCandidate[]): Promise<Set<string>>;
  deleteExpiredJobs(
    state: TerminalWorkflowState,
    ids: readonly string[],
    cutoff: Date,
    now: Date,
  ): Promise<number>;
}

// Use text-protocol query() so dynamic-arity IN (...) clauses never allocate or
// cache server-side prepared statements against MySQL's max_prepared_stmt_count.
interface SqlExecutor {
  query(sql: string, values?: string[]): Promise<[unknown, unknown?]>;
}

function assertPositiveIntRange(value: number, min: number, max: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${label} must be an integer between ${min} and ${max}`);
  }
}

function parseDecimalIntEnv(
  value: string | undefined,
  name: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (value === undefined || value === '') return defaultValue;
  if (!/^[0-9]+$/.test(value)) {
    throw new RangeError(`${name} must contain only decimal digits`);
  }
  const parsed = Number(value);
  assertPositiveIntRange(parsed, min, max, name);
  return parsed;
}

function parseBooleanEnv(value: string | undefined, name: string, defaultValue: boolean): boolean {
  if (value === undefined || value === '') return defaultValue;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new RangeError(`${name} must be 'true' or 'false'`);
}

export function assertWorkflowJobRetentionDays(
  value: number,
  label = 'Workflow job retention days',
): void {
  assertPositiveIntRange(value, 1, MAX_WORKFLOW_JOB_RETENTION_DAYS, label);
}

export function assertWorkflowJobRetentionConfig(config: WorkflowJobRetentionConfig): void {
  if (!config || typeof config !== 'object') {
    throw new TypeError('Workflow job retention config must be an object');
  }
  assertWorkflowJobRetentionDays(config.retentionDays, 'WORKFLOW_JOB_RETENTION_DAYS');
  assertWorkflowJobRetentionDays(
    config.deadLetterRetentionDays,
    'WORKFLOW_JOB_DEAD_LETTER_RETENTION_DAYS',
  );
  if (typeof config.purgeDeadLetter !== 'boolean') {
    throw new TypeError('WORKFLOW_JOB_CLEANUP_PURGE_DEAD_LETTER must be a boolean');
  }
  assertPositiveIntRange(
    config.batchSize,
    1,
    MAX_WORKFLOW_JOB_CLEANUP_BATCH_SIZE,
    'WORKFLOW_JOB_CLEANUP_BATCH_SIZE',
  );
  assertPositiveIntRange(
    config.maxBatches,
    1,
    MAX_WORKFLOW_JOB_CLEANUP_MAX_BATCHES,
    'WORKFLOW_JOB_CLEANUP_MAX_BATCHES',
  );
}

export function parseWorkflowJobRetentionConfig(
  env: NodeJS.ProcessEnv = process.env,
): WorkflowJobRetentionConfig {
  const retentionDays = parseDecimalIntEnv(
    env.WORKFLOW_JOB_RETENTION_DAYS,
    'WORKFLOW_JOB_RETENTION_DAYS',
    DEFAULT_WORKFLOW_JOB_RETENTION_DAYS,
    1,
    MAX_WORKFLOW_JOB_RETENTION_DAYS,
  );
  const deadLetterRetentionDays = parseDecimalIntEnv(
    env.WORKFLOW_JOB_DEAD_LETTER_RETENTION_DAYS,
    'WORKFLOW_JOB_DEAD_LETTER_RETENTION_DAYS',
    retentionDays,
    1,
    MAX_WORKFLOW_JOB_RETENTION_DAYS,
  );
  const purgeDeadLetter = parseBooleanEnv(
    env.WORKFLOW_JOB_CLEANUP_PURGE_DEAD_LETTER,
    'WORKFLOW_JOB_CLEANUP_PURGE_DEAD_LETTER',
    true,
  );
  const batchSize = parseDecimalIntEnv(
    env.WORKFLOW_JOB_CLEANUP_BATCH_SIZE,
    'WORKFLOW_JOB_CLEANUP_BATCH_SIZE',
    DEFAULT_WORKFLOW_JOB_CLEANUP_BATCH_SIZE,
    1,
    MAX_WORKFLOW_JOB_CLEANUP_BATCH_SIZE,
  );
  const maxBatches = parseDecimalIntEnv(
    env.WORKFLOW_JOB_CLEANUP_MAX_BATCHES,
    'WORKFLOW_JOB_CLEANUP_MAX_BATCHES',
    DEFAULT_WORKFLOW_JOB_CLEANUP_MAX_BATCHES,
    1,
    MAX_WORKFLOW_JOB_CLEANUP_MAX_BATCHES,
  );
  return { retentionDays, deadLetterRetentionDays, purgeDeadLetter, batchSize, maxBatches };
}

function assertValidDate(date: Date, label: string): number {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new RangeError(`${label} must be a valid Date`);
  }
  return date.getTime();
}

/**
 * Truncate down to whole UTC seconds so comparisons against MySQL DATETIME (0 fractional digits)
 * never delete a row slightly inside its retention window.
 */
export function computeRetentionCutoff(now: Date, retentionDays: number): Date {
  const nowMs = assertValidDate(now, 'now');
  assertWorkflowJobRetentionDays(retentionDays);
  const wholeSecondMs = Math.floor(nowMs / 1_000) * 1_000;
  return new Date(wholeSecondMs - retentionDays * DAY_MS);
}

export function toMysqlUtcDateTime(date: Date): string {
  assertValidDate(date, 'date');
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function assertTerminalState(state: WorkflowState | string): asserts state is TerminalWorkflowState {
  if (!TERMINAL_STATE_SET.has(state)) {
    throw new RangeError(`Refusing to prune non-terminal workflow job state: ${String(state)}`);
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

export class MysqlWorkflowJobRetentionStore implements WorkflowJobRetentionStore {
  constructor(
    private readonly poolProvider: () => SqlExecutor | null = () =>
      dbConnection.getPool() as SqlExecutor | null,
  ) {}

  private pool(): SqlExecutor {
    const pool = this.poolProvider();
    if (!pool) throw new Error('WORKFLOW_JOB_CLEANUP_STORE_UNAVAILABLE');
    return pool;
  }

  async selectExpiredCandidates(
    state: TerminalWorkflowState,
    cutoff: Date,
    now: Date,
    limit: number,
    cursor?: WorkflowJobCursor,
  ): Promise<WorkflowJobCandidate[]> {
    assertTerminalState(state);
    assertPositiveIntRange(limit, 1, MAX_WORKFLOW_JOB_CLEANUP_BATCH_SIZE, 'limit');
    const cutoffSql = toMysqlUtcDateTime(cutoff);
    const nowSql = toMysqlUtcDateTime(now);
    const sql = cursor
      ? `SELECT id, job_type AS jobType, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updatedAt
         FROM workflow_jobs
         WHERE state = ? AND updated_at < ?
           AND (updated_at, id) > (?, ?)
           AND (completed_at IS NULL OR completed_at < ?)
           AND (lease_expires_at IS NULL OR lease_expires_at < ?)
         ORDER BY updated_at ASC, id ASC
         LIMIT ${limit}`
      : `SELECT id, job_type AS jobType, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updatedAt
         FROM workflow_jobs
         WHERE state = ? AND updated_at < ?
           AND (completed_at IS NULL OR completed_at < ?)
           AND (lease_expires_at IS NULL OR lease_expires_at < ?)
         ORDER BY updated_at ASC, id ASC
         LIMIT ${limit}`;
    const values = cursor
      ? [state, cutoffSql, cursor.updatedAt, cursor.id, cutoffSql, nowSql]
      : [state, cutoffSql, cutoffSql, nowSql];
    const [rawRows] = await this.pool().query(sql, values);
    const rows = rawRows as Array<{ id: string; jobType: string; updatedAt: string }>;
    return rows.map((row) => ({
      id: String(row.id),
      jobType: String(row.jobType),
      updatedAt: String(row.updatedAt),
    }));
  }

  /**
   * Look up active/unreconciled references via bound-parameter IN (...) lists grouped by job_type.
   * Bound parameters keep indexed reads portable across tables with differing collations
   * (e.g. workflow_jobs vs investigation_requests utf8mb4_unicode_ci vs metric_collect_requests ascii_bin).
   */
  async findRetainedJobIds(candidates: readonly WorkflowJobCandidate[]): Promise<Set<string>> {
    const retained = new Set<string>();
    if (candidates.length === 0) return retained;

    const deliveryIds: string[] = [];
    const analysisIds: string[] = [];
    const cronIds: string[] = [];
    const reportOccurrenceIds: string[] = [];
    const investigationIds: string[] = [];
    const collectNowIds: string[] = [];

    for (const candidate of candidates) {
      if (candidate.jobType === 'notification.deliver' || candidate.jobType === 'report.notify') {
        deliveryIds.push(candidate.id);
      } else if (candidate.jobType === 'analysis.dispatch') {
        analysisIds.push(candidate.id);
      } else if (candidate.jobType === 'cron.execute') {
        cronIds.push(candidate.id);
      } else if (candidate.jobType === 'report.occurrence') {
        reportOccurrenceIds.push(candidate.id);
      } else if (candidate.jobType === 'investigation.execute') {
        investigationIds.push(candidate.id);
      } else if (candidate.jobType === 'metrics.collect_now') {
        collectNowIds.push(candidate.id);
      }
    }

    const collect = async (sql: string, ids: string[]) => {
      if (ids.length === 0) return;
      const [rawRows] = await this.pool().query(sql, ids);
      const rows = rawRows as Array<{ id: string }>;
      for (const row of rows) {
        retained.add(String(row.id).toLowerCase());
      }
    };

    // #1126 B3: preserve any job linked to an unreconciled sending/unknown delivery receipt
    // so POST /api/notification/jobs/:id/recover can still locate workflow_jobs.
    await collect(
      `SELECT workflow_job_id AS id FROM notification_delivery_states
       WHERE workflow_job_id IN (${placeholders(deliveryIds.length)})
         AND state IN ('sending', 'unknown')`,
      deliveryIds,
    );
    await collect(
      `SELECT d.job_id AS id FROM analysis_dispatches d
       JOIN ai_analysis a ON a.id = d.analysis_id
       WHERE d.job_id IN (${placeholders(analysisIds.length)})
         AND a.status IN ('pending', 'running')`,
      analysisIds,
    );
    await collect(
      `SELECT run_id AS id FROM cron_runs
       WHERE run_id IN (${placeholders(cronIds.length)})
         AND status IN ('queued', 'running')`,
      cronIds,
    );
    await collect(
      `SELECT workflow_job_id AS id FROM report_schedule_occurrences
       WHERE workflow_job_id IN (${placeholders(reportOccurrenceIds.length)})
         AND state IN ('queued', 'running')`,
      reportOccurrenceIds,
    );
    // Also preserve partial runs on closed/archived investigations: reopening one
    // requires continuation via assertKnownPartial, which reads workflow_jobs.
    await collect(
      `SELECT r.job_id AS id FROM investigation_requests r
       JOIN investigations i ON i.id = r.investigation_id
       LEFT JOIN agent_runs ar
         ON ar.actor_id = r.actor_id
         AND ar.session_id = i.session_id
         AND ar.idempotency_key = CONCAT('investigation:', r.id)
       WHERE r.job_id IN (${placeholders(investigationIds.length)})
         AND (i.active_request_id = r.id OR i.lifecycle IN ('open', 'waiting') OR ar.state = 'partial')`,
      investigationIds,
    );
    await collect(
      `SELECT job_id AS id FROM metric_collect_requests
       WHERE job_id IN (${placeholders(collectNowIds.length)})
         AND state IN ('accepted', 'running')`,
      collectNowIds,
    );

    return retained;
  }

  async deleteExpiredJobs(
    state: TerminalWorkflowState,
    ids: readonly string[],
    cutoff: Date,
    now: Date,
  ): Promise<number> {
    assertTerminalState(state);
    if (ids.length === 0) return 0;
    const sortedIds = [...new Set(ids)].sort();
    const cutoffSql = toMysqlUtcDateTime(cutoff);
    const nowSql = toMysqlUtcDateTime(now);
    // Re-fence state, timestamps, and lease expiry on the exact primary keys so a concurrent
    // replay/recover transitioning dead_letter -> queued cannot be deleted.
    const [rawResult] = await this.pool().query(
      `DELETE FROM workflow_jobs
       WHERE id IN (${placeholders(sortedIds.length)})
         AND state = ?
         AND updated_at < ?
         AND (completed_at IS NULL OR completed_at < ?)
         AND (lease_expires_at IS NULL OR lease_expires_at < ?)`,
      [...sortedIds, state, cutoffSql, cutoffSql, nowSql],
    );
    const result = rawResult as { affectedRows?: number } | undefined;
    return Math.max(0, Number(result?.affectedRows ?? 0));
  }
}

export interface RunWorkflowJobCleanupOptions {
  store?: WorkflowJobRetentionStore;
  now?: () => Date;
  signal?: AbortSignal;
  assertOwned?: () => Promise<void>;
}

const defaultStore = new MysqlWorkflowJobRetentionStore();

export async function runWorkflowJobCleanup(
  config: WorkflowJobRetentionConfig,
  options: RunWorkflowJobCleanupOptions = {},
): Promise<WorkflowJobCleanupSummary> {
  assertWorkflowJobRetentionConfig(config);
  const { store = defaultStore, now = () => new Date(), signal, assertOwned } = options;
  const startedAt = performance.now();
  const currentTime = now();
  const terminalCutoff = computeRetentionCutoff(currentTime, config.retentionDays);
  const deadLetterCutoff = config.purgeDeadLetter
    ? computeRetentionCutoff(currentTime, config.deadLetterRetentionDays)
    : null;

  signal?.throwIfAborted();
  await assertOwned?.();
  signal?.throwIfAborted();

  const deleted: Record<TerminalWorkflowState, number> = {
    completed: 0,
    cancelled: 0,
    dead_letter: 0,
  };
  const retained: Record<TerminalWorkflowState, number> = {
    completed: 0,
    cancelled: 0,
    dead_letter: 0,
  };

  const activeStates: Array<{ state: TerminalWorkflowState; cutoff: Date; cursor?: WorkflowJobCursor }> = [
    { state: 'completed', cutoff: terminalCutoff },
    { state: 'cancelled', cutoff: terminalCutoff },
  ];
  if (deadLetterCutoff) {
    activeStates.push({ state: 'dead_letter', cutoff: deadLetterCutoff });
  }

  let batchesExecuted = 0;
  let stateIndex = 0;

  while (activeStates.length > 0 && batchesExecuted < config.maxBatches) {
    signal?.throwIfAborted();
    const entry = activeStates[stateIndex % activeStates.length];
    const candidates = await store.selectExpiredCandidates(
      entry.state,
      entry.cutoff,
      currentTime,
      config.batchSize,
      entry.cursor,
    );
    signal?.throwIfAborted();

    if (candidates.length === 0) {
      activeStates.splice(stateIndex % activeStates.length, 1);
      if (activeStates.length > 0) stateIndex %= activeStates.length;
      continue;
    }

    batchesExecuted++;
    const retainedIds = await store.findRetainedJobIds(candidates);
    signal?.throwIfAborted();

    const normalizedRetained = new Set<string>();
    for (const id of retainedIds) normalizedRetained.add(String(id).toLowerCase());

    const eligibleIds: string[] = [];
    for (const candidate of candidates) {
      if (normalizedRetained.has(candidate.id.toLowerCase())) {
        retained[entry.state]++;
      } else {
        eligibleIds.push(candidate.id);
      }
    }

    if (eligibleIds.length > 0) {
      await assertOwned?.();
      signal?.throwIfAborted();
      deleted[entry.state] += await store.deleteExpiredJobs(
        entry.state,
        eligibleIds,
        entry.cutoff,
        currentTime,
      );
    }

    if (candidates.length < config.batchSize) {
      activeStates.splice(stateIndex % activeStates.length, 1);
      if (activeStates.length > 0) stateIndex %= activeStates.length;
    } else {
      const last = candidates[candidates.length - 1];
      entry.cursor = { updatedAt: last.updatedAt, id: last.id };
      stateIndex = (stateIndex + 1) % activeStates.length;
    }
  }

  return {
    deleted,
    retained,
    totalDeleted: deleted.completed + deleted.cancelled + deleted.dead_letter,
    totalRetained: retained.completed + retained.cancelled + retained.dead_letter,
    batchesExecuted,
    hasMore: activeStates.length > 0,
    cutoffs: {
      completed: terminalCutoff.toISOString(),
      cancelled: terminalCutoff.toISOString(),
      dead_letter: deadLetterCutoff ? deadLetterCutoff.toISOString() : null,
    },
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
  };
}

function sanitizeErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return code;
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(message)) return message;
  }
  return 'WORKFLOW_JOB_CLEANUP_FAILED';
}

export interface StartWorkflowJobCleanupOptions {
  intervalMs?: number;
  env?: NodeJS.ProcessEnv;
  store?: WorkflowJobRetentionStore;
  now?: () => Date;
  signal?: AbortSignal;
  assertOwned?: () => Promise<void>;
}

let cleanupTimer: ReturnType<typeof setInterval> | null = null;
let cleanupController: AbortController | null = null;
let externalAbortCleanup: (() => void) | null = null;
let activeRun: Promise<void> | null = null;

function clearScheduledTimer(): void {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
  externalAbortCleanup?.();
  externalAbortCleanup = null;
}

/**
 * Start leader-scoped periodic cleanup of expired terminal workflow_jobs rows.
 * Validates configuration synchronously before scheduling any timer or query.
 */
export function startWorkflowJobCleanup(options: StartWorkflowJobCleanupOptions = {}): void {
  if (cleanupTimer || cleanupController) {
    console.info('[WorkflowJobCleanup]', JSON.stringify({ event: 'already_running' }));
    return;
  }

  const intervalMs = options.intervalMs ?? DEFAULT_WORKFLOW_JOB_CLEANUP_INTERVAL_MS;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) {
    throw new RangeError('Workflow job cleanup intervalMs must be a positive safe integer');
  }
  const config = parseWorkflowJobRetentionConfig(options.env ?? process.env);

  if (options.signal?.aborted) {
    return;
  }

  const controller = new AbortController();
  cleanupController = controller;
  const combinedSignal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;

  if (options.signal) {
    const onExternalAbort = () => {
      if (cleanupController === controller) {
        clearScheduledTimer();
        cleanupController = null;
      }
    };
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
    externalAbortCleanup = () => options.signal?.removeEventListener('abort', onExternalAbort);
  }

  console.info(
    '[WorkflowJobCleanup]',
    JSON.stringify({
      event: 'started',
      retentionDays: config.retentionDays,
      deadLetterRetentionDays: config.deadLetterRetentionDays,
      purgeDeadLetter: config.purgeDeadLetter,
      batchSize: config.batchSize,
      maxBatches: config.maxBatches,
      intervalMs,
    }),
  );

  const tick = () => {
    if (activeRun || combinedSignal.aborted) return;
    const run = (async () => {
      try {
        const summary = await runWorkflowJobCleanup(config, {
          store: options.store,
          now: options.now,
          signal: combinedSignal,
          assertOwned: options.assertOwned,
        });
        console.info('[WorkflowJobCleanup]', JSON.stringify({ event: 'completed', ...summary }));
        platformLogs.record({
          component: 'queue',
          eventType: 'jobs.retention',
          status: 'ok',
          durationMs: summary.durationMs,
        });
      } catch (error) {
        if (combinedSignal.aborted) return;
        const errorCode = sanitizeErrorCode(error);
        console.error('[WorkflowJobCleanup]', JSON.stringify({ event: 'failed', errorCode }));
        platformLogs.record({
          component: 'queue',
          eventType: 'jobs.retention',
          status: 'failed',
          errorCode,
        });
      } finally {
        if (activeRun === run) activeRun = null;
      }
    })();
    activeRun = run;
  };

  tick();
  if (!combinedSignal.aborted && cleanupController === controller) {
    cleanupTimer = setInterval(tick, intervalMs);
    cleanupTimer.unref?.();
  }
}

/**
 * Stop periodic workflow_jobs cleanup, cancel further batches, and wait for any in-flight tick.
 */
export async function stopWorkflowJobCleanup(): Promise<void> {
  const wasActive = Boolean(cleanupTimer || cleanupController || activeRun);
  const controller = cleanupController;
  cleanupController = null;
  clearScheduledTimer();
  controller?.abort(new Error('WORKFLOW_JOB_CLEANUP_STOPPED'));
  const pending = activeRun;
  if (pending) {
    await pending;
  }
  if (wasActive) {
    console.info('[WorkflowJobCleanup]', JSON.stringify({ event: 'stopped' }));
  }
}
