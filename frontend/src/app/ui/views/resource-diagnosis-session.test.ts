import { afterEach, expect, it, vi } from 'vitest';
import { apiClient, authFetch, notifySessionExpired } from '../../../api/index.js';
import './resource-diagnosis.js';

afterEach(() => {
  document.body.replaceChildren(); vi.restoreAllMocks();
  apiClient.setToken(null); apiClient.setRefreshToken(null);
  localStorage.clear(); sessionStorage.clear(); history.replaceState({}, '', '/');
});

it.each(['rotation', 'logout', 'switch-user'] as const)('MAX-432 review: %s keeps historical analysis queries scoped to the owning session and never posts diagnose-agent', async change => {
  apiClient.setToken('session-before'); apiClient.setRefreshToken('refresh-before');
  localStorage.setItem('permissions', '["*"]');
  history.replaceState({}, '', '/resource-diagnosis?resourceType=instance&resourceId=1&analysisId=99');
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  let posts = 0;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/diagnose-agent')) { posts++; return json({ error: 'LEGACY_AI_ANALYSIS_RETIRED' }, 410); }
    if (url.endsWith('/auth/refresh')) return json({ token: 'session-after', refreshToken: 'refresh-after' });
    if (url.endsWith('/rotation-probe')) return json({}, new Headers(init?.headers).get('Authorization') === 'Bearer session-before' ? 401 : 200);
    if (url === '/api/resources') return json({ items: [] });
    if (url.includes('/analyses/')) return pending;
    return json({ facts: [], inferences: [], hypotheses: [], gaps: [], truncated: false });
  });
  const mount = async () => {
    const view = document.createElement('resource-diagnosis-page') as any;
    document.body.append(view); await vi.waitFor(() => expect(view.loading).toBe(false));
    return view;
  };
  const first = await mount();
  const context = apiClient.getSessionContext();
  if (change === 'rotation') {
    await authFetch('/api/rotation-probe');
    expect(apiClient.getSessionContext()).toBe(context);
    expect(apiClient.getRefreshToken()).toBe('refresh-after');
  } else {
    if (change === 'logout') notifySessionExpired();
    apiClient.setToken('another-login'); apiClient.setRefreshToken('another-refresh');
    localStorage.setItem('permissions', '["*"]');
    expect(apiClient.getSessionContext()).not.toBe(context);
  }
  release(json({ analysisId: 99, status: 'completed', result: { summary: 'previous-session-secret' } }));
  await new Promise(resolve => setTimeout(resolve, 10));
  if (change === 'rotation') {
    expect(first.agentResult?.status).toBe('completed');
  } else {
    expect(first.agentResult?.status).not.toBe('completed');
    expect(first.shadowRoot?.textContent ?? '').not.toContain('previous-session-secret');
  }
  await first.diagnose(true);
  expect(posts).toBe(0);
});
