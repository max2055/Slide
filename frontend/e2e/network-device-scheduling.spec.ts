import { expect, test } from '@playwright/test';
import { expectNoOverflow, mountHarness } from './fixtures/app-fixture.ts';

for (const width of [390, 1280]) for (const canBackup of [true, false]) {
  test(`Chinese device detail and persistent backup settings at ${width}px (${canBackup ? 'backup permission' : 'read only'})`, { tag: width === 390 ? ['@visual-compat'] : [] }, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript((b) => localStorage.setItem('permissions', JSON.stringify(b ? ['network_devices:view', 'network_devices:backup'] : ['network_devices:view'])), canBackup);
    let schedule = { enabled: true, dailyTime: '00:00', timeZone: 'Asia/Shanghai', lastRun: null };
    const writes: unknown[] = [];
    await page.route('**/api/metrics/latest', (r) => {
      const resource = { type: 'network_device', id: 7 }, at = '2026-09-18T00:00:00Z';
      expect(r.request().postDataJSON()).toEqual(resource);
      return r.fulfill({ json: { resource, evaluated_at: at, metrics: [{ definition: { id: 'network_device.cpu.utilization_percent', semantic_version: '1.0.0', kind: 'gauge', value_type: 'float64', unit: '%', meaning: '设备 CPU 使用率' }, state: 'available', series: [{ dimensions: {}, observed_at: at, value: { encoding: 'float64', value: 25 }, unit: '%', quality: { status: 'good' }, freshness: 'fresh', accuracy: 'exact' }] }] } });
    });
    await page.route('**/api/resources/network-device/7/hertzbeat/metrics', (r) => r.fulfill({ status: 404 }));
    await page.route('**/api/network-devices/7**', (r) => {
      const p = new URL(r.request().url()).pathname;
      if (p.endsWith('/backup-schedule')) { if (r.request().method() === 'PUT') { const input = r.request().postDataJSON(); writes.push(input); schedule = { ...schedule, ...input }; } return r.fulfill({ json: schedule }); }
      if (p.endsWith('/metrics')) return r.fulfill({ json: { metrics: [{ metricId: 'device_cpu_percent', value: 25, quality: 'good' }] } });
      if (p.endsWith('/interfaces')) return r.fulfill({ json: { interfaces: [] } });
      if (p.endsWith('/relations')) return r.fulfill({ json: { relations: [] } });
      if (p.endsWith('/config-backups')) return r.fulfill({ json: { backups: [] } });
      return r.fulfill({ json: { id: 7, name: '测试交换机', host: '192.0.2.7', snmp_port: 161, vendor: 'cisco', status: 'online', collection_enabled: true, hasSshCredential: true } });
    });
    await mountHarness(page, '/network-schedule-fixture', '<network-device-detail deviceid="7"></network-device-detail>', 'views/network-device-detail', { head: '<meta name="viewport" content="width=device-width, initial-scale=1">' });
    await expect(page.getByRole('heading', { name: '测试交换机' })).toBeVisible();
    await expect(page.getByRole('tab', { name: '监控数据', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('hertzbeat-kpi-summary')).toBeVisible();
    await page.getByRole('tab', { name: '配置备份', exact: true }).click();
    await expect(page.getByLabel('每日执行时间', { exact: true })).toHaveValue('00:00');
    await expect(page.getByLabel('启用每日定时备份')).toBeChecked();
    if (!canBackup) {
      await expect(page.getByLabel('每日执行时间', { exact: true })).toBeDisabled();
      await expect(page.getByLabel('启用每日定时备份')).toBeDisabled();
      await expect(page.getByRole('button', { name: '保存定时设置' })).toBeDisabled();
      await expect(page.getByRole('button', { name: '立即备份', exact: true })).toBeDisabled();
      expect(writes).toEqual([]); return;
    }
    await expect(page.getByLabel('每日执行时间', { exact: true })).toBeEnabled();
    await page.getByLabel('每日执行时间', { exact: true }).fill('03:45');
    await page.getByLabel('启用每日定时备份').uncheck();
    await page.getByRole('button', { name: '保存定时设置' }).click();
    await expect.poll(() => writes).toEqual([{ enabled: false, dailyTime: '03:45' }]);
    await page.reload(); await page.getByRole('tab', { name: '配置备份', exact: true }).click();
    await expect(page.getByLabel('每日执行时间', { exact: true })).toHaveValue('03:45');
    await expect(page.getByLabel('启用每日定时备份')).not.toBeChecked();
    await expectNoOverflow(page);
    await page.screenshot({ path: testInfo.outputPath('network-backup-settings.png'), fullPage: true });
    const interfacesTab = page.getByRole('tab', { name: '接口', exact: true });
    await interfacesTab.click();
    await expect(interfacesTab).toHaveClass(/active/); await expect(interfacesTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tab', { name: '监控数据', exact: true })).toHaveAttribute('aria-selected', 'false');
    await expect(page.getByText('设备没有已保存的接口记录', { exact: true })).toBeVisible();
    await expect(page.getByText(/显示 0 \/ 0 个已保存接口/)).toBeVisible();
    await expect(page.getByLabel('接口名称或别名', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: '关联资源', exact: true }).click();
    await expect(page.getByText('暂无关联资源', { exact: true })).toBeVisible();
  });
}
