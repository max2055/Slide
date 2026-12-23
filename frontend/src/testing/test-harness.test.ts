import { html, LitElement } from 'lit';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupMounted,
  jsonResponse,
  mockFetchRoutes,
  mountLit,
  settle,
} from './test-harness.ts';

class HarnessSampleElement extends LitElement {
  label = 'initial';

  protected override render() {
    return html`<span class="sample-label">${this.label}</span>`;
  }
}

if (!customElements.get('harness-sample-el')) {
  customElements.define('harness-sample-el', HarnessSampleElement);
}

describe('shared frontend test harness', () => {
  afterEach(() => {
    cleanupMounted();
  });

  it('mounts and cleans up Lit templates and custom elements', async () => {
    const mounted = await mountLit<HarnessSampleElement>(html`<harness-sample-el></harness-sample-el>`);
    expect(mounted.el.shadowRoot?.querySelector('.sample-label')?.textContent).toBe('initial');

    mounted.el.label = 'updated';
    mounted.el.requestUpdate();
    await settle(mounted.el);
    expect(mounted.el.shadowRoot?.querySelector('.sample-label')?.textContent).toBe('updated');

    cleanupMounted();
    expect(document.body.contains(mounted.container)).toBe(false);
  });

  it('mocks fetch routes by method and path and restores cleanly', async () => {
    const mocked = mockFetchRoutes([
      { method: 'GET', match: '/api/items', reply: { body: { items: [1, 2] } } },
      { method: 'POST', match: /^\/api\/items/, reply: () => jsonResponse({ created: true }, 201) },
    ]);

    try {
      const listRes = await fetch('/api/items');
      expect(listRes.status).toBe(200);
      expect(await listRes.json()).toEqual({ items: [1, 2] });

      const createRes = await fetch('/api/items', { method: 'POST', body: '{}' });
      expect(createRes.status).toBe(201);
      expect(await createRes.json()).toEqual({ created: true });

      const unmatched = await fetch('/api/missing');
      expect(unmatched.status).toBe(404);

      expect(mocked.calls.map((c) => `${c.method} ${c.pathname}`)).toEqual([
        'GET /api/items',
        'POST /api/items',
        'GET /api/missing',
      ]);
    } finally {
      mocked.restore();
    }
  });
});
