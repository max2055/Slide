import type { MetricDefinition } from '../../contracts/metrics/index.js';
import { builtinReleases, canonicalDefinitions } from '../packages/builtins.js';
import { sealRelease, type ImplementationSpec, type PackageRelease } from '../packages/model.js';
import { capacityDefinition, databaseReads, databaseReleases, databaseVersions, implementationId, postgres1616Release, vendorLifecycleReleases, type DatabaseRead, type Engine } from './catalog.js';

function field(name: string, id: string, meaning: string, unit: MetricDefinition['unit'] = 'count', float = false) {
  const definition: Extract<MetricDefinition, { category: 'extension' }> = {
    category: 'extension', namespace: id.split('.')[0], id, semantic_version: '1.0.0', meaning, unit,
    resource_type: 'instance', scope: 'resource', kind: 'gauge', roles: ['diagnostic'], temporality: 'instant', monotonic: false,
    value_type: float ? 'float64' : 'uint64', dimensions: { keys: [], max_series_per_resource: 1, max_value_length: 128, overflow: 'reject' },
    aggregation: { time: ['last', 'min', 'max', 'mean'], space: ['none'], missing: 'preserve_null', min_coverage: 1, quantiles: 'not_applicable' }, lifecycle: 'active',
  };
  return { name, definition };
}
function counterField(name:string,id:string,meaning:string,unit:MetricDefinition['unit']='count'){
  const f=field(name,id,meaning,unit);f.definition.kind='counter';f.definition.monotonic=true;f.definition.temporality='cumulative';f.definition.aggregation.time=['last','rate'];return f;
}
// Fixed reads only. Unlike the historical providers these never invent zero/100 on NULL or errors.
const frozenDiagnosticReads: DatabaseRead[] = [
  ...databaseReads.filter(r=>r.engine==='mysql'&&['connections','limit','size','transactions'].includes(r.name)).map(r=>({...r,name:`diagnostics_${r.name}`})),
  {engine:'mysql',name:'diagnostics_queries',shape:'status',sql:"SHOW GLOBAL STATUS WHERE Variable_name='Queries'",permissions:['SHOW GLOBAL STATUS','authoritative counter epoch'],fields:[{name:'Queries',definition:builtinReleases()[0].extensions.find(d=>d.id==='mysql.queries.total')!}]},
  {engine:'mysql',name:'diagnostic_counters',shape:'status',sql:"SHOW GLOBAL STATUS WHERE Variable_name IN ('Slow_queries','Bytes_received','Bytes_sent','Handler_read_rnd_next','Aborted_connects')",
    permissions:['SHOW GLOBAL STATUS','authoritative lifecycle epoch for counter use'],fields:[
      counterField('Slow_queries','mysql.slow_queries.total','Slow_queries cumulative count; never an interval count or zero on failure.'),
      counterField('Bytes_received','mysql.protocol.received_bytes_total','Cumulative bytes received by the MySQL server; not host network traffic.','By'),
      counterField('Bytes_sent','mysql.protocol.sent_bytes_total','Cumulative bytes sent by the MySQL server; not host network traffic.','By'),
      counterField('Handler_read_rnd_next','mysql.handler.read_next_total','Cumulative Handler_read_rnd_next operations, not rows scanned during this interval.'),
      counterField('Aborted_connects','mysql.connections.aborted_total','Cumulative failed connection attempts; epoch required before a rate is calculated.'),
    ]},
  {engine:'mysql',name:'buffer_pages',shape:'object',sql:"SELECT 100*(MAX(CASE WHEN VARIABLE_NAME='Innodb_buffer_pool_pages_total' THEN CAST(VARIABLE_VALUE AS DECIMAL(30,0)) END)-MAX(CASE WHEN VARIABLE_NAME='Innodb_buffer_pool_pages_free' THEN CAST(VARIABLE_VALUE AS DECIMAL(30,0)) END))/NULLIF(MAX(CASE WHEN VARIABLE_NAME='Innodb_buffer_pool_pages_total' THEN CAST(VARIABLE_VALUE AS DECIMAL(30,0)) END),0) AS used FROM performance_schema.global_status WHERE VARIABLE_NAME IN ('Innodb_buffer_pool_pages_total','Innodb_buffer_pool_pages_free')",
    permissions:['SELECT performance_schema.global_status'],fields:[field('used','mysql.buffer_pool.pages_used_percent','Allocated non-free buffer-pool pages/total pages; not host or whole database memory utilization. NULL on missing/zero total.','%',true)]},
  { engine: 'mysql', name: 'uptime_diagnostics', shape: 'status', sql: "SHOW GLOBAL STATUS WHERE Variable_name='Uptime'",
    permissions: ['SHOW GLOBAL STATUS'], fields: [{name:'Uptime',definition:canonicalDefinitions[0]}] },
  { engine: 'mysql', name: 'diagnostic_gauges', shape: 'status',
    sql: "SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_running','Threads_connected','Open_files','Key_blocks_used','Key_blocks_unused')",
    permissions: ['SHOW GLOBAL STATUS'], fields: [
      field('Threads_running', 'mysql.threads.running', 'Threads_running snapshot; excludes sleeping client threads, not host CPU.'),
      field('Threads_connected', 'mysql.threads.connected', 'Threads_connected snapshot; not host process utilization.'),
      field('Open_files', 'mysql.files.open', 'Open_files server status snapshot; not an OS descriptor limit.'),
      field('Key_blocks_used', 'mysql.key_cache.used_blocks', 'Key_blocks_used snapshot; not bytes or host memory.'),
      field('Key_blocks_unused', 'mysql.key_cache.unused_blocks', 'Key_blocks_unused snapshot; no synthetic capacity when zero.'),
    ] },
  { engine: 'mysql', name: 'diagnostic_ratios', shape: 'object',
    sql: `SELECT
      100 * (1 - MAX(CASE WHEN VARIABLE_NAME='Innodb_buffer_pool_reads' THEN CAST(VARIABLE_VALUE AS DECIMAL(30,0)) END) / NULLIF(MAX(CASE WHEN VARIABLE_NAME='Innodb_buffer_pool_read_requests' THEN CAST(VARIABLE_VALUE AS DECIMAL(30,0)) END),0)) AS buffer_hit,
      100 * MAX(CASE WHEN VARIABLE_NAME='Table_open_cache_hits' THEN CAST(VARIABLE_VALUE AS DECIMAL(30,0)) END) / NULLIF(SUM(CASE WHEN VARIABLE_NAME IN ('Table_open_cache_hits','Table_open_cache_misses') THEN CAST(VARIABLE_VALUE AS DECIMAL(30,0)) END),0) AS table_hit,
      100 * MAX(CASE WHEN VARIABLE_NAME='Key_blocks_used' THEN CAST(VARIABLE_VALUE AS DECIMAL(30,0)) END) / NULLIF(SUM(CASE WHEN VARIABLE_NAME IN ('Key_blocks_used','Key_blocks_unused') THEN CAST(VARIABLE_VALUE AS DECIMAL(30,0)) END),0) AS key_usage
      FROM performance_schema.global_status WHERE VARIABLE_NAME IN ('Innodb_buffer_pool_reads','Innodb_buffer_pool_read_requests','Table_open_cache_hits','Table_open_cache_misses','Key_blocks_used','Key_blocks_unused')`,
    permissions: ['SELECT performance_schema.global_status'], fields: [
      field('buffer_hit', 'mysql.buffer_pool.read_hit_percent', '1 minus cumulative physical reads/read requests at this snapshot; not interval cache hit rate. NULL for missing/zero denominator.', '%', true),
      field('table_hit', 'mysql.table_cache.hit_percent', 'Cumulative table cache hits/(hits+misses) at this snapshot; overflows are separate events and excluded. NULL for no requests.', '%', true),
      field('key_usage', 'mysql.key_cache.used_percent', 'Used key-cache blocks/(used+unused) snapshot; NULL for no configured blocks.', '%', true),
    ] },
  { engine: 'postgresql', name: 'table_diagnostics', shape: 'object',
    sql: `SELECT SUM(n_dead_tup) AS dead, 100.0*SUM(idx_scan)/NULLIF(SUM(idx_scan)+SUM(seq_scan),0) AS index_ratio,
      COUNT(*) FILTER (WHERE last_vacuum IS NOT NULL) AS vacuum_tables,
      COUNT(*) FILTER (WHERE last_autovacuum IS NOT NULL) AS autovacuum_tables FROM pg_stat_user_tables`,
    permissions: ['SELECT pg_stat_user_tables in bound database'], fields: [
      field('dead', 'postgresql.tables.estimated_dead_rows', 'SUM(n_dead_tup) estimate over visible user tables in current database; NULL on no tables.'),
      field('index_ratio', 'postgresql.tables.index_scan_percent', 'Cumulative idx_scan/(idx_scan+seq_scan) across current database user tables; not an index hit ratio.', '%', true),
      field('vacuum_tables', 'postgresql.tables.manually_vacuumed', 'Number of user tables whose last_vacuum is non-NULL; not vacuum event count.'),
      field('autovacuum_tables', 'postgresql.tables.autovacuumed', 'Number of user tables whose last_autovacuum is non-NULL; not autovacuum event count.'),
    ] },
  { engine: 'postgresql', name: 'cache_diagnostics', shape: 'object',
    sql: 'SELECT 100.0*blks_hit/NULLIF(blks_hit+blks_read,0) AS hit FROM pg_stat_database WHERE datname=current_database()',
    permissions: ['SELECT pg_stat_database'], fields: [field('hit', 'postgresql.database.block_hit_percent', 'Current database cumulative shared-buffer hits/(hits+disk reads); NULL for no block reads. Not OS cache hit rate.', '%', true)] },
  { engine: 'postgresql', name: 'replay_age', shape: 'object',
    sql: 'SELECT EXTRACT(EPOCH FROM (clock_timestamp()-pg_last_xact_replay_timestamp())) AS age',
    permissions: ['pg_last_xact_replay_timestamp'], fields: [field('age', 'postgresql.replication.last_replay_age_seconds', 'Age of last replayed transaction timestamp; NULL without replay. Increases on idle standby and is not actual replication lag.', 's', true)] },
  { engine: 'oracle', name: 'tablespace_diagnostics', shape: 'array',
    sql: `SELECT MAX((1-NVL(f.free_bytes,0)/NULLIF(d.bytes,0))*100) FROM
      (SELECT TABLESPACE_NAME,SUM(BYTES) AS bytes FROM DBA_DATA_FILES GROUP BY TABLESPACE_NAME) d
      LEFT JOIN (SELECT TABLESPACE_NAME,SUM(BYTES) AS free_bytes FROM DBA_FREE_SPACE GROUP BY TABLESPACE_NAME) f ON d.TABLESPACE_NAME=f.TABLESPACE_NAME`,
    permissions: ['SELECT DBA_DATA_FILES', 'SELECT DBA_FREE_SPACE'], fields: [field('usage', 'oracle.tablespaces.max_allocated_used_percent', 'Maximum used/allocated permanent tablespace ratio in bound container, including system; not autoextend max capacity.', '%', true)] },
  {engine:'oracle',name:'executions',shape:'array',sql:"SELECT TO_CHAR(VALUE, 'FM99999999999999999999') FROM V$SYSSTAT WHERE NAME='execute count'",permissions:['SELECT V_$SYSSTAT','authoritative startup epoch'],fields:[counterField('executes','oracle.sql.executions_total','Oracle V$SYSSTAT execute count in the bound instance/container; includes repeated executions, not transaction count.')]},
  {engine:'dameng',name:'executions',shape:'array',sql:"SELECT CAST(STAT_VAL AS VARCHAR(20)) FROM V$SYSSTAT WHERE NAME='sql executed count'",permissions:['SELECT V$SYSSTAT','authoritative startup epoch'],fields:[counterField('executes','dameng.sql.executions_total','DM V$SYSSTAT sql executed count in the bound database; not transaction count.')]},
  {engine:'oracle',name:'active_sessions',shape:'array',sql:"SELECT COUNT(*) FROM V$SESSION WHERE STATUS='ACTIVE'",permissions:['SELECT V_$SESSION'],fields:[field('count','oracle.sessions.active','Active V$SESSION rows in the bound container; not host CPU.')]},
  {engine:'oracle',name:'sga_bytes',shape:'array',sql:"SELECT TO_CHAR(SUM(value), 'FM99999999999999999999') FROM V$SGA",permissions:['SELECT V_$SGA'],fields:[field('bytes','oracle.sga.allocated_bytes','SGA bytes in the bound instance/container. Unrounded bytes replace the old rounded MiB representation.','By')]},
  {engine:'oracle',name:'pga_bytes',shape:'array',sql:"SELECT TO_CHAR(value, 'FM99999999999999999999') FROM V$PGASTAT WHERE NAME='total PGA allocated'",permissions:['SELECT V_$PGASTAT'],fields:[field('bytes','oracle.pga.allocated_bytes','Total PGA allocated bytes in the bound instance. Unrounded bytes replace the old rounded MiB representation.','By')]},
  { engine: 'oracle', name: 'sga_diagnostics', shape: 'array',
    sql: "SELECT (1-SUM(DECODE(NAME,'physical reads',VALUE,0))/NULLIF(SUM(DECODE(NAME,'db block gets',VALUE,'consistent gets',VALUE,0)),0))*100 FROM V$SYSSTAT",
    permissions: ['SELECT V_$SYSSTAT'], fields: [field('hit', 'oracle.buffer_cache.hit_percent', 'Cumulative 1 - physical reads/(db block gets + consistent gets) in bound instance/container; not host memory or PGA utilization.', '%', true)] },
  { engine: 'oracle', name: 'blocking_diagnostics', shape: 'array', sql: 'SELECT COUNT(*) FROM V$LOCK WHERE BLOCK=1',
    permissions: ['SELECT V_$LOCK'], fields: [field('blocking', 'oracle.locks.blocking', 'V$LOCK rows with BLOCK=1; not deadlock count.')] },
  { engine: 'dameng', name: 'memory_diagnostics', shape: 'array', sql: 'SELECT SUM(DATA_SIZE)*100.0/NULLIF(SUM(TOTAL_SIZE),0) FROM V$MEM_POOL',
    permissions: ['SELECT V$MEM_POOL'], fields: [field('usage', 'dameng.memory_pool.used_percent', 'DM memory-pool DATA_SIZE/TOTAL_SIZE; not host memory utilization.', '%', true)] },
  { engine: 'dameng', name: 'buffer_diagnostics', shape: 'array', sql: 'SELECT RAT_HIT*100 FROM V$BUFFERPOOL WHERE ID=0',
    permissions: ['SELECT V$BUFFERPOOL'], fields: [field('hit', 'dameng.buffer_pool.hit_percent', 'RAT_HIT of DM buffer pool ID 0 as percent; missing row is unavailable.', '%', true)] },
  { engine: 'dameng', name: 'blocking_diagnostics', shape: 'array', sql: 'SELECT COUNT(*) FROM V$LOCK WHERE BLOCK=1',
    permissions: ['SELECT V$LOCK'], fields: [field('blocking', 'dameng.locks.blocking', 'DM V$LOCK rows with BLOCK=1; not total locks.')] },
  { engine: 'dameng', name: 'deadlock_diagnostics', shape: 'array', sql: 'SELECT COUNT(*) FROM V$DEADLOCK_HISTORY',
    permissions: ['SELECT V$DEADLOCK_HISTORY'], fields: [field('events', 'dameng.deadlock_history.rows', 'Current retained V$DEADLOCK_HISTORY row count; not monotonic events since startup.')] },
];
const legacyDeadlocksField = counterField('Innodb_deadlocks', 'mysql.innodb.deadlocks_total',
  'Cumulative Innodb_deadlocks since engine lifecycle; rate requires trusted epoch.');

// Additive releases keep existing package pins and their source mappings intact.
const compatibilityReads: DatabaseRead[] = [
  {engine:'mysql',name:'innodb_diagnostics',shape:'status',sql:"SHOW GLOBAL STATUS WHERE Variable_name IN ('Innodb_row_lock_time_avg','Innodb_deadlocks','Created_tmp_disk_tables')",permissions:['SHOW GLOBAL STATUS'],fields:[
    field('Innodb_row_lock_time_avg','mysql.innodb.row_lock_average_ms','Native InnoDB average row-lock acquisition time in milliseconds; not an interval average.','ms'),
    legacyDeadlocksField,
    counterField('Created_tmp_disk_tables','mysql.temporary.disk_tables_total','Cumulative internal on-disk temporary tables; not a ratio.'),
  ]},
  {engine:'mysql',name:'thread_cache',shape:'object',sql:"SELECT 100*(1-MAX(CASE WHEN VARIABLE_NAME='Threads_created' THEN CAST(VARIABLE_VALUE AS DECIMAL(30,0)) END)/NULLIF(MAX(CASE WHEN VARIABLE_NAME='Connections' THEN CAST(VARIABLE_VALUE AS DECIMAL(30,0)) END),0)) AS hit FROM performance_schema.global_status WHERE VARIABLE_NAME IN ('Threads_created','Connections')",permissions:['SELECT performance_schema.global_status'],fields:[field('hit','mysql.thread_cache.hit_percent','Cumulative 1 - Threads_created/Connections; NULL without connections.','%',true)]},
  {engine:'mysql',name:'active_transactions',shape:'object',sql:'SELECT COUNT(*) AS active FROM information_schema.INNODB_TRX',permissions:['PROCESS','SELECT information_schema.INNODB_TRX'],fields:[field('active','mysql.transactions.active','Current InnoDB transactions in INNODB_TRX, including waiting transactions.')]},
  {engine:'mysql',name:'replication_channels',shape:'replication',sql:'SHOW REPLICA STATUS',permissions:['REPLICATION CLIENT'],fields:[
    field('lag','mysql.replication.behind_source_seconds','Native Seconds_Behind_Source per channel; NULL remains unavailable, not zero or measured end-to-end lag.','s',true),
    field('io_running','mysql.replication.io_running','Per-channel receiver reports Yes=1, No/Connecting=0; missing status unavailable.'),
    field('sql_running','mysql.replication.sql_running','Per-channel applier reports Yes=1, No=0; missing status unavailable.'),
  ].map(f=>({...f,definition:{...f.definition,dimensions:{...f.definition.dimensions,max_series_per_resource:100,keys:[{name:'channel',meaning:'Replication channel name; default channel is named default.',required:true}]}}}))},
  {engine:'postgresql',name:'database_diagnostics',shape:'object',database:true,sql:'SELECT datname AS database, tup_returned, tup_fetched, tup_inserted, tup_updated, tup_deleted, blks_read, blks_hit, temp_files, deadlocks FROM pg_stat_database WHERE datname=current_database()',permissions:['SELECT pg_stat_database','driver startup and stats_reset evidence'],fields:[
    ...['returned','fetched','inserted','updated','deleted'].map(n=>counterField(`tup_${n}`,`postgresql.database.tuples_${n}_total`,`Current database pg_stat_database.tup_${n}; stats_reset epoch required.`)),
    counterField('blks_read','postgresql.database.blocks_read_total','Current database cumulative disk blocks read, not bytes.'),
    counterField('blks_hit','postgresql.database.blocks_hit_total','Current database cumulative shared-buffer block hits.'),
    counterField('temp_files','postgresql.database.temp_files_total','Current database cumulative temporary files created.'),
    counterField('deadlocks','postgresql.database.deadlocks_total','Current database cumulative detected deadlocks.'),
  ].map(f=>({...f,definition:{...f.definition,dimensions:{...f.definition.dimensions,keys:[{name:'database',meaning:'Bound current database name',required:true}]}}}))},
  {engine:'postgresql',name:'active_transactions',shape:'object',sql:'SELECT COUNT(*) AS active FROM pg_stat_activity WHERE xact_start IS NOT NULL',permissions:['SELECT pg_stat_activity'],fields:[field('active','postgresql.transactions.active','Cluster visible backends with non-NULL xact_start; includes idle-in-transaction.')]},
  {engine:'postgresql',name:'waiting_locks',shape:'object',sql:"SELECT COUNT(*) AS waiting FROM pg_stat_activity WHERE wait_event_type='Lock'",permissions:['SELECT pg_stat_activity'],fields:[field('waiting','postgresql.backends.waiting_for_lock','Current visible backends waiting on Lock; not cumulative lock_wait_count (no stock pg_stat_database column).')]},
  {engine:'oracle',name:'library_cache',shape:'array',sql:'SELECT 100*SUM(PINHITS)/NULLIF(SUM(PINS),0) FROM V$LIBRARYCACHE',permissions:['SELECT V_$LIBRARYCACHE'],fields:[field('hit','oracle.library_cache.pin_hit_percent','Cumulative library cache PINHITS/PINS; NULL without pins.','%',true)]},
  {engine:'oracle',name:'user_tablespaces',shape:'array',sql:"SELECT MAX((1-NVL(f.free_bytes,0)/NULLIF(d.bytes,0))*100) FROM (SELECT TABLESPACE_NAME,SUM(BYTES) AS bytes FROM DBA_DATA_FILES WHERE TABLESPACE_NAME NOT IN ('SYSTEM','SYSAUX') GROUP BY TABLESPACE_NAME) d LEFT JOIN (SELECT TABLESPACE_NAME,SUM(BYTES) AS free_bytes FROM DBA_FREE_SPACE GROUP BY TABLESPACE_NAME) f ON d.TABLESPACE_NAME=f.TABLESPACE_NAME",permissions:['SELECT DBA_DATA_FILES','SELECT DBA_FREE_SPACE'],fields:[field('usage','oracle.tablespaces.user_max_allocated_used_percent','Maximum permanent allocated tablespace used ratio excluding SYSTEM/SYSAUX; NULL without user tablespaces.','%',true)]},
  {engine:'dameng',name:'memory_pool_bytes',shape:'array',sql:"SELECT CAST(STAT_VAL AS VARCHAR(20)) FROM V$SYSSTAT WHERE NAME='memory pool size in bytes'",permissions:['SELECT V$SYSSTAT'],fields:[field('bytes','dameng.memory_pool.allocated_bytes','Native memory pool size in bytes; missing row is unavailable.','By')]},
  {engine:'dameng',name:'os_memory_bytes',shape:'array',sql:"SELECT CAST(STAT_VAL AS VARCHAR(20)) FROM V$SYSSTAT WHERE NAME='memory used bytes from os'",permissions:['SELECT V$SYSSTAT'],fields:[field('bytes','dameng.os.allocated_memory_bytes','Native memory used bytes from OS, not host total memory utilization.','By')]},
  {engine:'dameng',name:'active_sessions',shape:'array',sql:"SELECT COUNT(*) FROM V$SESSIONS WHERE STATE='ACTIVE'",permissions:['SELECT V$SESSIONS'],fields:[field('active','dameng.sessions.active','DM active sessions, not active transaction count.')]},
];
// New fixed snapshot; older immutable diagnostic releases keep their exact collector lists.
const connectionRead: DatabaseRead = {
  engine: 'mysql', name: 'connection_utilization', shape: 'object',
  sql: "SELECT MAX(CASE WHEN VARIABLE_NAME='Threads_connected' THEN CAST(VARIABLE_VALUE AS DECIMAL(30,0)) END) AS current_connections, @@GLOBAL.max_connections AS connection_limit, 100e0*MAX(CASE WHEN VARIABLE_NAME='Threads_connected' THEN CAST(VARIABLE_VALUE AS DECIMAL(30,0)) END)/NULLIF(@@GLOBAL.max_connections,0) AS used_percent FROM performance_schema.global_status WHERE VARIABLE_NAME='Threads_connected'",
  permissions: ['SELECT performance_schema.global_status', 'read global max_connections'],
  fields: [
    field('current_connections', 'mysql.connections.current', 'Threads_connected client connections, including sleeping clients; not PROCESSLIST background rows or host processes.'),
    field('used_percent', 'mysql.connections.used_percent', 'Threads_connected/max_connections*100 in one SQL snapshot. NULL when current or limit is missing or limit is zero.', '%', true),
  ],
};
export const innodbDeadlocksRead: DatabaseRead = {
  engine: 'mysql', name: 'innodb_lock_deadlocks', shape: 'object',
  sql: `SELECT STATUS AS counter_status, CAST(COUNT AS CHAR) AS deadlocks,
    TIMESTAMPDIFF(SECOND, '1970-01-01 00:00:00', CONVERT_TZ(TIME_ENABLED, 'SYSTEM', '+00:00')) AS enabled_seconds,
    CASE WHEN TIME_RESET IS NULL THEN NULL ELSE COALESCE(
      TIMESTAMPDIFF(SECOND, '1970-01-01 00:00:00', CONVERT_TZ(TIME_RESET, 'SYSTEM', '+00:00')), 0
    ) END AS reset_seconds,
    CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS UNSIGNED) AS sampled_ms, @@GLOBAL.server_uuid AS server_uuid
    FROM INFORMATION_SCHEMA.INNODB_METRICS WHERE NAME = 'lock_deadlocks'`,
  permissions: ['PROCESS (read INFORMATION_SCHEMA.INNODB_METRICS)'],
  fields: [{ ...legacyDeadlocksField, name: 'deadlocks' }],
};
const priorDiagnosticReads = [...frozenDiagnosticReads, ...compatibilityReads, connectionRead];
export const diagnosticReads = [...priorDiagnosticReads, innodbDeadlocksRead];
export const diagnosticSpecs: ImplementationSpec[] = diagnosticReads.map(read => ({
  id: implementationId(read), method: 'sql', resource_type: 'instance',
  applicability: [{ attribute: 'db.engine', values: [read.engine] }, { attribute: 'db.version', values: read.engine === 'mysql' ? [...databaseVersions.mysql, '9.6'] : databaseVersions[read.engine] }],
  outputs: read.fields.map(f => ({ raw_field: f.name, definition: f.definition, input_unit: f.definition.unit })), permissions: read.permissions,
  discovery: read === innodbDeadlocksRead
    ? 'Cumulative InnoDB lock_deadlocks COUNT. Enabled and reset timestamps define counter continuity; missing or disabled counters remain unknown.'
    : 'Singleton diagnostic snapshot; missing data and zero denominators preserve NULL. No inferred counter epoch.',
}));
export function diagnosticReleases(): PackageRelease[] {
  return (Object.keys(databaseVersions) as Engine[]).flatMap(engine => (engine === 'mysql' ? ['1.0.0','1.1.0','1.1.1','1.2.0','1.2.1'] : ['1.0.0','1.1.0']).map(version => {
    const base = databaseReleases().find(r => r.package.id === `${engine}-representative`)!;
    const useInnodbMetrics = version === '1.1.1' || version === '1.2.1';
    const legacyReads = version === '1.0.0' ? frozenDiagnosticReads
      : version.startsWith('1.1.') ? [...frozenDiagnosticReads, ...compatibilityReads] : priorDiagnosticReads;
    const reads = useInnodbMetrics ? [...legacyReads, innodbDeadlocksRead] : legacyReads;
    const specs = diagnosticSpecs.filter(s => reads.some(r => implementationId(r)===s.id) && s.applicability[0].values[0] === engine);
    return sealRelease({ ...base, package: { ...base.package, id: `${engine}-diagnostics`, version, applicability: specs[0].applicability,
      collectors: [...(engine === 'mysql' ? [] : base.package.collectors), ...specs.map(s => ({ id: s.id.split('.').at(-2)!, implementation_ref: s.id, method: 'sql' as const,
        timeout_ms: 5000, estimated_cost: 'low' as const, mappings: s.outputs.filter(o => !useInnodbMetrics || o.raw_field !== legacyDeadlocksField.name)
          .map(o => ({ metric: { id: o.definition.id, semantic_version: o.definition.semantic_version },
          raw_field: o.raw_field, input_unit: o.input_unit, output_unit: o.definition.unit, transform_version: '1.0.0', steps: ['decode', 'normalize'] as Array<'decode' | 'normalize'> })) }))] },
      extensions: [...new Map([...base.extensions,...specs.flatMap(s=>s.outputs.map(o=>o.definition)).filter((d):d is Extract<MetricDefinition,{category:'extension'}>=>d.category==='extension')].map(d=>[d.id,d])).values()],
      documentation: [...(engine === 'mysql' ? [] : base.documentation), ...specs.map(s => ({collector_id:s.id.split('.').at(-2)!, permissions:s.permissions, discovery:s.discovery}))] });
  }));
}

const oracle112DiagnosticApplicability = [
  { attribute: 'db.engine', values: ['oracle'] },
  { attribute: 'db.version', values: ['11.2'] },
];

const existingDiagnosticDefinition = (id: string): MetricDefinition => {
  const found = [...frozenDiagnosticReads, ...compatibilityReads]
    .flatMap(read => read.fields.map(f => f.definition))
    .find(def => def.id === id);
  if (!found) throw new Error(`DIAGNOSTIC_DEFINITION_MISSING:${id}`);
  return found;
};

// Additive Oracle 11.2 diagnostic reads verified against Oracle 11g (11.2.0.4.0) V$ views.
// Never mutates existing 19.3/19.19/11.2 package digests.
export const oracle112DiagnosticReads: DatabaseRead[] = [
  {
    engine: 'oracle', name: 'uptime_11_2', shape: 'array',
    sql: 'SELECT GREATEST(FLOOR((SYSDATE - STARTUP_TIME) * 86400), 0) FROM V$INSTANCE',
    permissions: ['CREATE SESSION', 'SELECT V_$INSTANCE'],
    fields: [{ name: 'uptime', definition: canonicalDefinitions[0] }],
  },
  {
    engine: 'oracle', name: 'sessions_limit_11_2', shape: 'array',
    sql: "SELECT VALUE FROM V$PARAMETER WHERE NAME = 'sessions'",
    permissions: ['CREATE SESSION', 'SELECT V_$PARAMETER'],
    fields: [field('limit', 'oracle.sessions.limit', 'Oracle sessions parameter: configured maximum sessions limit in the bound instance.')],
  },
  {
    engine: 'oracle', name: 'processes_count_11_2', shape: 'array',
    sql: 'SELECT COUNT(*) FROM V$PROCESS',
    permissions: ['CREATE SESSION', 'SELECT V_$PROCESS'],
    fields: [field('processes', 'oracle.processes.count', 'Current V$PROCESS rows in the bound Oracle instance.')],
  },
  {
    engine: 'oracle', name: 'datafiles_count_11_2', shape: 'array',
    sql: 'SELECT COUNT(*) FROM V$DATAFILE',
    permissions: ['CREATE SESSION', 'SELECT V_$DATAFILE'],
    fields: [field('datafiles', 'oracle.datafiles.count', 'Current V$DATAFILE row count in the bound Oracle database.')],
  },
  {
    engine: 'oracle', name: 'datafiles_limit_11_2', shape: 'array',
    sql: "SELECT VALUE FROM V$PARAMETER WHERE NAME = 'db_files'",
    permissions: ['CREATE SESSION', 'SELECT V_$PARAMETER'],
    fields: [field('limit', 'oracle.datafiles.limit', 'Oracle db_files parameter: configured maximum datafiles limit.')],
  },
  {
    engine: 'oracle', name: 'redo_logs_available_11_2', shape: 'array',
    sql: "SELECT COUNT(*) FROM V$LOG WHERE STATUS IN ('INACTIVE', 'UNUSED')",
    permissions: ['CREATE SESSION', 'SELECT V_$LOG'],
    fields: [field('available', 'oracle.redo_logs.available', 'Online redo log groups in V$LOG with INACTIVE or UNUSED status available for log switch.')],
  },
  {
    engine: 'oracle', name: 'pga_bytes_11_2', shape: 'array',
    sql: "SELECT TO_CHAR(value, 'FM99999999999999999999') FROM V$PGASTAT WHERE NAME='total PGA allocated'",
    permissions: ['CREATE SESSION', 'SELECT V_$PGASTAT'],
    fields: [{ name: 'bytes', definition: existingDiagnosticDefinition('oracle.pga.allocated_bytes') }],
  },
  {
    engine: 'oracle', name: 'pga_inuse_bytes_11_2', shape: 'array',
    sql: "SELECT TO_CHAR(value, 'FM99999999999999999999') FROM V$PGASTAT WHERE NAME='total PGA inuse'",
    permissions: ['CREATE SESSION', 'SELECT V_$PGASTAT'],
    fields: [field('bytes', 'oracle.pga.inuse_bytes', 'Total PGA in-use bytes reported by V$PGASTAT in the bound Oracle instance.', 'By')],
  },
  {
    engine: 'oracle', name: 'pga_target_bytes_11_2', shape: 'array',
    sql: "SELECT TO_CHAR(value, 'FM99999999999999999999') FROM V$PGASTAT WHERE NAME='aggregate PGA target parameter'",
    permissions: ['CREATE SESSION', 'SELECT V_$PGASTAT'],
    fields: [field('bytes', 'oracle.pga.target_bytes', 'Aggregate PGA target parameter in bytes reported by V$PGASTAT in the bound Oracle instance.', 'By')],
  },
  {
    engine: 'oracle', name: 'sga_bytes_11_2', shape: 'array',
    sql: "SELECT TO_CHAR(SUM(value), 'FM99999999999999999999') FROM V$SGA",
    permissions: ['CREATE SESSION', 'SELECT V_$SGA'],
    fields: [{ name: 'bytes', definition: existingDiagnosticDefinition('oracle.sga.allocated_bytes') }],
  },
  {
    engine: 'oracle', name: 'active_sessions_11_2', shape: 'array',
    sql: "SELECT COUNT(*) FROM V$SESSION WHERE STATUS='ACTIVE'",
    permissions: ['CREATE SESSION', 'SELECT V_$SESSION'],
    fields: [{ name: 'count', definition: existingDiagnosticDefinition('oracle.sessions.active') }],
  },
  {
    engine: 'oracle', name: 'sga_diagnostics_11_2', shape: 'array',
    sql: "SELECT (1-SUM(DECODE(NAME,'physical reads',VALUE,0))/NULLIF(SUM(DECODE(NAME,'db block gets',VALUE,'consistent gets',VALUE,0)),0))*100 FROM V$SYSSTAT",
    permissions: ['CREATE SESSION', 'SELECT V_$SYSSTAT'],
    fields: [{ name: 'hit', definition: existingDiagnosticDefinition('oracle.buffer_cache.hit_percent') }],
  },
  {
    engine: 'oracle', name: 'library_cache_11_2', shape: 'array',
    sql: 'SELECT 100*SUM(PINHITS)/NULLIF(SUM(PINS),0) FROM V$LIBRARYCACHE',
    permissions: ['CREATE SESSION', 'SELECT V_$LIBRARYCACHE'],
    fields: [{ name: 'hit', definition: existingDiagnosticDefinition('oracle.library_cache.pin_hit_percent') }],
  },
  {
    engine: 'oracle', name: 'blocking_diagnostics_11_2', shape: 'array',
    sql: 'SELECT COUNT(*) FROM V$LOCK WHERE BLOCK=1',
    permissions: ['CREATE SESSION', 'SELECT V_$LOCK'],
    fields: [{ name: 'blocking', definition: existingDiagnosticDefinition('oracle.locks.blocking') }],
  },
  {
    engine: 'oracle', name: 'size_11_2', shape: 'array', cost: 'high',
    sql: "SELECT TO_CHAR(SUM(BYTES), 'FM99999999999999999999') FROM DBA_DATA_FILES",
    permissions: ['CREATE SESSION', 'SELECT DBA_DATA_FILES'],
    fields: [{ name: 'bytes', definition: capacityDefinition('oracle')! }],
  },
];

export const oracle112DiagnosticSpecs: ImplementationSpec[] = oracle112DiagnosticReads.map(read => ({
  id: implementationId(read),
  method: 'sql',
  resource_type: 'instance',
  applicability: oracle112DiagnosticApplicability,
  outputs: read.fields.map(f => ({ raw_field: f.name, definition: f.definition, input_unit: f.definition.unit })),
  permissions: read.permissions,
  discovery: `Bound Oracle 11.2 instance only; fixed SELECT: ${read.sql}`,
}));

export function oracle112DiagnosticRelease(): PackageRelease {
  const base = databaseReleases().find(r => r.package.id === 'oracle-representative')!;
  return sealRelease({
    package: {
      id: 'oracle-diagnostics',
      version: '1.2.0',
      contract_version: '1.0.0',
      digest: `sha256:${'0'.repeat(64)}`,
      resource_type: 'instance',
      applicability: oracle112DiagnosticApplicability,
      collectors: oracle112DiagnosticReads.map((read, i) => ({
        id: read.name,
        implementation_ref: oracle112DiagnosticSpecs[i].id,
        method: 'sql' as const,
        timeout_ms: 5000,
        estimated_cost: read.cost ?? 'low' as const,
        mappings: read.fields.map(f => ({
          metric: { id: f.definition.id, semantic_version: f.definition.semantic_version },
          raw_field: f.name,
          input_unit: f.definition.unit,
          output_unit: f.definition.unit,
          transform_version: '1.0.0',
          steps: ['decode', 'normalize'] as Array<'decode' | 'normalize'>,
        })),
      })),
    },
    extensions: [...new Map(
      oracle112DiagnosticReads
        .flatMap(read => read.fields.map(f => f.definition))
        .filter((d): d is Extract<MetricDefinition, { category: 'extension' }> => d.category === 'extension')
        .map(d => [d.id, d]),
    ).values()],
    derived: [],
    transforms: [{ id: 'normalize', version: '1.0.0' }],
    recommendations: base.recommendations,
    documentation: oracle112DiagnosticSpecs.map((spec, i) => ({
      collector_id: oracle112DiagnosticReads[i].name,
      permissions: spec.permissions,
      discovery: spec.discovery,
    })),
  });
}

const postgres1616DiagnosticApplicability = [
  { attribute: 'db.engine', values: ['postgresql'] },
  { attribute: 'db.version', values: ['16.16'] },
];

// Additive PostgreSQL 16.16 diagnostic reads verified against live PG 16.16.
// Never mutates existing 16.4 or 16.16 representative package digests.
export const postgres1616DiagnosticReads: DatabaseRead[] = [
  {
    engine: 'postgresql', name: 'uptime_16_16', shape: 'object',
    sql: "SELECT GREATEST(FLOOR(EXTRACT(EPOCH FROM (now() - pg_postmaster_start_time()))), 0) AS uptime",
    permissions: ['pg_postmaster_start_time'],
    fields: [{ name: 'uptime', definition: canonicalDefinitions[0] }],
  },
  {
    engine: 'postgresql', name: 'connections_summary_16_16', shape: 'object',
    sql: `SELECT
      COUNT(*) AS total,
      CASE WHEN BOOL_OR(state IS NULL) THEN NULL ELSE COALESCE(SUM(CASE WHEN state = 'active' THEN 1 ELSE 0 END), 0) END AS active,
      CASE WHEN BOOL_OR(state IS NULL) THEN NULL ELSE COALESCE(SUM(CASE WHEN state = 'idle' THEN 1 ELSE 0 END), 0) END AS idle,
      CASE WHEN BOOL_OR(state IS NULL) THEN NULL ELSE COALESCE(SUM(CASE WHEN state = 'idle in transaction' THEN 1 ELSE 0 END), 0) END AS idle_in_transaction,
      CASE WHEN BOOL_OR(state IS NULL) THEN NULL ELSE COALESCE(SUM(CASE WHEN wait_event IS NOT NULL THEN 1 ELSE 0 END), 0) END AS waiting,
      100.0 * COUNT(*) / NULLIF(current_setting('max_connections')::numeric, 0) AS total_pct
      FROM pg_stat_activity WHERE datid IS NOT NULL`,
    permissions: ['pg_read_all_stats', 'SELECT pg_stat_activity', 'read max_connections'],
    fields: [
      field('total', 'postgresql.connections.client_total', 'All client backends in pg_stat_activity with non-NULL datid (does not drop sessions masked by privilege); matches Zabbix pgsql.connections.sum.total.'),
      field('active', 'postgresql.connections.active', 'Client backends currently in active state in pg_stat_activity; NULL when monitoring role lacks visibility into other roles.'),
      field('idle', 'postgresql.connections.idle', 'Client backends currently in idle state in pg_stat_activity; NULL when monitoring role lacks visibility into other roles.'),
      field('idle_in_transaction', 'postgresql.connections.idle_in_transaction', 'Client backends currently in idle in transaction state in pg_stat_activity; NULL when monitoring role lacks visibility into other roles.'),
      field('waiting', 'postgresql.connections.waiting', 'Client backends currently waiting on any wait_event in pg_stat_activity; NULL when monitoring role lacks visibility into other roles.'),
      field('total_pct', 'postgresql.connections.used_percent', 'All client connections divided by max_connections as percentage; NULL when max_connections is zero.', '%', true),
    ],
  },
  {
    engine: 'postgresql', name: 'autovacuum_workers_16_16', shape: 'object',
    sql: "SELECT CASE WHEN BOOL_OR(state IS NULL) THEN NULL ELSE COUNT(*) FILTER (WHERE state <> 'idle') END AS workers FROM pg_catalog.pg_stat_activity WHERE backend_type = 'autovacuum worker' AND pid <> pg_catalog.pg_backend_pid()",
    permissions: ['pg_read_all_stats', 'SELECT pg_stat_activity'],
    fields: [field('workers', 'postgresql.autovacuum.workers', 'Non-idle autovacuum worker processes in pg_stat_activity; NULL when state visibility is insufficient.')],
  },
  {
    engine: 'postgresql', name: 'backends_connected_16_16', shape: 'object',
    sql: 'SELECT COALESCE(SUM(numbackends), 0) AS backends FROM pg_stat_database',
    permissions: ['SELECT pg_stat_database'],
    fields: [field('backends', 'postgresql.backends.connected', 'Sum of connected backends across all databases in pg_stat_database.')],
  },
  {
    engine: 'postgresql', name: 'replication_standbys_16_16', shape: 'object',
    sql: 'SELECT COUNT(*) AS standbys FROM pg_stat_replication',
    permissions: ['SELECT pg_stat_replication'],
    fields: [field('standbys', 'postgresql.replication.standby_count', 'Active streaming replication standbys reported by pg_stat_replication.')],
  },
  {
    engine: 'postgresql', name: 'replication_role_16_16', shape: 'object',
    sql: 'SELECT pg_is_in_recovery()::int AS in_recovery',
    permissions: ['pg_is_in_recovery'],
    fields: [field('in_recovery', 'postgresql.replication.in_recovery', 'PostgreSQL recovery role: 1 when in recovery (standby), 0 when primary.', '1')],
  },
  {
    engine: 'postgresql', name: 'cache_diagnostics_16_16', shape: 'object',
    sql: 'SELECT 100.0*blks_hit/NULLIF(blks_hit+blks_read,0) AS hit FROM pg_stat_database WHERE datname=current_database()',
    permissions: ['SELECT pg_stat_database'],
    fields: [{ name: 'hit', definition: existingDiagnosticDefinition('postgresql.database.block_hit_percent') }],
  },
  {
    engine: 'postgresql', name: 'active_transactions_16_16', shape: 'object',
    sql: 'SELECT COUNT(*) AS active FROM pg_stat_activity WHERE xact_start IS NOT NULL',
    permissions: ['SELECT pg_stat_activity'],
    fields: [{ name: 'active', definition: existingDiagnosticDefinition('postgresql.transactions.active') }],
  },
  {
    engine: 'postgresql', name: 'waiting_locks_16_16', shape: 'object',
    sql: "SELECT COUNT(*) AS waiting FROM pg_stat_activity WHERE wait_event_type='Lock'",
    permissions: ['SELECT pg_stat_activity'],
    fields: [{ name: 'waiting', definition: existingDiagnosticDefinition('postgresql.backends.waiting_for_lock') }],
  },
];

export const postgres1616DiagnosticSpecs: ImplementationSpec[] = postgres1616DiagnosticReads.map(read => ({
  id: implementationId(read),
  method: 'sql',
  resource_type: 'instance',
  applicability: postgres1616DiagnosticApplicability,
  outputs: read.fields.map(f => ({ raw_field: f.name, definition: f.definition, input_unit: f.definition.unit })),
  permissions: read.permissions,
  discovery: `Bound PostgreSQL 16.16 instance only; fixed SELECT: ${read.sql}`,
}));

export function postgres1616DiagnosticRelease(): PackageRelease {
  const base = postgres1616Release();
  return sealRelease({
    ...base,
    package: {
      ...base.package,
      id: 'postgresql-diagnostics',
      version: '1.2.0',
      digest: `sha256:${'0'.repeat(64)}`,
      applicability: postgres1616DiagnosticApplicability,
      collectors: [
        ...base.package.collectors,
        ...postgres1616DiagnosticReads.map((read, i) => ({
          id: read.name,
          implementation_ref: postgres1616DiagnosticSpecs[i].id,
          method: 'sql' as const,
          timeout_ms: 5000,
          estimated_cost: read.cost ?? 'low' as const,
          mappings: read.fields.map(f => ({
            metric: { id: f.definition.id, semantic_version: f.definition.semantic_version },
            raw_field: f.name,
            input_unit: f.definition.unit,
            output_unit: f.definition.unit,
            transform_version: '1.0.0',
            steps: ['decode', 'normalize'] as Array<'decode' | 'normalize'>,
          })),
        })),
      ],
    },
    extensions: [...new Map([
      ...base.extensions,
      ...postgres1616DiagnosticReads
        .flatMap(read => read.fields.map(f => f.definition))
        .filter((d): d is Extract<MetricDefinition, { category: 'extension' }> => d.category === 'extension'),
    ].map(d => [d.id, d])).values()],
    documentation: [
      ...base.documentation,
      ...postgres1616DiagnosticSpecs.map((spec, i) => ({
        collector_id: postgres1616DiagnosticReads[i].name,
        permissions: spec.permissions,
        discovery: spec.discovery,
      })),
    ],
  });
}

const dameng81DiagnosticApplicability = [
  { attribute: 'db.engine', values: ['dameng'] },
  { attribute: 'db.version', values: ['8.1'] },
];

// Additive Dameng 8.1 reads for uptime and allocated datafile bytes.
// Never mutates existing dameng-representative or dameng-diagnostics@1.0.0/1.1.0 digests.
export const dameng81DiagnosticReads: DatabaseRead[] = [
  {
    engine: 'dameng', name: 'uptime_8_1', shape: 'array',
    sql: 'SELECT DATEDIFF(SECOND, START_TIME, SYSDATE) FROM V$INSTANCE',
    permissions: ['SELECT V$INSTANCE'],
    fields: [{ name: 'uptime', definition: canonicalDefinitions[0] }],
  },
  {
    engine: 'dameng', name: 'size_8_1', shape: 'array', cost: 'high',
    sql: 'SELECT CAST(SUM(BYTES) AS VARCHAR(20)) FROM DBA_DATA_FILES',
    permissions: ['SELECT DBA_DATA_FILES'],
    fields: [{ name: 'bytes', definition: capacityDefinition('dameng')! }],
  },
];

export const dameng81DiagnosticSpecs: ImplementationSpec[] = dameng81DiagnosticReads.map(read => ({
  id: implementationId(read),
  method: 'sql',
  resource_type: 'instance',
  applicability: dameng81DiagnosticApplicability,
  outputs: read.fields.map(f => ({ raw_field: f.name, definition: f.definition, input_unit: f.definition.unit })),
  permissions: read.permissions,
  discovery: `Bound Dameng 8.1 instance only; fixed SELECT: ${read.sql}`,
}));

export function dameng81DiagnosticRelease(): PackageRelease {
  const lifecycleBase = vendorLifecycleReleases().find(r => r.package.id === 'dameng-representative')!;
  const diag11 = diagnosticReleases().find(r => r.package.id === 'dameng-diagnostics' && r.package.version === '1.1.0')!;
  const extraDiagCollectors = diag11.package.collectors.filter(c =>
    !c.id.startsWith('dameng-') && c.id !== 'blocking_diagnostics');
  const extraDiagDocs = diag11.documentation.filter(d =>
    extraDiagCollectors.some(c => c.id === d.collector_id));
  return sealRelease({
    ...lifecycleBase,
    package: {
      ...lifecycleBase.package,
      id: 'dameng-diagnostics',
      version: '1.2.0',
      digest: `sha256:${'0'.repeat(64)}`,
      applicability: dameng81DiagnosticApplicability,
      collectors: [
        ...lifecycleBase.package.collectors,
        ...extraDiagCollectors,
        ...dameng81DiagnosticReads.map((read, i) => ({
          id: read.name,
          implementation_ref: dameng81DiagnosticSpecs[i].id,
          method: 'sql' as const,
          timeout_ms: 5000,
          estimated_cost: read.cost ?? 'low' as const,
          mappings: read.fields.map(f => ({
            metric: { id: f.definition.id, semantic_version: f.definition.semantic_version },
            raw_field: f.name,
            input_unit: f.definition.unit,
            output_unit: f.definition.unit,
            transform_version: '1.0.0',
            steps: ['decode', 'normalize'] as Array<'decode' | 'normalize'>,
          })),
        })),
      ],
    },
    extensions: [...new Map([
      ...lifecycleBase.extensions,
      ...diag11.extensions,
      ...dameng81DiagnosticReads
        .flatMap(read => read.fields.map(f => f.definition))
        .filter((d): d is Extract<MetricDefinition, { category: 'extension' }> => d.category === 'extension'),
    ].map(d => [d.id, d])).values()],
    documentation: [
      ...lifecycleBase.documentation,
      ...extraDiagDocs,
      ...dameng81DiagnosticSpecs.map((spec, i) => ({
        collector_id: dameng81DiagnosticReads[i].name,
        permissions: spec.permissions,
        discovery: spec.discovery,
      })),
    ],
  });
}
