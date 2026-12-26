import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupMounted, jsonResponse, mountLit } from '../../../testing/test-harness.ts';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: vi.fn() }));
import './network-devices-page.js';

const pem = `\n${['-----BEGIN ', 'PRIVATE KEY-----'].join('')}\n  synthetic-only  \n\n${['-----END ', 'PRIVATE KEY-----'].join('')}\n`;
const setAuthType = async (page: any, value: 'key' | 'password') => {
  page.querySelector('app-ssh-auth-selector').dispatchEvent(new CustomEvent('ssh-auth-change', { detail: { value } }));
  await page.updateComplete;
};

async function editor() {
  const { el: page } = await mountLit<any>('network-devices-page');
  await new Promise((r) => setTimeout(r, 0));
  page.openCreate();
  page.form = { ...page.form, name: 'synthetic-switch', host: '192.0.2.7', community: 'synthetic', sshUsername: 'ops' };
  await page.updateComplete; await setAuthType(page, 'key');
  return page;
}

describe('MAX-312 / #433 private key editor', () => {
  beforeEach(() => {
    authFetch.mockReset();
    authFetch.mockImplementation(async (_u: string, init?: RequestInit) => jsonResponse(init?.method === 'POST' ? { id: 7, success: true } : []));
  });
  afterEach(() => cleanupMounted());

  it('preserves multiline whitespace from the control through save and both probes', async () => {
    const page = await editor(), field = page.querySelector('app-form-field[label="SSH 私钥"] textarea');
    expect(field).not.toBeNull();
    field.value = pem; field.dispatchEvent(new Event('input', { bubbles: true })); await page.updateComplete;
    await page.testSshConnection(); await page.testConnection(); await page.saveDevice();
    const writes = authFetch.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(writes).toHaveLength(3);
    for (const [, init] of writes) expect(JSON.parse(init.body).ssh.credentialValue).toBe(pem);
  });

  it('defaults to masked and keeps content when toggled; resets on reopen and auth changes', async () => {
    const page = await editor(), field = page.querySelector('textarea');
    expect(field).not.toBeNull();
    field.value = pem; field.dispatchEvent(new Event('input', { bubbles: true })); await page.updateComplete;
    const toggle = () => page.querySelector('button[aria-controls="network-device-ssh-private-key"]');
    expect([toggle().textContent.includes('显示私钥'), toggle().getAttribute('aria-pressed')]).toEqual([true, 'false']);
    toggle().click(); await page.updateComplete;
    expect([toggle().textContent.includes('隐藏私钥'), field.value]).toEqual([true, pem]);
    await setAuthType(page, 'password');
    expect([page.querySelector('app-form-field[label="SSH 密码"] input').type, toggle()]).toEqual(['password', null]);
    await setAuthType(page, 'key');
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    toggle().click(); await page.updateComplete;
    await page.finishCloseDialog(); page.openCreate(); page.form = { ...page.form, sshCredentialType: 'key' }; await page.updateComplete;
    expect([toggle().getAttribute('aria-pressed'), page.querySelector('textarea').value]).toEqual(['false', '']);
  });

  it('keeps password whitespace and omits untouched SSH credentials when editing', async () => {
    const page = await editor();
    await page.openEdit({ id: 7, name: 'synthetic-switch', host: '192.0.2.7', snmp_port: 161, ssh_port: 22 }); await page.updateComplete;
    const input = page.querySelector('app-form-field[label="SSH 密码"] input');
    expect([input.type, page.requestPayload().ssh]).toEqual(['password', undefined]);
    input.value = '  synthetic password  '; input.dispatchEvent(new Event('input', { bubbles: true }));
    page.form = { ...page.form, sshUsername: 'ops' }; await page.saveDevice();
    const write = authFetch.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(write[1].body).ssh).toMatchObject({ credentialType: 'password', credentialValue: '  synthetic password  ' });
  });
});
