import { afterEach, expect, it, vi } from 'vitest';
import { SchemaManagementPage } from './schema-management.js';
import { authFetch } from '../../../api/index.js';

vi.mock('../../../api/index.js', () => ({ authFetch: vi.fn() }));
afterEach(() => { document.body.replaceChildren(); vi.resetAllMocks(); });

async function page() {
  const element = new SchemaManagementPage();
  vi.spyOn(element, 'firstUpdated').mockImplementation(() => {});
  element.instanceId = 1;
  document.body.append(element);
  await element.updateComplete;
  const state = element as any;
  state.loading = false;
  return state;
}

// Retired snapshot collection & diff write buttons must not render or POST to 410 routes.
it('omits retired snapshot collect/detect controls and gates live schema lookup on instance:query (Round-9 P2-2)', async () => {
  localStorage.setItem('permissions', JSON.stringify(['instance:view', 'schema:view', 'instance:query']));
  const element = await page();
  await element.updateComplete;
  const root: ShadowRoot = element.shadowRoot;
  const buttons = [...root.querySelectorAll('button')].map(btn => btn.textContent?.trim() ?? '');
  expect(buttons.some(text => text.includes('采集快照'))).toBe(false);
  expect(buttons.some(text => text.includes('检测变更'))).toBe(false);
  expect(root.textContent).toContain('持续表结构快照采集与历史变更检测写入已退役');

  const liveLink = root.querySelector('a.btn-primary') as HTMLAnchorElement | null;
  expect(liveLink).not.toBeNull();
  expect(liveLink!.textContent?.trim()).toBe('查看实时表结构');
  expect(liveLink!.getAttribute('href')).toContain('/sql-console?instanceId=1');

  const popStates: string[] = [];
  const onPopState = () => popStates.push(location.pathname + location.search);
  window.addEventListener('popstate', onPopState);
  try {
    liveLink!.click();
  } finally {
    window.removeEventListener('popstate', onPopState);
  }
  expect(popStates).toHaveLength(1);
  expect(popStates[0]).toContain('/sql-console?instanceId=1');
  expect(authFetch).not.toHaveBeenCalled();
  history.replaceState(null, '', '/');

  // Accounts without instance:query (even with sql:view or schema:view) must NOT see the live schema link.
  for (const perms of [['instance:view', 'schema:view', 'sql:view'], ['instance:view', 'schema:view']]) {
    document.body.replaceChildren();
    localStorage.setItem('permissions', JSON.stringify(perms));
    const restricted = await page();
    await restricted.updateComplete;
    expect(restricted.shadowRoot.querySelector('a.btn-primary')).toBeNull();
    expect(restricted.shadowRoot.textContent).toContain('instance:query');
  }
  localStorage.removeItem('permissions');
});

it('#558 renders unavailable size distinctly from measured zero', async () => {
  const element = await page();
  element.tableList = [
    { table_name: 'unknown', data_length: null, table_rows: 0, column_count: 1 },
    { table_name: 'empty', data_length: 0, table_rows: 0, column_count: 1 },
    { table_name: 'allocated', data_length: 131072, table_rows: 1, column_count: 1 },
  ];
  await element.updateComplete;
  const rows = [...element.shadowRoot.querySelectorAll('tbody tr')].map((r: any) => r.textContent);
  expect(rows.find((r: string) => r.includes('unknown'))).toContain('不可用');
  expect(rows.find((r: string) => r.includes('empty'))).toContain('0 B');
  expect(rows.find((r: string) => r.includes('allocated'))).toContain('128 KB');
});
