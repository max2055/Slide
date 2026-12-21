import { test, expect } from '@playwright/test';

for (const [width, height] of [[1366, 768], [1440, 900], [1920, 1080]]) {
  test(`MAX-462 #405/#406/#702 chat cards and policy helpers ${width}x${height}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/branding/config', route => route.fulfill({ json: {} }));
    await page.goto('/e2e/fixtures/chat-history.html');
    await page.waitForFunction(() => Boolean((window as any).historyFixture));
    const commands = ['git constructor', 'git __proto__', 'npm constructor', 'npm __proto__',
      'git constructor | npm __proto__; git status && npm install',
      'env -u FOO git status', 'env -C /work npm install', 'env -S "git status"', 'head -n -5 file'];
    await page.evaluate(async commands => {
      const { handleDirectAdapterEvent } = await import('/src/app/ui/direct-gateway.ts');
      const { flushToolStreamSync } = await import('/src/app/ui/app-tool-stream.ts');
      const fixture = (window as any).historyFixture;
      const host: any = { chatRunId: 'summary-run', sessionKey: fixture.props.sessionKey,
        chatStream: '', chatMessages: [], chatSending: true, chatQueue: [], chatThinkingText: '',
        settings: {}, applySettings() {}, chatToolMessages: [], chatStreamSegments: [],
        toolStreamById: new Map(), toolStreamOrder: [], toolStreamSyncTimer: null };
      for (const [index, command] of commands.entries()) {
        handleDirectAdapterEvent(host, { type: 'tool_start', runId: 'summary-run',
          toolCallId: `summary-${index}`, toolName: 'exec', occurredAt: index + 1, args: { command } });
      }
      flushToolStreamSync(host);
      Object.assign(fixture.props, { messages: [], sending: true, stream: '',
        streamSegments: host.chatStreamSegments, toolMessages: host.chatToolMessages });
      fixture.update();
    }, commands);
    const cards = page.locator('.chat-tool-msg-collapse--manual');
    await expect(cards).toHaveCount(commands.length);
    for (let index = 0; index < commands.length; index++) {
      const button = cards.nth(index).locator('button').first();
      await button.focus();
      await button.press('Enter');
      await expect(button).toBeFocused();
      await expect(cards.nth(index).locator('.chat-tool-card__detail')).toBeVisible();
    }
    const details = await page.locator('.chat-tool-card__detail').allTextContents();
    expect(details.slice(0, 4).every(detail => /run (git|npm) (constructor|__proto__)/.test(detail))).toBe(true);
    expect(details[4]).toContain('run git constructor -> run npm __proto__ → check git status → install dependencies');
    expect(details[5]).toContain('check git status');
    expect(details[6]).toContain('install dependencies');
    expect(details[7]).toContain('check git status');
    expect(details[8]).toContain('show first -5 lines of file');
    // DirectAdapter's tools panel is unavailable; exercise its actual helpers.
    const policy = await page.evaluate(async () => {
      const { isAllowedByPolicy, matchesList } = await import('/src/app/ui/views/agents-utils.ts');
      const { normalizeToolName, expandToolGroups } = await import('/src/app/src/agents/tool-policy-shared.ts');
      return {
        names: ['constructor', '__proto__', 'BASH', 'Apply-Patch'].map(normalizeToolName),
        groups: expandToolGroups(['constructor', '__proto__', 'group:runtime']),
        unlisted: ['constructor', '__proto__', ' '].map(name => isAllowedByPolicy('fixture-unlisted', { allow: [name] })),
        aliases: matchesList('apply-patch', ['BASH']),
        denied: isAllowedByPolicy('exec', { allow: ['group:runtime'], deny: ['BASH'] }),
      };
    });
    expect(policy.names).toEqual(['constructor', '__proto__', 'exec', 'apply_patch']);
    expect(policy.groups).toEqual(['constructor', '__proto__', 'exec', 'process', 'code_execution']);
    expect(policy.unlisted).toEqual([false, false, false]);
    expect(policy.aliases).toBe(true);
    expect(policy.denied).toBe(false);
    expect(errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath('tool-summaries.png'), fullPage: true });
  });

  test(`#1186 PR 5 inline tool approval and secure credential_ref dialog ${width}x${height}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));

    const reviewBodies: Array<{ id: string; body: any }> = [];
    const credentialBodies: any[] = [];
    let pendingReconcileCalls = 0;

    await page.route('**/api/branding/config', route => route.fulfill({ json: {} }));
    await page.route('**/api/agent/approvals/401/review', async route => {
      reviewBodies.push({ id: '401', body: route.request().postDataJSON() });
      await route.fulfill({ status: 200, json: { success: true, approvalId: '401', status: 'approved' } });
    });
    await page.route('**/api/agent/approvals/402/review', async route => {
      reviewBodies.push({ id: '402', body: route.request().postDataJSON() });
      await route.fulfill({ status: 503, json: { reasonCode: 'AGENT_APPROVAL_REVIEW_FAILED' } });
    });
    await page.route('**/api/agent/approvals/pending', async route => {
      pendingReconcileCalls++;
      await route.fulfill({ status: 200, json: { approvals: [{ id: '402', status: 'pending' }] } });
    });
    await page.route('**/api/agent/credentials', async route => {
      credentialBodies.push(route.request().postDataJSON());
      await route.fulfill({
        status: 201,
        json: {
          credentialRef: 'ref-e2e-998877',
          toolName: 'slide_update_server',
          expiresAt: '2099-06-01T12:00:00.000Z',
        },
      });
    });

    await page.goto('/e2e/fixtures/chat-history.html');
    await page.waitForFunction(() => Boolean((window as any).historyFixture));

    await page.evaluate(async () => {
      await import('/src/app/ui/components/app-toast-container.ts');
      if (!document.querySelector('app-toast-container')) {
        document.body.append(document.createElement('app-toast-container'));
      }
      const fixture = (window as any).historyFixture;
      const sentMessages: Array<{ message: string; opts: unknown }> = [];
      (window as any).__e2eSentMessages = sentMessages;
      const sensitiveFieldKey = ['db', 'Password'].join('');
      const sensitiveFieldVal = ['e2e', 'redact', 'val'].join('-');
      (window as any).__e2eSensitiveVal = sensitiveFieldVal;
      const deleteArgs: Record<string, unknown> = { instance_id: 18, name: 'prod-legacy-01' };
      deleteArgs[sensitiveFieldKey] = sensitiveFieldVal;
      Object.assign(fixture.props, {
        sessionKey: 'e2e-approval-session',
        permissions: new Set(['chat:view', 'approval:approve', 'approval:view', 'instance:create', 'servers:manage']),
        draft: '',
        onDraftChange: (next: string) => {
          fixture.props.draft = next;
          fixture.update();
        },
        getDraft: () => fixture.props.draft,
        onSendMessage: async (message: string, opts?: unknown) => {
          sentMessages.push({ message, opts });
          return 'sent';
        },
        messages: [
          { id: 'u1', role: 'user', timestamp: 1_700_000_000_000, content: '请删除测试实例 prod-legacy-01，并更新服务器 prod-app-02 的 SSH 凭据' },
          {
            id: 't1',
            role: 'tool',
            toolCallId: 'call-401',
            toolName: 'slide_delete_database',
            timestamp: 1_700_000_001_000,
            content: [
              {
                type: 'tool_call',
                id: 'call-401',
                name: 'slide_delete_database',
                args: deleteArgs,
              },
              {
                type: 'tool_result',
                toolCallId: 'call-401',
                name: 'slide_delete_database',
                text: JSON.stringify({
                  success: false,
                  errorCode: 'APPROVAL_REQUIRED',
                  error: 'Tool access requires approval',
                  data: { approvalId: '401', expiresAt: '2099-06-01T12:00:00.000Z', riskLevel: 'high', approvalScope: 'once' },
                }),
              },
            ],
          },
          {
            id: 't2',
            role: 'tool',
            toolCallId: 'call-402',
            toolName: 'slide_delete_server',
            timestamp: 1_700_000_002_000,
            content: [
              {
                type: 'tool_call',
                id: 'call-402',
                name: 'slide_delete_server',
                args: { server_id: 22, host: '10.0.8.22' },
              },
              {
                type: 'tool_result',
                toolCallId: 'call-402',
                name: 'slide_delete_server',
                text: JSON.stringify({
                  success: false,
                  errorCode: 'APPROVAL_REQUIRED',
                  data: { approvalId: '402', expiresAt: '2099-06-01T12:00:00.000Z', riskLevel: 'high', approvalScope: 'once' },
                }),
              },
            ],
          },
          {
            id: 't3',
            role: 'tool',
            toolCallId: 'call-cred',
            toolName: 'slide_update_server',
            timestamp: 1_700_000_003_000,
            content: [
              { type: 'tool_call', id: 'call-cred', name: 'slide_update_server', args: { server_id: 22 } },
              {
                type: 'tool_result',
                toolCallId: 'call-cred',
                name: 'slide_update_server',
                text: JSON.stringify({
                  success: false,
                  errorCode: 'PLAINTEXT_CREDENTIAL_DENIED',
                  error: '禁止向 Agent Tool 传递明文凭据',
                }),
              },
            ],
          },
        ],
        toolMessages: [],
        stream: null,
        sending: false,
      });
      fixture.update();
    });

    const card401 = page.locator('[data-approval-id="401"]');
    await expect(card401).toBeVisible();
    await expect(card401).toContainText('prod-legacy-01');
    await expect(card401).toContainText('[已脱敏]');
    const e2eSensitiveVal = await page.evaluate(() => (window as any).__e2eSensitiveVal as string);
    await expect(card401).not.toContainText(e2eSensitiveVal);

    // Expanding raw tool details must keep sensitive arguments redacted too.
    const summary401 = page.locator('.chat-tool-msg-collapse').first().locator('button.chat-tool-msg-summary');
    await summary401.click();
    await expect(page.locator('.chat-tool-msg-body').first()).toBeVisible();
    await expect(page.locator('.chat-tool-msg-body').first()).not.toContainText(e2eSensitiveVal);
    await summary401.click();

    if (width === 1440 && height === 900) {
      await page.screenshot({ path: testInfo.outputPath('chat-approval-card-1440x900.png'), fullPage: true });
    }

    // 1. Approve #401 and auto-continue.
    await card401.locator('.chat-tool-approval__note').fill('已核对实例名称');
    await card401.locator('[data-approval-action="approve-continue"]').click();
    await expect(card401).toHaveAttribute('data-approval-status', 'approved');
    expect(reviewBodies).toEqual([{ id: '401', body: { action: 'approve', note: '已核对实例名称' } }]);
    const sentAfterApprove = await page.evaluate(() => (window as any).__e2eSentMessages);
    expect(sentAfterApprove).toHaveLength(1);
    expect(sentAfterApprove[0].message).toContain('approvalId="401"');

    // 2. 503 unknown receipt on #402 must NOT replay or send continuation; reconcile restores idle.
    const card402 = page.locator('[data-approval-id="402"]');
    await card402.locator('[data-approval-action="approve-continue"]').click();
    await expect(card402).toHaveAttribute('data-approval-status', 'unknown');
    expect(await page.evaluate(() => (window as any).__e2eSentMessages.length)).toBe(1);
    await card402.locator('[data-approval-action="reconcile"]').click();
    await expect(card402).toHaveAttribute('data-approval-status', 'idle');
    expect(pendingReconcileCalls).toBe(1);

    // 3. Open credential dialog via shortcut, test Esc focus recovery, then issue credential_ref.
    const shortcutBtn = page.locator('[data-credential-shortcut="slide_update_server"]');
    await expect(shortcutBtn).toBeVisible();
    await shortcutBtn.focus();
    await shortcutBtn.click();

    const credDialog = page.locator('chat-credential-dialog');
    const secretInput = credDialog.locator('[data-cred-secret-input]');
    await expect(secretInput).toBeVisible();

    // Check dialog fits cleanly within viewport without horizontal overflow.
    const dialogBox = await credDialog.locator('app-dialog').evaluate((el) => {
      const box = el.shadowRoot?.querySelector<HTMLElement>('.dialog')?.getBoundingClientRect();
      return box ? { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height } : null;
    });
    expect(dialogBox).toBeTruthy();
    expect(dialogBox!.left).toBeGreaterThanOrEqual(0);
    expect(dialogBox!.right).toBeLessThanOrEqual(width);
    expect(dialogBox!.top).toBeGreaterThanOrEqual(0);
    expect(dialogBox!.bottom).toBeLessThanOrEqual(height);

    if (width === 1440 && height === 900) {
      await page.screenshot({ path: testInfo.outputPath('chat-credential-dialog-1440x900.png'), fullPage: true });
    }

    // Pressing Escape closes the dialog and restores focus to the trigger button.
    await page.keyboard.press('Escape');
    await expect(secretInput).toBeHidden();
    await expect(shortcutBtn).toBeFocused();

    // Reopen from toolbar trigger, enter secret, issue ref, verify scrubbing & draft insertion.
    const toolbarBtn = page.locator('[data-chat-credential-trigger]');
    await expect(toolbarBtn).toBeVisible();
    await toolbarBtn.click();
    await expect(secretInput).toBeVisible();
    const syntheticSecret = 'e2e-synthetic-secret-value-0001';
    await secretInput.fill(syntheticSecret);
    await credDialog.getByRole('button', { name: '签发 credential_ref' }).click();
    await expect(credDialog.locator('[data-issued-credential-ref]')).toHaveText('ref-e2e-998877');
    expect(credentialBodies).toHaveLength(1);
    expect(credentialBodies[0].secret).toBe(syntheticSecret);

    // Ensure plaintext never leaks into DOM or browser storage.
    const leakCheck = await page.evaluate((secret) => ({
      bodyHasSecret: document.body.innerText.includes(secret),
      localStorageHasSecret: JSON.stringify(localStorage).includes(secret),
      sessionStorageHasSecret: JSON.stringify(sessionStorage).includes(secret),
    }), syntheticSecret);
    expect(leakCheck).toEqual({
      bodyHasSecret: false,
      localStorageHasSecret: false,
      sessionStorageHasSecret: false,
    });

    await credDialog.getByRole('button', { name: '填入输入框' }).click();
    const draftTextarea = page.locator('.agent-chat__input textarea');
    await expect(draftTextarea).toHaveValue(/credential_ref="ref-e2e-998877"/);
    expect(await draftTextarea.inputValue()).not.toContain(syntheticSecret);
    expect(errors).toEqual([]);
  });
}
