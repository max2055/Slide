import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.route('**/api/chat/greeting', (route) => route.fulfill({ json: { greeting: '你好' } }));
  await page.goto('/e2e/fixtures/chat-history.html');
  await expect(page.locator('chat-history-nav .tick')).toHaveCount(260);
});

for (const width of [1366, 1440, 1920]) {
  test(`MAX-640: earlier conversation button reaches the first user turn at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 1366 ? 768 : width === 1440 ? 900 : 1080 });
    await page.evaluate(() => {
      const fixture = (window as any).historyFixture;
      fixture.props.sessionKey = 'max-640';
      fixture.props.messages = Array.from({ length: 650 }, (_, index) => ({
        id: String(index), role: index === 0 ? 'system' : index % 2 ? 'user' : 'assistant',
        content: `历史消息 ${index}`,
      }));
      fixture.update();
    });
    const firstIndex = () => page.locator('[data-chat-turn]').first().getAttribute('data-chat-turn');
    const earlier = page.getByRole('button', { name: '查看更早对话', exact: true });
    await expect.poll(firstIndex).toBe('msg:449');
    for (const index of [249, 49, 1]) {
      await earlier.focus();
      await expect(earlier).toBeFocused();
      await page.keyboard.press('Enter');
      await expect.poll(firstIndex).toBe(`msg:${index}`);
      await expect(page.locator(`[data-chat-turn="msg:${index}"]`)).toBeInViewport();
    }
    await expect(earlier).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath(`max-640-first-turn-${width}.png`) });
    // Selecting the early third message must still offer the first turn.
    await page.locator('chat-history-nav .tick').nth(1).click();
    await expect.poll(firstIndex).toBe('msg:3');
    await earlier.click();
    await expect.poll(firstIndex).toBe('msg:1');
    await expect(earlier).toHaveCount(0);
    // A history starting at index zero also hides the button at its beginning.
    await page.evaluate(() => {
      const fixture = (window as any).historyFixture;
      fixture.props.sessionKey = 'max-640-zero';
      fixture.props.messages = fixture.props.messages.slice(1);
      fixture.update();
    });
    await page.locator('chat-history-nav .tick').first().click();
    await expect.poll(firstIndex).toBe('msg:1');
    await expect(earlier).toHaveCount(0);
  });
}

test('equal ticks expand near the pointer, preview without scrolling, and restore on leave', async ({ page }) => {
  const ticks = page.locator('chat-history-nav .tick');
  const thread = page.locator('.chat-thread');
  const top = await thread.evaluate((element) => element.scrollTop);
  await expect.poll(() => ticks.nth(0).evaluate((el) => getComputedStyle(el, '::before').width)).toBe('6px');
  expect(await ticks.first().evaluate(el => el.getBoundingClientRect().height)).toBe(10);
  expect(await ticks.first().evaluate(el => getComputedStyle(el, '::before').height)).toBe('2px');
  await ticks.nth(180).hover();
  await expect(page.getByRole('tooltip')).toContainText('第 181 轮');
  await expect.poll(() => ticks.nth(180).evaluate((el) => parseFloat(getComputedStyle(el, '::before').width))).toBe(26);
  const widths = await ticks.evaluateAll((elements) => [180, 181, 182, 183, 184].map((i) => parseFloat(getComputedStyle(elements[i], '::before').width)));
  expect(widths).toEqual([26, 20, 14, 10, 6]);
  expect(await thread.evaluate((el) => el.scrollTop)).toBe(top);
  await page.screenshot({ path: test.info().outputPath('history-hover.png') });
  await page.mouse.move(1000, 20);
  await expect(page.getByRole('tooltip')).toBeHidden();
  await expect.poll(() => ticks.nth(180).evaluate((el) => getComputedStyle(el, '::before').width)).toBe('6px');
});

test('old turns render on demand, highlight accurately, and streaming does not steal position', async ({ page }) => {
  await expect(page.locator('[data-chat-turn="msg:0"]')).toHaveCount(0);
  await page.locator('chat-history-nav .tick').first().click();
  const target = page.locator('[data-chat-turn="msg:0"]');
  await expect(target).toBeVisible();
  await expect(target).toHaveClass(/chat-history-highlight/);
  await expect(page.locator('[data-chat-turn]')).toHaveCount(100);
  const top = await page.locator('.chat-thread').evaluate((el) => el.scrollTop);
  await page.evaluate(() => (window as any).historyFixture.stream());
  await page.waitForTimeout(350);
  expect(await page.locator('.chat-thread').evaluate((el) => el.scrollTop)).toBe(top);
  await expect(page.getByText('新增流式回复', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '回到最新' }).click();
  await expect(page.locator('[data-chat-turn="msg:518"]')).toBeVisible();
  await expect(page.getByText('新增流式回复', { exact: true })).toBeVisible();
});

test('clicking a visible tick keeps the ruler still; manual transcript scrolling follows', async ({ page }) => {
  const ruler = page.locator('chat-history-nav nav');
  const ticks = page.locator('chat-history-nav .tick');
  // Wait for initial transcript measurement before positioning the ruler manually.
  await expect(ticks.nth(160)).toHaveAttribute('aria-current', 'true');
  await ruler.evaluate((el) => { el.scrollTop = 1100; });
  const before = await ruler.evaluate((el) => el.scrollTop);
  const target = await ticks.nth(115).boundingBox();
  expect(target).not.toBeNull();
  await page.mouse.click(target!.x + target!.width / 2, target!.y + target!.height / 2);
  await expect(page.locator('[data-chat-turn="msg:230"]')).toHaveClass(/chat-history-highlight/);
  await expect(ticks.nth(115)).toHaveAttribute('aria-current', 'true');
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await ruler.evaluate((el) => el.scrollTop)).toBe(before);

  await page.locator('.chat-thread').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(ticks.nth(214)).toHaveAttribute('aria-current', 'true');
  await expect.poll(() => ruler.evaluate((el) => el.scrollTop)).toBeGreaterThan(before);
});

test('manual scrolling updates the active tick; switching sessions clears preview and history selection', async ({ page }) => {
  await page.locator('chat-history-nav .tick').nth(180).click();
  await page.locator('.chat-thread').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(page.locator('chat-history-nav .tick[aria-current="true"]')).toHaveAttribute('aria-label', /第 260 轮/);
  await page.locator('chat-history-nav .tick').last().hover();
  await expect(page.getByRole('tooltip')).toBeVisible();
  await page.evaluate(() => (window as any).historyFixture.switchSession());
  await expect(page.locator('chat-history-nav .tick')).toHaveCount(1);
  await expect(page.getByRole('tooltip')).toBeHidden();
  await expect(page.locator('[data-chat-turn="msg:new-user"]')).toBeVisible();
});

test('keyboard navigation and preview remain within narrow dark viewports', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme-mode', 'dark'));
  const ticks = page.locator('chat-history-nav .tick');
  await ticks.nth(160).focus();
  await page.keyboard.press('End');
  await expect(ticks.last()).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(ticks.nth(258)).toBeFocused();
  await expect(page.getByRole('tooltip')).toBeVisible();
  const box = await page.getByRole('tooltip').boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  expect(box!.y + box!.height).toBeLessThanOrEqual(640);
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-chat-turn="msg:516"]')).toBeVisible();
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('dark');
  await page.screenshot({ path: test.info().outputPath('history-narrow.png') });
});


test('empty sessions hide the ruler and a pending jump cannot affect another session', async ({ page }) => {
  await page.locator('chat-history-nav .tick').first().focus();
  await page.evaluate(() => {
    const navigator = document.querySelector('chat-history-nav') as any;
    void navigator.navigate(navigator.turns[0]);
    (window as any).historyFixture.switchSession();
  });
  await expect(page.locator('[data-chat-turn="msg:new-user"]')).toBeVisible();
  await expect(page.locator('.chat-history-highlight')).toHaveCount(0);
  expect(await page.locator('.chat-thread').getAttribute('data-history-reading')).toBeNull();
  await page.evaluate(() => {
    const fixture = (window as any).historyFixture;
    fixture.props.messages = [];
    fixture.update();
  });
  await expect(page.locator('chat-history-nav')).toBeHidden();
});


test('sending a new question resets historical reading and restores the latest segment', async ({ page }) => {
  await page.locator('chat-history-nav .tick').first().click();
  await expect(page.locator('[data-chat-turn="msg:0"]')).toBeVisible();
  await page.evaluate(() => (window as any).historyFixture.send());
  await expect(page.locator('[data-chat-turn="msg:sent"]')).toBeVisible();
  await expect(page.locator('[data-chat-turn="msg:0"]')).toHaveCount(0);
  expect(await page.locator('.chat-thread').getAttribute('data-history-reading')).toBeNull();
});

test('the application shell wires transcript scrolling and return-to-latest callbacks', async ({ page }) => {
  await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
  // Production renderApp -> renderChat props, without starting a real transport.
  await page.evaluate(() => (window as any).historyFixture.mountShell());
  await expect(page.locator('chat-history-nav .tick')).toHaveCount(260);
  // Initial auto-scroll includes a deferred retry; let it finish before user scrolling.
  await expect.poll(() => page.evaluate(() => {
    const app = document.querySelector('history-fixture-shell') as any;
    return app.chatHasAutoScrolled && app.chatScrollFrame === null && app.chatScrollTimeout === null;
  })).toBe(true);
  await page.locator('.chat-thread').evaluate((el) => { el.scrollTop = 900; });
  await expect(page.getByRole('button', { name: '回到最新' })).toBeVisible();
  await page.locator('chat-history-nav .tick').first().click();
  await expect(page.locator('[data-chat-turn="msg:0"]')).toBeVisible();
  await page.getByRole('button', { name: '回到最新' }).click();
  await expect(page.locator('[data-chat-turn="msg:518"]')).toBeVisible();
  await expect.poll(() => page.locator('.chat-thread').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(5);
});


test('a short ruler stays centered and stationary on the first history click', async ({ page }) => {
  await page.evaluate(() => {
    const fixture = (window as any).historyFixture;
    fixture.props.messages = fixture.props.messages.slice(0, 18);
    fixture.update();
  });
  const ticks = page.locator('chat-history-nav .tick');
  await expect(ticks).toHaveCount(9);
  await expect.poll(async () => {
    const host = await page.locator('chat-history-nav').boundingBox();
    const first = await ticks.first().boundingBox();
    const last = await ticks.last().boundingBox();
    return Math.abs((first!.y + last!.y + last!.height) / 2 - (host!.y + host!.height / 2));
  }).toBeLessThan(2);
  await ticks.nth(4).hover();
  await expect(page.getByRole('tooltip')).toContainText('第 5 轮');
  const before = await ticks.nth(4).boundingBox();
  const threadBefore = await page.locator('.chat-thread').boundingBox();
  await ticks.nth(4).click();
  await expect(page.getByRole('button', { name: '回到最新' })).toBeVisible();
  await expect(page.locator('[data-chat-turn="msg:8"]')).toHaveClass(/chat-history-highlight/);
  await expect.poll(async () => (await ticks.nth(4).boundingBox())!.y).toBeCloseTo(before!.y, 0);
  expect((await page.locator('.chat-thread').boundingBox())!.height).toBeCloseTo(threadBefore!.height, 0);
  await page.getByRole('button', { name: '回到最新' }).click();
  await expect(page.getByRole('button', { name: '回到最新' })).toBeHidden();
  expect((await ticks.nth(4).boundingBox())!.y).toBeCloseTo(before!.y, 0);
});

test('opening and switching conversations wait for history and land on the latest message', async ({ page }) => {
  await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
  await page.evaluate(() => (window as any).historyFixture.mountShell(true));
  // Let the loading frame finish before data arrives, just as with a slow history request.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(() => {
    const app = document.querySelector('history-fixture-shell') as any;
    app.chatMessages = (window as any).historyFixture.props.messages;
    app.chatLoading = false;
  });
  const distanceFromBottom = () => page.locator('.chat-thread').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(distanceFromBottom).toBeLessThan(5);
  await expect(page.locator('[data-chat-turn="msg:518"]')).toBeInViewport();
  await page.locator('chat-history-nav .tick').first().click();
  await expect(page.locator('[data-chat-turn="msg:0"]')).toBeInViewport();
  await page.evaluate(() => {
    const app = document.querySelector('history-fixture-shell') as any;
    app.resetChatScroll();
    app.sessionKey = 'shell-second';
    app.chatMessages = [];
    app.chatLoading = true;
  });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(() => {
    const app = document.querySelector('history-fixture-shell') as any;
    app.chatMessages = (window as any).historyFixture.props.messages.slice(0, 18);
    app.chatLoading = false;
  });
  await expect.poll(distanceFromBottom).toBeLessThan(5);
  await expect(page.locator('[data-chat-turn="msg:16"]')).toBeInViewport();
  await expect(page.getByRole('button', { name: '回到最新' })).toBeHidden();
  // A subsequent stream must not pull the user away from an explicitly selected old turn.
  await page.locator('chat-history-nav .tick').first().click();
  await expect(page.locator('[data-chat-turn="msg:0"]')).toBeInViewport();
  const before = await page.locator('.chat-thread').evaluate((el) => el.scrollTop);
  await page.evaluate(() => { (document.querySelector('history-fixture-shell') as any).chatStream = '继续输出'; });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await page.locator('.chat-thread').evaluate((el) => el.scrollTop)).toBe(before);
});

for (const edge of ['first', 'last'] as const) {
  test(`leaving the ${edge} tick into the centered ruler's blank space clears hover`, async ({ page }) => {
    await page.evaluate(() => {
      const fixture = (window as any).historyFixture;
      fixture.props.messages = fixture.props.messages.slice(0, 18);
      fixture.update();
    });
    const ticks = page.locator('chat-history-nav .tick');
    await expect(ticks).toHaveCount(9);
    const tick = edge === 'first' ? ticks.first() : ticks.last();
    await tick.hover();
    await expect(page.getByRole('tooltip')).toBeVisible();
    const bounds = await tick.boundingBox();
    await page.mouse.move(bounds!.x + bounds!.width / 2, edge === 'first' ? bounds!.y - 4 : bounds!.y + bounds!.height + 4);
    await expect(page.getByRole('tooltip')).toBeHidden();
    await expect(page.locator('chat-history-nav .tick[data-hovered]')).toHaveCount(0);
    await expect.poll(() => tick.evaluate(el => getComputedStyle(el, '::before').width)).toBe('6px');
    // Returning to the same end tick should immediately reopen the preview.
    await tick.hover();
    await expect(page.getByRole('tooltip')).toBeVisible();
  });
}

test('manual scroll back to latest auto-hides return-to-latest button', async ({ page }) => {
  await page.evaluate(() => {
    const fixture = (window as any).historyFixture;
    fixture.props.messages = fixture.props.messages.slice(0, 24);
    fixture.update();
  });
  const ticks = page.locator('chat-history-nav .tick');
  await expect(ticks).toHaveCount(12);
  await ticks.first().click();
  await expect(page.getByRole('button', { name: '回到最新' })).toBeVisible();
  // Click releases pointer focus so Shift never triggers a focus box on the tick.
  await page.keyboard.press('Shift');
  await expect(ticks.first()).not.toBeFocused();
  // Manually scrolling back to the bottom of the tail conversation auto-hides 回到最新.
  await page.locator('.chat-thread').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(page.getByRole('button', { name: '回到最新' })).toBeHidden();
});

test('preview card stays open when moving mouse onto it and supports copying text', async ({ page }) => {
  await page.evaluate(() => {
    const fixture = (window as any).historyFixture;
    fixture.props.messages = fixture.props.messages.slice(0, 18);
    fixture.update();
    (window as any).__copiedText = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { (window as any).__copiedText = text; } },
    });
  });
  const tick = page.locator('chat-history-nav .tick').nth(2);
  await tick.hover();
  const card = page.getByRole('tooltip');
  await expect(card).toBeVisible();
  const tickBox = await tick.boundingBox();
  const cardBox = await card.boundingBox();
  // Card is vertically centered on the hovered tick.
  expect(Math.abs((tickBox!.y + tickBox!.height / 2) - (cardBox!.y + cardBox!.height / 2))).toBeLessThan(4);
  // Diagonal move across the tick-to-card corridor must keep the card open.
  await page.mouse.move(cardBox!.x - 6, cardBox!.y + cardBox!.height - 8);
  await expect(card).toBeVisible();
  await page.mouse.move(cardBox!.x + 20, cardBox!.y + 20);
  await page.waitForTimeout(120);
  await expect(card).toBeVisible();
  const copyBtn = card.getByRole('button', { name: '复制内容' });
  await copyBtn.click();
  await expect(card.getByRole('button', { name: '已复制' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__copiedText)).toContain('第 3 轮');
  // Leaving the card past its right edge closes it.
  await page.mouse.move(cardBox!.x + cardBox!.width + 40, cardBox!.y + 20);
  await expect(card).toBeHidden();
});

test('verified managed-object and alert chips render above footer and dispatch slide-navigate', async ({ page }) => {
  await page.evaluate(() => {
    const fixture = (window as any).historyFixture;
    const now = Date.now();
    (window as any).__navEvents = [];
    window.addEventListener('slide-navigate', (e: Event) => {
      (window as any).__navEvents.push((e as CustomEvent).detail);
    });
    const mkDoc = (id: string, parts: unknown[]) => ({
      version: 1,
      id,
      role: 'assistant',
      source: 'fact',
      status: 'completed',
      durable: { kind: 'mysql', reference: id },
      legacy: { id, role: 'assistant', content: '' },
      parts,
    });
    fixture.props.messages = [
      { id: 'u-res', role: 'user', timestamp: now - 5000, content: '巡检一下纳管对象和活跃告警' },
      {
        id: 'a-res',
        role: 'assistant',
        timestamp: now - 2000,
        content: '',
        usage: { prompt_tokens: 12000, completion_tokens: 420 },
        messageParts: mkDoc('a-res', [
          {
            id: 'a-res/tool/1',
            type: 'tool_call',
            source: 'fact',
            status: 'completed',
            generation: 'ended',
            durable: { kind: 'mysql', reference: 'a-res' },
            call: { id: 'c1', type: 'function', function: { name: 'list_database_instances', arguments: '{}' } },
            tool: {
              toolCallId: 'c1',
              name: 'list_database_instances',
              phase: 'persisted',
              occurredAt: now - 4500,
              outcome: 'ok',
              preview: {
                kind: 'json',
                truncated: false,
                text: JSON.stringify({
                  success: true,
                  data: [{ id: 1, name: 'mysql3306', db_type: 'mysql', host: 'localhost', port: 3306 }],
                }),
              },
            },
          },
          {
            id: 'a-res/tool/2',
            type: 'tool_call',
            source: 'fact',
            status: 'completed',
            generation: 'ended',
            durable: { kind: 'mysql', reference: 'a-res' },
            call: { id: 'c2', type: 'function', function: { name: 'list_server_instances', arguments: '{}' } },
            tool: {
              toolCallId: 'c2',
              name: 'list_server_instances',
              phase: 'persisted',
              occurredAt: now - 4200,
              outcome: 'ok',
              preview: {
                kind: 'json',
                truncated: false,
                text: JSON.stringify({
                  success: true,
                  data: [{ id: 6, host: '172.16.51.128', label: '麒麟 Linux', os_type: 'kylin' }],
                }),
              },
            },
          },
          {
            id: 'a-res/tool/3',
            type: 'tool_call',
            source: 'fact',
            status: 'completed',
            generation: 'ended',
            durable: { kind: 'mysql', reference: 'a-res' },
            call: { id: 'c3', type: 'function', function: { name: 'list_resources', arguments: '{}' } },
            tool: {
              toolCallId: 'c3',
              name: 'list_resources',
              phase: 'persisted',
              occurredAt: now - 3900,
              outcome: 'ok',
              preview: {
                kind: 'json',
                truncated: false,
                text: JSON.stringify({
                  success: true,
                  data: {
                    items: [{ resource: { type: 'network_device', id: 3 }, label: 'core-sw-01' }],
                  },
                }),
              },
            },
          },
          {
            id: 'a-res/tool/4',
            type: 'tool_call',
            source: 'fact',
            status: 'completed',
            generation: 'ended',
            durable: { kind: 'mysql', reference: 'a-res' },
            call: { id: 'c4', type: 'function', function: { name: 'list_active_alerts', arguments: '{}' } },
            tool: {
              toolCallId: 'c4',
              name: 'list_active_alerts',
              phase: 'persisted',
              occurredAt: now - 3600,
              outcome: 'ok',
              preview: {
                kind: 'json',
                truncated: false,
                text: JSON.stringify({
                  success: true,
                  data: { total: 1, alerts: [{ id: 12, title: '连接数偏高' }] },
                }),
              },
            },
          },
          {
            id: 'a-res/text/1',
            type: 'text',
            source: 'fact',
            status: 'completed',
            generation: 'ended',
            durable: { kind: 'mysql', reference: 'a-res' },
            text: '巡检结论：MySQL 实例 (id=1) 运行正常，服务器 麒麟 Linux (#6) 磁盘使用率 37%，core-sw-01 存在告警 #12；不涉及未核验的实例 #999。',
          },
        ]),
      },
    ];
    fixture.update();
  });

  // Process section stays folded and contains zero back-link rows.
  await expect(page.locator('.dsh-turn-block__process .chat-link-row')).toHaveCount(0);
  const linkRow = page.locator('.dsh-turn-block__answer .chat-link-row');
  await expect(linkRow).toBeVisible();
  const chips = linkRow.locator('.chat-link-btn');
  await expect(chips).toHaveCount(4);
  await expect(chips.nth(0)).toContainText('mysql3306');
  await expect(chips.nth(0)).toContainText('#1');
  await expect(chips.nth(1)).toContainText('麒麟 Linux');
  await expect(chips.nth(1)).toContainText('#6');
  await expect(chips.nth(2)).toContainText('core-sw-01');
  await expect(chips.nth(2)).toContainText('#3');
  await expect(chips.nth(3)).toContainText('告警');
  await expect(chips.nth(3)).toContainText('#12');

  // Link row is positioned directly above the standalone assistant footer.
  const linkBox = await linkRow.boundingBox();
  const footerBox = await page.locator('.dsh-turn-block__answer .chat-group-footer--assistant').boundingBox();
  expect(linkBox!.y + linkBox!.height).toBeLessThanOrEqual(footerBox!.y);

  for (let i = 0; i < 4; i++) {
    await chips.nth(i).click();
  }
  expect(await page.evaluate(() => (window as any).__navEvents)).toEqual([
    { tab: 'instance-detail', id: 1 },
    { tab: 'server-detail', serverId: 6 },
    { tab: 'network-device-detail', networkDeviceId: 3 },
    { tab: 'alerts', alertId: 12 },
  ]);
});
