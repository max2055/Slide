import {displayTime} from '../views/diagnosis-presentation.ts';
import {authFetch} from '../../../api/index.ts';
vi.mock('../../../api/index.ts',()=>({authFetch:vi.fn()}));
import {afterEach,expect,it,vi} from 'vitest';
import {InvestigationAttention,attentionUrl,type WorkspaceAttentionItem} from './investigation-attention.ts';
const item:WorkspaceAttentionItem={investigationId:'inv',investigationVersion:8,scopeVersion:'scope',resultId:'result',resultVersion:2,title:'跨页调查',updatedAt:'2026-11-02T00:00:00.000Z',kind:'continue',planId:null,planVersion:null,planHash:null,approvalId:null,executionId:null};
afterEach(()=>{document.body.replaceChildren();vi.clearAllMocks();});
const reply=(data:unknown)=>({ok:true,status:200,json:async()=>data}) as Response;
it('reads its own server page and preserves exact original references and safe return destination',async()=>{
 const api=vi.mocked(authFetch);api.mockResolvedValue(reply({items:[item],nextCursor:'next',unavailable:false}));
 const view=new InvestigationAttention();document.body.append(view);await vi.waitFor(()=>expect(view.shadowRoot!.textContent).toContain('跨页调查'));await view.updateComplete;
 expect(api).toHaveBeenCalledTimes(1);expect(String(api.mock.calls[0][0])).toContain('/api/operations/workspace-attention');
 const link=new URL(view.shadowRoot!.querySelector<HTMLAnchorElement>('a[data-workbench-key="inv"]')!.href);expect(link.searchParams.get('attentionVersion')).toBe('8');expect(link.searchParams.get('attentionResult')).toBe('result');expect(link.searchParams.get('returnTo')).toBe('/workbench');
 const next=[...view.shadowRoot!.querySelectorAll('button')].find(b=>b.textContent==='加载更多')!;next.click();await vi.waitFor(()=>expect(api).toHaveBeenCalledTimes(2));expect(String(api.mock.calls[1][0])).toContain('cursor=next');
 expect(api.mock.calls.every(([,init])=>!init?.method)).toBe(true);
});
it('clears records on revocation, including an in-flight late response',async()=>{
 let done!:(r:Response)=>void;const api=vi.mocked(authFetch);api.mockImplementation(()=>new Promise(r=>done=r));
 const view=new InvestigationAttention();document.body.append(view);await view.updateComplete;
 window.dispatchEvent(new CustomEvent('slide-permissions-loaded',{detail:{permissions:[]}}));done(reply({items:[item],nextCursor:null}));
 await vi.waitFor(()=>expect(view.shadowRoot!.textContent).toContain('内容已清除'));expect(view.shadowRoot!.querySelector('a[href*=attentionVersion]')).toBeNull();
});
it('refresh projects disappearance of processed originals and exposes partial errors',async()=>{
 const api=vi.mocked(authFetch);api.mockResolvedValueOnce(reply({items:[item],nextCursor:null})).mockResolvedValueOnce(reply({items:[],nextCursor:null,unavailable:true}));
 const view=new InvestigationAttention();document.body.append(view);await vi.waitFor(()=>expect(view.shadowRoot!.querySelector('a[data-workbench-key]')).not.toBeNull());
 view.shadowRoot!.querySelector<HTMLButtonElement>('button.btn-refresh')!.click();await vi.waitFor(()=>expect(view.shadowRoot!.textContent).toContain('部分行动状态暂不可核验'));expect(view.shadowRoot!.querySelector('a[href*=attentionVersion]')).toBeNull();
});
it('renders concise follow-up summary without inventing chart samples', async()=>{
 const api=vi.mocked(authFetch);api.mockResolvedValue(reply({items:[{...item,kind:'approve',planId:'p',planVersion:3,
 planUpdatedAt:'2026-11-03T03:00:00Z',expiresAt:null,decisionSummary:{
 conclusion:'授权旧结果的结论',recommendation:null,asOf:'2026-11-01T01:00:00Z',
 sourceRef:{type:'investigation_result',id:'old',version:1},targetRef:null,displayName:null,impact:null,stage:'pending_approval'
 }}],nextCursor:null,unavailable:false}));
 const view=new InvestigationAttention();document.body.append(view);
 await vi.waitFor(()=>expect(view.shadowRoot!.textContent).toContain('授权旧结果的结论'));
 const text=view.shadowRoot!.textContent!;
 expect(text).toContain('审批计划');
 const timeEl=view.shadowRoot!.querySelector('time[datetime]')!;
 expect(timeEl.getAttribute('datetime')).toBe(item.updatedAt);
 expect(timeEl.getAttribute('title')).toContain(displayTime(item.updatedAt));
 expect(view.shadowRoot!.querySelector('svg,canvas')).toBeNull();
});

it('displays concise subject, metadata, and contextual action button for long conclusions', async () => {
 const conclusion = '事件 #22899 的触发与恢复均可用本次正式历史观测复核：' + '观测与冻结快照核对记录。'.repeat(40);
 const api = vi.mocked(authFetch);
 api.mockResolvedValue(reply({items:[{...item,
  derivedRunState:'completed',evidenceCount:8,gapCount:2,
  primaryResource:{type:'instance',id:7,name:'mysql3306',kindLabel:'MySQL'},
  context:{entry:{sourceEventIds:[22899],metric:{id:'linux.filesystem.discovered_used_bytes'}}},
  decisionSummary:{conclusion, recommendation:'补采最新样本', sourceRef:null}}], nextCursor:null}));
 const view = new InvestigationAttention();
 document.body.append(view);
 await vi.waitFor(() => expect(view.shadowRoot!.querySelector('h3')?.textContent).toBe('事件 #22899 · 文件系统已用空间'));
 expect(view.shadowRoot!.querySelector('a[data-workbench-key="inv"]')?.textContent).toBe('进入核实');
 expect(view.shadowRoot!.textContent).toContain('mysql3306');
 expect(view.shadowRoot!.textContent).toContain('8 项证据');
 expect(view.shadowRoot!.textContent).toContain('2 项待核实');
 expect(view.shadowRoot!.querySelectorAll('.mini-step-bar').length).toBe(4);
 expect(view.shadowRoot!.querySelector('svg,canvas')).toBeNull();
});

it('filters by statusFilter and emits summary counts and clear-filter event', async () => {
 const verifyItem: WorkspaceAttentionItem = { ...item, investigationId: 'inv-v', title: '待核实项', derivedRunState: 'completed' };
 const partialItem: WorkspaceAttentionItem = { ...item, investigationId: 'inv-p', title: '部分完成项', derivedRunState: 'partial' };
 const api = vi.mocked(authFetch);
 api.mockResolvedValue(reply({ items: [verifyItem, partialItem], nextCursor: null, unavailable: false }));
 const summaries: unknown[] = [];
 let cleared = false;
 const view = new InvestigationAttention();
 view.addEventListener('attention-summary', (e) => summaries.push((e as CustomEvent).detail));
 view.addEventListener('attention-clear-filter', () => { cleared = true; });
 document.body.append(view);
 await vi.waitFor(() => expect(view.shadowRoot!.textContent).toContain('部分完成项'));
 expect(summaries.at(-1)).toMatchObject({ loaded: true, total: 2, verifyCount: 1, partialCount: 1 });

 view.statusFilter = 'partial';
 await view.updateComplete;
 expect(view.shadowRoot!.textContent).toContain('部分完成项');
 expect(view.shadowRoot!.textContent).not.toContain('待核实项');
 expect(view.shadowRoot!.querySelector('a[data-workbench-key="inv-p"]')?.textContent).toBe('继续分析');

 view.shadowRoot!.querySelector<HTMLButtonElement>('.filter-clear-chip')!.click();
 expect(cleared).toBe(true);
});

const badgeText = (el: Element | null) =>
  el ? [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim() : '';

it('stops showing 加载更多 and + badge once the last page returns nextCursor: null', async () => {
 const item2: WorkspaceAttentionItem = { ...item, investigationId: 'inv-2', title: '第二页调查' };
 const api = vi.mocked(authFetch);
 api.mockReset();
 api
  .mockResolvedValueOnce(reply({ items: [item], nextCursor: 'cursor-p2', unavailable: false }))
  .mockResolvedValueOnce(reply({ items: [item2], nextCursor: null, unavailable: false }));
 const view = new InvestigationAttention();
 document.body.append(view);
 await vi.waitFor(() => expect(view.shadowRoot!.textContent).toContain('跨页调查'));
 await view.updateComplete;
 expect(badgeText(view.shadowRoot!.querySelector('app-badge'))).toBe('1+');
 const loadMoreBtn = [...view.shadowRoot!.querySelectorAll('button')].find(b => b.textContent === '加载更多')!;
 expect(loadMoreBtn).toBeTruthy();
 loadMoreBtn.click();
 await vi.waitFor(() => expect(view.shadowRoot!.textContent).toContain('第二页调查'));
 await view.updateComplete;
 expect([...view.shadowRoot!.querySelectorAll('button')].find(b => b.textContent === '加载更多')).toBeUndefined();
 expect(badgeText(view.shadowRoot!.querySelector('app-badge'))).toBe('2');
});

it('clears accumulated sensitive items when loadMore fails with 401/403', async () => {
 const api = vi.mocked(authFetch);
 api.mockReset();
 api
  .mockResolvedValueOnce(reply({ items: [item], nextCursor: 'cursor-p2', unavailable: false }))
  .mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ error: 'FORBIDDEN' }) } as Response);
 const view = new InvestigationAttention();
 document.body.append(view);
 await vi.waitFor(() => expect(view.shadowRoot!.textContent).toContain('跨页调查'));
 await view.updateComplete;
 const loadMoreBtn = [...view.shadowRoot!.querySelectorAll('button')].find(b => b.textContent === '加载更多')!;
 loadMoreBtn.click();
 await vi.waitFor(() => expect(view.shadowRoot!.querySelector('a[data-workbench-key]')).toBeNull());
 expect(view.shadowRoot!.textContent).not.toContain('跨页调查');
});

it('renders 待核验 badge instead of 0 when unavailable is true and items is empty', async () => {
 const api = vi.mocked(authFetch);
 api.mockReset();
 api.mockResolvedValueOnce(reply({ items: [], nextCursor: null, unavailable: true }));
 const view = new InvestigationAttention();
 document.body.append(view);
 await vi.waitFor(() => expect(view.shadowRoot!.textContent).toContain('部分行动状态暂不可核验'));
 await view.updateComplete;
 const badge = view.shadowRoot!.querySelector('app-badge');
 expect(badgeText(badge)).toBe('待核验');
 expect(badge?.getAttribute('variant')).toBe('warn');
});
