import { afterEach, expect, it, vi } from 'vitest';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
import './metric-settings.js';

afterEach(() => { document.body.replaceChildren(); authFetch.mockReset(); });

it('renders monitoring-managed notice without requesting legacy Slide template endpoints', async () => {
  const page = document.createElement('metric-settings') as HTMLElement & { updateComplete: Promise<unknown> };
  document.body.append(page);
  await page.updateComplete;
  expect(authFetch).not.toHaveBeenCalled();
  expect(page.shadowRoot?.querySelector('app-empty-state')?.getAttribute('title')).toBe('监控配置由监控系统管理');
  expect(page.shadowRoot?.querySelector('template-library')).toBeNull();
  expect(page.shadowRoot?.querySelector('template-governance')).toBeNull();
});
