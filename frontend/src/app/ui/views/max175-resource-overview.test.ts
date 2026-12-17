import { afterEach, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { authFetch } from '../../../api/index.js';
import { InstanceDetailPage } from './instance-detail.js';
import './server-detail.js';
import { evidenceTime } from './health-score-state.js';
vi.mock('../../../api/index.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../api/index.js')>(), authFetch: vi.fn(),
}));
const fetch = vi.mocked(authFetch);
const roots: HTMLElement[] = [];
const snapshot = (overrides = {}) => ({resource:{type:'instance',id:1},label:'订单库',status:'healthy',quality:'good',freshness:'fresh',observedAt:new Date().toISOString(),unresolvedAlerts:0,relationCount:0,impactScope:[],gaps:[], ...overrides});
function page() { const el=new InstanceDetailPage() as any; el.instanceId=1; el.monitoring={id:1,source:'none'}; el.loading=false; el.instance={name:'订单库',db_type:'mysql',host:'local',port:3306,status:'active',health_status:'healthy',hasCredential:true,last_health_check_at:new Date().toISOString()}; return el; }
function text(el:any) {const root=document.createElement('div');roots.push(root);render(el.render(),root);return root.textContent!;}
afterEach(()=>{fetch.mockReset();roots.forEach(root=>root.remove());roots.length=0;localStorage.removeItem('permissions');});
it('renders unassociated HertzBeat monitoring state without falling back to Slide metrics or SQL workbench', async () => {
  localStorage.setItem('permissions', JSON.stringify(['instance:view', 'instance:query']));
  fetch.mockImplementation(async () => new Response(null, { status: 404 }));
  const el = page();
  const content = text(el);
  expect(content).toContain('未监控');
  expect(content).not.toContain('Slide 采集配置');
  expect(content).not.toContain('SQL 控制台');
  const root = roots[0];
  document.body.append(root);
  const summary = root.querySelector('hertzbeat-kpi-summary');
  await vi.waitFor(() => expect(summary?.shadowRoot?.querySelector('app-empty-state')?.getAttribute('title')).toBe('未关联监控'));
  expect(summary?.shadowRoot?.querySelector('resource-metric-browser')).toBeNull();
  expect(fetch).toHaveBeenCalledWith('/api/resources/instance/1/hertzbeat/metrics', expect.anything());
});
it.each([
  [{ id: 1, source: 'hertzbeat', task: 'up', sample: 'stale', sampleAt: Date.now() - 600_000, alert: 'clear' }, '待检查'],
  [{ id: 1, source: 'hertzbeat', task: 'up', sample: 'empty', sampleAt: null, alert: 'clear' }, '待检查'],
  [{ id: 1, source: 'hertzbeat', task: 'down', sample: 'fresh', sampleAt: Date.now(), alert: 'clear' }, '待检查'],
  [{ id: 1, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: Date.now(), alert: 'firing' }, '有告警'],
  [{ id: 1, source: 'none' }, '未监控'],
])('never promotes incomplete or alerting HertzBeat summary to normal: %j', (summary, label) => {
  const el = page();
  el.monitoring = summary;
  const content = text(el);
  expect(content).toContain(label);
  expect(content).not.toContain('采集正常');
});
it('clears previous monitoring summary on failed, forbidden or malformed responses', async () => {
  const el = page();
  const healthy = { id: 1, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: Date.now(), alert: 'clear' };
  for (const response of [new Response('{}', { status: 403 }), new Response('{}', { status: 503 }), new Response('{}')]) {
    el.monitoring = healthy;
    fetch.mockResolvedValue(response);
    await el.loadMonitoring(1, el.contextVersion);
    expect(el.monitoring).toBeNull();
    expect(text(el)).not.toContain('采集正常');
  }
});

function monitoringPage(kind: 'instance' | 'server') {
  if (kind === 'instance') return page();
  const element = document.createElement('server-detail') as any;
  element.serverId = 1;
  element.server = { id: 1, host: 'server.test', port: 22, label: '托管服务器' };
  element.loading = false;
  return element;
}

it.each(['instance', 'server'] as const)('uses the authorized %s title summary, skips legacy reads and rejects stale responses', async kind => {
  const el = monitoringPage(kind);
  const endpoint = `/api/resources/${kind}/hertzbeat/monitoring-summary`;
  const sampleAt = Date.now() - 86_400_000;
  const stale = { id: 1, source: 'hertzbeat', task: 'up', sample: 'stale', sampleAt, alert: 'unknown' };
  let finish!: (response: Response) => void;
  fetch.mockImplementationOnce(() => new Promise(resolve => finish = resolve));
  const old = el.loadMonitoring(1, el.contextVersion);

  fetch.mockResolvedValueOnce(Response.json({ items: [stale] }));
  await el.loadMonitoring(1, el.contextVersion, false);
  expect(fetch.mock.calls[1][1]?.refreshAccess).toBe(kind === 'instance' ? false : true);
  expect(text(el)).toContain('待检查');
  const badge = roots.at(-1)!.querySelector('.rd-title-row app-badge');
  expect(badge?.getAttribute('title')).toContain('样本已过期');
  const heading = roots.at(-1)!.querySelector('.rd-meta')?.textContent;
  expect(heading).toContain(`最近有效样本 ${evidenceTime(new Date(sampleAt).toISOString())} · 已过期`);
  finish(Response.json({ items: [{ id: 1, source: 'slide' }] }));
  await old;
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([endpoint, endpoint]);
  expect(el.monitoring).toEqual(stale);

  fetch.mockResolvedValueOnce(Response.json({ items: [{ id: 1, source: 'none' }] }));
  await el.loadMonitoring(1, el.contextVersion);
  expect(text(el)).toContain('未监控');
  expect(roots.at(-1)!.querySelector('.rd-meta')?.textContent).not.toContain('最近有效样本');
});

it.each(['instance', 'server'] as const)('discards an in-flight %s heading when access changes', async kind => {
  const el = monitoringPage(kind);
  let finish!: (response: Response) => void;
  fetch.mockImplementationOnce(() => new Promise(resolve => finish = resolve));
  const pending = el.loadMonitoring(1, el.contextVersion);
  el.onPermissionsChanged();
  finish(Response.json({ items: [{ id: 1, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: Date.now(), alert: 'clear' }] }));
  await pending;
  expect(el.monitoring).toBeNull();
  expect(text(el)).not.toContain('采集正常');
});
