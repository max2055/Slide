import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const { authFetch, showToast } = vi.hoisted(() => ({
  authFetch: vi.fn(),
  showToast: vi.fn(),
}));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));
vi.mock('../components/hertzbeat-viewer.js', () => ({}));
vi.mock('../components/resource-investigation-links.js', () => ({}));
vi.mock('../components/investigation-operation-context.ts', () => ({}));

import { InstanceDetailPage } from './instance-detail.js';

const views = resolve(import.meta.dirname, '.');
const detailSource = readFileSync(resolve(views, 'instance-detail.ts'), 'utf8');
const modalSource = readFileSync(resolve(views, '../components/instance-diagnosis-modal.ts'), 'utf8');

async function createMountedPage(id = 42, name = 'orders-mysql') {
  history.replaceState({}, '', `/instance-detail?id=${id}`);
  const instance = {
    id,
    name,
    db_type: 'mysql',
    host: '10.0.0.10',
    port: 3306,
    database_name: 'orders',
    username: 'ops',
    environment: 'prod',
    description: '',
    health_status: 'healthy',
    health_score: 95,
    status: 'active',
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-01T00:00:00Z',
  };
  authFetch.mockImplementation(async (url: string) => {
    if (url === `/api/database/instances/${id}`) return new Response(JSON.stringify(instance), { status: 200 });
    if (url.includes('/analysis/history')) return new Response(JSON.stringify({ records: [] }), { status: 200 });
    if (url.includes('/monitoring-summary')) return new Response(JSON.stringify({ items: [] }), { status: 200 });
    return new Response(JSON.stringify({}), { status: 200 });
  });
  const el = new InstanceDetailPage() as any;
  document.body.append(el);
  await vi.waitFor(() => expect(el.instance?.name).toBe(name));
  await el.updateComplete;
  authFetch.mockReset();
  return el;
}

function diagnosisButton(el: any): HTMLButtonElement {
  const buttons = Array.from(el.shadowRoot.querySelectorAll('.rd-actions button')) as HTMLButtonElement[];
  const btn = buttons.find((b) => b.textContent?.includes('一键诊断') || b.textContent?.includes('发起诊断中'));
  if (!btn) throw new Error('一键诊断 button not found');
  return btn;
}

beforeEach(() => {
  authFetch.mockReset();
  showToast.mockReset();
  history.replaceState({}, '', '/instance-detail?id=42');
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('Instance detail one-click diagnosis (POST /api/investigations)', () => {
  it('sends Idempotency-Key + valid camelCase InvestigationCreateRequestSchema body and navigates to /workbench?investigation=<id>', async () => {
    const el = await createMountedPage(42, 'orders-mysql');
    authFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      id: '11111111-2222-4333-8444-555555555555',
      investigationId: '11111111-2222-4333-8444-555555555555',
      sessionId: 'sess-1',
      requestId: 'req-1',
      jobId: 'job-1',
      version: 1,
    }), { status: 202 }));

    const popstateEvents: Event[] = [];
    const onPopState = (event: Event) => popstateEvents.push(event);
    window.addEventListener('popstate', onPopState);
    try {
      diagnosisButton(el).click();
      await vi.waitFor(() => {
        expect(location.pathname).toBe('/workbench');
        expect(new URLSearchParams(location.search).get('investigation')).toBe('11111111-2222-4333-8444-555555555555');
      });
    } finally {
      window.removeEventListener('popstate', onPopState);
    }

    expect(popstateEvents).toHaveLength(1);
    expect(el.showDiagnosisModal).toBe(false);

    const postCalls = authFetch.mock.calls.filter(([url, init]) => url === '/api/investigations' && init?.method === 'POST');
    expect(postCalls).toHaveLength(1);
    const [, init] = postCalls[0];
    const headers = init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(typeof headers['Idempotency-Key']).toBe('string');
    expect(headers['Idempotency-Key'].trim().length).toBeGreaterThan(0);
    expect(headers['Idempotency-Key'].length).toBeLessThanOrEqual(255);

    const body = JSON.parse(init.body as string);
    expect(body).toEqual({
      title: 'orders-mysql 故障诊断调查',
      goal: '对数据库实例 orders-mysql（ID: 42）执行全面健康检查与根因排查',
      profileId: 'ops',
      subject: {
        kind: 'resource',
        resource: { type: 'instance', id: 42 },
      },
      resourceRefs: [
        { type: 'instance', id: 42, role: 'primary' },
      ],
    });
    // Must not send retired snake_case fields forbidden by strict InvestigationCreateRequestSchema.
    expect(body).not.toHaveProperty('profile_id');
    expect(body).not.toHaveProperty('resources');
    expect(body).not.toHaveProperty('start_execution');
  });

  it('prevents double-click submission while request is in flight and uses unique Idempotency-Key per attempt', async () => {
    const el = await createMountedPage(42, 'orders-mysql');

    let resolveFirst!: (res: Response) => void;
    authFetch
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }), { status: 202 }));

    const btn = diagnosisButton(el);
    btn.click();
    await el.updateComplete;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('aria-busy')).toBe('true');
    expect(el.showDiagnosisModal).toBe(false);

    // Second click while in-flight must be ignored.
    btn.click();
    await el._startDiagnosis();
    expect(authFetch).toHaveBeenCalledTimes(1);

    // First request fails -> re-enables button and allows a second distinct attempt.
    resolveFirst(new Response(JSON.stringify({ error: 'INVESTIGATION_QUEUE_UNAVAILABLE' }), { status: 503 }));
    await vi.waitFor(() => expect(el.diagnosisSubmitting).toBe(false));
    await el.updateComplete;
    expect(btn.disabled).toBe(false);
    expect(el.showDiagnosisModal).toBe(false);
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('调查服务暂不可用'), 'error');
    expect(el.shadowRoot.querySelector('.rd-actions [role="alert"]')?.textContent).toContain('调查服务暂不可用');

    // Second attempt succeeds with a distinct Idempotency-Key.
    btn.click();
    await vi.waitFor(() => expect(new URLSearchParams(location.search).get('investigation')).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'));
    expect(authFetch).toHaveBeenCalledTimes(2);
    const key1 = authFetch.mock.calls[0][1].headers['Idempotency-Key'];
    const key2 = authFetch.mock.calls[1][1].headers['Idempotency-Key'];
    expect(key1).not.toBe(key2);
  });

  it('shows honest error toast and inline alert on API/network failure without opening instance-diagnosis-modal', async () => {
    const el = await createMountedPage(7, 'pg-analytics');

    authFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'INVESTIGATION_OPERATION_FORBIDDEN' }), { status: 403 }));
    diagnosisButton(el).click();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    await el.updateComplete;

    expect(el.showDiagnosisModal).toBe(false);
    expect(showToast).toHaveBeenCalledWith('当前用户没有调查操作权限。', 'error');
    expect(el.shadowRoot.querySelector('.rd-actions [role="alert"]')?.textContent).toContain('当前用户没有调查操作权限');
    expect(location.pathname).toBe('/instance-detail');

    // Missing investigation id in 202 payload must not navigate to /workbench?investigation=undefined.
    authFetch.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 202 }));
    diagnosisButton(el).click();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledTimes(2));
    expect(el.showDiagnosisModal).toBe(false);
    expect(location.pathname).toBe('/instance-detail');
    expect(showToast).toHaveBeenLastCalledWith(expect.stringContaining('未返回调查标识'), 'error');
  });

  it('generates a valid fallback Idempotency-Key when crypto.randomUUID is unavailable', () => {
    const el = new InstanceDetailPage() as any;
    el.instanceId = 9;
    const originalCrypto = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto) });
    try {
      const key = el._createIdempotencyKey();
      expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    } finally {
      vi.stubGlobal('crypto', originalCrypto);
    }
  });
});

describe('Instance diagnosis history read-only compatibility', () => {
  it('loads bounded diagnosis history for the selected instance', () => {
    expect(detailSource).toContain('/api/ai/analysis/history?instance_id=${instanceId}');
    expect(detailSource).toContain('analysis_type=fault_diagnosis');
    expect(detailSource).toContain('limit=10');
    expect(detailSource).toContain('this.loadDiagnosisHistory()');
  });

  it('retains read-only modal viewing for historical records without trapping one-click diagnosis', () => {
    expect(detailSource).toContain('diagnosisHistoryLoading');
    expect(detailSource).toContain('AI 诊断历史');
    expect(detailSource).toContain('this.activeDiagnosisRecord = r');
    expect(modalSource).toContain('<ai-analysis-result');
    expect(modalSource).toContain('analysisType="fault_diagnosis"');
  });
});
