import { afterEach, expect, it, vi } from 'vitest';
import { deferred } from '../../testing/test-harness.ts';

const mocks = vi.hoisted(() => ({ sync: vi.fn(), apply: vi.fn(), select: vi.fn(), url: vi.fn(), revision: vi.fn() }));
vi.mock('./storage.ts', () => ({ syncPreferencesFromServer: mocks.sync }));
vi.mock('./app-settings.ts', () => ({
  applySettings: mocks.apply, setTabFromRoute: mocks.select, syncUrlWithTab: mocks.url, getTabSelectionRevision: mocks.revision,
  hasSlidePermission: (permissions: Set<string> | null, required?: string) => !required || permissions?.has('*') || permissions?.has(required),
}));
import { syncUserPreferences } from './app-lifecycle.ts';

function setupHost(tab = 'dashboard', resolved: Record<string, unknown> = { defaultTab: 'audit-center' }) {
  window.history.replaceState({}, '', '/dashboard');
  const host = { settings: { defaultTab: tab }, connectGeneration: 1, tab } as any;
  mocks.revision.mockReturnValue(1);
  mocks.sync.mockResolvedValue(resolved);
  mocks.apply.mockImplementation((h, next) => { h.settings = next; });
  return host;
}

afterEach(() => vi.resetAllMocks());

it.each([
  ['feedback', 'dashboard', true], ['dashboard', 'feedback', true], ['feedback', 'feedback', false],
  ['feedback', 'server-detail', false], ['feedback', 'unknown', false],
])('MAX-659 landing %s → %s navigates=%s', async (tab, defaultTab, navigates) => {
  const merged = { defaultTab }, host = setupHost(tab, merged);
  await syncUserPreferences(host, true, async () => new Set(['*']));
  expect(mocks.apply).toHaveBeenCalledWith(host, merged);
  expect(mocks.select).toHaveBeenCalledTimes(navigates ? 1 : 0);
  if (navigates) { expect(mocks.select).toHaveBeenCalledWith(host, defaultTab); expect(mocks.url).toHaveBeenCalledWith(host, defaultTab, true); }
  else expect(mocks.url).not.toHaveBeenCalled();
});

it.each([
  { permissions: ['audit:view'], route: 'audit-center' },
  { permissions: [], route: 'feedback' },
])('S03 opens $route only after checking the current permission for a protected saved homepage', async ({ permissions, route }) => {
  const host = setupHost(), started = deferred(), gate = deferred<Set<string>>();
  const pending = syncUserPreferences(host, true, () => { started.resolve(); return gate.promise; });
  await started.promise;
  expect(mocks.select).not.toHaveBeenCalled();
  gate.resolve(new Set(permissions));
  await pending;
  expect(mocks.select).toHaveBeenCalledWith(host, route);
  expect(mocks.url).toHaveBeenCalledWith(host, route, true);
  expect(host.settings.defaultTab).toBe('audit-center');
});

it('S03 leaves manual navigation intact when permission checking completes late', async () => {
  const host = setupHost(), started = deferred(), gate = deferred<Set<string>>();
  const pending = syncUserPreferences(host, true, () => { started.resolve(); return gate.promise; });
  await started.promise;
  mocks.revision.mockReturnValue(2);
  window.history.pushState({}, '', '/feedback');
  gate.resolve(new Set(['audit:view']));
  await pending;
  expect(mocks.select).not.toHaveBeenCalled();
  expect(window.location.pathname).toBe('/feedback');
});

it.each(['navigation', 'url', 'edit', 'disconnect', 'deep-link'])('MAX-659 delayed response respects %s', async (change) => {
  const host = setupHost(), started = deferred(), gate = deferred<any>();
  mocks.sync.mockImplementation(() => { started.resolve(); return gate.promise; });
  const pending = syncUserPreferences(host, change !== 'deep-link');
  await started.promise;
  if (change === 'navigation') mocks.revision.mockReturnValue(3);
  if (change === 'url') window.history.pushState({}, '', '/feedback');
  if (change === 'edit') host.settings = { ...host.settings };
  if (change === 'disconnect') host.connectGeneration++;
  gate.resolve({ defaultTab: 'settings' });
  await pending;
  expect(mocks.apply).toHaveBeenCalledTimes(['edit', 'disconnect'].includes(change) ? 0 : 1);
  expect(mocks.select).not.toHaveBeenCalled();
  expect(mocks.url).not.toHaveBeenCalled();
});
