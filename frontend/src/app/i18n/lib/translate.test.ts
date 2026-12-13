import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => new Map<string, string>());
vi.mock('../../ui/local-storage.ts', () => ({
  getSafeLocalStorage: () => ({
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  }),
}));

beforeEach(() => {
  vi.resetModules();
  storage.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe('first-render Chinese locale (zh-CN desktop scope)', () => {
  it.each([
    ['zh-CN', null],
    ['zh-TW', null],
    ['en-US', 'zh-CN'],
    ['en-US', null],
    ['zh-CN', 'invalid'],
  ])('always initializes synchronously to zh-CN for browser %s, saved %s', async (language, saved) => {
    vi.stubGlobal('navigator', { language });
    if (saved) storage.set('slide.i18n.locale', saved);
    const { i18n, t } = await import('./translate.ts');
    expect(i18n.getLocale()).toBe('zh-CN');
    expect(t('login.username')).toBe('用户名');
  });
});
