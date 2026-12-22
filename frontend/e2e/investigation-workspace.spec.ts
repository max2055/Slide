import { test, expect, type Page } from '@playwright/test';
import { startInvestigationServer } from './fixtures/investigation-server.ts';
import type { InvestigationAcceptance } from '../../apps/db-ops-api/src/investigations/store.js';

test.describe.configure({ mode: 'default' });
let env: Awaited<ReturnType<typeof startInvestigationServer>>;
let investigationId = '';
test.beforeAll(async () => {
  // The controlled provider reports a fixed 20-token prompt for every request.
  // Match its counter so pagination exercises completed Runs, not context exhaustion.
  env = await startInvestigationServer({ syntheticPromptTokens: 20 });
  const created = await env.bridge.create(env.owner, { title: '共享浏览器场景', goal: '再次读取合成指标', profileId: 'ops', profileVersion: 1,
    resources: [{ type: 'instance', id: 101, role: 'primary' }], context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } }, idempotencyKey: crypto.randomUUID() },
    { message: '再次读取合成指标', idempotencyKey: crypto.randomUUID() });
  investigationId = created.investigation.id;
  await expect.poll(async () => { const [rows] = await env.pool.query('SELECT COUNT(*) AS n FROM investigation_results WHERE investigation_id=?', [investigationId]); return Number(rows[0].n); }).toBe(1);
});
test.afterAll(async () => { if (env) { try { expect(env.workerErrors).toEqual([]);  } finally { await env.close(); } } });
test.setTimeout(60_000);
let observationStart = 0;
test.beforeEach(() => { observationStart = env.observationErrors.length; });
test.afterEach(() => { env.hold(false); env.holdChat(false); env.exhaustProviderSteps(false); expect(env.observationErrors.slice(observationStart), 'Authorized observation must not fail storage/revoke the owner').toEqual([]); });

async function login(page: Page, viewer = false, cachePermissions = true) {
  const actor = viewer ? env.viewer : env.owner;
  await page.addInitScript(({ token, actor, cachePermissions }) => {
    localStorage.setItem('token', token);
    localStorage.setItem('user', JSON.stringify({ id: actor.userId, username: actor.username }));
    if (cachePermissions) localStorage.setItem('permissions', JSON.stringify(actor.permissions));
    localStorage.setItem('slide.control.settings.v1:default', JSON.stringify({ locale: 'zh-CN', navCollapsed: true }));
  }, { token: env.token(actor), actor, cachePermissions });
}
async function observed(page: Page) {
  // HTTP history can render before WS authentication/watch establishment.
  await expect.poll(() => page.evaluate(() => {
    const c = (document.querySelector('investigations-page') as any)?.controller;
    return c?.online === true && c.refreshing === undefined;
  })).toBe(true);
}
async function openProcess(page: Page) {
  await page.getByRole('tab', { name: /^执行过程/ }).click();
}
async function attachJobState(accepted: InvestigationAcceptance) {
  const [rows] = await env.pool.query(`SELECT w.state AS job_state, w.attempts,
      ar.state AS run_state, JSON_UNQUOTE(JSON_EXTRACT(ar.result_json, '$.resolution.reasonCode')) AS run_reason,
      r.cancel_requested_at IS NOT NULL AS cancellation_requested
    FROM investigation_requests r JOIN workflow_jobs w ON w.id=r.job_id
    LEFT JOIN agent_runs ar ON ar.idempotency_key=CONCAT('investigation:', r.id) AND ar.session_id=?
    WHERE r.id=?`, [accepted.sessionId, accepted.requestId]);
  await test.info().attach('pagination-job-state', {
    contentType: 'application/json',
    body: JSON.stringify({ jobId: accepted.jobId, requestId: accepted.requestId, state: rows[0] }),
  });
}
async function create(page: Page, title: string) {
  await page.getByRole('button', { name: '+ 新建调查' }).click();
  await page.getByText('自定义标题（选填）', { exact: true }).click();
  await page.getByRole('textbox', { name: '调查标题', exact: true }).fill(title);
  await page.getByLabel('常见场景', { exact: true }).selectOption('custom');
  await page.getByRole('textbox', { name: '调查目标', exact: true }).fill('读取合成只读指标，根因待验证');
  if (!await page.getByRole('textbox', { name: '资源标识', exact: true }).isVisible()) {
      await page.getByText('高级：按资源标识补充', { exact: true }).click();
    }
    await page.getByRole('textbox', { name: '资源标识', exact: true }).fill('instance:101');
  await page.getByRole('button', { name: '提交调查', exact: true }).click();
  await expect(page.locator('.investigation-detail-title')).toHaveText(title);
  return new URL(page.url()).searchParams.get('investigation')!;
}

test('in-flight tool cancellation leaves an unknown receipt and blocks a new Run', async ({ page }) => {
  await login(page); await page.goto(`${env.url}/investigations`);
  await expect(page.getByText('共享浏览器场景', { exact: false })).toBeVisible();
  const previousToolCalls = env.counts().toolCalls;
  env.hold(true); const manualId = await create(page, '手动只读调查');
  await expect.poll(() => env.counts().toolCalls).toBeGreaterThan(previousToolCalls);
  await openProcess(page);
  await expect(page.locator('investigations-page .investigation-messages')).toContainText('get_instance_summary');
  const [runs] = await env.pool.query('SELECT id FROM agent_runs WHERE session_id=(SELECT session_id FROM investigations WHERE id=?)', [manualId]);
  expect(runs).toHaveLength(1);
  const [requests] = await env.pool.query('SELECT id FROM investigation_requests WHERE investigation_id=?', [manualId]);
  expect(requests).toHaveLength(1);
  const runId = runs[0].id;
  const requestId = requests[0].id;
  // MAX-404 / CI43251717607: cancellation may finish before the next browser
  // poll. Hold real tool settlement to assert pending UI, then release it.
  const cancellation = env.delayToolCancellation();
  try {
    const [accepted] = await Promise.all([
      page.waitForResponse(response => response.request().method() === 'POST'
        && new URL(response.url()).pathname === `/api/investigations/${manualId}/requests/${requestId}/cancel`),
      page.getByRole('button', { name: '取消分析', exact: true }).click(),
    ]);
    expect(accepted.status()).toBe(202);
    await expect.poll(cancellation.observed).toBe(true);
    await expect(page.getByRole('button', { name: '取消中…', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '取消中…', exact: true })).toBeDisabled();
    const [pending] = await env.pool.query(`SELECT r.cancel_requested_at, run.state FROM investigation_requests r
      JOIN agent_runs run ON run.message_id=r.message_id WHERE run.id=?`, [runId]);
    expect(pending[0].cancel_requested_at).not.toBeNull();
    expect(pending[0].state).toBe('running');
  } finally { cancellation.release(); env.hold(false); }
  await expect(page.locator('.inv-title-row')).toContainText('已取消');
  await expect(page.locator('.inv-title-row')).toContainText('未确认');
  await expect(page.getByRole('button', { name: '取消中…', exact: true })).toHaveCount(0);
  await expect.poll(async () => {
    const [ledger] = await env.pool.query('SELECT state FROM investigation_budget_ledger WHERE request_id=?', [requestId]);
    return ledger[0]?.state;
  }).toBe('unknown');
  const [terminal] = await env.pool.query('SELECT state, result_json FROM agent_runs WHERE id=?', [runId]);
  expect(terminal[0].state).toBe('cancelled');
  const result = typeof terminal[0].result_json === 'string' ? JSON.parse(terminal[0].result_json) : terminal[0].result_json;
  expect(Object.values(result.investigationExecution.tools)).toEqual([
    expect.objectContaining({ name: 'get_instance_summary', status: 'running' }),
  ]);
  const [investigations] = await env.pool.query('SELECT version, active_request_id FROM investigations WHERE id=?', [manualId]);
  expect(investigations[0].active_request_id).toBeNull();
  const counts = env.counts();
  // PR #1112: verify admission still refuses an unresolved tool receipt after the Run is cancelled.
  const denied = await page.request.post(`${env.url}/api/investigations/${manualId}/runs`, {
    headers: { Authorization: `Bearer ${env.token()}`, 'Idempotency-Key': crypto.randomUUID() },
    data: { message: '再次读取合成指标', expectedVersion: Number(investigations[0].version) },
  });
  expect(denied.status()).toBe(409);
  expect(await denied.json()).toMatchObject({ error: 'INVESTIGATION_PROVIDER_UNKNOWN' });
  const [afterRequests] = await env.pool.query('SELECT id FROM investigation_requests WHERE investigation_id=?', [manualId]);
  const [afterRuns] = await env.pool.query('SELECT id FROM agent_runs WHERE session_id=(SELECT session_id FROM investigations WHERE id=?)', [manualId]);
  const [afterResults] = await env.pool.query('SELECT id FROM investigation_results WHERE investigation_id=?', [manualId]);
  expect(afterRequests).toEqual(requests);
  expect(afterRuns).toEqual(runs);
  expect(afterResults).toEqual([]);
  expect(env.counts()).toEqual(counts);
});

test('queued cancellation permits a new Run and keeps result versions separate after refresh', async ({ page }) => {
  await login(page); await page.goto(`${env.url}/investigations`);
  const resumeWorker = await env.pauseWorker();
  let id: string, cancelledRequestId: string;
  try {
    const counts = env.counts();
    id = await create(page, '排队取消后重新分析');
    await observed(page);
    const [requests] = await env.pool.query('SELECT id, job_id FROM investigation_requests WHERE investigation_id=?', [id]);
    expect(requests).toHaveLength(1);
    const request = requests[0];
    cancelledRequestId = request.id;
    const [queued] = await env.pool.query('SELECT state, attempts FROM workflow_jobs WHERE id=?', [request.job_id]);
    expect(queued).toEqual([{ state: 'queued', attempts: 0 }]);
    const [accepted] = await Promise.all([
      page.waitForResponse(response => response.request().method() === 'POST'
        && new URL(response.url()).pathname === `/api/investigations/${id}/requests/${cancelledRequestId}/cancel`),
      page.getByRole('button', { name: '取消分析', exact: true }).click(),
    ]);
    expect(accepted.status()).toBe(202);
    const [cancelled] = await env.pool.query('SELECT state, attempts FROM workflow_jobs WHERE id=?', [request.job_id]);
    expect(cancelled).toEqual([{ state: 'cancelled', attempts: 0 }]);
    const [intent] = await env.pool.query('SELECT cancel_requested_at FROM investigation_requests WHERE id=?', [cancelledRequestId]);
    expect(intent[0].cancel_requested_at).not.toBeNull();
    const [runs] = await env.pool.query('SELECT id FROM agent_runs WHERE session_id=(SELECT session_id FROM investigations WHERE id=?)', [id]);
    expect(runs).toHaveLength(0);
    const [ledger] = await env.pool.query('SELECT state, sent_at FROM investigation_budget_ledger WHERE request_id=?', [cancelledRequestId]);
    expect(ledger).toEqual([]);
    expect(env.counts()).toEqual(counts);
  } finally { resumeWorker(); }
  // A queued cancellation never creates a Run or result. Read the new detail version before admitting again.
  await page.reload();
  await observed(page);
  await page.getByRole('tab', { name: /^补充与协作/ }).click();
  const firstPrompt = '再次读取合成指标';
  const secondPrompt = '补充调查以保留第二版结果';
  const draft = page.getByRole('textbox', { name: '继续调查', exact: true });
  const submit = page.getByRole('button', { name: '提交新一轮分析', exact: true });
  await draft.fill(firstPrompt);
  const [admitted] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === `/api/investigations/${id}/runs`),
    submit.click(),
  ]);
  expect(admitted.status()).toBe(202);
  const firstRequestId = (await admitted.json()).requestId;
  expect(firstRequestId).toBeTruthy();
  expect(firstRequestId).not.toBe(cancelledRequestId);
  await expect(page.locator('.inv-title-row')).toContainText('已完成');
  const [firstRun] = await env.pool.query('SELECT state FROM agent_runs WHERE idempotency_key=?', [`investigation:${firstRequestId}`]);
  expect(firstRun).toEqual([{ state: 'completed' }]);
  await page.getByRole('tab', { name: /^补充与协作/ }).click();
  await draft.fill(secondPrompt);
  await submit.click();
  await expect.poll(async () => {
    const [rows] = await env.pool.query('SELECT COUNT(*) AS n FROM investigation_results WHERE investigation_id=?', [id]);
    return Number(rows[0].n);
  }).toBe(2);
  const [versions] = await env.pool.query('SELECT version, request_id, run_id FROM investigation_results WHERE investigation_id=? ORDER BY version', [id]);
  expect(versions.map((v: any) => v.version)).toEqual([1, 2]);
  expect(versions[0].request_id).toBe(firstRequestId);
  expect(versions[1].run_id).not.toBe(versions[0].run_id);
  await page.reload();
  await expect(page.locator('.inv-title-row')).toContainText('已完成');
  const version = page.getByRole('combobox', { name: '结果版本' });
  await expect(version).toHaveValue('2');
  await openProcess(page);
  const process = page.locator('.investigation-messages');
  await expect(process).toContainText(secondPrompt);
  await expect(process).not.toContainText(firstPrompt);
  await version.selectOption('1');
  await expect(version).toHaveValue('1');
  await openProcess(page);
  await expect(process).toContainText(firstPrompt);
  await expect(process).not.toContainText(secondPrompt);
  await page.getByRole('tab', { name: /^补充与协作/ }).click();
  await expect(submit).toBeDisabled();
  await expect(page.locator('.inv-conclusion')).toContainText('根因待验证');
});

test('desktop layout and evidence tab keyboard access', async ({ page }) => {
  await login(page);
  await page.goto(`${env.url}/investigations?investigation=${investigationId}`);
  for (const width of [1440, 1366, 1920]) {
    await page.setViewportSize({ width, height: 950 });
    await page.getByRole('tab', { name: /^补充与协作/ }).click();
    await expect(page.getByRole('textbox', { name: '继续调查', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.evaluate(() => { const rect = document.querySelector('investigations-page')!.getBoundingClientRect(); const nav = document.querySelector('.shell-nav')!.getBoundingClientRect(); return rect.left >= nav.right && rect.right <= innerWidth; })).toBe(true);
    const evidenceTab = page.getByRole('tab', { name: /^结论与证据/ });
    await evidenceTab.focus();
    await page.keyboard.press('Enter');
    await expect(evidenceTab).toBeFocused();
    await expect(evidenceTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('investigation-context')).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(`workspace-${width}.png`), fullPage: true });
  }
});

test('ordinary Chat sends directly; conversion preserves Session and message IDs', async ({ page }) => {
  const chatPrompt = '不填调查表，直接提问';
  const chatReply = '普通对话合成回答';
  const investigationPrompt = '关联原消息，再读取指标';
  await login(page);
  const session = await (await import('../../apps/db-ops-api/src/chat-database-service.js')).chatDatabaseService.createSession(env.owner, { title: '普通对话' });
  await page.goto(`${env.url}/chat?session=${session.session_id}`);
  await expect(page.locator('.agent-chat__input textarea')).toBeEnabled();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.locator('.agent-chat__input textarea').fill(chatPrompt);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByRole('log')).toContainText(chatPrompt);
  await expect(page.getByRole('log')).toContainText(chatReply);
  await expect(page.getByRole('button', { name: '转为调查', exact: true })).toBeEnabled();
  const [messages] = await env.pool.query('SELECT message_id FROM chat_messages WHERE session_id=? ORDER BY id', [session.session_id]);
  expect(messages.length).toBeGreaterThan(1);
  await page.getByRole('button', { name: '转为调查', exact: true }).click();
  await page.getByText('自定义标题（选填）', { exact: true }).click();
  await page.getByRole('textbox', { name: '调查标题', exact: true }).fill('对话关联调查');
  await page.getByLabel('常见场景', { exact: true }).selectOption('custom');
  await page.getByRole('textbox', { name: '调查目标', exact: true }).fill(investigationPrompt);
  if (!await page.getByRole('textbox', { name: '资源标识', exact: true }).isVisible()) {
      await page.getByText('高级：按资源标识补充', { exact: true }).click();
    }
    await page.getByRole('textbox', { name: '资源标识', exact: true }).fill('instance:101');
  await page.getByRole('button', { name: '提交调查', exact: true }).click();
  await openProcess(page);
  await expect(page.locator('.inv-title-row')).toContainText('已完成');
  const id = new URL(page.url()).searchParams.get('investigation');
  const [record] = await env.pool.query('SELECT session_id FROM investigations WHERE id=?', [id]);
  expect(record[0].session_id).toBe(session.session_id);
  const [after] = await env.pool.query('SELECT message_id FROM chat_messages WHERE session_id=? ORDER BY id', [session.session_id]);
  for (const row of messages) expect(after.filter((m: any) => m.message_id === row.message_id)).toHaveLength(1);
  const verifyScopedProcess = async () => {
    const process = page.locator('.investigation-messages');
    await expect(process).toContainText(investigationPrompt);
    await expect(process).not.toContainText(chatPrompt);
    await expect(process).not.toContainText(chatReply);
    const response = await page.request.get(`${env.url}/api/investigations/${id}/facts`, {
      headers: { Authorization: `Bearer ${env.token()}` },
    });
    expect(response.status()).toBe(200);
    const facts = (await response.json()).documents as Array<{ id: string; legacy: { content: string } }>;
    const originalFacts = facts.filter(fact => messages.some((row: any) => row.message_id === fact.id));
    expect(originalFacts.map(fact => fact.id)).toEqual(messages.map((row: any) => row.message_id));
    expect(originalFacts.map(fact => fact.legacy.content)).toEqual(expect.arrayContaining([chatPrompt, chatReply]));
  };
  await page.reload(); await openProcess(page);
  await verifyScopedProcess();
  await observed(page);
  const counts = env.counts();
  env.disconnectObservers(); await expect(page.locator('.workspace-error[role=alert]')).toContainText('连接中断');
  await openProcess(page);
  await verifyScopedProcess();
  const [refreshed] = await env.pool.query('SELECT message_id FROM chat_messages WHERE session_id=? ORDER BY id', [session.session_id]);
  expect(refreshed).toEqual(after); expect(env.counts()).toEqual(counts);
  for (const row of messages) {
    const [bindings] = await env.pool.query('SELECT session_id FROM chat_messages WHERE message_id=?', [row.message_id]);
    expect(bindings).toEqual([{ session_id: session.session_id }]);
  }
});

test('real WS disconnect hides content, snapshot restores without creating a Run', async ({ page }) => {
  await login(page); await page.goto(`${env.url}/investigations?investigation=${investigationId}`);
  await openProcess(page);
  await expect(page.locator('.investigation-messages')).toContainText('再次读取合成指标');
  await observed(page);
  const counts = env.counts();
  env.disconnectObservers();
  await expect(page.locator('.workspace-error[role=alert]')).toContainText('连接中断');
  await expect(page.locator('.investigation-messages')).toHaveCount(0);
  await openProcess(page);
  await expect(page.locator('.investigation-messages')).toContainText('再次读取合成指标', { timeout: 15000 });
  const ids = await page.evaluate(() => { const c = (document.querySelector('investigations-page') as any).controller; return c.snapshot.documents.map((d: any) => d.id); });
  expect(new Set(ids).size).toBe(ids.length); expect(env.counts()).toEqual(counts);
});

test('unknown is partial/outcome_unknown; no automatic rerun or recovery claim', async ({ page }) => {
  const id = await env.unknown(), before = env.counts();
  await login(page); await page.goto(`${env.url}/investigations?investigation=${id}`);
  const stateBadge = page.locator('.inv-title-row app-badge').first();
  await expect(stateBadge).toHaveText('未知', { useInnerText: true });
  await expect(page.locator('.inv-title-row')).toContainText('未确认');
  await page.reload(); await expect(stateBadge).toHaveText('未知', { useInnerText: true });
  await page.getByRole('tab', { name: /^补充与协作/ }).click();
  await page.getByRole('textbox', { name: '继续调查', exact: true }).fill('未知结果不能继续');
  await expect(page.getByRole('button', { name: '提交新一轮分析', exact: true })).toBeDisabled();
  expect(env.counts()).toEqual(before);
});

test('known partial continues through the product HTTP path without changing its predecessor', async ({ page }) => {
  env.exhaustProviderSteps(true);
  let id: string, requestId: string;
  try {
    const created = await env.bridge.create(env.owner, { title: '显式接续部分结果', goal: '保留旧结果继续调查', profileId: 'ops', profileVersion: 1,
      resources: [{ type: 'instance', id: 101, role: 'primary' }], context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } },
      idempotencyKey: crypto.randomUUID() }, { message: '合成模型耗尽本次执行步数，保留已知部分结果', idempotencyKey: crypto.randomUUID() });
    id = created.investigation.id; requestId = created.acceptance!.requestId;
    await expect.poll(async () => {
      const [jobs] = await env.pool.query('SELECT state,lease_owner,lease_expires_at FROM workflow_jobs WHERE id=?', [created.acceptance!.jobId]);
      return jobs[0]?.state === 'completed' && jobs[0].lease_owner === null && jobs[0].lease_expires_at === null;
    }).toBe(true);
  } finally { env.exhaustProviderSteps(false); }
  const oldFacts = async () => {
    const [requests] = await env.pool.query('SELECT * FROM investigation_requests WHERE id=?', [requestId]);
    const [runs] = await env.pool.query('SELECT * FROM agent_runs WHERE idempotency_key=?', [`investigation:${requestId}`]);
    const [results] = await env.pool.query('SELECT * FROM investigation_results WHERE request_id=?', [requestId]);
    const [evidence] = await env.pool.query('SELECT * FROM investigation_evidence WHERE request_id=? ORDER BY id', [requestId]);
    const [ledger] = await env.pool.query('SELECT * FROM investigation_budget_ledger WHERE request_id=?', [requestId]);
    return { requests, runs, results, evidence, ledger };
  };
  const before = await oldFacts();
  expect(before.runs[0].state).toBe('partial'); expect(before.ledger[0].state).toBe('settled');
  await login(page); await page.goto(`${env.url}/investigations?investigation=${id}`);
  await observed(page);
  await page.getByRole('tab', { name: /^补充与协作/ }).click();
  await page.getByRole('textbox', { name: '继续调查', exact: true }).fill('显式继续读取合成指标');
  const button = page.getByRole('button', { name: '从部分结果继续', exact: true });
  await expect(button).toBeEnabled();
  const accepted = page.waitForResponse(r => r.url() === `${env.url}/api/investigations/${id}/runs` && r.request().method() === 'POST');
  await button.focus(); await expect(button).toBeFocused();
  await page.keyboard.press('Enter'); const response = await accepted;
  expect(response.status()).toBe(202);
  expect(response.request().postDataJSON().continuationOf).toEqual({ requestId, runId: before.runs[0].id, resultVersion: Number(before.results[0].version) });
  const successor = await response.json();
  await expect.poll(async () => {
    const [runs] = await env.pool.query('SELECT state FROM agent_runs WHERE idempotency_key=?', [`investigation:${successor.requestId}`]);
    return runs[0]?.state;
  }).toBe('completed');
  expect(await oldFacts()).toEqual(before);
  const [current] = await env.pool.query('SELECT version FROM investigations WHERE id=?', [id]);
  const reused = await page.request.post(`${env.url}/api/investigations/${id}/runs`, {
    headers: { Authorization: `Bearer ${env.token()}`, 'Idempotency-Key': crypto.randomUUID() },
    data: { message: '不得重用旧部分结果', expectedVersion: Number(current[0].version),
      continuationOf: response.request().postDataJSON().continuationOf },
  });
  expect(reused.status()).toBe(409);
  expect(await oldFacts()).toEqual(before);
  const [requests] = await env.pool.query('SELECT COUNT(*) AS n FROM investigation_requests WHERE investigation_id=?', [id]);
  expect(Number(requests[0].n)).toBe(2);
});

test('viewer cannot append; same-JWT live resource revocation hides content and caches', async ({ page }) => {
  await env.pool.query("INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,102,'viewer',101)", [investigationId]);
  await login(page, true); await page.goto(`${env.url}/investigations?investigation=${investigationId}`);
  await openProcess(page);
  await expect(page.locator('.investigation-messages')).toContainText('再次读取合成指标');
  const [before] = await env.pool.query('SELECT COUNT(*) AS n FROM investigation_requests WHERE investigation_id=?', [investigationId]);
  await page.getByRole('tab', { name: /^补充与协作/ }).click();
  await page.getByRole('textbox', { name: '继续调查', exact: true }).fill('viewer 请求');
  await expect(page.getByRole('button', { name: '提交新一轮分析' })).toBeDisabled();
  const denied = await page.request.post(`${env.url}/api/investigations/${investigationId}/runs`, {
    headers: { Authorization: `Bearer ${env.token(env.viewer)}`, 'Idempotency-Key': crypto.randomUUID() },
    data: { message: 'viewer 请求', expectedVersion: 2 },
  });
  expect(denied.status()).toBe(403);
  const [after] = await env.pool.query('SELECT COUNT(*) AS n FROM investigation_requests WHERE investigation_id=?', [investigationId]);
  expect(after[0].n).toBe(before[0].n);
  await page.reload(); await openProcess(page);
  await expect(page.locator('.investigation-messages')).toContainText('再次读取合成指标');
  await env.pool.query('DELETE FROM instance_permissions WHERE user_id=102 AND instance_id=101');
  await expect(page.locator('.investigation-messages')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => {
    const c = (document.querySelector('investigations-page') as any)?.controller;
    const view = document.querySelector('investigations-page') as any;
    return { history: c?.history.length ?? 0, results: c?.results.items.length ?? 0, evidence: c?.evidence.length ?? 0, draft: view?.draft ?? '', evidenceOpen: view?.evidenceOpen ?? false };
  })).toEqual({ history: 0, results: 0, evidence: 0, draft: '', evidenceOpen: false });
  await page.reload(); await expect(page.getByText('调查不存在或已无访问权限。', { exact: false })).toBeVisible();
});

test('list loading, read error, search empty and inaccessible deep link are explicit', async ({ page }) => {
  await login(page);
  await page.route('**/api/investigations?*', async route => { await new Promise(r => setTimeout(r, 500)); await route.continue(); });
  await page.goto(`${env.url}/investigations`);
  await expect(page.getByText('正在加载调查…', { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: '搜索调查', exact: true }).fill('不存在的合成目标');
  await page.getByRole('button', { name: '筛选', exact: true }).click();
  await expect(page.getByText('暂无匹配调查', { exact: true })).toBeVisible();
  await page.unroute('**/api/investigations?*');
  await page.route('**/api/investigations?*', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'INVESTIGATION_QUEUE_UNAVAILABLE' }) }));
  await page.getByRole('button', { name: '筛选', exact: true }).click(); await expect(page.locator('.workspace-error[role=alert]')).toContainText('暂不可用');
  await page.unroute('**/api/investigations?*');
  await page.goto(`${env.url}/investigations?investigation=00000000-0000-0000-0000-000000000000`);
  await expect(page.getByRole('alert')).toContainText('不存在或已无访问权限');
});

test('ordinary Chat cancel works for bare and agent-prefixed Session routes', async ({ page }) => {
  await login(page);
  const service = (await import('../../apps/db-ops-api/src/chat-database-service.js')).chatDatabaseService;
  try {
    for (const prefix of ['', 'agent:main:']) {
      const session = await service.createSession(env.owner, { title: '取消浏览器验证' });
      env.holdChat(true);
      await page.goto(`${env.url}/chat?session=${encodeURIComponent(prefix + session.session_id)}`);
      await expect(page.locator('.agent-chat__input textarea')).toBeEnabled();
      await page.locator('.agent-chat__input textarea').fill('取消受控等待');
      await page.getByRole('button', { name: '发送消息', exact: true }).click();
      await expect.poll(async () => { const [rows] = await env.pool.query('SELECT state FROM agent_runs WHERE session_id=?', [session.session_id]); return rows[0]?.state; }).toBe('running');
      await page.getByRole('button', { name: '停止生成', exact: true }).click();
      await expect.poll(async () => { const [rows] = await env.pool.query('SELECT state FROM agent_runs WHERE session_id=?', [session.session_id]); return rows[0]?.state; }).toBe('cancelled');
    }
  } finally { env.holdChat(false); }
});

test('ordinary authorized observation has no idempotency storage errors', async () => {
  expect(env.observationErrors).toEqual([]);
});

for (const entry of ['creation', 'conversion'] as const) {
  test(`HTTP-only resource revocation clears ${entry} drafts without a watch`, async ({ page }) => {
    await login(page);
    const service = (await import('../../apps/db-ops-api/src/chat-database-service.js')).chatDatabaseService;
    const session = entry === 'conversion' ? await service.createSession(env.owner, { title: 'HTTP撤权转换' }) : undefined;
    const messageId = crypto.randomUUID();
    if (session) await service.addMessage(env.owner, session.session_id, { messageId, role: 'user', content: '撤权前的原消息' });
    await page.goto(`${env.url}/${session ? `chat?session=${session.session_id}` : 'investigations'}`);
    await page.getByRole('button', { name: session ? '转为调查' : '+ 新建调查', exact: true }).click();
    await page.getByText('自定义标题（选填）', { exact: true }).click();
    await page.getByLabel('常见场景', { exact: true }).selectOption('custom');
    if (!await page.getByRole('textbox', { name: '资源标识', exact: true }).isVisible()) {
      await page.getByText('高级：按资源标识补充', { exact: true }).click();
    }
    for (const [name, value] of [['调查标题', 'HTTP sensitive title'], ['调查目标', 'HTTP sensitive goal'], ['资源标识', 'instance:101']]) {
      await page.getByRole('textbox', { name, exact: true }).fill(value);
    }
    await page.getByText('指定绝对窗口（可选）', { exact: true }).click();
    await page.getByLabel('观察开始时间', { exact: true }).fill('2026-10-12T00:00');
    await page.getByLabel('观察结束时间', { exact: true }).fill('2026-10-12T00:10');
    await page.evaluate(() => (window as any).httpForm = document.querySelector('investigation-create'));
    try {
      const [before] = await env.pool.query('SELECT COUNT(*) n FROM investigations');
      await env.pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=101');
      const rejected = page.waitForResponse(r => r.url().endsWith('/api/investigations') && r.request().method() === 'POST');
      await page.getByRole('button', { name: '提交调查', exact: true }).click();
      const response = await rejected; expect(response.status()).toBe(404);
      expect((await response.json()).error).toBe('INVESTIGATION_NOT_FOUND');
      await expect.poll(() => page.evaluate(() => (window as any).httpForm.controller.busy)).toBe(false);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      expect(await page.evaluate(() => {
        const f = (window as any).httpForm;
        return [f.open, f.investigationTitle, f.goal, f.advancedRefs, f.from, f.to, f.validation, f.controller.acceptanceUnknown];
      })).toEqual([false, '', '', '', '', '', '', false]);
      const [after] = await env.pool.query('SELECT COUNT(*) n FROM investigations'); expect(after).toEqual(before);
      if (session) {
        await expect(page).toHaveURL(new RegExp(`session=${session.session_id}`));
        const [messages] = await env.pool.query('SELECT message_id,content FROM chat_messages WHERE session_id=?', [session.session_id]);
        expect(messages).toEqual([{ message_id: messageId, content: '撤权前的原消息' }]);
      } else await expect(page).toHaveURL(`${env.url}/workbench?workspaceTab=investigations`);
    } finally { await env.pool.query("INSERT IGNORE INTO instance_permissions (user_id,instance_id,access_level) VALUES (101,101,'read-only')"); }
  });
}

test('Profiles settings consumes readonly facts, responds to live SQL rejection and fits all widths', async ({ page }) => {
  await env.pool.query("INSERT IGNORE INTO role_permissions (role_id,permission_id) SELECT 101,id FROM permissions WHERE code='ai:view'");
  const actor = await env.contexts.loadActiveActor(101);
  await login(page);
  await page.addInitScript(permissions => localStorage.setItem('permissions', JSON.stringify(permissions)), actor.permissions);
  try {
    await page.goto(`${env.url}/settings/ai/profiles`);
    const profiles = page.locator('investigation-profiles-page');
    await expect(profiles.getByRole('heading', { name: '调查 Profiles', exact: true })).toBeVisible();
    const response = await page.request.get(`${env.url}/api/investigation-profiles`, { headers: { Authorization: `Bearer ${env.token(actor)}` } });
    expect(response.status()).toBe(200); expect(response.headers()['cache-control']).toContain('no-store');
    const facts = await response.json();
    expect(facts.items.map((item: any) => `${item.profile.id}:${item.profile.version}`).sort()).toEqual(['ops:1', 'ops:2', 'ops:3', 'ops:4', 'ops:5', 'ops:6', 'system:1']);
    for (const item of facts.items) {
      const row = profiles.getByRole('row').filter({ has: page.locator(`[data-profile="${item.profile.id}"][data-profile-version="${item.profile.version}"]`) });
      await expect(row).toContainText(item.profile.responsibility);
      const details = row.getByRole('button');
      await expect(details).toHaveAccessibleName(`查看${item.profile.id === 'ops' ? '资源调查' : '平台调查'} V${item.profile.version} 预置详情 →`);
      await details.click();
      const dialog = profiles.locator('app-dialog').filter({ has: page.locator('dialog[open]') });
      await dialog.getByText('版本与技术标识', { exact: true }).click();
      await expect(dialog).toContainText(item.profileHash);
      await expect(dialog).toContainText(item.profile.prompt.hash);
      for (const identifier of await dialog.getByText('原始标识', { exact: true }).all()) await identifier.click();
      for (const tool of item.profile.toolAllowlist) await expect(dialog.getByText(tool, { exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(details).toBeFocused();
    }
    await expect(profiles).toContainText('尚未评估'); await expect(profiles).toContainText('执行上限不代表剩余额度');
    for (const width of [1440, 1366, 1920]) {
      await page.setViewportSize({ width, height: 950 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const output = process.env.QUALIFICATION_BROWSER_OUTPUT_DIR ?? 'test-results';
      await page.screenshot({ path: `${output}/t06-profiles-${width}.png`, fullPage: true });
    }
    await env.pool.query("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=101 AND p.code='ai:view'");
    const denied = page.waitForResponse(r => r.url().endsWith('/api/investigation-profiles'));
    await profiles.getByRole('button', { name: '刷新 Profiles', exact: true }).click();
    expect((await denied).status()).toBe(403);
    await expect(profiles).toContainText('无权访问');
    await expect(profiles.locator('[data-profile]')).toHaveCount(0);
    expect(await profiles.evaluate((element: any) => element.facts)).toBeNull();
    await page.reload(); await expect(page.locator('[data-profile]')).toHaveCount(0);
  } finally { await env.pool.query("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=101 AND p.code='ai:view'"); }
});

test('a late authorized Profiles HTTP response cannot restore facts after live SQL denial', async ({ page }) => {
  await env.pool.query("INSERT IGNORE INTO role_permissions (role_id,permission_id) SELECT 101,id FROM permissions WHERE code='ai:view'");
  const actor = await env.contexts.loadActiveActor(101);
  await login(page);
  await page.addInitScript(permissions => localStorage.setItem('permissions', JSON.stringify(permissions)), actor.permissions);
  let release!: () => void, arrived!: () => void, delivered!: () => void;
  const held = new Promise<void>(resolve => release = resolve), fetched = new Promise<void>(resolve => arrived = resolve), settled = new Promise<void>(resolve => delivered = resolve);
  let first = true;
  await page.goto(`${env.url}/settings/ai/profiles`);
  const profiles = page.locator('investigation-profiles-page');
  await expect(profiles.locator('[data-profile]')).toHaveCount(7);
  await page.route('**/api/investigation-profiles', async route => {
    if (!first) { await route.continue(); return; }
    first = false;
    const response = await route.fetch(); expect(response.status()).toBe(200); arrived(); await held;
    try { await route.fulfill({ response }); } finally { delivered(); }
  });
  try {
    await profiles.evaluate((element: any) => { (window as any).pendingProfileRead = element.load(); }); await fetched;
    await expect(profiles.getByRole('status')).toContainText('正在加载');
    await env.pool.query("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=101 AND p.code='ai:view'");
    const rejected = page.waitForResponse(r => r.url().endsWith('/api/investigation-profiles') && r.status() === 403);
    await profiles.evaluate((element: any) => { void element.load(); }); await rejected;
    await expect(profiles).toContainText('无权访问');
    release(); await settled;
    await page.evaluate(() => (window as any).pendingProfileRead);
    expect(await profiles.evaluate((element: any) => element.facts)).toBeNull();
    await expect(profiles.locator('[data-profile]')).toHaveCount(0);
  } finally {
    release();
    await env.pool.query("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=101 AND p.code='ai:view'");
  }
});

test('Profiles deep link without ai:view sends no fact reads', async ({ page }) => {
  await login(page); const reads: string[] = [];
  page.on('request', r => { if (r.url().endsWith('/api/investigation-profiles')) reads.push(r.url()); });
  await page.goto(`${env.url}/settings/ai/profiles`);
  await expect(page.getByText('当前账号无权访问此设置页面。', { exact: true })).toBeVisible();
  await expect(page.locator('investigation-profiles-page')).toHaveCount(0); expect(reads).toEqual([]);
});

test('Profiles loading, unavailable and unconfigured states do not retain facts', async ({ page }) => {
  await env.pool.query("INSERT IGNORE INTO role_permissions (role_id,permission_id) SELECT 101,id FROM permissions WHERE code='ai:view'");
  const actor = await env.contexts.loadActiveActor(101);
  await login(page); await page.addInitScript(permissions => localStorage.setItem('permissions', JSON.stringify(permissions)), actor.permissions);
  try {
    await page.route('**/api/investigation-profiles', r => r.fulfill({ status: 503, contentType: 'application/json', body: '{}' }));
    await page.goto(`${env.url}/settings/ai/profiles`);
    const profiles = page.locator('investigation-profiles-page');
    await expect(profiles).toContainText('加载失败'); await expect(profiles.locator('[data-profile]')).toHaveCount(0);
    await page.unroute('**/api/investigation-profiles');
    await page.route('**/api/investigation-profiles', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ schemaVersion: 1, source: 'repository', allowlistSemantics: 'authority_ceiling', items: [] }) }));
    await profiles.getByRole('button', { name: '刷新 Profiles', exact: true }).click();
    await expect(profiles).toContainText('尚未配置 Profiles');
    expect(await profiles.evaluate((element: any) => element.facts.items)).toEqual([]);
  } finally { await env.pool.query("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=101 AND p.code='ai:view'"); }
});

test('no chat:view deep link performs no investigation reads', async ({ page }) => {
  await login(page, false, false);
  await page.route('**/api/auth/permissions', route => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  const reads: string[] = [];
  page.on('request', request => { if (request.url().includes('/api/investigations')) reads.push(request.url()); });
  const permissions = page.waitForResponse(r => r.url().endsWith('/api/auth/permissions'));
  await page.goto(`${env.url}/investigations?investigation=${investigationId}`);
  expect(await (await permissions).json()).toEqual([]);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('permissions'))).toBe('[]');
  await expect(page.locator('.shell-nav')).toBeVisible();
  await expect(page.locator('investigations-page')).toHaveCount(0);
  await expect(page.locator('.shell-nav a[href="/workbench"]')).toHaveCount(0);
  expect(reads).toEqual([]);
});

test('canonical recapture A → B → A remains idempotent (backend blocker probe)', async () => {
  const { captureCanonicalDocument } = await import('../../apps/db-ops-api/src/investigations/stream.js');
  const snapshot = await env.stream.snapshot(env.owner, investigationId);
  const [request] = await env.pool.query('SELECT id FROM investigation_requests WHERE investigation_id=?', [investigationId]);
  const doc = structuredClone(snapshot.documents.find(d => d.role === 'assistant')!); doc.id = crypto.randomUUID();
  await env.stream.transaction(env.owner, investigationId, async c => {
    await captureCanonicalDocument(c, investigationId, request[0].id, doc, '2026-10-13T00:00:00.000Z');
    await captureCanonicalDocument(c, investigationId, request[0].id, doc, '2026-10-13T00:00:01.000Z');
    await captureCanonicalDocument(c, investigationId, request[0].id, doc, '2026-10-13T00:00:00.000Z');
  });
});

test('history over 200 canonical facts loads older pages and survives reload', async ({ page }) => {
  const service = (await import('../../apps/db-ops-api/src/chat-database-service.js')).chatDatabaseService;
  const session = await service.createSession(env.owner, { title: '分页历史' });
  for (let i = 0; i < 205; i++) await service.addMessage(env.owner, session.session_id, { messageId: crypto.randomUUID(), role: 'user', content: `分页事实 ${String(i).padStart(3, '0')}` });
  const created = await env.bridge.create(env.owner, { title: '分页关联调查', goal: '只读分页验证', sessionId: session.session_id, profileId: 'ops', profileVersion: 1,
    resources: [{ type: 'instance', id: 101, role: 'primary' }], context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } }, idempotencyKey: crypto.randomUUID() });
  const id = created.investigation.id;
  await login(page); await page.goto(`${env.url}/investigations?investigation=${id}`);
  await openProcess(page);
  const timeline = page.locator('.investigation-messages');
  const olderMessages = page.getByRole('button', { name: '加载更早消息', exact: true });
  const expectedFacts = Array.from({ length: 205 }, (_, i) => `分页事实 ${String(i).padStart(3, '0')}`);
  const loadAll = async () => {
    for (let i = 0; i < 8; i++) {
      const before = await page.evaluate(() => (document.querySelector('investigations-page') as any).controller.historyBefore);
      if (!before) break;
      await olderMessages.click();
      await expect.poll(() => page.evaluate(() => (document.querySelector('investigations-page') as any).controller.historyBefore)).not.toBe(before);
    }
    await expect(olderMessages).toHaveCount(0);
  };
  const verifyHistory = async () => {
    await expect(timeline).toContainText('分页事实 204', { timeout: 15000 });
    await expect(timeline).not.toContainText('分页事实 000');
    await expect(olderMessages).toBeVisible();
    await loadAll();
    expect((await timeline.innerText()).match(/分页事实 \d{3}/g)).toEqual(expectedFacts);
  };
  await verifyHistory();
  await observed(page);
  env.disconnectObservers();
  await expect(page.locator('.workspace-error[role=alert]')).toContainText('连接中断');
  await openProcess(page);
  await verifyHistory();
  await page.reload(); await openProcess(page);
  await verifyHistory();
  if (process.env.SLIDE_CI_FIXTURE_FAST === '1') await observed(page);

  // A result scopes the same retained history to its Run after pagination.
  // The fixture's 50 ms replay locks the same Session as the executor.
  // All live history checks above have finished before arranging the result.
  await env.runFixtureJob(() => env.bridge.admit(env.owner, { investigationId: id, expectedVersion: created.investigation.version,
    message: '读取合成指标', idempotencyKey: crypto.randomUUID() }), {
    quietWatch: true,
    observe: async accepted => {
      try {
        // Wait for the real worker to persist the Run before reading the result-scoped history.
        await expect.poll(async () => {
          const [rows] = await env.pool.query('SELECT COUNT(*) AS n FROM investigation_results WHERE investigation_id=?', [id]);
          return Number(rows[0].n);
        }, { timeout: 15_000 }).toBe(1);
      } catch (error) {
        await attachJobState(accepted).catch(attachmentError => console.error('Unable to capture pagination job state', attachmentError));
        throw error;
      }
    },
  });
  await page.reload(); await openProcess(page);
  await expect(timeline).toContainText('读取合成指标');
  await expect(olderMessages).toBeVisible();
  await loadAll();
  await expect(timeline).toContainText('读取合成指标');
  await expect(timeline).not.toContainText('分页事实');
  const [rows] = await env.pool.query('SELECT COUNT(*) AS n,COUNT(DISTINCT message_id) AS distinct_n FROM chat_messages WHERE session_id=?', [session.session_id]);
  expect(Number(rows[0].n)).toBe(Number(rows[0].distinct_n));
});

async function pagedInvestigation() {
  const service = (await import('../../apps/db-ops-api/src/chat-database-service.js')).chatDatabaseService;
  const session = await service.createSession(env.owner, { title: '确定性分页' });
  for (let i = 0; i < 205; i++) await service.addMessage(env.owner, session.session_id, {
    messageId: crypto.randomUUID(), role: 'user', content: `延迟分页 ${String(i).padStart(3, '0')}` });
  const created = await env.bridge.create(env.owner, { title: '确定性分页调查', goal: '验证快照分页', sessionId: session.session_id,
    profileId: 'ops', profileVersion: 1, resources: [{ type: 'instance', id: 101, role: 'primary' }],
    context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } }, idempotencyKey: crypto.randomUUID() });
  return created.investigation.id;
}

for (const phase of ['initial', 'reconnect'] as const) {
  test(`${phase} snapshot between old-page HTTP read and delivery keeps canonical history`, async ({ page }) => {
    const id = await pagedInvestigation(); await login(page);
    const initial = phase === 'initial' ? env.delaySnapshot(id) : undefined;
    let releasePage!: () => void;
    let pageRead!: () => void;
    const fetched = new Promise<void>(resolve => pageRead = resolve);
    const deliver = new Promise<void>(resolve => releasePage = resolve);
    let snapshotCount = 0;
    page.on('websocket', socket => socket.on('framereceived', frame => {
      const value = JSON.parse(String(frame.payload));
      if (value.type === 'investigation.snapshot' && value.investigationId === id) snapshotCount++;
    }));
    await page.route(`**/api/investigations/${id}/facts?before=*`, async route => {
      const response = await route.fetch(); expect(response.status()).toBe(200);
      expect((await response.json()).documents.length).toBeGreaterThan(0);
      pageRead(); await deliver; await route.fulfill({ response });
    });
    try {
      await page.goto(`${env.url}/investigations?investigation=${id}`);
      await openProcess(page);
      await expect(page.locator('.investigation-messages')).toContainText('延迟分页 204');
      if (phase === 'reconnect') {
        await observed(page);
        env.disconnectObservers(); await expect(page.locator('.workspace-error[role=alert]')).toContainText('连接中断');
        await openProcess(page);
        await expect(page.locator('.investigation-messages')).toContainText('延迟分页 204', { timeout: 15000 });
      } else await initial!.started;
      await page.getByRole('button', { name: '加载更早消息', exact: true }).click(); await fetched;
      const beforeSnapshot = snapshotCount;
      if (initial) initial.release();
      else await page.evaluate(id => (document.querySelector('investigations-page') as any).client.refreshInvestigation(id), id);
      await expect.poll(() => snapshotCount).toBeGreaterThan(beforeSnapshot);
      await expect.poll(() => page.evaluate(() => (document.querySelector('investigations-page') as any)?.controller?.online)).toBe(true);
      releasePage();
      await expect(page.locator('.investigation-messages')).toContainText('延迟分页 000');
      await expect(page.getByRole('button', { name: '加载更早消息', exact: true })).toHaveCount(0);
      const text = await page.locator('.investigation-messages').innerText();
      expect(text.indexOf('延迟分页 000')).toBeLessThan(text.indexOf('延迟分页 204'));
      await page.reload(); await openProcess(page);
      await expect(page.locator('.investigation-messages')).toContainText('延迟分页 204');
      await page.getByRole('button', { name: '加载更早消息', exact: true }).click();
      await expect(page.locator('.investigation-messages')).toContainText('延迟分页 000');
    } finally { initial?.release(); releasePage(); }
  });
}

test('expired evidence retains tombstone/hash, raw HTTP 410 and unverified result', async ({ page }) => {
  const [rows] = await env.pool.query('SELECT id,content_hash FROM investigation_evidence WHERE investigation_id=?', [investigationId]);
  expect(rows.length).toBeGreaterThan(0);
  const evidence = rows[0];
  await env.pool.query('UPDATE investigation_evidence SET expires_at=DATE_SUB(NOW(3), INTERVAL 1 SECOND) WHERE id=?', [evidence.id]);
  await login(page); await page.goto(`${env.url}/investigations?investigation=${investigationId}`);
  await page.setViewportSize({ width: 1600, height: 950 });
  const context = page.locator('.inv-evidence-col investigation-context');
  await expect(context.locator(`[data-evidence="${evidence.id}"]`)).toContainText('原文已过期');
  const entry = context.locator(`[data-evidence="${evidence.id}"]`);
  const disclosure = entry.getByRole('button', { expanded: false });
  if (await disclosure.isVisible()) await disclosure.click();
  await entry.getByText('技术标识与哈希', { exact: true }).click();
  await expect(context.getByText(evidence.content_hash, { exact: true })).toBeVisible();
  await expect(page.locator('.inv-conclusion')).toContainText('根因待验证');
  const response = await page.request.get(`${env.url}/api/investigations/${investigationId}/evidence/${evidence.id}?raw=true`, {
    headers: { Authorization: `Bearer ${env.token()}` },
  });
  expect(response.status()).toBe(410);
  const tombstone = await response.json();
  expect(tombstone.error).toBe('EVIDENCE_EXPIRED'); expect(tombstone.evidence.contentHash).toBe(evidence.content_hash);
  expect(tombstone.evidence.raw).toBeUndefined(); expect(tombstone.evidence.status).toBe('expired');
  const [stored] = await env.pool.query('SELECT raw_json,expired_at,content_hash FROM investigation_evidence WHERE id=?', [evidence.id]);
  expect(stored[0].raw_json).toBeNull(); expect(stored[0].expired_at).not.toBeNull(); expect(stored[0].content_hash).toBe(evidence.content_hash);
  await page.reload(); await expect(context).toContainText('原文已过期'); await expect(page.locator('.inv-conclusion')).toContainText('根因待验证');
});

test('more than 20 durable result versions page, remain after snapshot, and reconnect', async ({ page }) => {
  test.setTimeout(120_000);
  const first = await env.runFixtureJob(async () => {
    const created = await env.bridge.create(env.owner, { title: '成果版本分页', goal: '只读多版本', profileId: 'ops', profileVersion: 1,
      resources: [{ type: 'instance', id: 101, role: 'primary' }], context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } },
      idempotencyKey: crypto.randomUUID() }, { message: '合成版本 1', idempotencyKey: crypto.randomUUID() });
    if (!created.acceptance) throw new Error('Version 1 fixture request was not accepted');
    return created.acceptance;
  });
  const id = first.investigationId;
  for (let version = 1; version <= 22; version++) {
    await expect.poll(async () => { const [rows] = await env.pool.query('SELECT COUNT(*) AS n FROM investigation_results WHERE investigation_id=?', [id]); return Number(rows[0].n); }).toBe(version);
    if (version < 22) {
      const [rows] = await env.pool.query('SELECT version FROM investigations WHERE id=?', [id]);
      await env.runFixtureJob(() => env.bridge.admit(env.owner, { investigationId: id, expectedVersion: Number(rows[0].version), message: `合成版本 ${version + 1}`, idempotencyKey: crypto.randomUUID() }));
    }
  }
  await login(page); await page.setViewportSize({ width: 1600, height: 950 });
  await page.goto(`${env.url}/investigations?investigation=${id}`);
  const context = page.locator('.inv-hero-actions'), select = context.getByRole('combobox', { name: '结果版本' });
  await expect(select.locator('option')).toHaveCount(20);
  await context.getByRole('button', { name: '更早版本', exact: true }).click();
  await expect(select.locator('option')).toHaveCount(22);
  const labels = await select.locator('option').allTextContents(); expect(labels.map(s => Number(s.match(/^V(\d+)/)![1]))).toEqual(Array.from({ length: 22 }, (_, i) => 22 - i));
  const [versions] = await env.pool.query('SELECT version,run_id FROM investigation_results WHERE investigation_id=? ORDER BY version DESC', [id]);
  expect(await select.locator('option').evaluateAll(options => options.map(o => (o as HTMLOptionElement).value))).toEqual(versions.map((v: any) => String(v.version)));
  expect(new Set(versions.map((v: any) => v.run_id)).size).toBe(22);
  const [runs] = await env.pool.query(`SELECT state FROM agent_runs
    WHERE id IN (SELECT run_id FROM investigation_results WHERE investigation_id=?)`, [id]);
  expect(runs).toHaveLength(22);
  expect(runs.every((run: any) => run.state === 'completed')).toBe(true);
  await select.selectOption(String(versions.at(-1).version));
  // Await actual snapshot refresh HTTP delivery before asserting retained pages.
  const refreshed = page.waitForResponse(response => response.url() === `${env.url}/api/investigations/${id}/results` && response.status() === 200);
  await page.evaluate(id => (document.querySelector('investigations-page') as any).client.refreshInvestigation(id), id);
  await refreshed;
  await expect.poll(() => page.evaluate(() => (document.querySelector('investigations-page') as any).controller.refreshing === undefined)).toBe(true);
  await expect(select.locator('option')).toHaveCount(22); await expect(select).toHaveValue(String(versions.at(-1).version));
  await observed(page);
  env.disconnectObservers(); await expect(page.locator('.workspace-error[role=alert]')).toContainText('连接中断');
  await expect(page.locator('.inv-conclusion')).toContainText('尚未在已加载列表中找到第 1 版结果', { timeout: 15000 });
  await page.getByRole('button', { name: '加载更早版本', exact: true }).click();
  await expect(select.locator('option')).toHaveCount(22);
  await expect(select).toHaveValue('1');
  await expect(page).toHaveURL(/resultVersion=1(?:&|$)/);
  await page.reload();
  await expect(select.locator('option')).toHaveCount(22);
  await expect(select).toHaveValue('1');
  await expect(page.locator('.inv-conclusion')).toContainText('指定结果（第 1 版）');
  await page.goto(`${env.url}/investigations?investigation=${id}`);
  await expect(select.locator('option')).toHaveCount(20);
  await expect(select).toHaveValue('22');
  await context.getByRole('button', { name: '更早版本', exact: true }).click(); await expect(select.locator('option')).toHaveCount(22);
});

for (const action of ['revocation', 'selection'] as const) {
  test(`${action} cannot restore a delayed real HTTP history page`, async ({ page }) => {
    const id = await pagedInvestigation(), other = action === 'selection' ? await pagedInvestigation() : '';
    await login(page);
    if (action === 'selection') {
      await page.goto(`${env.url}/workbench?workspaceTab=investigations`);
      await page.locator(`button[data-investigation="${id}"]`).click();
    } else await page.goto(`${env.url}/investigations?investigation=${id}`);
    await expect.poll(() => page.evaluate(() => (document.querySelector('investigations-page') as any)?.controller?.online)).toBe(true);
    await observed(page);
    let release!: () => void, arrived!: () => void, delivered!: () => void;
    const held = new Promise<void>(resolve => release = resolve), fetched = new Promise<void>(resolve => arrived = resolve), settled = new Promise<void>(resolve => delivered = resolve);
    await page.evaluate(() => {
      const c = (document.querySelector('investigations-page') as any).controller;
      const load = c.loadHistory.bind(c);
      (window as any).t06Page = { controller: c, settled: false };
      c.loadHistory = async () => { try { await load(); } finally { (window as any).t06Page.settled = true; } };
    });
    await page.route(`**/api/investigations/${id}/facts?before=*`, async route => {
      const response = await route.fetch(); expect(response.status()).toBe(200); arrived(); await held;
      try { await route.fulfill({ response }); } finally { delivered(); }
    });
    try {
      await openProcess(page);
      await page.getByRole('button', { name: '加载更早消息', exact: true }).click(); await fetched;
      if (action === 'revocation') {
        // The create action lives on the list. Seed an unsaved form alongside
        // the pending detail read to exercise both revocation cleanup paths.
        await page.locator('investigations-page').evaluate((view: any) => { view.createOpen = true; });
        await page.getByLabel('常见场景', { exact: true }).selectOption('custom');
        await page.getByRole('textbox', { name: '调查目标', exact: true }).fill('需随撤权清空的创建草稿');
        await page.evaluate(() => (window as any).t06Page.form = document.querySelector('investigation-create'));
        await env.pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=101');
        await expect(page.locator('.investigation-messages')).toHaveCount(0);
        // Either the HTTP live recheck or WS revocation may close authority first.
        await expect(page.getByRole('alert')).toContainText(/访问权限|登录已失效/);
      } else {
        await page.getByRole('link', { name: '返回来源页面', exact: true }).click();
        await page.locator(`button[data-investigation="${other}"]`).click();
        await expect.poll(() => page.evaluate(() => (document.querySelector('investigations-page') as any).controller.detail?.id)).toBe(other);
      }
      release(); await settled;
      await expect.poll(() => page.evaluate(() => (window as any).t06Page.settled)).toBe(true);
      await expect.poll(() => page.evaluate(() => {
        const c = (window as any).t06Page.controller;
        return c.history.some((m: any) => m.content === '延迟分页 000');
      })).toBe(false);
      if (action === 'revocation') {
        await expect(page.locator('.investigation-messages')).toHaveCount(0);
        expect(await page.evaluate(() => { const c = (window as any).t06Page.controller; return [c.history.length, c.results.items.length, c.evidence.length]; })).toEqual([0, 0, 0]);
        expect(await page.evaluate(() => {
          const form = (window as any).t06Page.form;
          return { open: form.open, goal: form.goal, title: form.investigationTitle, advancedRefs: form.advancedRefs };
        })).toEqual({ open: false, goal: '', title: '', advancedRefs: '' });
      } else await expect(page).toHaveURL(new RegExp(`investigation=${other}`));
    } finally {
      release();
      if (action === 'revocation') await env.pool.query("INSERT IGNORE INTO instance_permissions (user_id,instance_id,access_level) VALUES (101,101,'read-only')");
    }
  });
}

test('MAX-212 partial outcome is readable before collapsed process at desktop sizes', async ({ page }) => {
  env.exhaustProviderSteps(true);
  let id = '';
  try {
    const created = await env.bridge.create(env.owner, { title: '部分结果验收（受控模型）', goal: '只读检查，保留已完成检查与停止原因',
      profileId: 'ops', profileVersion: 1, resources: [{ type: 'instance', id: 101, role: 'primary' }], idempotencyKey: crypto.randomUUID() },
      { message: '检查并报告证据缺口，不推断恢复', idempotencyKey: crypto.randomUUID() });
    id = created.investigation.id;
    await expect.poll(async () => (await env.pool.query('SELECT COUNT(*) AS n FROM investigation_results WHERE investigation_id=?', [id]))[0][0].n).toBe(1);
  } finally { env.exhaustProviderSteps(false); }
  const [versions] = await env.pool.query('SELECT result_json FROM investigation_results WHERE investigation_id=?', [id]);
  expect(versions[0].result_json.execution.reasonCode).toMatch(/MAX_|LIMIT/);
  const statements = versions[0].result_json.facts.map((f: any) => f.statement);
  expect(statements.some((text: string) => text.includes('失败或被阻止'))).toBe(true);
  expect(statements.join()).not.toContain('执行已停止');
  await login(page); await page.goto(`${env.url}/investigations?investigation=${id}`);
  const resultSection = page.locator('[aria-label="本次调查结果"]');
  await expect(resultSection).toContainText('已保留');
  await expect(resultSection).toContainText('运行限制');
  await expect(resultSection).not.toContainText('执行已停止');
  await expect(page.locator('.inv-title-row')).toContainText('部分完成');
  await expect(page.locator('.inv-title-row')).toContainText('未确认');
  const process = page.getByRole('tab', { name: /^执行过程/ });
  await expect(process).toHaveAttribute('aria-selected', 'false');
  for (const width of [1366, 1440, 1920]) {
    const theme = 'light';
    await page.setViewportSize({ width, height: 1000 });
    await page.locator('slide-app').evaluate((e: any, theme) => e.applySettings({ ...e.settings, themeMode: theme }), theme);
    await expect(page.locator('html')).toHaveAttribute('data-theme-mode', theme);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await resultSection.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`MAX-212-partial-${width}-${theme}.png`), fullPage: false });
  }
  await process.focus(); await page.keyboard.press('Enter');
  await expect(process).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.inv-tech-dl')).toContainText('controlled-fixture');
  const evidence = page.getByRole('tab', { name: /^结论与证据/ });
  await evidence.focus(); await page.keyboard.press('Enter');
  await expect(evidence).toBeFocused();
  await expect(page.locator('investigation-context')).toBeVisible();
  const counts = env.counts(); await page.reload(); await expect(resultSection).toContainText('已保留');
  expect(env.counts()).toEqual(counts);
  await page.getByRole('tab', { name: /^补充与协作/ }).click();
  await expect(page.locator('investigation-feedback')).toBeVisible();
});

test('MAX-683 reads three independent long evidence records through authorized HTTP in the full app',async({page})=>{
  const [rows]=await env.pool.query('SELECT request_id,run_id FROM investigation_results WHERE investigation_id=? ORDER BY version DESC LIMIT 1',[investigationId]);
  const binding={investigationId,requestId:rows[0].request_id,runId:rows[0].run_id};
  const proofs=[];
  for(const source of ['SYNTHETIC slow log','SYNTHETIC metric window','SYNTHETIC configuration']) {
    proofs.push(await env.bridge.observationServices().evidence.put(env.owner,binding,crypto.randomUUID(),{
      source,summary:`${source} 独立资料。${'长文本用于阅读验收，不能推广为真实目标采集结论。'.repeat(22)}`,
      resources:[{type:'instance',id:101}],observedFrom:new Date(Date.now()-60000).toISOString(),observedTo:new Date().toISOString(),collectedAt:new Date().toISOString(),raw:{source,fixture:true,limitation:'synthetic only'},
    }));
  }
  expect(new Set(proofs.map(p=>p.contentHash)).size).toBe(3);
  const reads=new Set<string>();
  page.on('response',r=>{if(r.status()===200&&r.url().includes('/evidence/'))reads.add(r.url().split('/').pop()!);});
  const before = env.counts();
  await login(page);await page.goto(`${env.url}/workbench?investigation=${investigationId}`);await observed(page);
  for(const proof of proofs) {
    const entry=page.locator(`.inv-evidence-col [data-evidence="${proof.id}"]`);
    const disclosure = entry.locator('.ev-card-trigger');
    await expect(disclosure).toContainText(proof.source);
    if (await disclosure.getAttribute('aria-expanded') === 'false') await disclosure.click();
    await expect(entry.getByText(/不能推广为真实目标采集结论/)).toBeVisible();
    await entry.getByText('技术标识与哈希',{exact:true}).click();
    await expect(entry.getByText(proof.contentHash,{exact:true})).toBeVisible();
    const raw = page.waitForResponse(response => new URL(response.url()).pathname.endsWith(`/evidence/${proof.id}`)
      && new URL(response.url()).search === '?raw=true');
    await entry.getByRole('button',{name:'读取证据原文'}).click();
    expect((await raw).status()).toBe(200);
    await expect(entry.locator('pre')).toContainText('synthetic only');
  }
  expect(proofs.every(p=>reads.has(p.id))).toBe(true);
  const [grants] = await env.pool.query('SELECT access_level FROM instance_permissions WHERE user_id=102 AND instance_id=101');
  await env.pool.query('DELETE FROM instance_permissions WHERE user_id=102 AND instance_id=101');
  try {
    const unauthorized = await page.request.get(`${env.url}/api/investigations/${investigationId}/evidence/${proofs[0].id}?raw=true`,
      { headers: { Authorization: `Bearer ${env.token(env.viewer)}` } });
    expect(unauthorized.status()).toBe(404);
    expect(await unauthorized.text()).not.toContain('synthetic only');
  } finally {
    if (grants[0]) await env.pool.query('INSERT INTO instance_permissions(user_id,instance_id,access_level) VALUES(102,101,?)', [grants[0].access_level]);
  }
  expect(env.counts()).toEqual(before);
  for(const [width,height] of [[1440,900],[1366,768],[1920,1080]]) {
    await page.setViewportSize({width,height});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.screenshot({path:test.info().outputPath(`independent-evidence-${width}.png`),fullPage:true});
  }
});

test('same-event investigations are distinguishable by recorded time and open read-only from the workbench', async ({ page }) => {
  const [inserted] = await env.pool.query(
    "INSERT INTO alert_events(event_id,instance_id,title,severity,status) VALUES(UUID(),101,'合成值班事件','warning','open')");
  const eventId = inserted.insertId;
  const resources = [{ type: 'instance' as const, id: 101, role: 'primary' as const }];
  const subject = { kind: 'resource' as const, resource: { type: 'instance' as const, id: 101 } };
  const from = new Date(Date.now() - 120_000).toISOString(), to = new Date(Date.now() - 60_000).toISOString();
  const entry = { schemaVersion: 1 as const, resourceRefs: resources, from, to, sourceEventIds: [eventId], returnTo: '/events' };
  const title = '同一事件的合成调查';
  const seed = () => env.bridge.create(env.owner, { title, goal: '核对已保存的样本', profileId: 'ops', profileVersion: 1,
    resources, context: { subject, from, to, entry }, idempotencyKey: crypto.randomUUID() });
  const previous = await seed(), later = await seed();
  await env.pool.query('UPDATE investigations SET created_at = DATE_SUB(created_at, INTERVAL 3 MINUTE) WHERE id=?', [previous.investigation.id]);

  const before = env.counts();
  const writes: string[] = [];
  page.on('request', request => {
    if (request.method() !== 'GET' && /\/api\/(investigations|operations)\b/.test(new URL(request.url()).pathname)) writes.push(request.url());
  });
  await login(page);
  await page.goto(`${env.url}/workbench`);
  await page.getByRole('tab', { name: '调查', exact: true }).click();
  const create = page.getByRole('button', { name: '+ 新建调查', exact: true });
  await create.focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: '创建手动调查' })).toBeVisible();
  const form = page.locator('investigation-create');
  expect(await form.getByRole('heading', { level: 3 }).allTextContents()).toEqual(['调查场景', '资源范围', '观察时段']);
  await expect(form.getByText('提交后启动所选范围内的只读分析，可能调用模型。')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(create).toBeFocused();
  const table = page.getByRole('region', { name: '调查记录表' });
  const rows = table.getByRole('row').filter({ hasText: `事件 #${eventId}` });
  await expect(rows).toHaveCount(2);
  await expect(rows.first().getByText(title, { exact: true })).toBeVisible();
  await expect(rows.last().getByText(title, { exact: true })).toBeVisible();
  const time = await rows.locator('td:nth-child(2)').allTextContents();
  expect(time[0]).not.toBe(time[1]);
  await expect(table.getByRole('columnheader', { name: '结论与缺口摘要' })).toBeVisible();
  await page.locator(`[data-investigation="${later.investigation.id}"]`).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(later.investigation.id));
  await expect(page.locator('[aria-label="本次调查结果"]')).toContainText('尚未生成分析结果');
  expect(writes).toEqual([]);
  expect(env.counts()).toEqual(before);
});
