import { expect, test, type Page } from '@playwright/test';

const at = '2026-11-21T00:00:00.000Z';
const template = { template_id:'tpl-linux', name:'Linux 服务器', revision:1, current_published_version:1 };
const item = { item_id:'uptime', version:1, display_name:'系统运行时长', canonical_metric:{id:'linux.uptime.seconds',semantic_version:'1.0.0'}, unit:'s', dimensions:{} };
const aggregate = {
  items:[{item_id:'uptime',version:1}], parameters:{defaults:{interval_ms:20000},schema:{}}, triggers:[],
  discovery_rules:[{rule_id:'filesystems',name:'挂载点发现',item_ids:['uptime'],max_instances:10,lost_after_ms:60000,retire_after_ms:3600000}],
};
const current = { template_id:'tpl-linux', version:1, published_at:at, aggregate, items:[item] };

async function setup(page: Page, monitoringCutover = false) {
  await page.addInitScript(() => {
    localStorage.setItem('token', `fixture.${btoa(JSON.stringify({ userId:1,sessionVersion:1 }))}.fixture`);
    localStorage.setItem('permissions', '["*"]');
    localStorage.setItem('slide.i18n.locale', 'zh-CN');
  });
  await page.routeWebSocket('**/agent-ws', socket => socket.onMessage(message => {
    if (JSON.parse(String(message)).type === 'auth') socket.send(JSON.stringify({type:'auth_ok'}));
  }));
  await page.route('**/__slide/control-ui-config.json', route => route.fulfill({json:{}}));
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith('/api/')) return route.fallback();
    if (path === '/api/auth/permissions') return route.fulfill({json:['*']});
    if (path === '/api/monitoring/hertzbeat/capabilities') return route.fulfill({ json: { monitoringCutover } });
    if (path === '/api/monitoring/hertzbeat/events') return route.fulfill({ json: {
      enabled: true, lastSuccessAt: Date.parse(at), upstreamStatus: 'fresh', nextOffset: null,
      items: [{ id: 7, kind: 'alert', title: 'HertzBeat 当前告警', status: 'firing', startedAt: Date.parse(at),
        endedAt: null, lastSeenAt: Date.parse(at), resource: { type: 'server', id: 8 }, severity: 'critical' }],
    } });
    if (path === '/api/alerts') return route.fulfill({ json: { items: [], total: 0 } });
    if (path === '/api/platform/system-events') return route.fulfill({ json: { truncated: false, items: [{
      eventId: 'platform-fixture', component: 'api', occurredAt: at, summary: '待排查的平台异常',
      disposition: 'suppressed', investigationId: null,
    }] } });
    if (path.endsWith('/library')) return route.fulfill({json:{ can_manage:true,templates:[
      {template,builtin:false,resource_types:['server'],item_count:1,trigger_count:0,discovery_count:1},
      {template:{...template,template_id:'tpl-mysql',name:'MySQL 数据库'},builtin:true,resource_types:['instance'],
        item_count:1,trigger_count:0,discovery_count:0},
    ] }});
    if (path.endsWith('/editor')) return route.fulfill({json:{template,current,can_manage:true,builtin:false,
      items:[item],versions:[current],draft:{revision:1,aggregate},
      retention:{mode:'apply',history_ms:2592000000,trends_ms:31536000000,by_value_type:[]}}});
    return route.fulfill({json:{}});
  });
}

test('HertzBeat cutover retains current alerts and platform diagnostics while retiring the template menu', async ({ page }) => {
  await setup(page, true);
  const requested: string[] = [];
  page.on('request', request => requested.push(new URL(request.url()).pathname));
  await page.goto('/alerts');
  const center = page.locator('event-center-page');
  await expect(center.getByRole('link', { name: 'HertzBeat 当前告警' })).toBeVisible();
  await expect(center.getByRole('tab', { name: '平台异常' })).toHaveCount(0);
  await page.goto('/health?view=health&section=internal-events');
  await expect(page.getByRole('heading', { name: '内部异常记录' })).toBeVisible();
  await expect(page.locator('system-events-page').getByText('待排查的平台异常', { exact: true })).toBeVisible();
  await page.goto('/settings/monitoring/metrics');
  const settings = page.locator('settings-shell');
  await expect(settings.getByText('监控配置由监控系统管理')).toBeVisible();
  await expect(settings.getByRole('button', { name: '监控模板', exact: true })).toHaveCount(0);
  await expect(settings.getByRole('button', { name: '分析策略', exact: true })).toBeVisible();
  await page.goto('/metric-registry');
  await expect(page.locator('metric-settings').getByText('监控配置由监控系统管理')).toBeVisible();
  expect(requested).not.toContain('/api/metrics/templates/library');
});

test('template creation and copy share footer order, validation and focus recovery', async ({ page }) => {
  await setup(page);
  let writes = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.includes('/templates')) writes++;
  });
  await page.goto('/settings/monitoring/metrics');
  const templates = page.locator('template-library');
  for (const [triggerName, dialogName, submitName] of [
    ['新建模板', '新建模板', '创建模板'],
    ['克隆', '克隆模板', '创建副本'],
  ]) {
    if (triggerName === '克隆') await templates.getByRole('button', { name: 'Linux 服务器 自动发现' }).click();
    const trigger = templates.getByRole('button', { name: triggerName, exact: true });
    const modal = templates.getByRole('dialog', { name: dialogName, exact: true });
    const dialog = templates.locator('app-dialog').filter({ has: page.getByRole('dialog', { name: dialogName, exact: true }) });
    const field = dialog.getByRole('textbox', { name: '新模板名称' });
    const cancel = dialog.getByRole('button', { name: '取消', exact: true });
    const submit = dialog.getByRole('button', { name: submitName, exact: true });

    await trigger.click();
    await expect(field).toBeFocused();
    await field.fill('   ');
    await expect(submit).toBeDisabled();
    await field.press('Enter');
    await expect(modal).toBeVisible();
    await field.fill('验收模板');
    await expect(submit).toBeEnabled();
    await page.keyboard.press('Tab');
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(submit).toBeFocused();
    expect((await cancel.boundingBox())!.x).toBeLessThan((await submit.boundingBox())!.x);
    expect(await submit.evaluate(button => (button as HTMLButtonElement).form?.id)).toBe('template-name-form');
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();
    await expect(trigger).toBeFocused();

    await trigger.press('Enter');
    await cancel.click();
    await expect(modal).toBeHidden();
    await expect(trigger).toBeFocused();
  }
  expect(writes).toBe(0);
});

test('an unavailable collector stays visible without blocking the template library', async ({ page }) => {
  await setup(page);
  const legacyTemplate = { ...template, template_id: 'tpl-postgresql', name: 'PostgreSQL 16 by ODBC', current_published_version: 8 };
  const legacyItem = { ...item, display_name: '数据库运行时长' };
  const legacyAggregate = { ...aggregate, parameters: { defaults: {}, schema: {} }, discovery_rules: [] };
  const legacyVersion = { ...current, template_id: legacyTemplate.template_id, version: 8,
    aggregate: legacyAggregate, items: [legacyItem] };
  const unavailable = [{ id: 'postgresql-diagnostics', version: '1.2.0' }];
  await page.route('**/api/metrics/templates/library', route => route.fulfill({ json: { can_manage: true, templates: [
    { template: legacyTemplate, builtin: false, resource_types: ['instance'], item_count: 1, trigger_count: 0, discovery_count: 0,
      unavailable_releases: unavailable },
    { template, builtin: false, resource_types: ['server'], item_count: 1, trigger_count: 0, discovery_count: 1 },
  ] } }));
  await page.route('**/api/metrics/templates/tpl-postgresql/editor', route => route.fulfill({ json: {
    template: legacyTemplate, current: legacyVersion, can_manage: true, builtin: false,
    items: [legacyItem], versions: [legacyVersion], draft: { revision: 8, aggregate: legacyAggregate },
    default_interval_ms: null, unavailable_releases: unavailable,
    retention: { mode: 'off', history_ms: 2592000000, trends_ms: 31536000000, by_value_type: [] },
  } }));
  await page.goto('/settings/monitoring/metrics');
  const templates = page.locator('template-library');
  const legacy = templates.getByRole('row').filter({ hasText: legacyTemplate.name });
  await expect(legacy.getByText('采集包不可用', { exact: true })).toBeVisible();
  await expect(legacy.getByText('postgresql-diagnostics@1.2.0', { exact: true })).toBeVisible();
  const healthy = templates.getByRole('row').filter({ hasText: template.name });
  await expect(healthy.getByText('已就绪', { exact: true })).toBeVisible();

  await legacy.getByRole('button', { name: legacyTemplate.name, exact: true }).click();
  await expect(templates.getByRole('heading', { name: legacyTemplate.name, exact: true })).toBeVisible();
  await expect(templates.getByRole('status').filter({ hasText: 'postgresql-diagnostics@1.2.0' })).toBeVisible();
  await expect(templates.getByText('模板默认采集周期 · 待确认', { exact: true })).toBeVisible();
  await expect(templates.getByText(legacyItem.display_name, { exact: true })).toBeVisible();
  await templates.getByRole('button', { name: '编辑', exact: true }).click();
  const period = templates.getByRole('spinbutton', { name: '采集周期（秒）', exact: true });
  await expect(period).toHaveValue('');
  await expect(period).toHaveAttribute('placeholder', '待确认');
  await templates.getByRole('button', { name: '‹ 返回监控模板', exact: true }).click();
  await expect(legacy.getByRole('button', { name: legacyTemplate.name, exact: true })).toBeFocused();
});

for (const [width,height] of [[1366,768],[1440,900],[1920,1080]]) {
  test(`template list and detail at ${width} × ${height}`, async ({page}) => {
    await page.setViewportSize({width,height});
    await setup(page);
    await page.goto('/settings/monitoring/metrics?view=policies');
    await expect(page).toHaveURL(/\/settings\/monitoring\/metrics$/);
    const templates = page.locator('template-library');
    await expect(templates.getByRole('heading',{name:'监控模板',exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'监控模板',exact:true})).toBeVisible();
    await expect(templates.getByRole('button',{name:'新建模板'})).toBeInViewport();
    await expect(page.getByRole('tab',{name:/指标目录|采集策略|变更审计/})).toHaveCount(0);
    await expect(templates.locator('template-governance')).toHaveCount(0);

    await templates.getByLabel('资源类型').selectOption('server');
    await expect(templates.getByRole('button',{name:'MySQL 数据库'})).toHaveCount(0);
    await templates.getByRole('button',{name:'Linux 服务器 自动发现'}).click();
    await expect(templates.getByRole('heading',{name:'Linux 服务器'})).toBeVisible();
    await expect(templates.getByRole('tab',{name:'自动发现 1'})).toHaveAttribute('aria-selected','true');
    await expect(templates.getByText('挂载点发现',{exact:true})).toBeVisible();
    await expect(templates.getByText('模板默认采集周期 · 20 秒',{exact:true})).toBeVisible();
    await templates.getByRole('tab',{name:'监控项 1',exact:true}).click();
    const itemRow = templates.getByRole('row').filter({hasText:'系统运行时长'});
    await expect(itemRow.getByText('使用默认周期',{exact:true})).toBeVisible();
    await expect(itemRow.getByText('平台默认 · 30 天',{exact:true})).toBeVisible();
    await expect(itemRow.getByText('平台默认 · 365 天',{exact:true})).toBeVisible();
    await expect(templates.getByRole('button',{name:'克隆',exact:true})).toBeInViewport();
    await expect(templates.getByLabel('模板名称',{exact:true})).toHaveCount(0);

    await templates.getByRole('button',{name:'编辑',exact:true}).click();
    await templates.getByLabel('采集周期（秒）').fill('30');
    await templates.getByRole('button',{name:'‹ 返回监控模板',exact:true}).click();
    await expect(templates.getByRole('dialog',{name:'放弃未保存修改？'})).toBeVisible();
    await templates.getByRole('button',{name:'放弃修改',exact:true}).click();
    await expect(templates.getByRole('button',{name:'Linux 服务器',exact:true})).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
