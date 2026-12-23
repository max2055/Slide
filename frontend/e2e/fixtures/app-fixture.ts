import { expect, test as base, type Page, type Route } from '@playwright/test';

export interface SeedAuthSessionOptions {
  token?: string;
  username?: string;
  permissions?: readonly string[];
  locale?: string;
  extraStorage?: Record<string, string>;
}

export async function seedAuthSession(
  page: Page,
  options: SeedAuthSessionOptions = {},
): Promise<void> {
  const payload = {
    token: options.token ?? 'e2e-fixture-session-token',
    username: options.username ?? 'admin',
    permissions: [...(options.permissions ?? ['*'])],
    locale: options.locale ?? 'zh-CN',
    extraStorage: options.extraStorage ?? {},
  };
  await page.addInitScript((state) => {
    localStorage.setItem('token', state.token);
    localStorage.setItem('permissions', JSON.stringify(state.permissions));
    localStorage.setItem('user', JSON.stringify({ id: 1, username: state.username }));
    localStorage.setItem('slide.i18n.locale', state.locale);
    for (const [key, value] of Object.entries(state.extraStorage)) {
      localStorage.setItem(key, value);
    }
  }, payload);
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
    if (!pathname.startsWith('/api/')) {
      await route.fallback();
      return;
    }

    const entry = routes[`${method} ${pathname}`] ?? routes[pathname];
    if (entry === undefined) {
      await route.fulfill({ status: 200, json: fallbackBody });
      return;
    }

    if (entry && typeof entry === 'object' && ('handler' in entry || 'body' in entry || 'status' in entry)) {
      const spec = entry as ApiRouteMockSpec;
      if (spec.method && spec.method.toUpperCase() !== method) {
        await route.fulfill({ status: 200, json: fallbackBody });
        return;
      }
      if (spec.handler) {
        await spec.handler(route);
        return;
      }
      await route.fulfill({
        status: spec.status ?? 200,
        headers: spec.headers,
        json: spec.body ?? {},
      });
      return;
    }

    await route.fulfill({ status: 200, json: entry });
  };

  await page.route('**/api/**', handler);
  return async () => {
    await page.unroute('**/api/**', handler);
  };
}

export interface AppFixtures {
  authedPage: Page;
}

export const test = base.extend<AppFixtures>({
  authedPage: async ({ page }, use) => {
    await seedAuthSession(page);
    await use(page);
  },
});

export { expect };
