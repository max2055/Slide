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

it('preserves Stage-1 projectionSummary verbatim alongside previewPointCount and uses real fields in compact fallback (Round-18 P1-4)', async () => {
  const { investigationToolContextResult } = await import('./executor.js');
  const { projectMetricSeries } = await import('../monitoring/hertzbeat/metric-projection.js');
  const start = Date.parse('2026-11-29T04:20:00.000Z');

  // 1. Single-series 120 -> Stage-1 60 points: model preview keeps <=8 points but preserves exact Stage-1 projectionSummary.
  const raw120 = [{
    dimension: 'db_orders_17',
    points: Array.from({ length: 120 }, (_, i) => ({
      time: start + i * 10_000,
      value: i === 30 ? 16 : (i >= 112 ? 4 : 3),
    })),
  }];
  const stage1 = projectMetricSeries(raw120, { maxTotalPoints: 60, focus: 'balanced', window: { from: start, to: start + 120 * 10_000 } });
  assert.equal(stage1.series[0].projectionSummary.inputPoints, 120);
  assert.equal(stage1.series[0].projectionSummary.outputPoints, 60);
  assert.equal(stage1.series[0].projectionSummary.maxGapMs, 10_000);
  const receipt = {
    success: true,
    status: 'warning',
    data: {
      source: 'hertzbeat',
      resource: { type: 'instance', id: 101 },
      status: 'partial',
      truncated: true,
      window: { from: start, to: start + 120 * 10_000 },
      metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'available', dimension: { id: 'database' }, series: stage1.series }],
    },
  };
  const before = JSON.stringify(receipt);
  const preview = JSON.parse(String(investigationToolContextResult(receipt, 'qm-stage1', 'ops', 'query_metrics')));
  assert.equal(JSON.stringify(receipt), before, 'Stage-1 receipt must remain unmutated');
  assert.equal(preview.data.contextProjection, 'hertzbeat_monitoring_v1');
  const s = preview.data.metrics[0].series[0];
  assert.equal(s.receiptPointCount, 60);
  assert.equal(s.previewPointCount, s.points.length);
  assert.ok(s.points.length <= 8);
  assert.deepEqual(s.projectionSummary, stage1.series[0].projectionSummary, 'Stage-1 projectionSummary must NOT be overwritten with 60->8 stats');

  // 2. Compact fallback (includeSummary=true) emits real SeriesProjectionSummary fields (inputPoints/maxGapMs/truncated, never dead originalPoints/gapCount).
  const mediumRaw = Array.from({ length: 30 }, (_, idx) => ({
    dimension: `db_med_${String(idx).padStart(2, '0')}`,
    points: Array.from({ length: 40 }, (_, pt) => ({ time: start + pt * 10_000, value: idx === 5 && pt === 12 ? 99 : 4 })),
  }));
  const mediumStage1 = projectMetricSeries(mediumRaw, { maxTotalPoints: 300, focus: 'balanced', window: { from: start, to: start + 40 * 10_000 } });
  const mediumReceipt = {
    success: true,
    status: 'warning',
    data: {
      source: 'hertzbeat',
      resource: { type: 'instance', id: 101 },
      status: 'partial',
      truncated: true,
      metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'available', dimension: { id: 'database' }, series: mediumStage1.series }],
    },
  };
  const mediumPreviewStr = String(investigationToolContextResult(mediumReceipt, 'qm-compact-med', 'ops', 'query_metrics'));
  assert.ok(Buffer.byteLength(mediumPreviewStr) <= 16384);
  const mediumPreview = JSON.parse(mediumPreviewStr);
  assert.equal(mediumPreview.data.contextProjection, 'hertzbeat_monitoring_compact_v1');
  const s5 = mediumPreview.data.metrics[0].series[5];
  assert.equal(s5.projectionSummary.inputPoints, 40);
  assert.equal(s5.projectionSummary.maxGapMs, 10_000);
  assert.equal(s5.projectionSummary.peak.value, 99);
  assert.equal(s5.projectionSummary.truncated, true);
  assert.equal('originalPoints' in s5.projectionSummary, false);
  assert.equal('gapCount' in s5.projectionSummary, false);

  // 3. 50-DB x 120-point compact fallback preserves peak <= 16384B across all 120 time positions and representative series indices.
  for (const [dbIdx, ptIdx] of [[0, 0], [0, 60], [17, 30], [25, 119], [49, 0], [49, 87]] as const) {
    const raw50 = Array.from({ length: 50 }, (_, d) => ({
      dimension: d === dbIdx ? 'db_target_peak' : `db_svc_${String(d).padStart(2, '0')}`,
      points: Array.from({ length: 120 }, (_, p) => ({ time: start + p * 10_000, value: d === dbIdx && p === ptIdx ? 16 : 3 })),
    }));
    const proj50 = projectMetricSeries(raw50, { maxTotalPoints: 60, focus: 'balanced', window: { from: start, to: start + 120 * 10_000 } });
    const raw50Receipt = {
      success: true,
      status: 'warning',
      data: {
        source: 'hertzbeat',
        resource: { type: 'instance', id: 101 },
        status: 'partial',
        truncated: true,
        metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'available', dimension: { id: 'database' }, series: proj50.series }],
      },
    };
    const out50Str = String(investigationToolContextResult(raw50Receipt, `qm-50-${dbIdx}-${ptIdx}`, 'ops', 'query_metrics'));
    assert.ok(Buffer.byteLength(out50Str) <= 16384, `50-DB preview exceeded 16384B: ${Buffer.byteLength(out50Str)}`);
    const out50 = JSON.parse(out50Str);
    assert.equal(out50.data.evidenceOmitted, undefined);
    const target = out50.data.metrics[0].series.find((x: any) => x.dimension === 'db_target_peak');
    assert.ok(target?.points?.some((p: any) => p.value === 16 && p.time === start + ptIdx * 10_000), `Lost peak at (${dbIdx},${ptIdx})`);
  }
});

it('preserves bounded read_postgres_activity v5 lock_wait_chains inline and omits oversized payloads cleanly (#1236)', async () => {
  const { investigationToolContextResult } = await import('./executor.js');
  const receipt = {
    success: true,
    data: {
      instanceId: 101,
      source: 'database_direct',
      observedAt: '2026-12-22T00:05:00.000Z',
      rows: [{ pid: 201, database_name: 'orders', state: 'active', wait_event_type: 'Lock', wait_event: 'relation', duration_seconds: 24 }],
      session_states: [
        { state: 'active', wait_event_type: 'Lock', session_count: 2, max_state_age_seconds: 25, max_xact_age_seconds: 25 },
        { state: 'idle in transaction', wait_event_type: 'Client', session_count: 1, max_state_age_seconds: 96, max_xact_age_seconds: 98 },
      ],
      lock_wait_chains: {
        edges: [{ waiting_pid: 201, blocking_pid: 101, blocking_state: 'idle in transaction' }],
        root_blockers: [{ pid: 101, state: 'idle in transaction', blocked_session_count: 1 }],
        has_cycle: false,
        truncated: false,
        graph_complete: true,
      },
      truncated: false,
    },
  };
  const inline = JSON.parse(String(investigationToolContextResult(receipt, 'pg-call-1', 'ops', 'read_postgres_activity')));
  assert.equal(inline.data.evidenceOmitted, undefined);
  assert.equal(inline.data.contextReference.toolCallId, 'pg-call-1');
  assert.equal(inline.data.lock_wait_chains.root_blockers[0].pid, 101);
  assert.equal(inline.data.session_states[1].state, 'idle in transaction');

  const oversized = {
    ...receipt,
    data: {
      ...receipt.data,
      lock_wait_chains: {
        ...receipt.data.lock_wait_chains,
        edges: Array.from({ length: 64 }, (_, i) => ({
          waiting_pid: 1000 + i,
          blocking_pid: 101,
          waiting_application_name: 'x'.repeat(250),
        })),
      },
    },
  };
  const omitted = JSON.parse(String(investigationToolContextResult(oversized, 'pg-call-big', 'ops', 'read_postgres_activity')));
  assert.equal(omitted.data.evidenceOmitted, true);
  assert.equal(omitted.data.contextReference.toolCallId, 'pg-call-big');
});

it('preserves bounded read_oracle_activity v6 lock_wait_chains inline and omits oversized payloads cleanly (#1246)', async () => {
  const { investigationToolContextResult } = await import('./executor.js');
  const receipt = {
    success: true,
    data: {
      instanceId: 201,
      engine: 'oracle',
      source: 'database_direct',
      observedAt: '2026-12-22T01:05:00.000Z',
      rows: [{ session_id: 301, schema_name: 'ERP', state: 'active', wait_class: 'Application', wait_event: 'enq: TX - row lock contention', duration_seconds: 25 }],
      session_states: [
        { state: 'inactive', wait_class: null, session_count: 14, max_duration_seconds: 400 },
        { state: 'active', wait_class: 'Application', session_count: 2, max_duration_seconds: 25 },
      ],
      lock_wait_chains: {
        edges: [{ waiting_session_id: 301, blocking_session_id: 101, blocking_state: 'inactive' }],
        root_blockers: [{ session_id: 101, state: 'inactive', blocked_session_count: 1 }],
        has_cycle: false,
        truncated: false,
        graph_complete: true,
      },
      truncated: false,
    },
  };
  const inline = JSON.parse(String(investigationToolContextResult(receipt, 'ora-call-1', 'ops', 'read_oracle_activity')));
  assert.equal(inline.data.evidenceOmitted, undefined);
  assert.equal(inline.data.contextReference.toolCallId, 'ora-call-1');
  assert.equal(inline.data.lock_wait_chains.root_blockers[0].session_id, 101);

  const oversized = {
    ...receipt,
    data: {
      ...receipt.data,
      lock_wait_chains: {
        ...receipt.data.lock_wait_chains,
        edges: Array.from({ length: 64 }, (_, i) => ({
          waiting_session_id: 1000 + i,
          blocking_session_id: 101,
          waiting_module: 'x'.repeat(260),
        })),
      },
    },
  };
  const omitted = JSON.parse(String(investigationToolContextResult(oversized, 'ora-call-big', 'ops', 'read_oracle_activity')));
  assert.equal(omitted.data.evidenceOmitted, true);
  assert.equal(omitted.data.contextReference.toolCallId, 'ora-call-big');
});

it('preserves bounded read_dameng_activity v6 lock_wait_chains inline and omits oversized payloads cleanly (#1247)', async () => {
  const { investigationToolContextResult } = await import('./executor.js');
  const receipt = {
    success: true,
    data: {
      instanceId: 301,
      engine: 'dameng',
      source: 'database_direct',
      observedAt: '2026-12-22T02:05:00.000Z',
      rows: [{ session_id: '14001', trx_id: '9002', schema_name: 'FINANCE', state: 'active', duration_seconds: 18 }],
      session_states: [
        { state: 'idle', session_count: 11, max_duration_seconds: 320 },
        { state: 'active', session_count: 2, max_duration_seconds: 18 },
      ],
      lock_wait_chains: {
        edges: [{ waiting_trx_id: '9002', blocking_trx_id: '9001', blocking_state: 'idle' }],
        root_blockers: [{ trx_id: '9001', session_id: '14000', state: 'idle', blocked_session_count: 1 }],
        has_cycle: false,
        truncated: false,
        graph_complete: true,
      },
      truncated: false,
    },
  };
  const inline = JSON.parse(String(investigationToolContextResult(receipt, 'dm-call-1', 'ops', 'read_dameng_activity')));
  assert.equal(inline.data.evidenceOmitted, undefined);
  assert.equal(inline.data.contextReference.toolCallId, 'dm-call-1');
  assert.equal(inline.data.lock_wait_chains.root_blockers[0].trx_id, '9001');

  const oversized = {
    ...receipt,
    data: {
      ...receipt.data,
      lock_wait_chains: {
        ...receipt.data.lock_wait_chains,
        edges: Array.from({ length: 64 }, (_, i) => ({
          waiting_trx_id: String(9000 + i),
          blocking_trx_id: '9001',
          waiting_app_name: 'x'.repeat(260),
        })),
      },
    },
  };
  const omitted = JSON.parse(String(investigationToolContextResult(oversized, 'dm-call-big', 'ops', 'read_dameng_activity')));
  assert.equal(omitted.data.evidenceOmitted, true);
  assert.equal(omitted.data.contextReference.toolCallId, 'dm-call-big');
});

it('preserves bounded read_linux_diagnostics v6 ssh_direct snapshots inline and omits oversized payloads cleanly (#1248)', async () => {
  const { investigationToolContextResult } = await import('./executor.js');
  const receipt = {
    success: true,
    data: {
      serverId: 401,
      os_type: 'centos',
      source: 'ssh_direct',
      observedAt: '2026-12-22T03:05:00.000Z',
      requested_sections: ['overview', 'top_processes'],
      overview: { load_1m: 1.2, memory_total_mb: 16000, memory_available_mb: 4200 },
      top_processes: [{ pid: 102, comm: 'mysqld', cpu_percent: 78.2, mem_percent: 42.1, elapsed: '05:10:00' }],
      truncated: false,
    },
  };
  const inline = JSON.parse(String(investigationToolContextResult(receipt, 'linux-call-1', 'ops', 'read_linux_diagnostics')));
  assert.equal(inline.data.evidenceOmitted, undefined);
  assert.equal(inline.data.contextReference.toolCallId, 'linux-call-1');
  assert.equal(inline.data.top_processes[0].comm, 'mysqld');

  const oversized = {
    ...receipt,
    data: {
      ...receipt.data,
      recent_warnings: Array.from({ length: 120 }, (_, i) => ({
        unit: 'app.service',
        severity: 'error',
        message: `msg-${i}-${'x'.repeat(180)}`,
      })),
    },
  };
  const omitted = JSON.parse(String(investigationToolContextResult(oversized, 'linux-call-big', 'ops', 'read_linux_diagnostics')));
  assert.equal(omitted.data.evidenceOmitted, true);
  assert.equal(omitted.data.contextReference.toolCallId, 'linux-call-big');
});

it('preserves bounded read_network_device_status v6 snmp_direct snapshots inline and omits oversized payloads cleanly (#1249)', async () => {
  const { investigationToolContextResult } = await import('./executor.js');
  const receipt = {
    success: true,
    data: {
      networkDeviceId: 501,
      vendor: 'huawei',
      source: 'snmp_direct',
      observedAt: '2026-12-22T04:05:00.000Z',
      probe: { reachable: true, sys_name: 'core-sw-01', uptime_seconds: 3600, quality: 'good' },
      interface_summary: { total: 48, oper_up: 47, oper_down: 1, admin_down: 0, counter_semantics: 'cumulative_snapshot_not_rate' },
      interfaces: [{ if_index: 2, name: 'GE1/0/2', admin_status: 'up', oper_status: 'down', in_errors: 12 }],
      truncated: false,
    },
  };
  const inline = JSON.parse(String(investigationToolContextResult(receipt, 'net-call-1', 'ops', 'read_network_device_status')));
  assert.equal(inline.data.evidenceOmitted, undefined);
  assert.equal(inline.data.contextReference.toolCallId, 'net-call-1');
  assert.equal(inline.data.interfaces[0].name, 'GE1/0/2');

  const oversized = {
    ...receipt,
    data: {
      ...receipt.data,
      interfaces: Array.from({ length: 120 }, (_, i) => ({
        if_index: i + 1,
        name: `GE1/0/${i + 1}`,
        alias: 'x'.repeat(160),
        admin_status: 'up',
        oper_status: 'down',
      })),
    },
  };
  const omitted = JSON.parse(String(investigationToolContextResult(oversized, 'net-call-big', 'ops', 'read_network_device_status')));
  assert.equal(omitted.data.evidenceOmitted, true);
  assert.equal(omitted.data.contextReference.toolCallId, 'net-call-big');
});
