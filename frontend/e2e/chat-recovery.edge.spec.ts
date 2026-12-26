import { expect, test, type Page, type WebSocket as PlaywrightWebSocket } from '@playwright/test';

type Frame = Record<string, unknown>;

function parseFrame(payload: string | Buffer): Frame | null {
  try {
    const value = JSON.parse(payload.toString());
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

async function waitFor(readFrames: () => Frame[], predicate: (frame: Frame) => boolean, message: string, timeoutMs = 120_000): Promise<Frame> {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    const found = readFrames().find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(message);
}

async function login(page: Page): Promise<void> {
  const { SLIDE_EDGE_USERNAME: username, SLIDE_EDGE_PASSWORD: password } = process.env;
  if (!username || !password) throw new Error('SLIDE_EDGE_USERNAME and SLIDE_EDGE_PASSWORD are required');
  await page.goto('/?tab=chat');
  expect(page.url()).toMatch(/^https:\/\//);
  const gate = page.locator('.login-gate');
  if (await gate.isVisible().catch(() => false)) {
    await gate.locator('input[autocomplete="username"]').fill(username);
    await gate.locator('input[autocomplete="current-password"]').fill(password);
    await gate.locator('button.login-gate__connect').click();
  }
  await expect(page.locator('chat-compose-area textarea')).toBeEnabled({ timeout: 30_000 });
}

function observeAgentSocket(page: Page, sent: Frame[], received: Frame[], urls: string[]): void {
  page.on('websocket', (socket: PlaywrightWebSocket) => {
    if (!socket.url().endsWith('/agent-ws')) return;
    urls.push(socket.url());
    socket.on('framesent', (e) => { const f = parseFrame(e.payload); if (f) sent.push(f); });
    socket.on('framereceived', (e) => { const f = parseFrame(e.payload); if (f) received.push(f); });
  });
}

const isTerminalFrame = (f: Frame): boolean => {
  if (f.type === 'run.snapshot') return (f.run as { state?: string } | undefined)?.state === 'completed';
  if (f.type === 'stream.delta') {
    const ops = (f.projection as { operations?: Array<{ type?: string }> } | undefined)?.operations;
    return Array.isArray(ops) && ops.some((op) => op.type === 'run.terminal');
  }
  if (f.type === 'stream.snapshot') {
    const stream = f.stream as { runId?: string } | undefined;
    const snap = f.snapshot as { terminal?: string } | undefined;
    return stream?.runId !== 'cold' && Boolean(snap?.terminal);
  }
  return false;
};

async function sendAndAwaitCompletion(page: Page, sent: Frame[], received: Frame[], text: string): Promise<Frame> {
  const sentStart = sent.length, receivedStart = received.length, composer = page.locator('chat-compose-area');
  await composer.locator('textarea').fill(text);
  await composer.locator('button[aria-label="Send message"]').click();
  const request = await waitFor(() => sent.slice(sentStart), (f) => f.type === 'chat.send' && f.message === text, `chat.send was not observed for ${text}`);
  await waitFor(() => received.slice(receivedStart), (f) => f.type === 'run.started' && f.messageId === request.messageId, `run.started was not observed for ${String(request.messageId)}`);
  await waitFor(() => received.slice(receivedStart), isTerminalFrame, `completion was not observed for ${String(request.messageId)}`);
  return request;
}

test('trusted same-origin WSS survives session churn and an interrupted durable send', async ({ page, context }) => {
  const sent: Frame[] = [], received: Frame[] = [], socketUrls: string[] = [];
  observeAgentSocket(page, sent, received, socketUrls);
  await login(page);
  const origin = new URL(page.url()).origin;
  await expect.poll(() => socketUrls.length).toBeGreaterThan(0);
  expect(socketUrls.every((url) => url === `${origin.replace(/^https:/, 'wss:')}/agent-ws`)).toBe(true);

  const rounds = Number(process.env.SLIDE_EDGE_ROUNDS ?? '30');
  expect(Number.isSafeInteger(rounds) && rounds >= 30).toBe(true);
  for (let round = 0; round < rounds; round += 1) {
    const sessionSelect = page.locator('[data-chat-session-select]');
    if (round % 3 === 0) await page.locator('chat-compose-area button[aria-label="New session"]').click();
    else if (await sessionSelect.isEnabled().catch(() => false)) {
      const values = await sessionSelect.locator('option').evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value));
      if (values.length) await sessionSelect.selectOption(values[round % values.length]);
    }
    await sendAndAwaitCompletion(page, sent, received, `edge-reliability-${Date.now()}-${round}`);
    await expect(page.getByText('网络连接中断', { exact: false })).toHaveCount(0);
  }

  const recoveryText = `edge-recovery-${Date.now()}`, sentStart = sent.length, receivedStart = received.length;
  await page.locator('chat-compose-area textarea').fill(recoveryText);
  await page.locator('chat-compose-area button[aria-label="Send message"]').click();
  const original = await waitFor(() => sent.slice(sentStart), (f) => f.type === 'chat.send' && f.message === recoveryText, 'durable chat.send was not observed');
  await context.setOffline(true); await page.waitForTimeout(5_000); await context.setOffline(false);

  await expect(page.locator('chat-compose-area textarea')).toBeEnabled({ timeout: 120_000 });
  await waitFor(() => sent.slice(sentStart + 1), (f) => f.type === 'chat.send' && f.messageId === original.messageId && f.idempotencyKey === original.idempotencyKey, 'reconnect did not replay the original durable identity');
  await waitFor(() => received.slice(receivedStart), (f) => isTerminalFrame(f) || f.type === 'run.snapshot', 'recovered run did not reach a durable state');
  expect(new Set(received.slice(receivedStart).filter((f) => f.type === 'run.started' && f.messageId === original.messageId).map((f) => String(f.runId))).size).toBeLessThanOrEqual(1);
  await expect(page.getByText('网络连接中断', { exact: false })).toHaveCount(0);
});
