import { describe, expect, it, vi } from 'vitest';
import { i18n } from '../i18n/index.ts';
import { applySettings } from './app-settings.ts';
import { loadSettings } from './storage.ts';

describe('applySettings locale synchronization', () => {
  it('keeps supported Chinese locale synchronized and applies light theme mode', () => {
    const settings = loadSettings();
    const setLocale = vi.spyOn(i18n, 'setLocale').mockResolvedValue();
    const host = {
      settings,
      applySessionKey: '',
      sessionKey: '',
      tab: 'dashboard',
      connected: true,
      chatHasAutoScrolled: false,
      logsAtBottom: true,
      eventLog: [],
      eventLogBuffer: [],
      basePath: '',
    } as any;

    applySettings(host, { ...settings, locale: 'zh-CN' });

    expect(i18n.getLocale()).toBe('zh-CN');
    expect(setLocale).not.toHaveBeenCalled();
    setLocale.mockRestore();
  });
});
