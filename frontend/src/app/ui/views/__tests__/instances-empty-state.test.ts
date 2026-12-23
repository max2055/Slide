import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../../../api/index.js', () => ({ authFetch: vi.fn(async () => ({ ok: true, json: async () => [] })) }));
import '../instances-db.js';
afterEach(() => document.body.replaceChildren());
it('keeps the create action and resource headers accessible for an empty inventory', async () => {
  const page = document.createElement('instances-page') as any; document.body.append(page);
  await vi.waitFor(() => expect(page.shadowRoot.querySelector('resource-metrics-table')).not.toBeNull());
  const table = page.shadowRoot.querySelector('resource-metrics-table'); await table.updateComplete;
  expect(table.shadowRoot.querySelectorAll('thead')).toHaveLength(1);
  expect(table.shadowRoot.textContent).toContain('没有符合条件的资源');
  const addButton = page.shadowRoot.querySelector('.resource-action--add') as HTMLButtonElement | null;
  expect(addButton).not.toBeNull();
  expect(addButton?.getAttribute('aria-label')).toBe('添加实例');
  expect(addButton?.textContent?.trim()).toBe('添加');
});
