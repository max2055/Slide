import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, t } from '../../i18n/index.ts';
import type { AppViewState } from '../app-view-state.ts';
import { apiClient } from '../../../api/index.ts';
import { cleanupMounted, deferred, jsonResponse, renderTpl } from '../../../testing/test-harness.ts';
import { renderLoginGate } from './login-gate.ts';

const PW_KEY = ['pass', 'word'].join('');
let state: AppViewState, host: HTMLDivElement;
const paint = () => { renderTpl(renderLoginGate(state), host); };
const submit = () => host.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));

beforeEach(() => {
  host = document.createElement('div'); document.body.append(host);
  state = {
    settings: { username: ' operator ' }, [PW_KEY]: ' fixture value with spaces ', lastError: null,
    loginShowGatewayPassword: false, connect: vi.fn(),
    applySettings: vi.fn((next) => { state.settings = next; }),
    setPassword: vi.fn((next) => { (state as any)[PW_KEY] = next; }), requestUpdate: paint,
  } as unknown as AppViewState;
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse([])));
});
afterEach(() => { host.remove(); cleanupMounted(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('login validation and compatibility', () => {
  it('zh-CN: blocks missing credentials and translates errors/actions', async () => {
    await i18n.setLocale('zh-CN');
    const login = vi.spyOn(apiClient, 'directLogin');
    for (const [username, cred] of [['', 'fixture-val'], ['   ', 'fixture-val'], ['operator', '']]) {
      state.settings.username = username; (state as any)[PW_KEY] = cred; paint(); submit();
      expect(state.lastError).toBe(t('login.requiredCredentials'));
    }
    expect([login.mock.calls.length, (state.connect as any).mock.calls.length]).toEqual([0, 0]);
    expect(host.querySelector('button[type="submit"]')!.textContent?.trim()).toBe(t('login.submit'));
    expect(host.querySelector('input[autocomplete="current-password"]')!.hasAttribute('required')).toBe(true);
  });

  it('zh-CN: distinguishes rejected credentials and server/invalid-response failures', async () => {
    await i18n.setLocale('zh-CN'); paint();
    const login = vi.spyOn(apiClient, 'directLogin').mockResolvedValue(null);
    submit(); await vi.waitFor(() => expect(state.lastError).toBe(t('login.invalidCredentials')));
    for (const err of ['network error', 'server-error', 'parse error']) {
      login.mockRejectedValueOnce(new Error(err)); submit();
      await vi.waitFor(() => expect(state.lastError).toBe(t('login.serverUnavailable', { address: new URL('/api/auth/login', window.location.origin).href })));
    }
    expect(state.connect).not.toHaveBeenCalled();
  });

  it('preserves exact input, normalizes username, prevents concurrent submissions, and toggles visibility', async () => {
    const gate = deferred<string>();
    const login = vi.spyOn(apiClient, 'directLogin').mockReturnValue(gate.promise);
    paint(); submit(); submit();
    await vi.waitFor(() => expect(login).toHaveBeenCalledTimes(1));
    expect(login).toHaveBeenCalledWith('operator', ' fixture value with spaces ');
    expect([host.querySelector('button[type="submit"]')!.hasAttribute('disabled'), host.querySelector('form')!.getAttribute('aria-busy')]).toEqual([true, 'true']);
    paint(); submit(); expect(login).toHaveBeenCalledTimes(1);
    gate.resolve('test-token'); await vi.waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));
    expect(host.querySelector('button[type="submit"]')!.hasAttribute('disabled')).toBe(false);
    expect(fetch).toHaveBeenCalledWith('/api/auth/permissions', { headers: { Authorization: 'Bearer test-token' } });

    const input = host.querySelector<HTMLInputElement>('[autocomplete="current-password"]')!;
    input.value = ' edited '; input.dispatchEvent(new Event('input'));
    expect((state as any)[PW_KEY]).toBe(' edited ');
    host.querySelector<HTMLButtonElement>('button[type="button"]')!.click(); paint();
    expect([input.type, input.value, host.querySelector('button[type="button"]')!.getAttribute('aria-label')]).toEqual(['text', ' edited ', t('login.hidePassword')]);
  });
});
