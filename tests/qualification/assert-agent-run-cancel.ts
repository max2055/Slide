import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export interface CancelQualificationSocket {
  send(data: string): void;
  close(): void;
  on(event: 'open' | 'message' | 'error', listener: (payload?: unknown) => void): void;
}
export interface CancelQualificationWatch {
  connect: () => CancelQualificationSocket;
  findRunId: () => Promise<string | undefined>;
  messageId: string; idempotencyKey: string; timeoutMs?: number; maxPolls?: number; pollDelayMs?: number;
}

export const isDirectExecution = (argv1: string | undefined = process.argv[1], moduleUrl: string = import.meta.url): boolean =>
  Boolean(argv1) && resolve(argv1!) === fileURLToPath(moduleUrl);

const isStreamTerminalOutcome = (event: Record<string, unknown>, outcome: 'cancelled' | 'completed'): boolean => {
  if (event.type === 'stream.delta') {
    const ops = (event.projection as { operations?: Array<{ type?: string; outcome?: string }> } | undefined)?.operations;
    return Array.isArray(ops) && ops.some((o) => o.type === 'run.terminal' && o.outcome === outcome);
  }
  if (event.type === 'stream.snapshot') {
    const stream = event.stream as { runId?: string } | undefined;
    const snapshot = event.snapshot as { terminal?: string } | undefined;
    return stream?.runId !== 'cold' && snapshot?.terminal === outcome;
  }
  return false;
};

export function collectCancelEvents(options: CancelQualificationWatch): Promise<Array<Record<string, unknown>>> {
  const timeoutMs = options.timeoutMs ?? 10_000, maxPolls = options.maxPolls ?? 40, pollDelayMs = options.pollDelayMs ?? 25;
  return new Promise((resolve, reject) => {
    const received: Array<Record<string, unknown>> = [], ws = options.connect();
    let settled = false, stopPoll = false, pollStarted = false;
    let wakeSleep: (() => void) | undefined, pollPromise: Promise<void> = Promise.resolve();
    const timeout = setTimeout(() => finish(() => reject(new Error('agent cancellation qualification timed out'))), timeoutMs);

    const finish = (settle: () => void) => {
      if (settled) return;
      settled = stopPoll = true; clearTimeout(timeout); wakeSleep?.();
      try { ws.close(); } catch { /* socket already closed */ }
      void pollPromise.then(settle, settle);
    };
    const send = (payload: Record<string, unknown>) => {
      if (stopPoll) return;
      try { ws.send(JSON.stringify(payload)); } catch (error) { finish(() => reject(error)); }
    };
    const interruptibleDelay = (ms: number) => new Promise<void>((done) => {
      if (stopPoll) { done(); return; }
      const cancel = () => { clearTimeout(timer); if (wakeSleep === cancel) wakeSleep = undefined; done(); };
      const timer = setTimeout(() => { if (wakeSleep === cancel) wakeSleep = undefined; done(); }, ms);
      wakeSleep = cancel;
    });
    const startPoll = (sessionKey: string) => {
      if (pollStarted || settled) return;
      pollStarted = true;
      let resolvePoll = () => {};
      pollPromise = new Promise<void>((r) => { resolvePoll = r; });
      void (async () => {
        try {
          for (let attempt = 0; attempt < maxPolls; attempt += 1) {
            if (stopPoll) return;
            const runId = await options.findRunId();
            if (stopPoll) return;
            if (runId) { send({ type: 'chat.cancel', runId, sessionKey }); return; }
            await interruptibleDelay(pollDelayMs);
          }
          if (!stopPoll) finish(() => reject(new Error('cancelled run was never claimed')));
        } catch (error) { finish(() => reject(error)); } finally { resolvePoll(); }
      })();
    };

    ws.on('open', () => send({ type: 'auth', token: 'qualification-token' }));
    ws.on('message', (raw) => {
      if (settled) return;
      let event: Record<string, unknown>;
      try { event = JSON.parse(typeof raw === 'string' ? raw : (raw as { toString(): string }).toString()) as Record<string, unknown>; }
      catch (error) { finish(() => reject(error)); return; }
      received.push(event);
      if (event.type === 'auth_ok') send({ type: 'chat.send', message: 'wait for cancellation', messageId: options.messageId, idempotencyKey: options.idempotencyKey });
      if (event.type === 'session.created' && typeof event.sessionKey === 'string') startPoll(event.sessionKey);
      if (isStreamTerminalOutcome(event, 'cancelled')) finish(() => resolve(received));
    });
    ws.on('error', (error) => finish(() => reject(error)));
  });
}

async function main(): Promise<void> {
  const { randomBytes, randomUUID } = await import('node:crypto');
  const { ToolRegistry } = await import('../../packages/agent-core/src/index.js');
  const { default: WebSocket } = await import('../../apps/db-ops-api/node_modules/ws/index.js');
  const { DirectAdapter } = await import('../../apps/db-ops-api/src/adapter/direct-adapter.js');
  const { dbConnection } = await import('../../apps/db-ops-api/src/db-connection.js');

  class CancellableProvider {
    getDefaultModel(): string { return 'qualification-cancellable-provider'; }
    async chat(_messages: unknown, _tools: unknown, options?: { signal?: AbortSignal }): Promise<Record<string, unknown>> {
      return new Promise((res) => options?.signal?.addEventListener('abort', () => res({ content: null, finishReason: 'error', toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false, errorKind: 'provider_error' }), { once: true }));
    }
    async chatStream(_m: unknown, _t: unknown, _c: unknown, options?: { signal?: AbortSignal }) { return this.chat([], [], options); }
  }

  process.env.ENCRYPTION_KEY ??= randomBytes(32).toString('hex');
  process.env.JWT_SECRET_KEY ??= randomBytes(32).toString('hex');
  process.env.AGENT_WS_PORT = '28891';
  if (!await dbConnection.initialize()) throw new Error('qualification database connection failed');
  const pool = dbConnection.getPool();
  if (!pool) throw new Error('qualification database pool unavailable');
  const username = `qualification-cancel-${process.pid}-${Date.now()}`;
  const [user] = await pool.execute("INSERT INTO users (username, password_hash, status) VALUES (?, 'qualification-not-a-login', 'active')", [username]) as any;
  const actor = Object.freeze({ userId: Number(user.insertId), username, roles: Object.freeze(['viewer']), permissions: Object.freeze([]), sessionVersion: 1, instanceScopes: Object.freeze({}), requestId: 'qualification-agent-run-cancel' });
  const idempotencyKey = `qualification-cancel-${randomUUID()}`, messageId = `qualification-message-${randomUUID()}`;
  const adapter = new DirectAdapter({ tools: new ToolRegistry(), llmProvider: new CancellableProvider(), actorContextService: { authenticateAccessToken: async () => actor, revalidateActor: async () => actor } });
  try {
    await adapter.start();
    const events = await collectCancelEvents({
      connect: () => new WebSocket('ws://127.0.0.1:28891') as CancelQualificationSocket,
      findRunId: async () => (await pool.execute<Array<{ id: string }>>('SELECT id FROM agent_runs WHERE actor_id = ? AND idempotency_key = ?', [actor.userId, idempotencyKey]))[0][0]?.id,
      messageId, idempotencyKey,
    });
    if (!events.some((e) => isStreamTerminalOutcome(e, 'cancelled')) || events.some((e) => e.type === 'complete' || isStreamTerminalOutcome(e, 'completed'))) throw new Error('cancel produced an invalid event sequence');
    const [runs] = await pool.execute<Array<{ state: string; finished_at: Date | null }>>('SELECT state, finished_at FROM agent_runs WHERE actor_id = ? AND idempotency_key = ?', [actor.userId, idempotencyKey]);
    if (runs[0]?.state !== 'cancelled' || !runs[0]?.finished_at) throw new Error('cancelled Agent run was not durably persisted');
    console.log(`agent-run cancellation valid: actor=${actor.userId} state=${runs[0].state}`);
  } finally { await adapter.dispose(); await dbConnection.close(); }
}

if (isDirectExecution()) await main();
