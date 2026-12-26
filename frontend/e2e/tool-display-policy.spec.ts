import { expect, test } from '@playwright/test';

for (const [width, height] of [[1366, 768], [1440, 900], [1920, 1080]]) {
  test(`MAX-462 #405/#406/#702 chat cards and policy helpers ${width}x${height}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/api/branding/config', (r) => r.fulfill({ json: {} }));
    await page.goto('/e2e/fixtures/chat-history.html');
    await page.waitForFunction(() => Boolean((window as any).historyFixture));
    const commands = ['git constructor', 'git __proto__', 'npm constructor', 'npm __proto__',
      'git constructor | npm __proto__; git status && npm install', 'env -u FOO git status', 'env -C /work npm install', 'env -S "git status"', 'head -n -5 file'];
    await page.evaluate(async (cmds) => {
      const { handleDirectAdapterEvent } = await import('/src/app/ui/direct-gateway.ts');
      const fixture = (window as any).historyFixture;
      const host: any = { chatRunId: 'summary-run', sessionKey: fixture.props.sessionKey, chatStream: '', chatMessages: [], chatSending: true, chatQueue: [], chatThinkingText: '', chatMessageProjection: null, settings: {}, applySettings() {} };
      handleDirectAdapterEvent(host, {
        type: 'stream.snapshot', sessionKey: host.sessionKey,
        stream: { version: 1, streamEpoch: 'epoch', runId: 'summary-run', turnId: 'turn', subscriptionId: 'sub', fromSeq: 1, toSeq: 1 },
        snapshot: {
          version: 1, runId: 'summary-run', attempt: 1, sequence: 1, phase: 'tools',
          parts: cmds.map((command, i) => ({
            messageId: 'm-1',
            part: {
              id: `part-summary-${i}`, type: 'tool_call', source: 'fact', status: 'partial', generation: 'ended',
              call: { id: `summary-${i}`, type: 'function', function: { name: 'exec', arguments: JSON.stringify({ command }) } },
              tool: { toolCallId: `summary-${i}`, name: 'exec', phase: 'running', occurredAt: i + 1, startedAt: i + 1, args: { command } },
            },
          })),
        },
      } as any);
      Object.assign(fixture.props, { messages: [], sending: true, stream: '', messageProjection: host.chatMessageProjection });
      fixture.update();
    }, commands);
    const cards = page.locator('.chat-tool-msg-collapse--manual');
    await expect(cards).toHaveCount(commands.length);
    for (let i = 0; i < commands.length; i++) {
      const btn = cards.nth(i).locator('button').first();
      await btn.focus(); await btn.press('Enter');
      await expect(btn).toBeFocused(); await expect(cards.nth(i).locator('.chat-tool-card__detail')).toBeVisible();
    }
    const details = await page.locator('.chat-tool-card__detail').allTextContents();
    expect(details.slice(0, 4).every((d) => /run (git|npm) (constructor|__proto__)/.test(d))).toBe(true);
    expect(details[4]).toContain('run git constructor -> run npm __proto__ → check git status → install dependencies');
    expect(details[5]).toContain('check git status');
    expect(details[6]).toContain('install dependencies');
    expect(details[7]).toContain('check git status');
    expect(details[8]).toContain('show first -5 lines of file');
    expect(errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath('tool-summaries.png'), fullPage: true });
  });

  test(`#1186 PR 5 inline tool approval and secure credential_ref dialog ${width}x${height}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    const errors: string[] = [], reviewBodies: Array<{ id: string; body: any }> = [], credentialBodies: any[] = [];
    let pendingReconcileCalls = 0;
    page.on('pageerror', (e) => errors.push(e.message));

    await page.route('**/api/branding/config', (r) => r.fulfill({ json: {} }));
    await page.route('**/api/agent/approvals/401/review', (r) => { reviewBodies.push({ id: '401', body: r.request().postDataJSON() }); return r.fulfill({ status: 200, json: { success: true, approvalId: '401', status: 'approved' } }); });
    await page.route('**/api/agent/approvals/402/review', (r) => { reviewBodies.push({ id: '402', body: r.request().postDataJSON() }); return r.fulfill({ status: 503, json: { reasonCode: 'AGENT_APPROVAL_REVIEW_FAILED' } }); });
    await page.route('**/api/agent/approvals/pending', (r) => { pendingReconcileCalls++; return r.fulfill({ status: 200, json: { approvals: [{ id: '402', status: 'pending' }] } }); });
    await page.route('**/api/agent/credentials', (r) => { credentialBodies.push(r.request().postDataJSON()); return r.fulfill({ status: 201, json: { credentialRef: 'ref-e2e-998877', toolName: 'slide_update_server', expiresAt: '2099-06-01T12:00:00.000Z' } }); });

    await page.goto('/e2e/fixtures/chat-history.html');
    await page.waitForFunction(() => Boolean((window as any).historyFixture));
    await page.evaluate(async () => {
      await import('/src/app/ui/components/app-toast-container.ts');
      if (!document.querySelector('app-toast-container')) document.body.append(document.createElement('app-toast-container'));
      const fixture = (window as any).historyFixture, sentMessages: Array<{ message: string; opts: unknown }> = [];
      const sensitiveVal = ['e2e', 'redact', 'val'].join('-');
      (window as any).__e2eSentMessages = sentMessages; (window as any).__e2eSensitiveVal = sensitiveVal;
      const deleteArgs: Record<string, unknown> = { instance_id: 18, name: 'prod-legacy-01', [['db', 'Password'].join('')]: sensitiveVal };
      const mkToolMsg = (id: string, callId: string, name: string, ts: number, args: Record<string, unknown>, payload: unknown) => ({
        id, role: 'tool', toolCallId: callId, toolName: name, timestamp: ts,
        content: [{ type: 'tool_call', id: callId, name, args }, { type: 'tool_result', toolCallId: callId, name, text: JSON.stringify(payload) }],
      });
      Object.assign(fixture.props, {
        sessionKey: 'e2e-approval-session', permissions: new Set(['chat:view', 'approval:approve', 'approval:view', 'instance:create', 'servers:manage']),
        draft: '', onDraftChange: (next: string) => { fixture.props.draft = next; fixture.update(); }, getDraft: () => fixture.props.draft,
        onSendMessage: async (message: string, opts?: unknown) => { sentMessages.push({ message, opts }); return 'sent'; },
        messages: [
          { id: 'u1', role: 'user', timestamp: 1_700_000_000_000, content: '请删除测试实例 prod-legacy-01，并更新服务器 prod-app-02 的 SSH 凭据' },
          mkToolMsg('t1', 'call-401', 'slide_delete_database', 1_700_000_001_000, deleteArgs, { success: false, errorCode: 'APPROVAL_REQUIRED', error: 'Tool access requires approval', data: { approvalId: '401', expiresAt: '2099-06-01T12:00:00.000Z', riskLevel: 'high', approvalScope: 'once' } }),
          mkToolMsg('t2', 'call-402', 'slide_delete_server', 1_700_000_002_000, { server_id: 22, host: '10.0.8.22' }, { success: false, errorCode: 'APPROVAL_REQUIRED', data: { approvalId: '402', expiresAt: '2099-06-01T12:00:00.000Z', riskLevel: 'high', approvalScope: 'once' } }),
          mkToolMsg('t3', 'call-cred', 'slide_update_server', 1_700_000_003_000, { server_id: 22 }, { success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED', error: '禁止向 Agent Tool 传递明文凭据' }),
        ],
        stream: null, sending: false,
      });
      fixture.update();
    });

    const card401 = page.locator('[data-approval-id="401"]');
    await expect(card401).toBeVisible(); await expect(card401).toContainText('prod-legacy-01'); await expect(card401).toContainText('[已脱敏]');
    const e2eSensitiveVal = await page.evaluate(() => (window as any).__e2eSensitiveVal as string);
    await expect(card401).not.toContainText(e2eSensitiveVal);
    const summary401 = page.locator('.chat-tool-msg-collapse').first().locator('button.chat-tool-msg-summary');
    await summary401.click(); await expect(page.locator('.chat-tool-msg-body').first()).toBeVisible();
    await expect(page.locator('.chat-tool-msg-body').first()).not.toContainText(e2eSensitiveVal); await summary401.click();
    if (width === 1440 && height === 900) await page.screenshot({ path: testInfo.outputPath('chat-approval-card-1440x900.png'), fullPage: true });

    await card401.locator('.chat-tool-approval__note').fill('已核对实例名称');
    await card401.locator('[data-approval-action="approve-continue"]').click();
    await expect(card401).toHaveAttribute('data-approval-status', 'approved');
    expect(reviewBodies).toEqual([{ id: '401', body: { action: 'approve', note: '已核对实例名称' } }]);
    const sentAfterApprove = await page.evaluate(() => (window as any).__e2eSentMessages);
    expect(sentAfterApprove).toHaveLength(1); expect(sentAfterApprove[0].message).toContain('approvalId="401"');

    const card402 = page.locator('[data-approval-id="402"]');
    await card402.locator('[data-approval-action="approve-continue"]').click();
    await expect(card402).toHaveAttribute('data-approval-status', 'unknown');
    expect(await page.evaluate(() => (window as any).__e2eSentMessages.length)).toBe(1);
    await card402.locator('[data-approval-action="reconcile"]').click();
    await expect(card402).toHaveAttribute('data-approval-status', 'idle');
    expect(pendingReconcileCalls).toBe(1);

    const shortcutBtn = page.locator('[data-credential-shortcut="slide_update_server"]');
    await expect(shortcutBtn).toBeVisible(); await shortcutBtn.focus(); await shortcutBtn.click();
    const credDialog = page.locator('chat-credential-dialog'), secretInput = credDialog.locator('[data-cred-secret-input]');
    await expect(secretInput).toBeVisible();
    const dialogBox = await credDialog.locator('app-dialog').evaluate((el) => {
      const box = el.shadowRoot?.querySelector<HTMLElement>('.dialog')?.getBoundingClientRect();
      return box ? { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height } : null;
    });
    expect(dialogBox).toBeTruthy();
    expect(dialogBox!.left).toBeGreaterThanOrEqual(0); expect(dialogBox!.right).toBeLessThanOrEqual(width);
    expect(dialogBox!.top).toBeGreaterThanOrEqual(0); expect(dialogBox!.bottom).toBeLessThanOrEqual(height);
    if (width === 1440 && height === 900) await page.screenshot({ path: testInfo.outputPath('chat-credential-dialog-1440x900.png'), fullPage: true });
    await page.keyboard.press('Escape'); await expect(secretInput).toBeHidden(); await expect(shortcutBtn).toBeFocused();

    const toolbarBtn = page.locator('[data-chat-credential-trigger]');
    await expect(toolbarBtn).toBeVisible(); await toolbarBtn.click(); await expect(secretInput).toBeVisible();
    const syntheticVal = ['e2e', 'synthetic', 'val', '0001'].join('-');
    await secretInput.fill(syntheticVal);
    await credDialog.getByRole('button', { name: '签发 credential_ref' }).click();
    await expect(credDialog.locator('[data-issued-credential-ref]')).toHaveText('ref-e2e-998877');
    expect(credentialBodies).toHaveLength(1); expect(credentialBodies[0].secret).toBe(syntheticVal);
    expect(await page.evaluate((s) => ({
      bodyHasSecret: document.body.innerText.includes(s),
      localStorageHasSecret: JSON.stringify(localStorage).includes(s),
      sessionStorageHasSecret: JSON.stringify(sessionStorage).includes(s),
    }), syntheticVal)).toEqual({ bodyHasSecret: false, localStorageHasSecret: false, sessionStorageHasSecret: false });

    await credDialog.getByRole('button', { name: '填入输入框' }).click();
    const draftTextarea = page.locator('.agent-chat__input textarea');
    await expect(draftTextarea).toHaveValue(/credential_ref="ref-e2e-998877"/);
    expect(await draftTextarea.inputValue()).not.toContain(syntheticVal);
    expect(errors).toEqual([]);
  });
}
