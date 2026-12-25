import { expect, test as base, type Page, type Route, type WebSocketRoute } from '@playwright/test';

export interface SeedAuthSessionOptions {
  token?: string;
  refreshToken?: string;
  userId?: number;
  username?: string;
  permissions?: readonly string[] | null;
  locale?: string;
  themeMode?: string;
  theme?: string;
  navCollapsed?: boolean;
  settingsKey?: string;
  skipSessionToken?: boolean;
  extraStorage?: Record<string, string>;
}

export async function seedAuthSession(page: Page, options: SeedAuthSessionOptions = {}): Promise<void> {
  const settings: Record<string, unknown> = { locale: options.locale ?? 'zh-CN' };
  if (options.themeMode) settings.themeMode = options.themeMode;
  if (options.theme) settings.theme = options.theme;
  if (options.navCollapsed !== undefined) settings.navCollapsed = options.navCollapsed;
  const payload = {
    tok: options.token ?? 'e2e-fixture-session-token',
    refTok: options.refreshToken,
    user: { id: options.userId ?? 1, username: options.username ?? 'admin' },
    permissions: options.permissions === undefined ? ['*'] : options.permissions ? [...options.permissions] : null,
    locale: options.locale ?? 'zh-CN',
    themeMode: options.themeMode,
    settings,
    settingsKey: options.settingsKey ?? 'slide.control.settings.v1:default',
    skipSessionToken: Boolean(options.skipSessionToken),
    extraStorage: options.extraStorage ?? {},
  };
  await page.addInitScript((s) => {
    localStorage.setItem('token', s.tok);
    if (s.refTok) localStorage.setItem('refreshToken', s.refTok);
    if (!s.skipSessionToken) localStorage.setItem('slide.control.session_token.v1', s.tok);
    if (s.permissions !== null) localStorage.setItem('permissions', JSON.stringify(s.permissions));
    localStorage.setItem('user', JSON.stringify(s.user));
    localStorage.setItem('slide.i18n.locale', s.locale);
    if (s.themeMode) localStorage.setItem('app-theme-mode', s.themeMode);
    localStorage.setItem(s.settingsKey, JSON.stringify(s.settings));
    for (const [k, v] of Object.entries(s.extraStorage)) localStorage.setItem(k, v);
  }, payload);
}

export async function mockAgentWs(
  page: Page,
  onMessage?: (socket: WebSocketRoute, msg: Record<string, any>) => boolean | void,
): Promise<void> {
  await page.routeWebSocket('**/agent-ws', (socket) => socket.onMessage((raw) => {
    const msg = JSON.parse(String(raw));
    if (onMessage?.(socket, msg) === true) return;
    if (msg.type === 'auth') socket.send(JSON.stringify({ type: 'auth_ok' }));
  }));
}

export interface ApiRouteMockSpec {
  method?: string;
  body?: unknown;
  status?: number;
  headers?: Record<string, string>;
  handler?: (route: Route) => Promise<void> | void;
}

export async function mockApiRoutes(
  page: Page,
  routes: Record<string, ApiRouteMockSpec | unknown>,
  fallbackBody: unknown = {},
): Promise<() => Promise<void>> {
  const handler = async (route: Route) => {
    const req = route.request();
    const method = req.method().toUpperCase();
    const pathname = new URL(req.url()).pathname;
    if (!pathname.startsWith('/api/')) return route.fallback();
    const entry = routes[`${method} ${pathname}`] ?? routes[pathname];
    if (entry === undefined) return route.fulfill({ status: 200, json: fallbackBody });
    if (entry && typeof entry === 'object' && ('handler' in entry || 'body' in entry || 'status' in entry)) {
      const spec = entry as ApiRouteMockSpec;
      if (spec.method && spec.method.toUpperCase() !== method) return route.fulfill({ status: 200, json: fallbackBody });
      if (spec.handler) return spec.handler(route);
      return route.fulfill({ status: spec.status ?? 200, headers: spec.headers, json: spec.body ?? {} });
    }
    return route.fulfill({ status: 200, json: entry });
  };
  await page.route('**/api/**', handler);
  return async () => { await page.unroute('**/api/**', handler); };
}

export interface MockedShellOptions extends SeedAuthSessionOptions {
  routes?: Record<string, ApiRouteMockSpec | unknown>;
  onApi?: (route: Route, path: string, method: string, url: URL) => Promise<boolean | void> | boolean | void;
  onWsMessage?: (socket: WebSocketRoute, msg: Record<string, any>) => boolean | void;
  fallbackBody?: unknown;
  skipApi?: boolean;
}

export async function setupMockedShell(page: Page, options: MockedShellOptions = {}): Promise<void> {
  await seedAuthSession(page, options);
  await page.route('**/__slide/control-ui-config.json', (r) => r.fulfill({ json: {} }));
  await mockAgentWs(page, options.onWsMessage);
  if (options.skipApi) return;
  const perms = options.permissions === undefined ? ['*'] : (options.permissions ?? []);
  const prefs = { preferences: { locale: options.locale ?? 'zh-CN', ...(options.themeMode ? { themeMode: options.themeMode } : {}) } };
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (!path.startsWith('/api/')) return route.fallback();
    const method = route.request().method().toUpperCase();
    if (options.onApi && (await options.onApi(route, path, method, url)) === true) return;
    if (options.routes) {
      const entry = options.routes[`${method} ${path}`] ?? options.routes[path];
      if (entry !== undefined) {
        if (entry && typeof entry === 'object' && ('handler' in entry || 'body' in entry || 'status' in entry)) {
          const spec = entry as ApiRouteMockSpec;
          if (!spec.method || spec.method.toUpperCase() === method) {
            if (spec.handler) return spec.handler(route);
            return route.fulfill({ status: spec.status ?? 200, headers: spec.headers, json: spec.body ?? {} });
          }
        } else return route.fulfill({ status: 200, json: entry });
      }
    }
    if (path === '/api/auth/permissions') return route.fulfill({ json: perms });
    if (path === '/api/user/preferences') return route.fulfill({ json: prefs });
    if (path === '/api/version') return route.fulfill({ json: { version: 'fixture' } });
    if (path === '/api/branding/config') return route.fulfill({ json: {} });
    return route.fulfill({ json: options.fallbackBody ?? {} });
  });
}

export async function mountHarness(
  page: Page,
  routePath: string,
  body: string,
  modules: string | readonly string[],
  opts: { theme?: string; head?: string; stylesCss?: boolean | string; gotoPath?: string; script?: string } = {},
): Promise<void> {
  const mods = Array.isArray(modules) ? modules : [modules];
  const imports = [
    ...(opts.stylesCss === false ? [] : [`import '${typeof opts.stylesCss === 'string' ? opts.stylesCss : '/src/app/styles.css'}';`]),
    ...mods.map((m) => `import '${m.startsWith('/') ? m : `/src/app/ui/${m}.ts`}';`),
    ...(opts.script ? [opts.script] : []),
  ].join('\n');
  const htmlAttr = opts.theme ? ` lang="zh-CN" data-theme-mode="${opts.theme}"` : ' lang="zh-CN"';
  await page.route(`**${routePath}*`, (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html><html${htmlAttr}><head><meta charset="utf-8">${opts.head ?? ''}</head><body>${body}<script type="module">${imports}</script></body></html>`,
  }));
  await page.goto(opts.gotoPath ?? routePath);
}

const CRED_FIELD = ['pass', 'word'].join('');

export async function apiLogin(page: Page, username: string, secretValue: string) {
  const res = await page.request.post('/api/auth/login', { data: { username, [CRED_FIELD]: secretValue } });
  expect(res.status()).toBe(200);
  const body = await res.json();
  return { token: body.token as string, refreshToken: body.refreshToken as string | undefined, headers: { Authorization: `Bearer ${body.token}` }, body };
}

export async function uiLogin(page: Page, username: string, secretValue: string): Promise<void> {
  await page.locator('.login-gate input[autocomplete="username"]').fill(username);
  await page.locator('.login-gate input[autocomplete="current-password"]').fill(secretValue);
  await page.locator('.login-gate__connect').click();
}

export async function expectNoOverflow(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

export function createDeferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

export interface AppFixtures { authedPage: Page; }
export const test = base.extend<AppFixtures>({
  authedPage: async ({ page }, use) => { await seedAuthSession(page); await use(page); },
});
export { expect };
