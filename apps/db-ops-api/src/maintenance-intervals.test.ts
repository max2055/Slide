import {describe,it,expect,vi} from 'vitest';
import {MaintenanceInput,MaintenanceIntervals,WeeklyInput,effectiveIntervals,intervalContains,type Interval} from './maintenance-intervals.js';
import {actorContextService,type ActorContext} from './auth/actor-context.js';
const ref={type:'instance' as const,id:7};
const value={name:'维护',reason:'升级',resources:[ref],timezone:'Asia/Shanghai',starts_at:'2026-11-01T00:00:00Z',ends_at:'2026-11-01T02:00:00Z'};
const first:Interval={...value,id:'window',revision:1,cancelled_at:null,changed_at:'2026-11-01T00:00:00Z',actor_id:1};
describe('MAX244 immutable maintenance interval contract',()=>{
 it('rejects invalid timezone, duplicate resources, empty scope and reversed deadline',()=>{
  for(const v of [{...value,timezone:'bad'},{...value,resources:[ref,ref]},{...value,resources:[]},{...value,ends_at:value.starts_at}])expect(MaintenanceInput.safeParse(v).success).toBe(false);
 });
 it('validates legacy periodic edits without changing recurrence semantics',()=>{
  const weekly={name:'周期',reason:'',resources:[ref],timezone:'Asia/Shanghai',day_of_week:'2,4',start_time:'23:00',end_time:'01:00'};
  expect(WeeklyInput.parse(weekly)).toEqual(weekly);
  for(const changed of [{timezone:'bad'},{day_of_week:'8'},{start_time:'25:00'},{end_time:'23:00'},{resources:[{type:'server',id:7}]},{resources:[]}])expect(WeeklyInput.safeParse({...weekly,...changed}).success).toBe(false);
 });
 it('does not rewrite the original resource or reason after edits or cancellation',()=>{
  const second={...first,revision:2,reason:'延期',resources:[{type:'server' as const,id:8}],changed_at:'2026-11-01T01:00:00Z'};
  const cancelled={...second,revision:3,cancelled_at:'2026-11-01T01:30:00Z',changed_at:'2026-11-01T01:30:00Z'};
  const ranges=effectiveIntervals([first,second,cancelled]);
  expect(ranges[0]).toMatchObject({reason:'升级',resources:[ref],effective_to:'2026-11-01T01:00:00.000Z'});
  expect(ranges[1].effective_to).toBe('2026-11-01T01:30:00.000Z');
  expect(ranges[2].effective_from).toBe(ranges[2].effective_to);
 });
 it('uses half-open boundaries and preserves overlapping windows independently',()=>{
  expect(intervalContains(first,ref,Date.parse(first.starts_at))).toBe(true);
  expect(intervalContains(first,ref,Date.parse(first.ends_at))).toBe(false);
  expect(intervalContains({...first,id:'overlap'},ref,Date.parse(first.starts_at))).toBe(true);
  expect(intervalContains(first,{type:'server',id:7},Date.parse(first.starts_at))).toBe(false);
 });
});

describe('GitHub #1188 maintenance soft-delete handling',()=>{
 const admin:ActorContext={userId:1,username:'admin',roles:['admin'],permissions:['*'],sessionVersion:1,instanceScopes:{},requestId:'req-1'};
 const makePool=(execute:(sql:string,values?:unknown[])=>Promise<[any,any?]>)=>({
  getConnection:async()=>({
   query:vi.fn(async()=>[[]]),
   execute,
   beginTransaction:vi.fn(async()=>{}),
   commit:vi.fn(async()=>{}),
   rollback:vi.fn(async()=>{}),
   release:vi.fn(),
   destroy:vi.fn(),
  }),
 });

 it('filters soft-deleted assets out of maintenance resource picker',async()=>{
  const reval=vi.spyOn(actorContextService,'revalidateActorOn').mockResolvedValue(admin);
  const queries:string[]=[];
  try{
   const svc=new MaintenanceIntervals(()=>makePool(async(sql)=>{
    if(sql.includes('maintenance_scope_lock')) return [[]];
    queries.push(sql);
    return [[{id:1,name:'active-item'}]];
   }) as any);
   const list=await svc.resources(admin);
   expect(list).toHaveLength(3);
   expect(queries).toHaveLength(3);
   for(const sql of queries) expect(sql).toContain("WHERE lifecycle_state = 'available'");
  }finally{reval.mockRestore();}
 });

 it('allows cancelling an interval or weekly window whose referenced resource is soft-deleted, while blocking non-cancel writes',async()=>{
  const reval=vi.spyOn(actorContextService,'revalidateActorOn').mockResolvedValue(admin);
  try{
   const storedInterval:Interval={...first,id:'win-deleted',revision:1,cancelled_at:null};
   const svc=new MaintenanceIntervals(()=>makePool(async(sql)=>{
    if(sql.includes('FROM maintenance_operations')) return [[]];
    if(sql.includes('FROM maintenance_intervals WHERE id=?')) return [[{payload:JSON.stringify(storedInterval)}]];
    if(sql.includes("lifecycle_state = 'available'")) return [[]];
    return [[]];
   }) as any,()=>Date.parse('2026-11-01T00:30:00Z'));

   const cancelled=await svc.change(admin,'win-deleted',{expected_revision:1,operation_key:'cancel-deleted-1',cancel:true});
   expect(cancelled).toMatchObject({success:true,noop:false});
   expect((cancelled.window as Interval).cancelled_at).toBe('2026-11-01T00:30:00.000Z');

   await expect(svc.change(admin,null,{expected_revision:0,operation_key:'create-deleted-1',value})).rejects.toMatchObject({code:'MAINTENANCE_RESOURCE_MISSING',status:404});

   const weeklyRow={id:5,name:'周维护',description:'升级',instance_id:7,day_of_week:'2',start_time:'01:00:00',end_time:'02:00:00',timezone:'Asia/Shanghai',enabled:1,revision:1,updated_at:'2026-11-01T00:00:00Z'};
   let updatedRow={...weeklyRow};
   const weeklySvc=new MaintenanceIntervals(()=>makePool(async(sql)=>{
    if(sql.includes('FROM maintenance_operations')) return [[]];
    if(sql.includes('FROM maintenance_windows WHERE id=? FOR UPDATE')) return [[weeklyRow]];
    if(sql.startsWith('UPDATE maintenance_windows')) { updatedRow={...weeklyRow,enabled:0,revision:2}; return [{}]; }
    if(sql.includes('FROM maintenance_windows WHERE id=?')) return [[updatedRow]];
    if(sql.includes("lifecycle_state = 'available'")) return [[]];
    return [[]];
   }) as any,()=>Date.parse('2026-11-01T00:30:00Z'));

   const weeklyCancelled=await weeklySvc.change(admin,'5',{expected_revision:1,operation_key:'cancel-weekly-1',cancel:true});
   expect(weeklyCancelled).toMatchObject({success:true,noop:false});
  }finally{reval.mockRestore();}
 });
});
