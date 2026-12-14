import {it} from 'vitest';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
it('bounds the HertzBeat history preview with question-driven projection and preserves the full investigation receipt', async () => {
  const { investigationToolContextResult } = await import('./executor.js');
  const points = Array.from({ length: 60 }, (_, index) => ({
    time: 1760000000000 + index * 1000,
    // Non-tail peak at index 10 must NOT be lost by tail-only truncation (§7.3)
    value: index === 10 ? 99 : index,
  }));
  const result = { success: true, data: { source: 'hertzbeat', metrics: [
    { id: 'postgresql.connections.by-database', status: 'partial', series: [{ dimension: 'approved-db', points }] },
  ] } };
  const projected = JSON.parse(String(investigationToolContextResult(result, 'history-call', 'ops', 'query_metrics')));
  assert.equal(projected.data.contextReference.toolCallId, 'history-call');
  const series = projected.data.metrics[0].series[0];
  assert.equal(series.dimension, 'approved-db');
  assert.equal(series.receiptPointCount, 60);
  assert.ok(series.points.length <= 8);
  assert.ok(series.points.some((p: { time: number; value: number }) => p.time === points[10].time && p.value === 99));
  assert.equal(series.projectionSummary.peak.value, 99);
  assert.equal(series.projectionSummary.peak.time, points[10].time);
  assert.equal(result.data.metrics[0].series[0].points.length, 60);
});
it('omits oversized top-level rows while retaining warnings and canonical receipt identity',async()=>{
 const {investigationToolContextResult:project}=await import('./executor.js');
 const {responseHash}=await import('@slide/agent-core');
 const value={success:true,status:'warning',rows:Array(200).fill('bounded-row'),observedAt:'2026-10-22T03:00:00Z',
  summary:'Source incomplete; unknown is not healthy',next_actions:['inspect source'],artifacts:{reference:'evidence:1'}};
 const before=JSON.stringify(value),view=JSON.parse(String(project(value,'row-call','ops')));
 assert.equal(view.rows,undefined);
 assert.equal(view.summary,value.summary);assert.deepEqual(view.next_actions,value.next_actions);
 assert.deepEqual(view.artifacts,value.artifacts);assert.equal(view.observedAt,value.observedAt);
 assert.deepEqual(view.data,{contextReference:{toolCallId:'row-call',sha256:responseHash(value),bytes:Buffer.byteLength(before)},evidenceOmitted:true,requiresNarrowerRead:true});
 assert.equal(JSON.stringify(value),before);
 assert.deepEqual(JSON.parse(String(project({success:true,rows:['one']},'small','ops'))),{success:true,rows:['one']});
 const failure={...value,success:false,status:'error'};assert.equal(project(failure,'failed','ops'),failure);
 const denied={...value,policyDecision:{allow:false,reasonCode:'DENIED'}};assert.equal(project(denied,'denied','ops'),denied);
 assert.deepEqual(JSON.parse(String(project(value,'system','system'))),value);
});
it('bounded tool context preserves durable evidence and full batches',async()=>{

const mod=await import(new URL('./executor.js',import.meta.url).href);
// The predecessor returned successful Ops objects unchanged.
const project=mod.investigationToolContextResult??((value:any)=>value);
const {responseHash}=await import('@slide/agent-core');
const base=new URL('../../../../packages/agent-core/src/',import.meta.url).href;
const {ContextManager}=await import(base+'runtime/context-manager.ts');
const {ToolRegistry}=await import(base+'tool-registry.ts');
const {NoopHook}=await import(base+'runner.ts');
const metric={metric_name:'filesystem_size_bytes',metric_value:12345,dimensions:{device:'disk0',mountpoint:'/'},recorded_at:'2026-10-20T01:04:52Z',unit:'bytes',quality:{status:'good',gaps:[]}};
const large={success:true,status:'ok',data:{latest:Array.from({length:11},()=>({...metric})),history:Array.from({length:22},()=>({...metric}))},summary:'bounded metric read',next_actions:[]};
const before=JSON.stringify(large),messages:any[]=[{role:'system',content:'Read only. Missing evidence is unknown.'},{role:'user',content:'protected goal '+ 'x'.repeat(5800)}];
for(let batch=0;batch<2;batch++){
 const calls=Array.from({length:4},(_,i)=>({id:`b${batch}t${i}`,type:'function',function:{name:'get_server_metrics',arguments:'{"serverId":3,"maxRows":100}'}}));
 messages.push({role:'assistant',content:'',tool_calls:calls});
 for(let i=0;i<calls.length;i++){
  const raw=i===3?large:{success:true,status:'ok',data:{observations:[metric]},summary:'read only'};
  const view=project(raw,calls[i].id,'ops');
  messages.push({role:'tool',tool_call_id:calls[i].id,name:'get_server_metrics',content:typeof view==='string'?view:JSON.stringify(view,null,2)});
 }
}
const spec:any={initialMessages:messages,tools:new ToolRegistry(),model:'fixture',maxIterations:3,maxToolResultChars:128000,hook:new NoopHook(),contextWindowTokens:16000,maxTokens:4096};
const manager=new ContextManager(spec);
manager.assertFits(manager.project(messages));
assert.equal(JSON.stringify(large),before,'full SQL receipt must not mutate');
const reference=JSON.parse(project(large,'current-tool','ops'));
assert.equal(reference.data.contextReference.toolCallId,'current-tool');
assert.equal(reference.data.contextReference.sha256,responseHash(large));
assert.equal(reference.data.contextReference.bytes,Buffer.byteLength(before));
const reordered=Object.fromEntries(Object.entries(large).reverse());assert.equal(JSON.parse(project(reordered,'current-tool','ops')).data.contextReference.sha256,reference.data.contextReference.sha256,'MySQL JSON object key normalization must retain the same receipt reference');
assert.equal(reference.data.evidenceOmitted,true);assert.equal(reference.data.requiresNarrowerRead,true);
assert.equal(reference.summary,large.summary);assert.equal(reference.status,'warning');
const small={success:true,status:'ok',data:{latest:[metric],history:[metric],freshness:metric.recorded_at,gaps:[]}};
assert.deepEqual(JSON.parse(project(small,'small','ops')),small,'narrowed live evidence remains exact');
const failure={success:false,status:'error',error:'DENIED'};
assert.equal(project(failure,'failed','ops'),failure,'ToolExecutor must retain object failure semantics');
assert.deepEqual(JSON.parse(project(large,'system','system')),large,'unchanged System lossless projection');
});

it('model references remain ephemeral and repeated projection preserves full canonical input', async () => {
 const {investigationContextMessages}=await import('./executor.js');
 const {OpenAIProvider}=await import('@slide/agent-core');
 const raw:any[]=[{role:'tool',tool_call_id:'receipt',content:JSON.stringify({success:true,data:{rows:Array(200).fill('bounded-row')}})}];
 const before=JSON.stringify(raw);
 const view=investigationContextMessages(raw,'ops');
 assert.equal(JSON.stringify(raw),before);
 assert.equal(JSON.parse(String(view[0].content)).data.evidenceOmitted,true);
 assert.deepEqual(investigationContextMessages(view,'ops'),view);
 assert.equal(investigationContextMessages(raw,'system'),raw);
 const provider=new OpenAIProvider({apiKey:'fixture',model:'deepseek-flash'});
 assert.deepEqual(investigationContextMessages(provider.projectMessages(view),'ops').map(m=>m.content),view.map(m=>m.content));
});

it('post-execution failure projection preserves denial details and all business error fields', async () => {
 const {investigationContextMessages,investigationToolContextResult}=await import('./executor.js');
 const business={success:false,status:'error',errorCode:'METRIC_REFERENCE_REVIEW_REQUIRED',error:'Cannot read legacy metric',data:{state:'unknown'},next_actions:['review migration']};
 const allowed={...business,policyDecision:{allow:true,reasonCode:'ALLOW',actor:{userId:1},requestId:'receipt'}};
 const denied={...business,policyDecision:{allow:false,reasonCode:'RESOURCE_SCOPE_DENIED',resource:{type:'server',id:3}}};
 const messages:any[]=[{role:'tool',tool_call_id:'allowed',content:JSON.stringify(allowed,null,2)},
   {role:'tool',tool_call_id:'denied',content:JSON.stringify(denied,null,2)}];
 const before=JSON.stringify(messages);
 const view=investigationContextMessages(messages,'ops');
 assert.deepEqual(JSON.parse(String(view[0].content)),business);
 assert.deepEqual(JSON.parse(String(view[1].content)),denied);
 assert.equal(investigationToolContextResult(allowed,'allowed','ops'),allowed,'executor failure object stays unchanged');
 assert.equal(JSON.stringify(messages),before);
 assert.equal(investigationContextMessages(messages,'system'),messages);
 assert.deepEqual(investigationContextMessages(view,'ops'),view);
});

it('preserves non-display warnings, nonempty actions, unknown values and even atypical successful denials', async()=>{
 const {investigationContextMessages}=await import('./executor.js');
 const values=[
  {success:true,status:'warning',summary:'A source is missing; this is not healthy',data:{value:null,quality:'unknown',reason:'source_error'},next_actions:['verify source'],artifacts:{reference:'evidence:1'}},
  {success:true,status:'warning',policyDecision:{allow:false,reasonCode:'DENIED'},data:{padding:'x'.repeat(2000)}},
  {success:false,status:'error',error:'uncertain; do not replay',data:{state:'unknown',padding:'x'.repeat(2000)}},
 ];
 const raw:any[]=values.map((v,i)=>({role:'tool',tool_call_id:`case${i}`,content:JSON.stringify(v)}));
 const before=JSON.stringify(raw),view=investigationContextMessages(raw,'ops');
 assert.deepEqual(view.map(m=>JSON.parse(String(m.content))),values);
 assert.equal(JSON.stringify(raw),before);
});
