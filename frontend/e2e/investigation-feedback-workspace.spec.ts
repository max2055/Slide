import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { startInvestigationServer } from './fixtures/investigation-server.ts';
import type { InvestigationsPage } from '../src/app/ui/views/investigations.ts';

let env: Awaited<ReturnType<typeof startInvestigationServer>>;
test.beforeAll(async () => { env = await startInvestigationServer(); });
test.afterAll(async () => { try { expect(env.workerErrors).toEqual([]); } finally { await env?.close(); } });
async function login(page: Page) {
  await page.addInitScript(({ token, actor }) => {
    localStorage.setItem('token', token); localStorage.setItem('user', JSON.stringify({ id: actor.userId, username: actor.username }));
    localStorage.setItem('permissions', JSON.stringify(actor.permissions));
    localStorage.setItem('slide.control.settings.v1', JSON.stringify({ locale: 'zh-CN', navCollapsed: true }));
  }, { token: env.token(), actor: env.owner });
}

async function createInvestigation(title: string, start = false) {
  const { investigation } = await env.bridge.create(env.owner, {
    title, goal: '只读合成指标', profileId: 'ops', profileVersion: 1, idempotencyKey: randomUUID(),
    resources: [{ type: 'instance', id: 101, role: 'primary' }],
    context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } },
  }, start ? { message: '读取合成指标', idempotencyKey: randomUUID() } : undefined);
  return investigation;
}

test('#1122: reopening in the workspace refreshes the same result verification', async ({ page, request }) => {
  const { id } = await createInvestigation('原地重开并核对旧验证', true);
  const path = `/api/investigations/${id}`;
  const headers = { authorization: `Bearer ${env.token()}` };
  const completedResult = () => env.pool.query(
    `SELECT r.id, r.version, r.request_id, r.run_id, i.version AS investigation_version
       FROM investigation_results r JOIN investigations i ON i.id = r.investigation_id
       WHERE i.id = ? AND i.active_request_id IS NULL`, [id],
  );
  await expect.poll(async () => (await completedResult())[0].length).toBe(1);
  const [[result]] = await completedResult();
  const to = new Date(Date.now() - 1_000).toISOString();
  const from = new Date(Date.now() - 3_000).toISOString();
  const proof = await env.bridge.observationServices().evidence.put(env.owner, {
    investigationId: id, requestId: result.request_id, runId: result.run_id,
  }, randomUUID(), {
    source: 'controlled-operation-retest', summary: '受控业务操作成功',
    resources: [{ type: 'instance', id: 101 }],
    observedFrom: from, observedTo: to, collectedAt: to,
    raw: { operation: 'controlled operation', status: 'succeeded' },
  });
  const closed = await request.post(`${env.apiUrl}${path}/feedback`, {
    headers: { ...headers, 'Idempotency-Key': randomUUID() },
    data: {
      kind: 'close', lifecycle: 'closed', problemStatus: 'resolved', note: '合成恢复核验完成',
      resultId: result.id, resultVersion: Number(result.version), expectedVersion: Number(result.investigation_version),
      verification: { method: '核对受控操作', from, to, evidenceIds: [proof.id] },
    },
  });
  expect(closed.status(), await closed.text()).toBe(200);
  const { id: feedbackId } = await closed.json();

  await login(page);
  const url = `${env.url}/workbench?investigation=${id}`;
  await page.goto(url);
  await page.getByRole('tab', { name: /^补充与协作/ }).click();
  const form = page.locator('investigation-feedback');
  const history = form.getByRole('list', { name: '人工记录' });
  const staleText = '验证依据已被后续记录取代或失效';
  await expect(history).toContainText('合成恢复核验完成');
  await expect(history).not.toContainText(staleText);

  const reopening = page.waitForResponse(response => response.request().method() === 'PATCH'
    && new URL(response.url()).pathname === path);
  const reopen = form.getByRole('button', { name: '重新打开调查', exact: true });
  await expect(reopen).toBeEnabled();
  await reopen.click();
  expect((await reopening).status()).toBe(200);
  await expect(history).toContainText(staleText);
  await expect(form).toContainText(`当前结果版本 V${result.version}`);
  await expect(page).toHaveURL(url);

  const refreshed = await request.get(`${env.apiUrl}${path}/feedback`, { headers });
  expect(refreshed.status()).toBe(200);
  expect((await refreshed.json()).items).toContainEqual(expect.objectContaining({
    id: feedbackId, staleVerification: true,
    command: expect.objectContaining({ resultId: result.id, resultVersion: Number(result.version) }),
  }));
  const [[investigation]] = await env.pool.query('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [id]);
  expect(investigation).toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
});

test('#1122: leaving a pending reopen allows another investigation to continue', async ({ page, request }) => {
  const first = await createInvestigation('等待重开回执');
  const second = await createInvestigation('重开期间继续的调查');
  const path = `/api/investigations/${first.id}`;
  const closed = await request.patch(`${env.apiUrl}${path}`, {
    headers: { authorization: `Bearer ${env.token()}` },
    data: { lifecycle: 'closed', expectedVersion: first.version },
  });
  expect(closed.status(), await closed.text()).toBe(200);

  await login(page);
  await page.goto(`${env.url}/workbench?workspaceTab=investigations`);
  await page.locator(`[data-investigation="${first.id}"]`).click();
  const reopen = page.getByRole('button', { name: '重新打开调查', exact: true });
  await expect(reopen).toBeEnabled();

  const reopenCompletion = await page.locator('investigations-page').evaluateHandle(element => {
    const controller = (element as InvestigationsPage).controller;
    const originalReopen = controller.reopen.bind(controller);
    const completion = Promise.withResolvers<void>();
    controller.reopen = () => originalReopen().finally(() => completion.resolve());
    return { done: completion.promise };
  });
  const reopenArrived = Promise.withResolvers<void>();
  const releaseReopen = Promise.withResolvers<void>();
  const submitArrived = Promise.withResolvers<void>();
  const releaseSubmission = Promise.withResolvers<void>();
  const runPath = `/api/investigations/${second.id}/runs`;
  await page.route(`**${path}`, async route => {
    if (route.request().method() === 'PATCH') {
      reopenArrived.resolve();
      await releaseReopen.promise;
    }
    await route.continue();
  });
  await page.route(`**${runPath}`, async route => {
    if (route.request().method() === 'POST') {
      submitArrived.resolve();
      await releaseSubmission.promise;
    }
    await route.continue();
  });

  try {
    await reopen.click();
    await reopenArrived.promise;
    await page.getByRole('link', { name: '返回来源页面', exact: true }).click();
    await page.locator(`[data-investigation="${second.id}"]`).click();
    await expect(page.locator('.investigation-detail-title')).toHaveText(second.title);
    await page.getByRole('tab', { name: /^补充与协作/ }).click();
    await page.getByRole('textbox', { name: '继续调查', exact: true }).fill('只继续当前调查');
    const refresh = page.getByRole('button', { name: '刷新', exact: true });
    const submit = page.getByRole('button', { name: '提交新一轮分析', exact: true });
    await expect(refresh).toBeEnabled();
    await submit.click();
    await submitArrived.promise;
    await expect(refresh).toBeDisabled();

    const reopened = page.waitForResponse(response => response.request().method() === 'PATCH'
      && new URL(response.url()).pathname === path);
    releaseReopen.resolve();
    expect((await reopened).status()).toBe(200);
    await reopenCompletion.evaluate(completion => completion.done);
    await expect(page.locator('.investigation-detail-title')).toHaveText(second.title);
    await expect(refresh).toBeDisabled();
    await expect(submit).toBeDisabled();

    const continued = page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === runPath);
    releaseSubmission.resolve();
    expect((await continued).status()).toBe(202);
    await expect(refresh).toBeEnabled();
  } finally {
    releaseReopen.resolve();
    releaseSubmission.resolve();
    await page.unrouteAll({ behavior: 'wait' });
    await reopenCompletion.dispose();
  }
});

test('workspace feedback uses actual results, HTTP revisions and live WS revocation', async ({ page, request }) => {
  const created = await env.bridge.create(env.owner, { title: '反馈正式 workspace 链路', goal: '只读合成指标', profileId: 'ops', profileVersion: 1,
    resources: [{ type: 'instance', id: 101, role: 'primary' }], context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } }, idempotencyKey: randomUUID() },
    { message: '读取合成指标', idempotencyKey: randomUUID() });
  const id = created.investigation.id;
  await login(page);
  await page.goto(`${env.url}/investigations?investigation=${id}`);
  await page.getByRole('tab', { name: /^补充与协作/ }).click();
  const form = page.locator('investigation-feedback');
  await expect(form).toContainText('当前结果版本 V1');
  await expect(form.getByRole('button', { name: '保存人工记录' })).toBeEnabled();
  await form.getByLabel('反馈评价', { exact: true }).selectOption('incorrect');
  await form.getByLabel('反馈与处理依据', { exact: true }).fill('保留反面证据，模型根因未经验证');
  await form.getByRole('button', { name: '保存人工记录' }).click();
  await expect(form.getByRole('list', { name: '人工记录' })).toContainText('判断有误');
  const [records] = await env.pool.query('SELECT accepted_version AS version,command_json FROM investigation_feedback WHERE investigation_id=?', [id]);
  expect(records).toHaveLength(1);
  await expect.poll(() => page.evaluate(() => (document.querySelector('investigations-page') as any).controller.detail.version)).toBe(Number(records[0].version));
  const history = await request.get(`${env.apiUrl}/api/investigations/${id}/feedback`, { headers: { authorization: `Bearer ${env.token()}` } });
  expect(history.status()).toBe(200); expect((await history.json()).items[0].command.resultVersion).toBe(1);
  // Root and external handling records cannot manufacture a recovery claim.
  await form.getByLabel('记录类型', { exact: true }).selectOption('handling');
  await form.getByLabel('反馈与处理依据', { exact: true }).fill('人工在外部检查；平台未执行修复');
  await form.getByLabel('外部处理时间', { exact: true }).fill('2026-10-11T00:00');
  await form.getByRole('button', { name: '保存人工记录' }).click();
  await expect(form.getByRole('list', { name: '人工记录' })).toContainText('外部处理记录');
  await expect(page.locator('.inv-title-row')).toContainText('未确认');
  await form.getByLabel('记录类型', { exact: true }).selectOption('close');
  await form.getByLabel('业务问题状态', { exact: true }).selectOption('resolved');
  await form.getByLabel('反馈与处理依据', { exact: true }).fill('没有恢复依据不能关闭');
  await form.getByRole('button', { name: '保存人工记录' }).click();
  await expect(form.getByRole('alert')).toContainText('证据 ID');
  expect((await env.pool.query('SELECT lifecycle,problem_status FROM investigations WHERE id=?', [id]))[0][0])
    .toMatchObject({ lifecycle: 'waiting', problem_status: 'unconfirmed' });
  await page.reload(); await page.getByRole('tab', { name: /^补充与协作/ }).click();
  await expect(form.getByRole('list', { name: '人工记录' })).toContainText('判断有误');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('feedback-workspace.png'), fullPage: true });
  await env.pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=101');
  // Same token; the real observer's periodic authority check withdraws content.
  await expect(form).toHaveCount(0);
  const denied = await request.get(`${env.apiUrl}/api/investigations/${id}/feedback`, { headers: { authorization: `Bearer ${env.token()}` } });
  expect(denied.status()).toBe(404);
  expect(env.observationErrors).toEqual([]);
});
