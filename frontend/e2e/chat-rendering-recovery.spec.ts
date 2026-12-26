import { expect, test } from '@playwright/test';

for (const [width, height] of [[1366, 768], [1440, 900], [1920, 1080]]) {
  test(`#711/#713 actual chat recovery and tool sidebar ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ json: {} }));
    await page.goto('/e2e/fixtures/chat-notices.html');
    await expect(page.locator('notice-fixture .chat')).toBeVisible();
    await page.evaluate(() => (window as any).noticeFixture.error('', 'cold'));
    await page.evaluate(() => (window as any).noticeFixture.repeatSnapshot());
    await expect(page.locator('app-notice')).toContainText('未保存的流尾部可能丢失');
    const close = page.locator('app-notice').getByRole('button', { name: /关闭/ });
    await close.focus();
    await expect(close).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('app-notice')).toHaveCount(0);
    await page.evaluate(() => (window as any).noticeFixture.repeatSnapshot());
    await expect(page.locator('app-notice')).toContainText('完整已保存内容');
    await page.screenshot({ path: test.info().outputPath(`recovery-${width}.png`) });

    // Start a fresh receiver: recovery snapshots select the native-parts protocol.
    await page.reload();
    await expect(page.locator('notice-fixture .chat')).toBeVisible();
    for (const [sampleIndex, value] of [{ message: '```', tail: '尾部完整' }, ['``````', '```', '尾部完整'], { ok: true }, '普通文本输出'].entries()) {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      await page.evaluate(async ([sampleIndex, text]) => {
        const { handleDirectAdapterEvent } = await import('/src/app/ui/direct-gateway.ts');
        const app = (window as any).noticeFixture.app;
        const runId = `tools-${sampleIndex}`;
        app.chatRunId = runId; app.chatSending = true;
        const id = `tool-${sampleIndex}`;
        handleDirectAdapterEvent(app, {
          type: 'stream.snapshot', sessionKey: 'one',
          stream: { version: 1, streamEpoch: `epoch-${sampleIndex}`, runId, turnId: 'turn', subscriptionId: `sub-${sampleIndex}`, fromSeq: 1, toSeq: 1 },
          snapshot: {
            version: 1, runId, attempt: 1, sequence: 1, phase: 'tools',
            parts: [{
              messageId: 'm-1',
              part: {
                id: `part-${id}`, type: 'tool_call', source: 'fact', status: 'partial', generation: 'ended',
                call: { id, type: 'function', function: { name: 'query', arguments: '{}' } },
                tool: { toolCallId: id, name: 'query', phase: 'settled', outcome: 'ok', occurredAt: 2, startedAt: 1, settledAt: 2, args: {}, preview: { kind: 'text', text, truncated: false } },
              },
            }],
          },
        } as any);
        await app.updateComplete;
      }, [sampleIndex, text] as const);
      const summary = page.locator('.chat-tool-msg-summary').last();
      await summary.focus();
      await expect(summary).toBeFocused();
      await page.keyboard.press('Enter');
      const details = page.getByRole('button', { name: 'Open tool details in side panel' }).last();
      await details.focus();
      await expect(details).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.locator('.sidebar-markdown')).toBeVisible();
      for (const toggle of await page.locator('.sidebar-markdown details > summary').all()) await toggle.click();
      const output = page.locator('.sidebar-markdown pre code').last();
      if (typeof value === 'string') {
        await expect(page.locator('.sidebar-markdown')).toContainText(value);
        await expect(page.locator('.sidebar-markdown pre')).toHaveCount(1);
      } else {
        await expect(output).toBeVisible();
        await expect(output).toHaveText(JSON.stringify(value, null, 2) + '\n');
        await expect(page.locator('.sidebar-markdown pre')).toHaveCount(2); // input + output
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: test.info().outputPath(`sidebar-${width}-${sampleIndex}.png`) });
      await page.getByRole('button', { name: 'Close sidebar' }).click();
      await expect(page.locator('.sidebar-panel')).toHaveCount(0);
    }
  });
}
