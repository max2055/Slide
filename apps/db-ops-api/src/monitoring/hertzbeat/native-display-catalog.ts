import type { HertzBeatMetricApp } from './bindings.js';
import { catalogApp, type CatalogMetricApp } from './app-profiles.js';
import type { HertzBeatDisplayGroup, HertzBeatMetricDescription } from './contract.js';

export interface NativeColumn { name: string; label: string; type: number; dimension: boolean; unit: string | null; history?: boolean; }
export interface NativeGroup { name: string; label: string; columns: readonly NativeColumn[]; }
interface NativeDisplayTemplate { groups: readonly NativeGroup[]; }

type ColTuple = readonly [name: string, label: string, type?: number, unit?: string | null, dimension?: boolean];
const g = (name: string, label: string, cols: readonly ColTuple[]): NativeGroup => ({
  name, label,
  columns: cols.map(([n, l, type = 0, unit = null, dimension = false]) => ({ name: n, label: l, type, dimension, unit })),
});

const operationalSnapshotGroups: readonly NativeGroup[] = [
  g('session_snapshot', '活跃会话快照', [
    ['session_id', '会话 ID', 1, null, true], ['database_name', '数据库', 1], ['activity_state', '状态', 1],
    ['wait_kind', '等待类型', 1], ['duration_seconds', '持续时间', 0, 's'],
  ]),
  g('workload_rank', '高耗时 SQL 排行', [
    ['statement_id', '语句指纹', 1, null, true], ['calls', '调用次数'], ['avg_time_ms', '平均耗时', 0, 'ms'], ['total_time_ms', '累计耗时', 0, 'ms'],
  ]),
];

// Reviewed display fields and Chinese labels from Apache HertzBeat v1.9.1 (Apache-2.0).
const catalog: Record<CatalogMetricApp, NativeDisplayTemplate> = {
  postgresql: {
    groups: [
      ...operationalSnapshotGroups,
      g('database_size', '当前数据库大小', [['size_bytes', '当前数据库大小', 0, 'B']]),
      g('instance_uptime', '实例运行时长', [['uptime_seconds', '实例运行时长', 0, 's']]),
      g('basic', '基本信息', [['server_version', '服务器版本', 1, null, true], ['port', '端口', 1], ['server_encoding', '服务器编码', 1], ['data_directory', '数据目录', 1], ['max_connections', '最大连接数']]),
      g('state', '状态信息', [['db_name', '数据库名称', 1, null, true], ['conflicts', '冲突次数（累计）', 0, 'times'], ['deadlocks', '死锁次数（累计）', 0, 'times'], ['blks_read', '读取块（累计）', 0, 'blocks'], ['blks_hit', '命中块（累计）', 0, 'blocks'], ['blk_read_time', '读取时间（累计）', 0, 'ms'], ['blk_write_time', '写入时间（累计）', 0, 'ms'], ['stats_reset', '统计重置', 1]]),
      g('activity', '活动信息', [['running', '运行中']]),
      g('resource_config', '资源配置', [['work_mem', '工作内存', 0, 'MB'], ['shared_buffers', '共享缓冲区', 0, 'MB'], ['autovacuum', '自动清理', 1], ['max_connections', '最大连接数'], ['effective_cache_size', '有效缓存大小', 0, 'MB'], ['wal_buffers', 'WAL缓冲区', 0, 'MB']]),
      g('connection', '连接信息', [['active', '活动连接']]),
      g('connection_state', '连接状态', [['state', '状态', 1, null, true], ['num', '数量']]),
      g('connection_db', '连接数据库', [['db_name', '数据库名称', 1, null, true], ['active', '活动连接']]),
      g('tuple', '元组信息', [['fetched', '获取次数（累计）'], ['returned', '返回次数（累计）'], ['inserted', '插入次数（累计）'], ['updated', '更新次数（累计）'], ['deleted', '删除次数（累计）']]),
      g('temp_file', '临时文件', [['db_name', '数据库名称', 1, null, true], ['num', '次数（累计）'], ['Size', '大小（累计）', 0, 'B']]),
      g('lock', '锁信息', [['db_name', '数据库名称', 1, null, true], ['conflicts', '冲突次数（累计）', 0, 'times'], ['deadlocks', '死锁次数（累计）', 0, 'times']]),
      g('slow_sql', '慢查询', [['calls', '调用次数（累计）'], ['rows', '行数（累计）'], ['avg_time', '平均时间', 0, 'ms'], ['total_time', '总时间（累计）', 0, 'ms']]),
      g('transaction', '事务信息', [['db_name', '数据库名称', 1, null, true], ['commits', '提交次数（累计）', 0, 'times'], ['rollbacks', '回滚次数（累计）', 0, 'times']]),
      g('conflicts', '冲突信息', [['db_name', '数据库名称', 1, null, true], ['tablespace', '表空间（累计）'], ['lock', '锁（累计）'], ['snapshot', '快照（累计）'], ['bufferpin', '缓冲区（累计）'], ['deadlock', '死锁（累计）']]),
      g('cache_hit_ratio', '缓存命中率', [['db_name', '数据库名称', 1, null, true], ['ratio', '命中率（累计）', 0, '%']]),
      g('checkpoint', 'Checkpoint信息', [['checkpoint_sync_time', 'Checkpoint同步时间（累计）', 0, 'ms'], ['checkpoint_write_time', 'Checkpoint写入时间（累计）', 0, 'ms']]),
      g('buffer', 'Buffer信息', [['allocated', '已分配（累计）'], ['fsync_calls_by_backend', '后端进程直接执行的文件同步调用次数（累计）'], ['written_directly_by_backend', '后端进程直接写入（累计）'], ['written_by_background_writer', '后台写入（累计）'], ['written_during_checkpoints', '检查点期间写入（累计）']]),
      g('users', '用户信息', [['usename', '用户名', 1, null, true], ['usesysid', '用户ID'], ['usecreatedb', '创建数据库权限', 1], ['usesuper', '超级用户权限', 1], ['valuntil', '密码有效期', 1], ['days_left', '剩余天数'], ['account_status', '账号状态', 1]]),
    ],
  },
  mysql: {
    groups: [
      ...operationalSnapshotGroups,
      g('database_size', '可见业务库表及索引大小', [['size_bytes', '可见业务库表及索引大小', 0, 'B']]),
      g('basic', '基础信息', [['version', '版本', 1], ['port', '端口', 1], ['datadir', '存储目录', 1], ['max_connections', '最大连接数'], ['thread_cache_size', '连接池大小'], ['innodb_buffer_pool_size', 'InnoDB缓冲池的大小', 0, 'KB']]),
      g('cache', '缓存信息', [['query_cache_hit_rate', '缓存命中率（累计）', 0, '%'], ['cache_hits', '缓存命中数（累计）'], ['cache_inserts', '缓存插入数（累计）'], ['cache_free_blocks', '缓存空闲块数量'], ['cache_free_memory', '空闲缓存大小', 0, 'KB']]),
      g('performance', '性能信息', [['questions', '查询总数（累计）'], ['qps', '平均每秒查询数（开机至今均值）']]),
      g('innodb', 'Innodb信息', [['innodb_data_reads', '磁盘读取次数（累计）', 0, 'Times'], ['innodb_data_writes', '磁盘写入次数（累计）', 0, 'Times'], ['innodb_data_read', '磁盘读取数据量（累计）', 0, 'KB'], ['innodb_data_written', '磁盘写入数据量（累计）', 0, 'KB'], ['innodb_buffer_hit_rate', 'InnoDB 缓冲池命中率（累计）', 0, '%']]),
      g('status', '状态信息', [['uptime', '运行时间', 0, 's'], ['com_select', '查询次数（累计）'], ['com_insert', '插入次数（累计）'], ['com_update', '更新次数（累计）'], ['com_delete', '删除次数（累计）'], ['com_commit', '事务提交次数（累计）'], ['com_rollback', '事务回滚次数（累计）'], ['threads_created', '线程创建数（累计）'], ['threads_connected', '连接线程数'], ['threads_cached', '缓存线程数'], ['threads_running', '活动线程数'], ['qps', '平均每秒查询数（开机至今均值）']]),
      g('handler', '处理器信息', [['handler_commit', '处理的事务提交数（累计）'], ['handler_delete', '处理的删除操作数（累计）'], ['handler_write', '处理的写入操作数（累计）'], ['handler_update', '处理的更新操作数（累计）'], ['handler_discover', '处理的发现操作数（累计）'], ['handler_prepare', '处理的准备操作数（累计）'], ['handler_read_first', '读取首行操作数（累计）'], ['handler_read_rnd', '随机读取操作数（累计）'], ['handler_read_next', '读取下一行操作数（累计）'], ['handler_read_rnd_next', '随机读取下一行操作数（累计）'], ['handler_read_key', '按索引键读取操作数（累计）'], ['handler_external_lock', '外部锁定操作数（累计）']]),
      g('connection', '连接信息', [['connections', '连接的总次数（累计）'], ['max_used_connections', '历史最大连接数'], ['aborted_connects', '失败连接数（累计）'], ['aborted_clients', '客户端中断数（累计）']]),
      g('thread', '线程信息', [['threads_created', '创建线程数（累计）'], ['threads_connected', '连接线程数'], ['threads_cached', '缓存线程数'], ['threads_running', '运行线程数']]),
      g('tmp', '临时表信息', [['created_tmp_tables', '创建的临时表数量（累计）'], ['created_tmp_disk_tables', '创建的临时磁盘表数量（累计）'], ['created_tmp_files', '创建的临时文件数量（累计）']]),
      g('select_type', '查询类型信息', [['select_full_join', '全表连接数（累计）'], ['select_full_range_join', '带范围的全表连接数（累计）'], ['select_range', '索引范围查询数（累计）'], ['select_range_check', '索引范围内二次检查数（累计）'], ['select_scan', '全表扫描查询数（累计）']]),
      g('sort', '排序信息', [['sort_rows', '排序总行数（累计）'], ['sort_range', '范围条件排序次数（累计）'], ['sort_merge_passes', '合并排序段次数（累计）'], ['sort_scan', '全表扫描排序次数（累计）']]),
      g('table_lock', '表级锁信息', [['table_locks_immediate', '立即获得表锁次数（累计）'], ['table_locks_waited', '须等待获取表锁次数（累计）']]),
      g('process_state', '进程状态信息', [['state', '进程状态', 1, null, true], ['num', '该状态进程数量']]),
      g('slow_sql', '慢查询信息', [['id', 'ID', 1, null, true], ['start_time', '开始时间', 1], ['db', '数据库', 1], ['query_time', '查询时间', 3]]),
      g('account_expiry', '数据库账号有效期', [['user', '用户', 1, null, true], ['host', '主机', 1, null, true], ['days_left', '剩余天数'], ['password_expired', '是否已过期', 1]]),
    ],
  },
  oracle: {
    groups: [
      ...operationalSnapshotGroups,
      g('instance_uptime', '实例运行时长', [['uptime_seconds', '实例运行时长', 0, 's']]),
      g('basic', '基本信息', [['database_version', '数据库版本', 1, null, true], ['hostname', '主机名', 1], ['instance_name', '实例名', 1], ['startup_time', '启动时间', 1], ['status', '状态', 1]]),
      g('tablespace', '表空间', [['file_id', '文件ID', 1, null, true], ['file_name', '文件名', 1], ['tablespace_name', '表空间名', 1], ['status', '状态', 1], ['bytes', '大小', 0, 'MB'], ['blocks', '块数', 0, '块']]),
      g('total_sessions', '会话总数', [['count', '总数']]),
      g('active_sessions', '活动会话', [['count', '总数']]),
      g('background_sessions', '后台会话', [['count', '总数']]),
      g('connection', '连接', [['username', '用户名', 1, null, true], ['count', '总数']]),
      g('performance', '性能', [['qps', '每秒 I/O 请求数', 0, 'iops'], ['tps', '每秒事务数', 0, 'tps'], ['mbps', '每秒IO读写', 0, 'MB/s']]),
      g('percentage', '表空间百分比', [['tablespace_name', '表空间名', 1, null, true], ['total', '全部'], ['used', '已用'], ['free', '空闲'], ['used_percentage', '已用百分比', 0, '%'], ['free_percentage', '空闲百分比', 0, '%']]),
      g('process', '进程', [['process_count', '进程数']]),
      g('transaction', '事务', [['commits', '提交数', 0, 't/s'], ['rollbacks', '回滚数', 0, 't/s']]),
      g('wait', '等待', [['concurrent_wait_time', '并发等待时间（累计）', 0, 'us'], ['commit_wait_time', '提交等待时间（累计）', 0, 'us'], ['app_wait_time', '应用等待时间（累计）', 0, 'us'], ['network_wait_time', '网络等待时间（累计）', 0, 'us'], ['system_io_wait_time', '系统I/O等待时间（累计）', 0, 'us'], ['user_io_wait_time', '用户I/O等待时间（累计）', 0, 'us'], ['configure_wait_time', '配置等待时间（累计）', 0, 'us'], ['scheduler_wait_time', '调度等待时间（累计）', 0, 'us']]),
      g('cpu_stats', 'CPU状态', [['type', '类型', 1, null, true], ['num', '数量', 1]]),
      g('mem_stats', '内存状态', [['type', '类型', 1, null, true], ['num', '数量', 1]]),
      g('cache_hit_ratio', '缓存命中率', [['lib_cache_hit_ratio', '库缓存命中率', 0, '%'], ['buffer_cache_hit_ratio', '缓冲区缓存命中率', 0, '%']]),
      g('slow_query', '慢查询', [['sql_id', 'sql 主键', 1], ['child_number', '子编号', 1], ['executions', '执行数（累计）', 1, '次'], ['per_secs', '平均执行耗时', 1, '秒'], ['cpu_secs', 'CPU 耗时（累计）', 1, '秒'], ['buffer_gets', '获得的缓冲区（累计）', 1], ['disk_reads', '磁盘读取（累计）', 1], ['fetches', '获取数量（累计）', 1], ['parse_calls', '解析调用（累计）', 1], ['optimizer_cost', '优化器成本', 1]]),
      g('users', '用户信息', [['username', '用户名', 1], ['account_status', '账号状态', 1], ['lock_date', '锁定时间', 1], ['expiry_date', '密码失效时间', 1], ['expiry_seconds', '密码剩余有效时间', 0, '秒'], ['created', '创建时间', 1], ['authentication_type', '认证类型', 1]]),
    ],
  },
  dm: {
    groups: [
      ...operationalSnapshotGroups,
      g('database_size', '永久数据文件已分配容量', [['size_bytes', '永久数据文件已分配容量', 0, 'B']]),
      g('instance_uptime', '实例运行时长', [['uptime_seconds', '实例运行时长', 0, 's']]),
      g('basic', '基本信息', [['PORT_NUM', '端口号', 1], ['CTL_PATH', '控制路径', 1], ['MAX_SESSIONS', '最大会话数'], ['VERSION', '数据库版本', 1]]),
      g('status', '状态', [['status', '状态', 1]]),
      g('thread', '线程', [['dm_sql_thd', 'SQL线程数'], ['dm_io_thd', 'I/O线程数'], ['dm_quit_thd', '退出线程数']]),
    ],
  },
  linux: {
    groups: [
      g('basic', '系统基本信息', [['hostname', '主机名称', 1, null, true], ['version', '操作系统版本', 1], ['uptime', '启动时间', 1]]),
      g('cpu', 'CPU 信息', [['info', '型号', 1], ['cores', '核数', 1], ['interrupt', '每秒中断数（开机至今均值）'], ['load', '负载', 1], ['context_switch', '每秒上下文切换（开机至今均值）'], ['usage', '使用率', 0, '%']]),
      g('memory', '内存信息', [['total', '总内存容量', 1, 'MB'], ['used', '用户程序内存量', 0, 'MB'], ['free', '空闲内存容量', 0, 'MB'], ['buff_cache', '缓存占用内存', 0, 'MB'], ['available', '剩余可用内存', 0, 'MB'], ['usage', '内存使用率', 0, '%']]),
      g('disk', '磁盘信息', [['disk_num', '磁盘总数', 1], ['partition_num', '分区总数', 1], ['block_write', '写磁盘块数（开机至今均值）'], ['block_read', '读磁盘块数（开机至今均值）'], ['write_rate', 'I/O 等待占比（开机至今均值）', 0, '%']]),
      g('interface', '网卡信息', [['interface_name', '网卡名称', 1, null, true], ['receive_bytes', '入站数据流量（累计）', 0, 'MB'], ['transmit_bytes', '出站数据流量（累计）', 0, 'MB']]),
      g('disk_free', '文件系统', [['filesystem', '文件系统', 1], ['used', '已使用量', 0, 'MB'], ['available', '可用量', 0, 'MB'], ['usage', '使用率', 0, '%'], ['mounted', '挂载点', 1, null, true]]),
      g('top_cpu_process', 'Top10 CPU 进程', [['pid', '进程ID', 1, null, true], ['cpu_usage', 'CPU占用率', 0, '%'], ['mem_usage', '内存占用率', 0, '%']]),
      g('top_mem_process', 'Top10 内存进程', [['pid', '进程ID', 1, null, true], ['mem_usage', '内存占用率', 0, '%'], ['cpu_usage', 'CPU占用率', 0, '%']]),
    ],
  },
  huawei_switch: {
    groups: [
      g('system', '系统信息', [['name', '主机名称', 1], ['descr', '描述信息', 1], ['uptime', '运行时长', 1], ['location', '位置', 1], ['contact', '联系人', 1], ['responseTime', '响应时间', 0, 'ms']]),
      g('interfaces', '接口详情', [['index', '编号', 1], ['descr', '接口名称', 1, null, true], ['mtu', 'MTU', 0, 'byte'], ['speed', '接口速率', 0, 'Mbps'], ['in_octets', '入流量（累计）', 0, 'MByte'], ['in_discards', '入丢包数（累计）'], ['in_errors', '入错包数（累计）'], ['out_octets', '出流量（累计）', 0, 'MByte'], ['out_discards', '出丢包数（累计）'], ['out_errors', '出错包数（累计）'], ['admin_status', '配置状态', 1], ['oper_status', '当前状态', 1]]),
    ],
  },
  snmp_if_mib: {
    groups: [
      g('system', '系统信息', [['name', '设备名称', 1], ['uptime', '运行时间', 1]]),
      g('interfaces', '接口 2', [['ifIndex', '接口索引', 1, null, true], ['ifOperStatus', '接口运行状态'], ['ifHCInOctets', '接收字节数', 0, 'B'], ['ifHCOutOctets', '发送字节数', 0, 'B']]),
    ],
  },
};

export const displayId = (name: string): string => name.toLowerCase().replaceAll('_', '-');
export const nativeMetricId = (group: string, field: string): string => `native.${displayId(group)}.${displayId(field)}`;
export const nativeDisplayGroupIdPattern = /^[a-z][a-z0-9-]{0,63}$/u;
export const nativeDisplayMetricIdPattern = /^native\.[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/u;
export const nativeDisplayTemplate = (app: HertzBeatMetricApp): NativeDisplayTemplate => catalog[catalogApp(app)];

export function describeNativeDisplay(groupsToDisplay: readonly NativeGroup[]) {
  const metrics: HertzBeatMetricDescription[] = [];
  const groups: HertzBeatDisplayGroup[] = groupsToDisplay.map((group) => {
    const dims = group.columns.filter((c) => c.dimension);
    return {
      id: displayId(group.name), label: group.label,
      columns: group.columns.map((c) => {
        const displayCol = { id: displayId(c.name), label: c.label, unit: c.unit, type: c.type === 0 ? 'number' as const : 'text' as const };
        if (c.type !== 0) return displayCol;
        const id = nativeMetricId(group.name, c.name);
        metrics.push({
          id, label: `${group.label} / ${c.label}`, unit: c.unit, valueType: 'number', history: c.history === true,
          dimension: dims.length ? { id: dims.map((f) => displayId(f.name)).join('.'), label: dims.map((f) => f.label).join(' / ') } : null,
        });
        return c.history ? { ...displayCol, historyMetricId: id } : displayCol;
      }),
    };
  });
  return { groups, metrics };
}
