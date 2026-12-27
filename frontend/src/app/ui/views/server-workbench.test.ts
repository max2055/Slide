import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupMounted, jsonResponse, mountLit } from '../../../testing/test-harness.ts';

vi.mock('../../../api/index.js', () => ({
  authFetch: vi.fn(async (url: string) => ({ ok: true, json: async () => (url === '/api/servers' ? [] : { credential_username: 'ops' }) })),
}));
import { authFetch } from '../../../api/index.js';
import './servers-page.js';
import './server-detail.js';

const osSelect = (page: any) =>
  ([...page.shadowRoot.querySelectorAll('app-form-field')].find((f: any) => f.label === '操作系统') as HTMLElement).querySelector('select')!;

describe('server workbench Phase 142 contract', () => {
  afterEach(() => cleanupMounted());

  it('offers all canonical supported Linux OS choices on create', async () => {
    const { el: page } = await mountLit<any>('servers-page');
    page._openAddDialog(); await page.updateComplete;
    const select = osSelect(page);
    expect([...select.options].map((o) => o.value)).toEqual(['kylin', 'rhel', 'centos', 'ubuntu', 'debian', 'rocky', 'almalinux', 'openeuler', 'anolis']);
    expect(select.value).toBe('centos');
  });

  it.each(['freebsd', ''])('retains original OS %j only while editing and permits supported choices', async (original) => {
    const { el: page } = await mountLit<any>('servers-page');
    await page._openEditDialog({ id: 7, host: '192.0.2.80', port: 22, label: '原标签', os_type: original, credential_type: 'password' });
    await page.updateComplete;
    const canonical = ['kylin', 'rhel', 'centos', 'ubuntu', 'debian', 'rocky', 'almalinux', 'openeuler', 'anolis'];
    const opts = () => [...osSelect(page).options].map((o) => o.value);
    expect([opts(), osSelect(page).value]).toEqual([[original, ...canonical], original]);
    for (const supported of ['kylin', 'rhel', 'centos', 'ubuntu']) {
      osSelect(page).value = supported; osSelect(page).dispatchEvent(new Event('change')); await page.updateComplete;
      expect([osSelect(page).value, opts()]).toEqual([supported, [original, ...canonical]]);
    }
    osSelect(page).value = original; osSelect(page).dispatchEvent(new Event('change')); await page.updateComplete;
    expect(osSelect(page).value).toBe(original);
    page._openAddDialog(); await page.updateComplete;
    expect(opts()).toEqual(canonical);
  });

  it('keeps identity, address, OS version and monitoring status independent in the shared inventory table', async () => {
    vi.mocked(authFetch).mockResolvedValueOnce(jsonResponse(['servers:view']))
      .mockResolvedValueOnce(jsonResponse([{ id: 5, host: 'server.fixture.invalid', port: 22, os_type: 'rhel', os_version: '8' }]));
    const { el: page } = await mountLit<any>('servers-page');
    await vi.waitFor(() => expect(page.shadowRoot.querySelector('resource-metrics-table')).toBeTruthy());
    const table = page.shadowRoot.querySelector('resource-metrics-table');
    await table.updateComplete;
    expect(Array.from(table.shadowRoot.querySelectorAll('th'), (c: any) => c.textContent.trim()))
      .toEqual(expect.arrayContaining(['主机名称', '地址', '系统版本', '监控状态']));
    expect(page.shadowRoot.querySelector('select[aria-label="Environment filter"]')).toBeTruthy();
    expect(page.shadowRoot.querySelector('select[aria-label="Database relation filter"]')).toBeTruthy();
  });

  it('enforces server-detail and servers-page source contracts', () => {
    const detail = fs.readFileSync(path.resolve(__dirname, './server-detail.ts'), 'utf8');
    expect(detail).not.toContain('/diagnostics`');
    expect(detail).toContain('/collect-diagnostics');
    for (const label of ['网络', '进程', '服务', '日志', '关联资源']) expect(detail).toContain(label);
    expect(detail).not.toContain('_viewAlerts');
    expect(detail).not.toMatch(/\{ key: ["']alerts["'], label: ["']告警["'] \}/);
    expect(detail).not.toContain('查看告警');

    const list = fs.readFileSync(path.resolve(__dirname, './servers-page.ts'), 'utf8');
    expect(list).toContain('_testServer');
    for (const pattern of [/_navigateToDetail\(srv\.id\)[\s\S]*>详情/, /_openEditDialog\(srv\)[\s\S]*>编辑/, /_testServer\(srv\)[\s\S]*>\$\{this\._testingServerId/, /_confirmDelete\(srv\)[\s\S]*>删除/]) {
      expect(list).toMatch(pattern);
    }
  });
});
