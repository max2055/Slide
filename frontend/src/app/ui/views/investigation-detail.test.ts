import { afterEach, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { renderInvestigationDetail } from './investigation-detail.ts';
vi.mock('../components/investigation-feedback.ts', () => ({}));
vi.mock('../components/investigation-operation-context.ts', () => ({}));
afterEach(() => { document.body.replaceChildren(); history.replaceState({}, '', '/'); });
const container = () => document.body.appendChild(document.createElement('div'));
 it('shows the latest outcome before process/feedback, with Chinese status and technical details tucked into the process tab', () => {
 const c:any={ detail:{id:'one',title:'调查',goal:'很长的原始调查目标'.repeat(200),profileId:'ops',lifecycle:'waiting',problemStatus:'unconfirmed',resources:[],sessionId:'technical-session',derivedRunState:'partial'},
 results:{items:[{id:'r',version:1,runId:'run',result:{summary:'检查因时间范围超限停止，已保留5项检查。',facts:[{statement:'发现连接数接近上限',evidenceIds:['ev-1']}],unresolvedQuestions:['缺少正式观测'],recommendations:[{priority:'high',action:'缩小时间范围后提交新调查'}],execution:{reasonCode:'INVESTIGATION_TOOL_WINDOW_LIMIT'},rootCauseVerification:{status:'unverified'},provenance:{modelVersion:'deepseek-flash',promptVersion:'ops@1',usageStatus:'available'}}}]}, evidence:[{id:'ev-1',investigationId:'one',requestId:'req',runId:'run',source:'tool:call_1',summary:'活跃连接 180/200',resources:[],observedFrom:null,observedTo:null,collectedAt:'2026-10-21T10:00:00Z',contentHash:'sha256:abc',expiresAt:'2026-10-28T10:00:00Z',status:'expired'}], history:[], snapshot:null, online:true };
 const onSelectEvidence = vi.fn();
 const onJumpToGap = vi.fn();
 const root = container();
 render(renderInvestigationDetail(c,{draft:'',onDraft:()=>{},onContinue:()=>{},onEvidence:()=>{},onSelectEvidence,onJumpToGap}),root);
 const first=root.querySelector('app-card')!;
 expect(first.querySelector('[aria-label="本次调查结果"]')).not.toBeNull();
 expect(first.textContent).toContain('时间范围超出工具上限');
 expect(root.querySelector('details[aria-label="调查目标"]')?.hasAttribute('open')).toBe(false);
 const outcome=root.querySelector('[aria-label="本次调查结果"]'); expect(outcome?.textContent).toContain('时间范围');
 expect(outcome?.textContent).toContain('缺少正式观测');
 const processTab = [...root.querySelectorAll('[role="tab"]')].find(t => t.textContent?.includes('执行过程'));
 expect(processTab?.getAttribute('aria-selected')).toBe('false');
 expect(root.textContent).not.toContain('technical-session');
 expect(root.textContent!.indexOf('根因结论')).toBeLessThan(root.textContent!.indexOf('执行过程'));

 // Evidence citation pill links directly to the referenced evidence
 root.querySelector<HTMLButtonElement>('.inv-cite-pill')!.click();
 expect(onSelectEvidence).toHaveBeenCalledWith('ev-1');

 // Inline gap jump button preselects gap index 0
 root.querySelector<HTMLButtonElement>('.inv-gap-action')!.click();
 expect(onJumpToGap).toHaveBeenCalledWith(0);

 // Switching to process tab reveals technical execution metadata
 render(renderInvestigationDetail(c,{draft:'',onDraft:()=>{},onContinue:()=>{},onEvidence:()=>{},detailTab:'process'}),root);
 expect(root.querySelector('[aria-label="执行过程与技术详情"]')?.textContent).toContain('technical-session');
});

it('labels a saved outcome during an active run without noisy disclaimers', () => {
 const c:any={ detail:{id:'one',title:'调查',goal:'原始目标',profileId:'ops',lifecycle:'waiting',problemStatus:'unconfirmed',resources:[],sessionId:'session',activeRequestId:'current',derivedRunState:'running'},
 results:{items:[{id:'old',version:1,runId:'old-run',result:{summary:'历史部分结果',facts:[],unresolvedQuestions:[],recommendations:[],provenance:{}}}]}, history:[], snapshot:{projection:{runs:{}},runs:[{requestId:'current',state:'running'}]}, online:true };
 render(renderInvestigationDetail(c,{draft:'',onDraft:()=>{},onContinue:()=>{},onEvidence:()=>{}}),container());
 const outcome=document.querySelector('[aria-label="本次调查结果"]')!;
 expect(outcome.textContent).toContain('新一轮分析执行中');
 expect(outcome.textContent).toContain('历史部分结果');
 expect(outcome.textContent).not.toContain('未记录具体缺口，不代表');
});

it('starts a saved draft with its existing goal and no required prompt, only on explicit click', () => {
 const c:any={detail:{id:'one',title:'调查',goal:'核对原窗口',profileId:'ops',lifecycle:'open',problemStatus:'unconfirmed',resources:[],sessionId:'s'},results:{items:[]},history:[],snapshot:null,online:true};
 const submit=vi.fn();c.continue=submit;
 render(renderInvestigationDetail(c,{draft:'',onDraft:()=>{},onContinue:()=>{},onEvidence:()=>{}}),container());
 expect(submit).not.toHaveBeenCalled();
 const button=[...document.querySelectorAll('button')].find(b=>b.textContent==='开始分析');expect(button).toBeDefined();button!.click();
 expect(submit).toHaveBeenCalledWith('核对原窗口');
});

it('links only to the event bound to this investigation, and keeps the full long conclusion available', () => {
 history.replaceState({}, '', '/workbench?investigation=one&returnTo=%2Fworkbench');
 const summary = '事件 #22899 的触发及恢复有历史观测。' + '本次窗口的原始观测字段与限制。'.repeat(40);
 const c:any={ detail:{id:'one',title:'事件调查',goal:'核对',profileId:'ops',lifecycle:'open',problemStatus:'unconfirmed',
   resources:[],sessionId:'s',sourceEventIds:[22900],context:{entry:{sourceEventIds:[22899,22899,-1]}}}, history:[], snapshot:null,
   results:{items:[{id:'result',version:1,result:{summary,facts:[],recommendations:[{priority:'high',action:'核对原事件'}],unresolvedQuestions:[],provenance:{}}}]} };
 const root=container();
 const options={draft:'',onDraft:()=>{},onContinue:()=>{},onEvidence:()=>{}};
 render(renderInvestigationDetail(c,{...options,permissions:new Set(['alert:view'])}),root);
 const links=[...root.querySelectorAll<HTMLAnchorElement>('.investigation-next-actions a')];
 expect(links).toHaveLength(1);
 expect(new URL(links[0].href).searchParams.get('eventId')).toBe('22899');
 expect(new URL(links[0].href).searchParams.get('returnTo')).toContain('/workbench?investigation=one');
 expect(root.querySelector<HTMLDetailsElement>('.investigation-full-result')?.open).toBe(false);
 expect(root.querySelector('.investigation-full-result')?.textContent).toContain(summary);
 render(renderInvestigationDetail(c,options),root);
 expect(root.querySelector('.investigation-next-actions a')).toBeNull();
});

it('shows authorized automatic source links before a result exists and removes them on permission loss', () => {
 history.replaceState({}, '', '/workbench?investigation=auto');
 const c:any={detail:{id:'auto',title:'自动调查',goal:'核对',profileId:'ops',lifecycle:'open',problemStatus:'unconfirmed',
   resources:[],sessionId:'s',activeRequestId:'run',sourceEventIds:[52,51,52,-1]},results:{items:[]},history:[],snapshot:null};
 const root=container();
 const options={draft:'',onDraft:()=>{},onContinue:()=>{},onEvidence:()=>{}};
 const links=()=>Array.from(root.querySelectorAll<HTMLAnchorElement>('.inv-meta a[data-workbench-key]'));
 render(renderInvestigationDetail(c,{...options,permissions:new Set(['alert:view'])}),root);
 expect(links().map(link=>new URL(link.href).searchParams.get('eventId'))).toEqual(['52','51']);
 expect(new URL(links()[0].href).searchParams.get('returnTo')).toBe('/workbench?investigation=auto');
 render(renderInvestigationDetail(c,{...options,permissions:new Set(['chat:view'])}),root);
 expect(links()).toHaveLength(0);
 expect(root.textContent).not.toContain('事件 #52');
});

it('pins exact requested resultVersion and refuses silent fallback to latest version when missing', () => {
 history.replaceState({}, '', '/workbench?investigation=inv-1&resultVersion=1');
 const c:any={
   detail:{id:'inv-1',version:2,title:'多版本调查',goal:'核对',profileId:'ops',lifecycle:'open',problemStatus:'unconfirmed',resources:[],sessionId:'s'},
   results:{items:[
     {version:1,runId:'r1',result:{summary:'V1 结论',facts:[],unresolvedQuestions:[],recommendations:[],provenance:{modelVersion:'m1',promptVersion:'1',promptHash:'h1'}}},
     {version:2,runId:'r2',result:{summary:'V2 最新结论',facts:[],unresolvedQuestions:[],recommendations:[],provenance:{modelVersion:'m2',promptVersion:'1',promptHash:'h2'}}},
   ],loading:false},history:[
     {id:'message-1',role:'user',runId:'r1',content:'V1 执行消息'},
     {id:'message-2',role:'user',runId:'r2',content:'V2 执行消息'},
   ],snapshot:null,
 };
 const root=container();
 const options={draft:'',onDraft:()=>{},onContinue:()=>{},onEvidence:()=>{},detailTab:'process' as const};
 render(renderInvestigationDetail(c,options),root);
 expect(root.textContent).toContain('V1 结论');
 expect(root.textContent).not.toContain('V2 最新结论');
 expect(root.textContent).toContain('切换到最新版');
 expect(root.querySelector('.investigation-messages')?.textContent).toContain('V1 执行消息');
 expect(root.textContent).not.toContain('V2 执行消息');

 history.replaceState({}, '', '/workbench?investigation=inv-1&resultVersion=9');
 render(renderInvestigationDetail(c,options),root);
 expect(root.textContent).toContain('未找到第 9 版结果');
 expect(root.textContent).not.toContain('V2 最新结论');
 expect(root.querySelector('.investigation-messages')).toBeNull();

 history.replaceState({}, '', '/workbench?investigation=inv-1&resultVersion=1');
 c.history = [{id:'legacy',role:'user',content:'没有执行标识的旧会话消息'}];
 render(renderInvestigationDetail(c,options),root);
 expect(root.querySelector('app-empty-state[title="尚未加载第 1 版过程消息"]')).not.toBeNull();
 expect(root.textContent).not.toContain('没有执行标识的旧会话消息');
});
