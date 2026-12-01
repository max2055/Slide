import {afterEach,expect,it,vi} from 'vitest';
const {authFetch}=vi.hoisted(()=>({authFetch:vi.fn()}));
vi.mock('../../../api/index.js',()=>({authFetch}));
import './template-library.js';
import type { TemplateLibraryPage } from './template-library.js';
import type { AppDialog } from './app-dialog.js';
const settle=()=>new Promise(resolve=>setTimeout(resolve,20));
afterEach(()=>{document.body.replaceChildren();authFetch.mockReset();});
it('discards a late library response after session revocation',async()=>{
 let release!:(value:Response)=>void;
 authFetch.mockImplementation((path:string)=>path.endsWith('/library')?new Promise(resolve=>{release=resolve;}):Promise.resolve(new Response(JSON.stringify({candidates:[],unavailable:[]}))));
 const element=document.createElement('template-library');document.body.append(element);await settle();
 window.dispatchEvent(new Event('slide-session-expired'));
 release(new Response(JSON.stringify({can_manage:true,templates:[{template:{name:'旧主体的模板',template_id:'old'},builtin:true,resource_types:['instance'],item_count:1}]})));await settle();
 expect(element.shadowRoot!.textContent).not.toContain('旧主体的模板');expect(element.shadowRoot!.textContent).toContain('登录或权限已变更');
});
it('explains read failure and offers refresh instead of claiming an empty library',async()=>{
 authFetch.mockImplementation(()=>Promise.resolve(new Response(JSON.stringify({error:'TEMPLATE_STORE_UNAVAILABLE'}),{status:503})));
 const element=document.createElement('template-library');document.body.append(element);await settle();
 expect(element.shadowRoot!.querySelector('[role="alert"]')?.textContent).toContain('暂时无法完成操作');
 expect(element.shadowRoot!.textContent).not.toContain('没有匹配的模板');
 expect([...element.shadowRoot!.querySelectorAll('button')].some(button=>button.textContent?.includes('刷新模板库'))).toBe(true);
});

const fixture=()=>({can_manage:true,builtin:false,template:{template_id:'custom',name:'原名称',revision:1},versions:[],
 items:[{item_id:'item',version:1,display_name:'原监控项',canonical_metric:{id:'metric',semantic_version:'1'},unit:'count',dimensions:[],collector_ref:{package_release:'pkg@1#hash'}}],
 draft:{revision:1,aggregate:{items:[{item_id:'item',version:1}],triggers:[],parameters:{defaults:{interval_ms:60000},schema:{}}}}});

it('shows the current published version in the library and read-only detail', async () => {
  const draft = fixture();
  const template = { ...draft.template, current_published_version: 2 };
  const current = { version: 2, items: draft.items, aggregate: draft.draft.aggregate };
  authFetch.mockImplementation((path: string) => Promise.resolve(Response.json(path.endsWith('/library')
    ? { can_manage: false, templates: [{ template, builtin: false, resource_types: ['instance'], item_count: 1 }] }
    : { ...draft, can_manage: false, template, current })));
  const element = document.createElement('template-library') as TemplateLibraryPage;
  document.body.append(element);
  await settle();
  const root = element.shadowRoot!;
  const name = root.querySelector<HTMLButtonElement>('button[data-template-id="custom"]')!;
  expect(name.closest('tr')?.textContent).toContain('已就绪');
  expect(name.closest('tr')?.textContent).not.toContain('v2');
  name.click();
  await settle();
  expect(root.querySelector('.title-meta')?.textContent).toContain('已就绪');
  expect(root.querySelector('.title-meta')?.textContent).not.toContain('v2');
});

async function mounted(){
 authFetch.mockImplementation((path:string)=>Promise.resolve(new Response(JSON.stringify(path.endsWith('/library')?{can_manage:true,templates:[]}:path.endsWith('/capabilities')?{candidates:[],unavailable:[]}:fixture()))));
 const element:any=document.createElement('template-library');document.body.append(element);await settle();await element.open('custom');return element;
}
for(const read of ['load','open'])it(`R1 clears old facts after direct ${read} 403 and recovers`,async()=>{
 const element=await mounted();
 authFetch.mockResolvedValue(new Response(JSON.stringify({error:'FORBIDDEN'}),{status:403}));
 await (read==='load'?element.load():element.open('custom'));await settle();
 expect(element.library).toBeNull();expect(element.editor).toBeNull();expect(element.capabilities).toBeNull();expect(element.busy).toBe(false);
 authFetch.mockImplementation(()=>Promise.resolve(new Response(JSON.stringify({can_manage:false,templates:[]}))));await element.load();expect(element.library.can_manage).toBe(false);
});
it('R1 ignores a late editor success after a direct read rejection',async()=>{
 const element=await mounted();let release!:(r:Response)=>void;
 authFetch.mockImplementationOnce(()=>new Promise(resolve=>release=resolve));const late=element.open('custom');
 authFetch.mockResolvedValue(new Response('{}',{status:403}));await element.load();release(new Response(JSON.stringify(fixture())));await late;
 expect(element.editor).toBeNull();expect(element.library).toBeNull();
});
it('R1 disables writes on permission rejection and allows editing built-in templates when authorized',async()=>{
 const element=await mounted();
 element.editor={...fixture(),builtin:true};
 await element.updateComplete;
 expect([...element.shadowRoot.querySelectorAll('button')].some((b:HTMLButtonElement)=>b.textContent?.trim()==='编辑')).toBe(true);
 authFetch.mockImplementation(()=>Promise.resolve(new Response(JSON.stringify({error:'TEMPLATE_FORBIDDEN'}),{status:403})));
 await element.mutate('name',{},()=>{});expect(element.editor.can_manage).toBe(false);expect(element.library.can_manage).toBe(false);expect(element.retry).toBeNull();
 element.editor={...fixture(),builtin:true};await element.mutate('name',{},()=>{});expect(element.editor.can_manage).toBe(false);expect(element.error).toContain('编辑权限已变更');
 await element.mutate('copy',{},()=>{});expect(element.editor.can_manage).toBe(false);
});
it('keeps edit fields out of the published view and confirms leaving an unsaved edit', async () => {
  const element = await mounted();
  const root = element.shadowRoot!;
  expect(root.querySelector('input[aria-label="模板名称"]')).toBeNull();
  await element.open('custom', true);
  const input = root.querySelector('input[aria-label="模板名称"]') as HTMLInputElement;
  input.value = '未保存名称'; input.dispatchEvent(new Event('input'));
  await settle();
  await element.leave();
  expect(element.discard).toBe(true);
  expect(element.editor).not.toBeNull();
  await element.back();
  expect(element.editor).toBeNull();
});

it('preserves the monitoring item when it is the scope of a trigger', async () => {
  const element = await mounted();
  await element.open('custom', true);
  const editor = element.editor;
  const aggregate = {
    ...editor.draft.aggregate,
    triggers: [{ rule_id: 'threshold-rule', scope: 'item:item', version: 1 }],
  };
  element.editor = { ...editor, draft: { ...editor.draft, aggregate } };
  await element.updateComplete;
  const root: ShadowRoot = element.shadowRoot!;
  root.querySelector<HTMLButtonElement>('button[aria-label="移除 原监控项"]')!.click();
  await element.updateComplete;
  expect(element.editor.draft.aggregate).toEqual(aggregate);
  expect(root.querySelector('[role="alert"]')?.textContent).toContain('触发器仍引用该监控项');
});

it.each([false, true])('explains removed trigger dependencies when saving with publish=%s', async publish => {
  const element = await mounted();
  await element.open('custom', true);
  authFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'TRIGGER_DEPENDENCY_UNKNOWN' }), { status: 422 }));
  await element.save(publish);
  await element.updateComplete;
  expect(authFetch.mock.calls.at(-1)?.[0]).toBe('/api/metrics/templates/custom/save');
  expect(JSON.parse(authFetch.mock.calls.at(-1)?.[1].body).publish).toBe(publish);
  expect(element.shadowRoot.querySelector('[role="alert"]')?.textContent).toContain('先在已发布模板中解除触发器依赖');
  expect(element.editing).toBe(true);
  expect(element.retry).toBeNull();
});

it('R1 session rejection clears facts even on a built-in write',async()=>{
 const element=await mounted();element.editor={...fixture(),builtin:true};
 authFetch.mockResolvedValueOnce(new Response('{}',{status:401}));await element.mutate('name',{},()=>{});
 expect(element.editor).toBeNull();expect(element.library).toBeNull();expect(element.capabilities).toBeNull();expect(element.busy).toBe(false);
});
it('R1 control: unknown write retries retain the original operation key',async()=>{
 const element=await mounted();let attempt=0;const keys:string[]=[];
 authFetch.mockImplementation((_path:string,init:RequestInit)=>{keys.push(JSON.parse(String(init.body)).operation_key);return Promise.resolve(++attempt===1?new Response('{}',{status:503}):new Response('{}'));});
 await element.mutate('name',{name:'同键恢复'},()=>{});expect(element.retry).toBeTruthy();await element.retry();expect(keys[0]).toBe(keys[1]);expect(element.retry).toBeNull();
});

it('creates and opens a draft from an empty library and safely retries an uncertain response', async () => {
  const writes: Array<{ name: string; operation_key: string }> = [];
  authFetch.mockImplementation((path: string, init?: RequestInit) => {
    if (path.endsWith('/templates') && init?.method === 'POST') {
      writes.push(JSON.parse(String(init.body)));
      return Promise.resolve(writes.length === 1 ? new Response('{}', { status: 503 })
        : Response.json({ template: fixture().template }));
    }
    if (path.endsWith('/library')) return Promise.resolve(Response.json({ can_manage: true, templates: [] }));
    if (path.endsWith('/capabilities')) return Promise.resolve(Response.json({ candidates: [], unavailable: [] }));
    return Promise.resolve(Response.json(fixture()));
  });
  const element = document.createElement('template-library') as TemplateLibraryPage;
  document.body.append(element);
  await settle();
  const root = element.shadowRoot!;
  [...root.querySelectorAll('button')].find(button => button.textContent === '新建模板')!.click();
  await element.updateComplete;
  const field = root.querySelector<HTMLInputElement>('input[aria-label="新模板名称"]')!;
  field.value = '原名称';
  field.dispatchEvent(new Event('input'));
  await element.updateComplete;
  root.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  await settle();
  expect(field.disabled).toBe(true);
  [...root.querySelectorAll('button')].find(button => button.textContent === '重试同一操作')!.click();
  await settle();
  expect(writes).toEqual([{ name: '原名称', operation_key: expect.any(String) }, writes[0]]);
  expect(root.querySelector<AppDialog>('app-dialog')?.open).toBe(false);
  expect(root.querySelector<HTMLInputElement>('input[aria-label="模板名称"]')?.value).toBe('原名称');
});

it('disables opening another template until the pending create result is known', async () => {
  const template = fixture().template;
  authFetch.mockImplementation((path: string) => {
    if (path.endsWith('/library')) return Promise.resolve(Response.json({
      can_manage: true, templates: [{ template, builtin: false, resource_types: ['instance'], item_count: 1 }],
    }));
    if (path.endsWith('/capabilities')) return Promise.resolve(Response.json({ candidates: [], unavailable: [] }));
    return Promise.resolve(new Response('{}', { status: 503 }));
  });
  const element = document.createElement('template-library') as TemplateLibraryPage;
  document.body.append(element);
  await settle();
  const root = element.shadowRoot!;
  [...root.querySelectorAll('button')].find(button => button.textContent === '新建模板')!.click();
  await element.updateComplete;
  const field = root.querySelector<HTMLInputElement>('input[aria-label="新模板名称"]')!;
  field.value = '另一个模板';
  field.dispatchEvent(new Event('input'));
  await element.updateComplete;
  root.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  await settle();
  expect(root.querySelector<HTMLButtonElement>('button[data-template-id]')?.disabled).toBe(true);
});

it('keeps an acknowledged draft in the list when the first editor read fails', async () => {
  authFetch.mockImplementation((path: string) => {
    if (path.endsWith('/templates')) return Promise.resolve(Response.json({ template: fixture().template }));
    if (path.endsWith('/library')) return Promise.resolve(Response.json({ can_manage: true, templates: [] }));
    if (path.endsWith('/capabilities')) return Promise.resolve(Response.json({ candidates: [], unavailable: [] }));
    return Promise.resolve(new Response('{}', { status: 503 }));
  });
  const element = document.createElement('template-library') as TemplateLibraryPage;
  document.body.append(element);
  await settle();
  const root = element.shadowRoot!;
  [...root.querySelectorAll('button')].find(button => button.textContent === '新建模板')!.click();
  await element.updateComplete;
  const field = root.querySelector<HTMLInputElement>('input[aria-label="新模板名称"]')!;
  field.value = '原名称';
  field.dispatchEvent(new Event('input'));
  await element.updateComplete;
  root.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  await settle();
  expect(root.querySelector('[role="status"]')?.textContent).toContain('草稿已创建');
  expect(root.querySelector('button[data-template-id="custom"]')).not.toBeNull();
  expect(root.querySelector('[role="alert"]')).not.toBeNull();
  expect(authFetch.mock.calls.filter(([path]) => path.endsWith('/library'))).toHaveLength(1);
});

it('hides builtin/custom origin clutter and distinguishes unpublished drafts with items/triggers from empty templates', async () => {
  const draft = fixture();
  draft.draft.aggregate.triggers = [{ rule_id: 'r1', scope: 'item:item', version: 1 }];
  authFetch.mockImplementation((path: string) => Promise.resolve(Response.json(path.endsWith('/library')
    ? {
        can_manage: true,
        templates: [
          { template: draft.template, builtin: true, resource_types: ['instance'], item_count: 1, trigger_count: 1, discovery_count: 0 },
          { template: { ...draft.template, template_id: 'empty', name: '空模板' }, builtin: false, resource_types: [], item_count: 0, trigger_count: 0, discovery_count: 0 },
        ],
      }
    : { ...draft, builtin: true })));
  const element = document.createElement('template-library') as TemplateLibraryPage;
  document.body.append(element);
  await settle();
  const root = element.shadowRoot!;
  expect(root.querySelector('select[aria-label="模板来源"]')).toBeNull();
  expect(root.textContent).not.toContain('内置');
  expect(root.textContent).not.toContain('自定义');
  const draftRow = root.querySelector<HTMLButtonElement>('button[data-template-id="custom"]')!.closest('tr')!;
  expect(draftRow.textContent).toContain('草稿（待保存生效）');
  const emptyRow = root.querySelector<HTMLButtonElement>('button[data-template-id="empty"]')!.closest('tr')!;
  expect(emptyRow.textContent).toContain('待配置监控项');

  root.querySelector<HTMLButtonElement>('button[data-template-id="custom"]')!.click();
  await settle();
  expect(root.querySelector('app-badge')).toBeNull();
  root.querySelector<HTMLButtonElement>('#template-tab-triggers')!.click();
  await element.updateComplete;
  expect(root.textContent).toContain('草稿中已有 1 个触发器');
  expect(root.textContent).not.toContain('还没有触发器');
});
