import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse } from '../../../testing/test-harness.ts';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
import './instance-host-field.js';

type HostEl = HTMLElement & { value: Array<{ serverId: number; role: string }> | null; error: string | null; updateComplete: Promise<unknown> };
const settle = async (el: HostEl) => { await el.updateComplete; await new Promise(r => setTimeout(r, 0)); await el.updateComplete; };
async function mount(value: HostEl['value'] = [], error: string | null = null) {
  const el = document.createElement('instance-host-field') as HostEl;
  el.value = value; if (error !== null) el.error = error;
  const changes: unknown[] = []; el.addEventListener('instance-host-change', e => changes.push((e as CustomEvent).detail));
  document.body.append(el); await settle(el);
  return { el, changes };
}

describe('instance-host-field', () => {
  beforeEach(() => {
    authFetch.mockReset().mockResolvedValue(jsonResponse([
      { id: 7, host: 'db-a.internal', port: 22, label: 'DB A', os_type: 'RHEL 8', status: 'online', collection_enabled: true },
      { id: 8, host: 'db-b.internal', port: 22, label: null, os_type: 'Linux', status: 'offline', collection_enabled: true },
      { id: 9, host: 'win.internal', port: 5985, label: 'Windows', os_type: 'Windows Server 2022', status: 'online', collection_enabled: true },
    ]));
  });
  afterEach(() => document.body.replaceChildren());

  it('filters Linux hosts silently, emits host/role edits for single and multiple hosts, and separates unknown errors', async () => {
    const { el, changes } = await mount([]);
    expect([authFetch.mock.calls[0][0], el.shadowRoot!.querySelectorAll('input[type="checkbox"]').length, el.shadowRoot!.textContent!.includes('Windows'), changes.length]).toEqual(['/api/servers', 2, false, 0]);

    el.shadowRoot!.querySelector<HTMLInputElement>('input[value="7"]')!.click(); await el.updateComplete;
    expect(changes).toEqual([{ hosts: [{ serverId: 7, role: 'standalone' }] }]);
    const r7 = el.shadowRoot!.querySelector<HTMLSelectElement>('select[data-server-id="7"]')!;
    r7.value = 'primary'; r7.dispatchEvent(new Event('change', { bubbles: true })); await el.updateComplete;
    expect(changes.at(-1)).toEqual({ hosts: [{ serverId: 7, role: 'primary' }] });

    el.shadowRoot!.querySelector<HTMLInputElement>('input[value="8"]')!.click(); await el.updateComplete;
    expect([[...el.shadowRoot!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].filter(c => c.checked).length, el.shadowRoot!.querySelectorAll('select[data-server-id]').length]).toEqual([2, 2]);
    const r8 = el.shadowRoot!.querySelector<HTMLSelectElement>('select[data-server-id="8"]')!;
    r8.value = 'replica'; r8.dispatchEvent(new Event('change', { bubbles: true }));
    expect(changes.at(-1)).toEqual({ hosts: [{ serverId: 7, role: 'primary' }, { serverId: 8, role: 'replica' }] });
    el.remove();

    // Unknown relation keeps error + reload without checkboxes
    const err = await mount(null, '关联关系加载失败');
    const reloads = vi.fn(); err.el.addEventListener('instance-host-reload', reloads);
    expect([err.el.shadowRoot!.textContent!.includes('关联关系加载失败'), err.el.shadowRoot!.querySelector('input[type="checkbox"]')]).toEqual([true, null]);
    err.el.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="reload"]')!.click();
    expect([reloads.mock.calls.length, err.changes.length]).toEqual([1, 0]);
  });

  // MAX-612 / #648: inspect the DOM on the first appearance after async host loading.
  it.each([
    ['standalone', '独立节点'], ['primary', '主节点'], ['replica', '副本'],
    ['shard', '分片'], ['arbiter', '仲裁节点'], ['unknown', '未知角色'],
  ])('first displays the saved %s role without changing the mapping', async (role, label) => {
    const { el, changes } = await mount([{ serverId: 7, role }]);
    const sel = el.shadowRoot!.querySelector<HTMLSelectElement>('select')!;
    expect([sel.value, sel.selectedOptions[0].textContent, el.value, changes.length]).toEqual([role, label, [{ serverId: 7, role }], 0]);
    el.value = [{ serverId: 7, role: role === 'primary' ? 'replica' : 'primary' }]; await el.updateComplete;
    expect([sel.value, changes.length]).toEqual([el.value[0].role, 0]);
  });
});
