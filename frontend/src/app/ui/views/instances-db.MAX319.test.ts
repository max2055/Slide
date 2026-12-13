import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));
import './instances-db.js';

const instance = Object.freeze({ id: 319, name: 'MAX319', host: 'db.example', port: 3306,
  username: 'monitor', db_type: 'mysql', database_name: 'app', hasCredential: true, credentialVersion: 7 });
const response = (body: unknown, ok = true) => ({ ok, json: async () => body });

describe('MAX-319 / #662: retired list connection test exposes no direct test-connection write side effects', () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); });
  afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

  it('does not mount a direct test-connection dialog or call /test-connection from the instance list', async () => {
    localStorage.setItem('permissions', JSON.stringify(['*']));
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/database/instances') return response([instance]);
      if (url.endsWith('/monitoring-summary')) return response({ items: [{ id: instance.id, source: 'none' }] });
      return response({});
    });
    const page = document.createElement('instances-page') as any;
    document.body.append(page);
    await page.updateComplete;
    await new Promise(resolve => setTimeout(resolve, 0));
    await page.updateComplete;

    expect(page._testConnection).toBeUndefined();
    expect(page.shadowRoot?.textContent).not.toContain('测试连接');
    expect(authFetch.mock.calls.some(([url]) => String(url).includes('/test-connection'))).toBe(false);
    localStorage.removeItem('permissions');
  });
});
