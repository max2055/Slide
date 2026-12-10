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
function page() { const el=new InstanceDetailPage() as any; el.instanceId=1; el.monitoring={id:1,source:'slide'}; el.loading=false; el.instance={name:'订单库',db_type:'mysql',host:'local',port:3306,status:'active',health_status:'healthy',hasCredential:true,last_health_check_at:new Date().toISOString()}; return el; }
function text(el:any) {const root=document.createElement('div');roots.push(root);render(el.render(),root);return root.textContent!;}
afterEach(()=>{fetch.mockReset();roots.forEach(root=>root.remove());roots.length=0;localStorage.removeItem('permissions');});
it('defaults to Slide metrics for an unbound resource and exposes monitoring config and the SQL workbench', async () => {
  localStorage.setItem('permissions', JSON.stringify(['instance:view', 'instance:query']));
  fetch.mockImplementation(async () => new Response(null, { status: 404 }));
  const el = page();
  el.overview = snapshot();
  const content = text(el);
  expect(content).toContain('正常');
  expect(content).toContain('监控配置');
  expect(content).toContain('SQL 控制台');
  const root = roots[0];
  document.body.append(root);
  const viewer = root.querySelector('hertzbeat-viewer');
  await vi.waitFor(() => expect(viewer?.shadowRoot?.querySelector('resource-metric-browser')).toBeTruthy());
  expect(fetch).toHaveBeenCalledWith('/api/resources/instance/1/hertzbeat/metrics', expect.anything());
});
it.each([
  [{freshness:'stale',observedAt:new Date(Date.now()-600_000).toISOString(),gaps:['OBSERVATIONS_STALE']}, '样本已过期'],
  [{freshness:'missing',observedAt:null,gaps:['OBSERVATIONS_EMPTY']}, '暂无样本'],
  [{quality:'partial',gaps:[]}, '监控状态未知'],
  [{gaps:['ALERTS_UNAVAILABLE']}, '监控状态未知'],
])('never promotes incomplete Slide snapshot evidence to healthy: %j',(overrides, label)=>{
  const el=page();el.overview=snapshot(overrides);expect(text(el)).toContain(label);
  expect(text(el)).not.toContain('正常');
});
it('discards a previous resource response even after returning to its id',async()=>{
  let finish!:(response:Response)=>void;
  fetch.mockImplementationOnce(()=>new Promise(resolve=>finish=resolve));
  const el=page();const old=el.loadOverview();
  el.instanceId=2;fetch.mockResolvedValue(new Response(JSON.stringify({item:snapshot({resource:{type:'instance',id:2}})})));await el.loadOverview();
  el.instanceId=1;fetch.mockResolvedValue(new Response(JSON.stringify({item:snapshot({label:'current'})})));await el.loadOverview();
  finish(new Response(JSON.stringify({item:snapshot({label:'obsolete'})})));await old;
  expect(el.overview.label).toBe('current');
});
it('clears previous evidence on failed/forbidden reads and malformed success',async()=>{
  const el=page();
  for(const response of [new Response('{}',{status:403}),new Response('{}',{status:503}),new Response('{}'),new Response(JSON.stringify({item:{resource:{type:'instance',id:1},status:'healthy'}}))]) {
    el.overview=snapshot();fetch.mockResolvedValue(response);await el.loadOverview();
    expect(el.overview).toBeNull();expect(el.overviewError).not.toBe('');expect(text(el)).not.toContain('正常');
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
