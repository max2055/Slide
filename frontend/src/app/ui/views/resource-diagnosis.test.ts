import { afterEach, describe, expect, it, vi } from 'vitest';
import { TAB_GROUPS, tabFromPath } from '../navigation.js';
const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch, apiClient: { getSessionContext: () => 1 } }));

afterEach(() => { document.body.replaceChildren(); authFetch.mockReset(); localStorage.clear(); history.replaceState({}, '', '/'); });

describe('cross-resource diagnosis', () => {
  it('preserves the legacy route while removing the independent diagnosis navigation', () => {
    expect(TAB_GROUPS).toHaveLength(4);
    expect(TAB_GROUPS.find(group => group.label === 'operations')?.tabs).not.toContain('resource-diagnosis');
    expect(tabFromPath('/resource-diagnosis')).toBe('resource-diagnosis');
  });

  it('loads a deep-linked resource and exposes missing evidence without inventing facts', async () => {
    await import('./resource-diagnosis.js');
    history.replaceState({}, '', '/resource-diagnosis?resourceType=network_device&resourceId=3');
    authFetch.mockImplementation(async (url: string) => url.endsWith('/evaluation') ? { ok: false, json: async () => ({ error: 'EVALUATION_UNAVAILABLE' }) } : ({ ok: true, json: async () => url === '/api/resources'
      ? { items: [{ resource: { type: 'network_device', id: 3 }, label: 'Edge switch', status: 'unknown', attributes: {} }] }
      : { schemaVersion: 1, resource: { type: 'network_device', id: 3 }, generatedAt: new Date().toISOString(), facts: [], inferences: [], hypotheses: [], gaps: ['OBSERVATIONS_EMPTY'], truncated: false } }));
    const element = document.createElement('resource-diagnosis-page') as HTMLElement & { updateComplete: Promise<unknown> };
    document.body.append(element);
    await new Promise(resolve => setTimeout(resolve, 10));
    await element.updateComplete;
    expect(authFetch).toHaveBeenCalledWith('/api/resources/network_device/3/evidence', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(element.shadowRoot?.textContent).toContain('缺少观测数据');
    expect(element.shadowRoot?.querySelector('[data-kind="facts"] app-empty-state')).not.toBeNull();
  });

  it('rejects an unsupported deep-link type before requesting evidence', async () => {
    await import('./resource-diagnosis.js');
    history.replaceState({}, '', '/resource-diagnosis?resourceType=constructor&resourceId=3');
    authFetch.mockImplementation(async (url: string) => ({ ok: !url.endsWith('/evaluation'), json: async () => ({ items: [], gaps: [], truncated: false }) }));
    const element = document.createElement('resource-diagnosis-page');
    document.body.append(element);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(authFetch.mock.calls.map(([url]) => url)).toEqual(['/api/resources']);
  });
});

describe('business diagnosis explanation', () => {
  async function mount() {
    await import('./resource-diagnosis.js');
    localStorage.setItem('permissions', '["*"]');
    authFetch.mockImplementation(async (url: string) => ({ ok: !url.endsWith('/evaluation'), json: async () => ({ items: [], gaps: [], truncated: false }) }));
    const element = document.createElement('resource-diagnosis-page') as any;
    document.body.append(element); await new Promise(resolve => setTimeout(resolve, 0));
    element.selected = { type: 'instance', id: 1 };
    element.resources = [{ resource: element.selected, label: '订单数据库', status: 'online', attributes: {} }];
    return element;
  }
  it('explains stale evidence and missing inputs without calling the resource healthy', async () => {
    const element = await mount();
    element.evidence = { generatedAt: new Date().toISOString(), facts: [{ id: 'raw-evidence-id', kind: 'observation', status: 'fact', quality: 'good', observedAt: '2020-01-01T00:00:00Z', validUntil: '2020-01-01T00:05:00Z', source: 'collector', payload: { metricId: 'cpu', value: 0 } }], inferences: [], hypotheses: [], gaps: ['EVIDENCE_STALE'], truncated: false };
    await element.updateComplete;
    const text = element.shadowRoot.querySelector('[data-diagnosis-overview]').textContent;
    expect(text).toContain('订单数据库'); expect(element.shadowRoot.textContent).toContain('不能据此判断当前正常或异常'); expect(element.shadowRoot.textContent).toContain('刷新');
    expect(element.shadowRoot.querySelector('[data-evidence-id]').textContent).not.toContain('raw-evidence-id');
    expect(element.shadowRoot.querySelector('app-data-table').textContent).toContain('已过期');
  });
  it('separates execution completion, partial verification and historical snapshot time', async () => {
    const element = await mount();
    element.agentResult = { analysisId: 7, status: 'completed', completedAt: '2026-10-01T10:00:00Z', result: { verification: 'partial', evidenceSnapshot: { collectedAt: '2026-10-01T09:00:00Z' }, conclusions: ['CPU 超出配置范围'], recommendations: [{ action: '检查采集连接' }] } };
    await element.updateComplete;
    element.switchTab('result'); await element.updateComplete;
    const text = element.shadowRoot.querySelector('[data-analysis-id]').textContent;
    expect(text).toContain('部分完成'); expect(text).toContain('CPU 超出配置范围'); expect(text).toContain('检查采集连接'); expect(text).toContain('2026-10-01'); expect(text).toContain('未验证 Evidence ID');
  });
  it('blocks normal submissions for unknown results and routes confirmed handoff to /workbench without calling diagnose-agent', async () => {
    const element = await mount(); element.agentResult = { analysisId: 7, status: 'unknown' };
    await element.diagnose(true);
    expect(authFetch.mock.calls.some(([url]) => url.endsWith('/diagnose-agent'))).toBe(false);
    expect(location.pathname).not.toBe('/workbench');
    element.startFormalInvestigation(true);
    expect(authFetch.mock.calls.some(([url]) => url.endsWith('/diagnose-agent'))).toBe(false);
    expect(location.pathname).toBe('/workbench');
    expect(decodeURIComponent(location.search)).toContain('"type":"instance","id":1');
  });
  it('shows an unconfirmed query separately from the last running state', async () => {
    const element = await mount(); element.agentResult = { analysisId: 7, status: 'running' }; element.statusDeadline = Date.now() - 1;
    await element.checkStatus(); element.switchTab('result'); await element.updateComplete;
    expect(element.shadowRoot.querySelector('[data-task-status]').textContent).toContain('状态待确认');
    expect(element.agentResult.status).toBe('running');
  });
  it('does not treat unknown timestamps or quality as current trustworthy facts', async () => {
    const element = await mount();
    const item = { id: 'evidence', kind: 'observation', status: 'fact', quality: 'unknown', observedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 60_000).toISOString(), source: 'collector', payload: { metricId: 'cpu', value: null } };
    element.evidence = { generatedAt: 'bad-date', facts: [item, { ...item, id: 'future', quality: 'good', observedAt: new Date(Date.now() + 120_000).toISOString() }, { ...item, id: 'no-expiry', quality: 'good', validUntil: null }], inferences: [], hypotheses: [], gaps: ['NEW_GAP'], truncated: true };
    await element.updateComplete;
    const text = element.shadowRoot.querySelector('[data-diagnosis-overview]').textContent;
    expect(element.shadowRoot.textContent).toContain('0 / 3 项事实处于有效期且质量有效'); expect(text).toContain('时间未知'); expect(element.shadowRoot.textContent).toContain('返回证据已截断');
    expect(element.shadowRoot.textContent).toContain('部分证据无法确认');
    expect(element.shadowRoot.querySelector('[data-evidence-id="future"]').closest('tr').textContent).toContain('时间未知');
    expect(element.shadowRoot.querySelector('[data-evidence-id="no-expiry"]').closest('tr').textContent).toContain('有效期未知');
  });
  it('keeps querying an existing unknown task even when refreshing evidence is forbidden', async () => {
    const element = await mount();
    history.replaceState({}, '', '/resource-diagnosis?resourceType=instance&resourceId=1&analysisId=7');
    authFetch.mockImplementation(async (url: string) => ({ ok: !url.endsWith('/evidence') && !url.endsWith('/evaluation'), status: url.endsWith('/evidence') ? 403 : 200, json: async () => url.includes('/analyses/') ? { analysisId: 7, status: 'unknown' } : { items: [], gaps: [], truncated: false } }));
    await element.loadEvidence(); await vi.waitFor(() => expect(element.agentResult?.status).toBe('unknown')); await element.updateComplete;
    expect(element.error).toContain('无当前资源证据查看权限');
    expect(element.shadowRoot.querySelector('[data-task-status]').textContent).toContain('结果未知');
    await element.diagnose(true); expect(authFetch.mock.calls.some(([url]) => url.endsWith('/diagnose-agent'))).toBe(false);
  });
});

describe('tracked read-only diagnosis', () => {
  it('stops polling historical unknown and hands off to /workbench only after explicit confirmation', async () => {
    await import('./resource-diagnosis.js'); localStorage.setItem('permissions', '["*"]');
    history.replaceState({}, '', '/resource-diagnosis?resourceType=server&resourceId=3&analysisId=42');
    authFetch.mockImplementation(async (url: string) => ({ ok: !url.endsWith('/evaluation'), json: async () => {
      if (url === '/api/resources') return { items: [] };
      if (url.endsWith('/evidence')) return { facts: [], inferences: [], hypotheses: [], gaps: [], truncated: false };
      if (url.endsWith('/analyses/42')) return { analysisId: 42, status: 'unknown' };
      return { items: [], gaps: [], truncated: false };
    } }));
    const element = document.createElement('resource-diagnosis-page') as any;
    document.body.append(element); await vi.waitFor(() => expect(element.agentResult?.status).toBe('unknown')); await element.updateComplete;
    expect(element.statusTimer).toBeNull(); expect(element.shadowRoot.textContent).toContain('不会自动再次调用');
    const retry = [...element.shadowRoot.querySelectorAll('button')].find((button: any) => button.textContent.includes('确认后重新分析')) as HTMLButtonElement;
    retry.click(); await element.updateComplete;
    expect(authFetch.mock.calls.filter(([url]) => url.endsWith('/diagnose-agent'))).toHaveLength(0);
    const confirm = [...element.shadowRoot.querySelectorAll('button')].find((button: any) => button.textContent.includes('前往工作台发起新调查')) as HTMLButtonElement;
    confirm.click();
    expect(location.pathname).toBe('/workbench');
    expect(decodeURIComponent(location.search)).toContain('"type":"server","id":3');
    expect(authFetch.mock.calls.filter(([url]) => url.endsWith('/diagnose-agent'))).toHaveLength(0);
  });
  it.each(['instance', 'server', 'network_device'])('routes %s read-only diagnosis to formal /workbench investigation without calling diagnose-agent', async type => {
    await import('./resource-diagnosis.js');
    localStorage.setItem('permissions', '["*"]');
    history.replaceState({}, '', `/resource-diagnosis?resourceType=${type}&resourceId=3&returnTo=%2Fdashboard%3Fscope%3Dserver`);
    authFetch.mockImplementation(async (url: string) => ({ ok: !url.endsWith('/evaluation'), json: async () => {
      if (url === '/api/resources') return { items: [] };
      if (url.endsWith('/evidence')) return { facts: [], inferences: [], hypotheses: [], gaps: [], truncated: false };
      return { items: [], gaps: [], truncated: false };
    } }));
    const element = document.createElement('resource-diagnosis-page') as any;
    document.body.append(element); await vi.waitFor(() => expect(element.loading).toBe(false));
    expect(authFetch.mock.calls.some(([url]) => url.endsWith('/diagnose-agent'))).toBe(false);
    expect(element.shadowRoot.querySelector('a[href="/dashboard?scope=server"]')).not.toBeNull();
    await element.diagnose(true);
    expect(location.pathname).toBe('/workbench');
    expect(decodeURIComponent(location.search)).toContain(`"type":"${type}","id":3`);
    expect(authFetch.mock.calls.some(([url]) => url.endsWith('/diagnose-agent'))).toBe(false);
    element.remove(); expect(element.statusTimer).toBeNull();
  });
  it('keeps pending identity on timeout and stops polling when leaving', async () => {
    await import('./resource-diagnosis.js');
    authFetch.mockImplementation(async (url: string) => ({ ok: !url.endsWith('/evaluation'), json: async () => ({ items: [] }) }));
    const element = document.createElement('resource-diagnosis-page') as any;
    document.body.append(element); await new Promise(resolve => setTimeout(resolve, 0));
    element.selected = { type: 'server', id: 1 }; element.agentResult = { analysisId: 9, status: 'running' }; element.statusDeadline = Date.now() - 1;
    await element.checkStatus();
    expect(element.taskMessage).toBe('等待超时，任务状态待确认'); expect(element.agentResult.status).toBe('running');
    element.statusTimer = setTimeout(() => {}, 3000); element.remove(); expect(element.statusTimer).toBeNull();
  });
  it('reads historical completed archive via /analyses/:id and offers formal /workbench link instead of legacy bridge', async () => {
    await import('./resource-diagnosis.js');
    localStorage.setItem('permissions', '["*"]');
    history.replaceState({}, '', '/resource-diagnosis?resourceType=instance&resourceId=3&analysisId=42');
    authFetch.mockImplementation(async (url: string) => ({ ok: !url.endsWith('/evaluation'), json: async () => {
      if (url === '/api/resources') return { items: [] };
      if (url.endsWith('/evidence')) return { facts: [], inferences: [], hypotheses: [], gaps: [], truncated: false };
      if (url.endsWith('/analyses/42')) return { analysisId: 42, status: 'completed', result: { summary: 'Real stored result' } };
      return { items: [], gaps: [], truncated: false };
    } }));
    const element = document.createElement('resource-diagnosis-page') as any;
    document.body.append(element);
    await vi.waitFor(() => expect(element.agentResult?.status).toBe('completed'));
    await element.updateComplete;
    expect(element.shadowRoot.textContent).toContain('Real stored result');
    expect(element.shadowRoot.textContent).toContain('历史诊断上下文');
    expect(element.shadowRoot.querySelector('legacy-analysis-link')).toBeNull();
    const link = element.shadowRoot.querySelector('a.btn') as HTMLAnchorElement | null;
    expect(link?.getAttribute('href')).toMatch(/^\/workbench\?entry=/);
  });
});

describe('diagnostic pack validation', () => {
  async function mount() {
    await import('./resource-diagnosis.js');
    localStorage.setItem('permissions', '["*"]');
    history.replaceState({}, '', '/resource-diagnosis?resourceType=instance&resourceId=1');
    authFetch.mockImplementation(async (url: string) => ({ ok: !url.endsWith('/evaluation'), json: async () => url === '/api/resources' ? { items: [] } : { facts: [], inferences: [], hypotheses: [], gaps: [], truncated: false } }));
    const element = document.createElement('resource-diagnosis-page') as any;
    document.body.append(element);
    await vi.waitFor(() => expect(element.loading).toBe(false));
    return element;
  }
  it('rejects malformed successful packs without rendering them', async () => {
    const element = await mount();
    authFetch.mockResolvedValue({ ok: true, json: async () => null });
    await element.diagnose(false);
    expect(element.pack).toBeNull();
    expect(element.error).toContain('响应结构');
  });

  it('aligns formal investigation handoff permission to chat:view instead of retired ai:manage', async () => {
    await import('./resource-diagnosis.js');
    localStorage.setItem('permissions', '["resources:view","chat:view"]');
    history.replaceState({}, '', '/resource-diagnosis?resourceType=instance&resourceId=1');
    authFetch.mockImplementation(async (url: string) => ({ ok: !url.endsWith('/evaluation'), json: async () => url === '/api/resources' ? { items: [] } : { facts: [], inferences: [], hypotheses: [], gaps: [], truncated: false } }));
    const element = document.createElement('resource-diagnosis-page') as any;
    document.body.append(element);
    await vi.waitFor(() => expect(element.loading).toBe(false));
    const btn = [...element.shadowRoot.querySelectorAll('button')].find((b: any) => b.textContent?.trim() === '开始只读诊断');
    expect(btn).toBeTruthy();

    // Without chat:view (even if ai:manage is present), button is hidden and notice cites chat:view
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: ['resources:view', 'ai:manage'] } }));
    await vi.waitFor(() => expect(element.loading).toBe(false));
    await element.updateComplete;
    const hiddenBtn = [...element.shadowRoot.querySelectorAll('button')].find((b: any) => b.textContent?.trim() === '开始只读诊断');
    expect(hiddenBtn).toBeUndefined();
    expect(element.shadowRoot.textContent).toContain('需要 chat:view');
  });
});
