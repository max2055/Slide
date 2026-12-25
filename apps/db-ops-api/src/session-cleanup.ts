import { ChatMaintenanceCapDeadlockError, ChatRetentionDeniedError, ChatSessionNotFoundError, chatDatabaseService } from './chat-database-service.js';
import { runtimeSettingsService } from './platform/runtime-settings-service.js';
import { assertSessionRetentionDays, parseSessionRetentionDays } from './session-retention.js';

const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000, DEFAULT_MAX_MESSAGES_PER_SESSION = 2000;
let cleanupTimer: ReturnType<typeof setInterval> | null = null;
let cleanupController: AbortController | null = null;

function parseBatchSize(value: string | undefined): number {
  if (value === undefined || value === '') return 1000;
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new TypeError('Maintenance batch size must be a positive integer');
  return Number(value);
}

export function startSessionCleanup(intervalMs = DEFAULT_INTERVAL_MS): void {
  if (cleanupTimer) { console.log('[SessionCleanup] Already running'); return; }
  const initialRetention = parseSessionRetentionDays(process.env.SESSION_RETENTION_DAYS);
  const initialMax = parseInt(process.env.SESSION_MAX_MESSAGES || String(DEFAULT_MAX_MESSAGES_PER_SESSION), 10);
  console.log(`[SessionCleanup] Starting (retention: ${initialRetention}d, maxMsgs: ${initialMax}, interval: ${intervalMs}ms)`);
  const batchSize = parseBatchSize(process.env.SESSION_CLEANUP_BATCH_SIZE);
  const controller = new AbortController();
  cleanupController = controller;
  let running = false;
  const cleanup = async () => {
    if (running || controller.signal.aborted) return;
    running = true;
    try {
      const s = await runtimeSettingsService.resolveSafe();
      if (controller.signal.aborted) return;
      const retentionDays = s.sources.sessionRetentionDays === 'db' ? s.effective.sessionRetentionDays : initialRetention;
      assertSessionRetentionDays(retentionDays);
      const maxMessages = s.sources.sessionMaxMessages === 'db' ? s.effective.sessionMaxMessages : initialMax;
      await runCleanup(retentionDays, maxMessages, { batchSize, signal: controller.signal });
    } catch (err) { if (!controller.signal.aborted) console.error('[SessionCleanup] Error during cleanup:', err); }
    finally { running = false; }
  };
  cleanup();
  cleanupTimer = setInterval(() => { cleanup(); }, intervalMs);
}

export function stopSessionCleanup(): void {
  cleanupController?.abort(); cleanupController = null;
  if (cleanupTimer) { clearInterval(cleanupTimer); cleanupTimer = null; console.log('[SessionCleanup] Stopped'); }
}

type MaintenanceStore = Pick<typeof chatDatabaseService, 'deleteOldSessionsForMaintenance' | 'getSessionsForMaintenance' | 'enforceMessageCapForMaintenance'>;

export async function runCleanup(retentionDays: number, maxMessages: number, options: { store?: MaintenanceStore; batchSize?: number; signal?: AbortSignal } = {}): Promise<{ processed: number; skipped: number; failed: number; deletedMessages: number }> {
  const { store = chatDatabaseService, batchSize = 1000, signal } = options;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new TypeError('Maintenance batch size must be a positive integer');
  signal?.throwIfAborted();
  const deleted = await store.deleteOldSessionsForMaintenance(retentionDays);
  if (deleted > 0) console.log(`[SessionCleanup] Deleted ${deleted} expired sessions`);

  const result = { processed: 0, skipped: 0, failed: 0, deletedMessages: 0 };
  let beforeId: number | undefined;
  while (true) {
    signal?.throwIfAborted();
    const sessions = await store.getSessionsForMaintenance(batchSize, beforeId);
    for (const session of sessions) {
      signal?.throwIfAborted();
      try { result.deletedMessages += await store.enforceMessageCapForMaintenance(session.session_id, maxMessages); result.processed++; }
      catch (err) {
        signal?.throwIfAborted();
        if (err instanceof ChatRetentionDeniedError || err instanceof ChatSessionNotFoundError) result.skipped++;
        else if (err instanceof ChatMaintenanceCapDeadlockError) { result.failed++; console.warn('[SessionCleanup] Message cap failed for session', { sessionId: session.session_id, code: err.code }); }
        else throw err;
      }
    }
    if (sessions.length < batchSize) break;
    beforeId = sessions[sessions.length - 1].id;
  }
  signal?.throwIfAborted();
  console.log(`[SessionCleanup] Message cap complete: processed=${result.processed}, skipped=${result.skipped}, failed=${result.failed}, deletedMessages=${result.deletedMessages}`);
  return result;
}
