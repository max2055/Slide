import type { HertzBeatMetricApp } from './bindings.js';
import { catalogApp, type CatalogMetricApp } from './app-profiles.js';
import type { HertzBeatDisplayGroup, HertzBeatMetricDescription } from './contract.js';

export interface NativeColumn {
  name: string;
  label: string;
  type: number;
  dimension: boolean;
  unit: string | null;
  history?: boolean;
}

export interface NativeGroup {
  name: string;
  label: string;
  columns: readonly NativeColumn[];
}

interface NativeDisplayTemplate {
  groups: readonly NativeGroup[];
}

const operationalSnapshotGroups: readonly NativeGroup[] = [
  { name: "session_snapshot", label: "活跃会话快照", columns: [
    {name: "session_id", label: "会话 ID", type: 1, dimension: true, unit: null},
    {name: "database_name", label: "数据库", type: 1, dimension: false, unit: null},
    {name: "activity_state", label: "状态", type: 1, dimension: false, unit: null},
    {name: "wait_kind", label: "等待类型", type: 1, dimension: false, unit: null},
    {name: "duration_seconds", label: "持续时间", type: 0, dimension: false, unit: "s"},
  ] },
  { name: "workload_rank", label: "高耗时 SQL 排行", columns: [
    {name: "statement_id", label: "语句指纹", type: 1, dimension: true, unit: null},
    {name: "calls", label: "调用次数", type: 0, dimension: false, unit: null},
    {name: "avg_time_ms", label: "平均耗时", type: 0, dimension: false, unit: "ms"},
    {name: "total_time_ms", label: "累计耗时", type: 0, dimension: false, unit: "ms"},
  ] },
];

// Reviewed display fields and Chinese labels from Apache HertzBeat v1.9.1 (Apache-2.0).
// Live definitions determine which fields exist. These entries preserve approved semantics.
const catalog: Record<CatalogMetricApp, NativeDisplayTemplate> = {
  postgresql: {
    groups: [
      ...operationalSnapshotGroups,
      { name: "database_size", label: "当前数据库大小", columns: [
        { name: "size_bytes", label: "当前数据库大小", type: 0, dimension: false, unit: "B" },
      ] },
      { name: "instance_uptime", label: "实例运行时长", columns: [
        { name: "uptime_seconds", label: "实例运行时长", type: 0, dimension: false, unit: "s" },
      ] },
      { name: "basic", label: "基本信息", columns: [
        { name: "server_version", label: "服务器版本", type: 1, dimension: true, unit: null },
        { name: "port", label: "端口", type: 1, dimension: false, unit: null },
        { name: "server_encoding", label: "服务器编码", type: 1, dimension: false, unit: null },
        { name: "data_directory", label: "数据目录", type: 1, dimension: false, unit: null },
        { name: "max_connections", label: "最大连接数", type: 0, dimension: false, unit: null },
      ] },
      { name: "state", label: "状态信息", columns: [
        { name: "db_name", label: "数据库名称", type: 1, dimension: true, unit: null },
        { name: "conflicts", label: "冲突次数（累计）", type: 0, dimension: false, unit: "times" },
        { name: "deadlocks", label: "死锁次数（累计）", type: 0, dimension: false, unit: "times" },
        { name: "blks_read", label: "读取块（累计）", type: 0, dimension: false, unit: "blocks" },
        { name: "blks_hit", label: "命中块（累计）", type: 0, dimension: false, unit: "blocks" },
        { name: "blk_read_time", label: "读取时间（累计）", type: 0, dimension: false, unit: "ms" },
        { name: "blk_write_time", label: "写入时间（累计）", type: 0, dimension: false, unit: "ms" },
        { name: "stats_reset", label: "统计重置", type: 1, dimension: false, unit: null },
      ] },
      { name: "activity", label: "活动信息", columns: [
        { name: "running", label: "运行中", type: 0, dimension: false, unit: null },
      ] },
      { name: "resource_config", label: "资源配置", columns: [
        { name: "work_mem", label: "工作内存", type: 0, dimension: false, unit: "MB" },
        { name: "shared_buffers", label: "共享缓冲区", type: 0, dimension: false, unit: "MB" },
        { name: "autovacuum", label: "自动清理", type: 1, dimension: false, unit: null },
        { name: "max_connections", label: "最大连接数", type: 0, dimension: false, unit: null },
        { name: "effective_cache_size", label: "有效缓存大小", type: 0, dimension: false, unit: "MB" },
        { name: "wal_buffers", label: "WAL缓冲区", type: 0, dimension: false, unit: "MB" },
      ] },
      { name: "connection", label: "连接信息", columns: [
        { name: "active", label: "活动连接", type: 0, dimension: false, unit: null },
      ] },
      { name: "connection_state", label: "连接状态", columns: [
        { name: "state", label: "状态", type: 1, dimension: true, unit: null },
        { name: "num", label: "数量", type: 0, dimension: false, unit: null },
      ] },
      { name: "connection_db", label: "连接数据库", columns: [
        { name: "db_name", label: "数据库名称", type: 1, dimension: true, unit: null },
        { name: "active", label: "活动连接", type: 0, dimension: false, unit: null },
      ] },
      { name: "tuple", label: "元组信息", columns: [
        { name: "fetched", label: "获取次数（累计）", type: 0, dimension: false, unit: null },
        { name: "returned", label: "返回次数（累计）", type: 0, dimension: false, unit: null },
        { name: "inserted", label: "插入次数（累计）", type: 0, dimension: false, unit: null },
        { name: "updated", label: "更新次数（累计）", type: 0, dimension: false, unit: null },
        { name: "deleted", label: "删除次数（累计）", type: 0, dimension: false, unit: null },
      ] },
      { name: "temp_file", label: "临时文件", columns: [
        { name: "db_name", label: "数据库名称", type: 1, dimension: true, unit: null },
        { name: "num", label: "次数（累计）", type: 0, dimension: false, unit: null },
        { name: "Size", label: "大小（累计）", type: 0, dimension: false, unit: "B" },
      ] },
      { name: "lock", label: "锁信息", columns: [
        { name: "db_name", label: "数据库名称", type: 1, dimension: true, unit: null },
        { name: "conflicts", label: "冲突次数（累计）", type: 0, dimension: false, unit: "times" },
        { name: "deadlocks", label: "死锁次数（累计）", type: 0, dimension: false, unit: "times" },
      ] },
      { name: "slow_sql", label: "慢查询", columns: [
        { name: "calls", label: "调用次数（累计）", type: 0, dimension: false, unit: null },
        { name: "rows", label: "行数（累计）", type: 0, dimension: false, unit: null },
        { name: "avg_time", label: "平均时间", type: 0, dimension: false, unit: "ms" },
        { name: "total_time", label: "总时间（累计）", type: 0, dimension: false, unit: "ms" },
      ] },
      { name: "transaction", label: "事务信息", columns: [
        { name: "db_name", label: "数据库名称", type: 1, dimension: true, unit: null },
        { name: "commits", label: "提交次数（累计）", type: 0, dimension: false, unit: "times" },
        { name: "rollbacks", label: "回滚次数（累计）", type: 0, dimension: false, unit: "times" },
      ] },
      { name: "conflicts", label: "冲突信息", columns: [
        { name: "db_name", label: "数据库名称", type: 1, dimension: true, unit: null },
        { name: "tablespace", label: "表空间（累计）", type: 0, dimension: false, unit: null },
        { name: "lock", label: "锁（累计）", type: 0, dimension: false, unit: null },
        { name: "snapshot", label: "快照（累计）", type: 0, dimension: false, unit: null },
        { name: "bufferpin", label: "缓冲区（累计）", type: 0, dimension: false, unit: null },
        { name: "deadlock", label: "死锁（累计）", type: 0, dimension: false, unit: null },
      ] },
      { name: "cache_hit_ratio", label: "缓存命中率", columns: [
        { name: "db_name", label: "数据库名称", type: 1, dimension: true, unit: null },
        { name: "ratio", label: "命中率（累计）", type: 0, dimension: false, unit: "%" },
      ] },
      { name: "checkpoint", label: "Checkpoint信息", columns: [
        { name: "checkpoint_sync_time", label: "Checkpoint同步时间（累计）", type: 0, dimension: false, unit: "ms" },
        { name: "checkpoint_write_time", label: "Checkpoint写入时间（累计）", type: 0, dimension: false, unit: "ms" },
      ] },
      { name: "buffer", label: "Buffer信息", columns: [
        { name: "allocated", label: "已分配（累计）", type: 0, dimension: false, unit: null },
        { name: "fsync_calls_by_backend", label: "后端进程直接执行的文件同步调用次数（累计）", type: 0, dimension: false, unit: null },
        { name: "written_directly_by_backend", label: "后端进程直接写入（累计）", type: 0, dimension: false, unit: null },
        { name: "written_by_background_writer", label: "后台写入（累计）", type: 0, dimension: false, unit: null },
        { name: "written_during_checkpoints", label: "检查点期间写入（累计）", type: 0, dimension: false, unit: null },
      ] },
      { name: "users", label: "用户信息", columns: [
        { name: "usename", label: "用户名", type: 1, dimension: true, unit: null },
        { name: "usesysid", label: "用户ID", type: 0, dimension: false, unit: null },
        { name: "usecreatedb", label: "创建数据库权限", type: 1, dimension: false, unit: null },
        { name: "usesuper", label: "超级用户权限", type: 1, dimension: false, unit: null },
        { name: "valuntil", label: "密码有效期", type: 1, dimension: false, unit: null },
        { name: "days_left", label: "剩余天数", type: 0, dimension: false, unit: null },
        { name: "account_status", label: "账号状态", type: 1, dimension: false, unit: null },
      ] },
    ],
  },
  mysql: {
    groups: [
      ...operationalSnapshotGroups,
      { name: "database_size", label: "可见业务库表及索引大小", columns: [
        { name: "size_bytes", label: "可见业务库表及索引大小", type: 0, dimension: false, unit: "B" },
      ] },
      { name: "basic", label: "基础信息", columns: [
        { name: "version", label: "版本", type: 1, dimension: false, unit: null },
        { name: "port", label: "端口", type: 1, dimension: false, unit: null },
        { name: "datadir", label: "存储目录", type: 1, dimension: false, unit: null },
        { name: "max_connections", label: "最大连接数", type: 0, dimension: false, unit: null },
        { name: "thread_cache_size", label: "连接池大小", type: 0, dimension: false, unit: null },
        { name: "innodb_buffer_pool_size", label: "InnoDB缓冲池的大小", type: 0, dimension: false, unit: "KB" },
      ] },
      { name: "cache", label: "缓存信息", columns: [
        { name: "query_cache_hit_rate", label: "缓存命中率（累计）", type: 0, dimension: false, unit: "%" },
        { name: "cache_hits", label: "缓存命中数（累计）", type: 0, dimension: false, unit: null },
        { name: "cache_inserts", label: "缓存插入数（累计）", type: 0, dimension: false, unit: null },
        { name: "cache_free_blocks", label: "缓存空闲块数量", type: 0, dimension: false, unit: null },
        { name: "cache_free_memory", label: "空闲缓存大小", type: 0, dimension: false, unit: "KB" },
      ] },
      { name: "performance", label: "性能信息", columns: [
        { name: "questions", label: "查询总数（累计）", type: 0, dimension: false, unit: null },
        { name: "qps", label: "平均每秒查询数（开机至今均值）", type: 0, dimension: false, unit: null },
      ] },
      { name: "innodb", label: "Innodb信息", columns: [
        { name: "innodb_data_reads", label: "磁盘读取次数（累计）", type: 0, dimension: false, unit: "Times" },
        { name: "innodb_data_writes", label: "磁盘写入次数（累计）", type: 0, dimension: false, unit: "Times" },
        { name: "innodb_data_read", label: "磁盘读取数据量（累计）", type: 0, dimension: false, unit: "KB" },
        { name: "innodb_data_written", label: "磁盘写入数据量（累计）", type: 0, dimension: false, unit: "KB" },
        { name: "innodb_buffer_hit_rate", label: "InnoDB 缓冲池命中率（累计）", type: 0, dimension: false, unit: "%" },
      ] },
      { name: "status", label: "状态信息", columns: [
        { name: "uptime", label: "运行时间", type: 0, dimension: false, unit: "s" },
        { name: "com_select", label: "查询次数（累计）", type: 0, dimension: false, unit: null },
        { name: "com_insert", label: "插入次数（累计）", type: 0, dimension: false, unit: null },
        { name: "com_update", label: "更新次数（累计）", type: 0, dimension: false, unit: null },
        { name: "com_delete", label: "删除次数（累计）", type: 0, dimension: false, unit: null },
        { name: "com_commit", label: "事务提交次数（累计）", type: 0, dimension: false, unit: null },
        { name: "com_rollback", label: "事务回滚次数（累计）", type: 0, dimension: false, unit: null },
        { name: "threads_created", label: "线程创建数（累计）", type: 0, dimension: false, unit: null },
        { name: "threads_connected", label: "连接线程数", type: 0, dimension: false, unit: null },
        { name: "threads_cached", label: "缓存线程数", type: 0, dimension: false, unit: null },
        { name: "threads_running", label: "活动线程数", type: 0, dimension: false, unit: null },
        { name: "qps", label: "平均每秒查询数（开机至今均值）", type: 0, dimension: false, unit: null },
      ] },
      { name: "handler", label: "处理器信息", columns: [
        { name: "handler_commit", label: "处理的事务提交数（累计）", type: 0, dimension: false, unit: null },
        { name: "handler_delete", label: "处理的删除操作数（累计）", type: 0, dimension: false, unit: null },
        { name: "handler_write", label: "处理的写入操作数（累计）", type: 0, dimension: false, unit: null },
        { name: "handler_update", label: "处理的更新操作数（累计）", type: 0, dimension: false, unit: null },
        { name: "handler_discover", label: "处理的发现操作数（累计）", type: 0, dimension: false, unit: null },
        { name: "handler_prepare", label: "处理的准备操作数（累计）", type: 0, dimension: false, unit: null },
        { name: "handler_read_first", label: "读取首行操作数（累计）", type: 0, dimension: false, unit: null },
        { name: "handler_read_rnd", label: "随机读取操作数（累计）", type: 0, dimension: false, unit: null },
        { name: "handler_read_next", label: "读取下一行操作数（累计）", type: 0, dimension: false, unit: null },
        { name: "handler_read_rnd_next", label: "随机读取下一行操作数（累计）", type: 0, dimension: false, unit: null },
        { name: "handler_read_key", label: "按索引键读取操作数（累计）", type: 0, dimension: false, unit: null },
        { name: "handler_external_lock", label: "外部锁定操作数（累计）", type: 0, dimension: false, unit: null },
      ] },
      { name: "connection", label: "连接信息", columns: [
        { name: "connections", label: "连接的总次数（累计）", type: 0, dimension: false, unit: null },
        { name: "max_used_connections", label: "历史最大连接数", type: 0, dimension: false, unit: null },
        { name: "aborted_connects", label: "失败连接数（累计）", type: 0, dimension: false, unit: null },
        { name: "aborted_clients", label: "客户端中断数（累计）", type: 0, dimension: false, unit: null },
      ] },
      { name: "thread", label: "线程信息", columns: [
        { name: "threads_created", label: "创建线程数（累计）", type: 0, dimension: false, unit: null },
        { name: "threads_connected", label: "连接线程数", type: 0, dimension: false, unit: null },
        { name: "threads_cached", label: "缓存线程数", type: 0, dimension: false, unit: null },
        { name: "threads_running", label: "运行线程数", type: 0, dimension: false, unit: null },
      ] },
      { name: "tmp", label: "临时表信息", columns: [
        { name: "created_tmp_tables", label: "创建的临时表数量（累计）", type: 0, dimension: false, unit: null },
        { name: "created_tmp_disk_tables", label: "创建的临时磁盘表数量（累计）", type: 0, dimension: false, unit: null },
        { name: "created_tmp_files", label: "创建的临时文件数量（累计）", type: 0, dimension: false, unit: null },
      ] },
      { name: "select_type", label: "查询类型信息", columns: [
        { name: "select_full_join", label: "全表连接数（累计）", type: 0, dimension: false, unit: null },
        { name: "select_full_range_join", label: "带范围的全表连接数（累计）", type: 0, dimension: false, unit: null },
        { name: "select_range", label: "索引范围查询数（累计）", type: 0, dimension: false, unit: null },
        { name: "select_range_check", label: "索引范围内二次检查数（累计）", type: 0, dimension: false, unit: null },
        { name: "select_scan", label: "全表扫描查询数（累计）", type: 0, dimension: false, unit: null },
      ] },
      { name: "sort", label: "排序信息", columns: [
        { name: "sort_rows", label: "排序总行数（累计）", type: 0, dimension: false, unit: null },
        { name: "sort_range", label: "范围条件排序次数（累计）", type: 0, dimension: false, unit: null },
        { name: "sort_merge_passes", label: "合并排序段次数（累计）", type: 0, dimension: false, unit: null },
        { name: "sort_scan", label: "全表扫描排序次数（累计）", type: 0, dimension: false, unit: null },
      ] },
      { name: "table_lock", label: "表级锁信息", columns: [
        { name: "table_locks_immediate", label: "立即获得表锁次数（累计）", type: 0, dimension: false, unit: null },
        { name: "table_locks_waited", label: "须等待获取表锁次数（累计）", type: 0, dimension: false, unit: null },
      ] },
      { name: "process_state", label: "进程状态信息", columns: [
        { name: "state", label: "进程状态", type: 1, dimension: true, unit: null },
        { name: "num", label: "该状态进程数量", type: 0, dimension: false, unit: null },
      ] },
      { name: "slow_sql", label: "慢查询信息", columns: [
        { name: "id", label: "ID", type: 1, dimension: true, unit: null },
        { name: "start_time", label: "开始时间", type: 1, dimension: false, unit: null },
        { name: "db", label: "数据库", type: 1, dimension: false, unit: null },
        { name: "query_time", label: "查询时间", type: 3, dimension: false, unit: null },
      ] },
      { name: "account_expiry", label: "数据库账号有效期", columns: [
        { name: "user", label: "用户", type: 1, dimension: true, unit: null },
        { name: "host", label: "主机", type: 1, dimension: true, unit: null },
        { name: "days_left", label: "剩余天数", type: 0, dimension: false, unit: null },
        { name: "password_expired", label: "是否已过期", type: 1, dimension: false, unit: null },
      ] },
    ],
  },
  oracle: {
    groups: [
      ...operationalSnapshotGroups,
      { name: "instance_uptime", label: "实例运行时长", columns: [
        { name: "uptime_seconds", label: "实例运行时长", type: 0, dimension: false, unit: "s" },
      ] },
      { name: "basic", label: "基本信息", columns: [
        { name: "database_version", label: "数据库版本", type: 1, dimension: true, unit: null },
        { name: "hostname", label: "主机名", type: 1, dimension: false, unit: null },
        { name: "instance_name", label: "实例名", type: 1, dimension: false, unit: null },
        { name: "startup_time", label: "启动时间", type: 1, dimension: false, unit: null },
        { name: "status", label: "状态", type: 1, dimension: false, unit: null },
      ] },
      { name: "tablespace", label: "表空间", columns: [
        { name: "file_id", label: "文件ID", type: 1, dimension: true, unit: null },
        { name: "file_name", label: "文件名", type: 1, dimension: false, unit: null },
        { name: "tablespace_name", label: "表空间名", type: 1, dimension: false, unit: null },
        { name: "status", label: "状态", type: 1, dimension: false, unit: null },
        { name: "bytes", label: "大小", type: 0, dimension: false, unit: "MB" },
        { name: "blocks", label: "块数", type: 0, dimension: false, unit: "块" },
      ] },
      { name: "total_sessions", label: "会话总数", columns: [
        { name: "count", label: "总数", type: 0, dimension: false, unit: null },
      ] },
      { name: "active_sessions", label: "活动会话", columns: [
        { name: "count", label: "总数", type: 0, dimension: false, unit: null },
      ] },
      { name: "background_sessions", label: "后台会话", columns: [
        { name: "count", label: "总数", type: 0, dimension: false, unit: null },
      ] },
      { name: "connection", label: "连接", columns: [
        { name: "username", label: "用户名", type: 1, dimension: true, unit: null },
        { name: "count", label: "总数", type: 0, dimension: false, unit: null },
      ] },
      { name: "performance", label: "性能", columns: [
        { name: "qps", label: "每秒 I/O 请求数", type: 0, dimension: false, unit: "iops" },
        { name: "tps", label: "每秒事务数", type: 0, dimension: false, unit: "tps" },
        { name: "mbps", label: "每秒IO读写", type: 0, dimension: false, unit: "MB/s" },
      ] },
      { name: "percentage", label: "表空间百分比", columns: [
        { name: "tablespace_name", label: "表空间名", type: 1, dimension: true, unit: null },
        { name: "total", label: "全部", type: 0, dimension: false, unit: null },
        { name: "used", label: "已用", type: 0, dimension: false, unit: null },
        { name: "free", label: "空闲", type: 0, dimension: false, unit: null },
        { name: "used_percentage", label: "已用百分比", type: 0, dimension: false, unit: "%" },
        { name: "free_percentage", label: "空闲百分比", type: 0, dimension: false, unit: "%" },
      ] },
      { name: "process", label: "进程", columns: [
        { name: "process_count", label: "进程数", type: 0, dimension: false, unit: null },
      ] },
      { name: "transaction", label: "事务", columns: [
        { name: "commits", label: "提交数", type: 0, dimension: false, unit: "t/s" },
        { name: "rollbacks", label: "回滚数", type: 0, dimension: false, unit: "t/s" },
      ] },
      { name: "wait", label: "等待", columns: [
        { name: "concurrent_wait_time", label: "并发等待时间（累计）", type: 0, dimension: false, unit: "us" },
        { name: "commit_wait_time", label: "提交等待时间（累计）", type: 0, dimension: false, unit: "us" },
        { name: "app_wait_time", label: "应用等待时间（累计）", type: 0, dimension: false, unit: "us" },
        { name: "network_wait_time", label: "网络等待时间（累计）", type: 0, dimension: false, unit: "us" },
        { name: "system_io_wait_time", label: "系统I/O等待时间（累计）", type: 0, dimension: false, unit: "us" },
        { name: "user_io_wait_time", label: "用户I/O等待时间（累计）", type: 0, dimension: false, unit: "us" },
        { name: "configure_wait_time", label: "配置等待时间（累计）", type: 0, dimension: false, unit: "us" },
        { name: "scheduler_wait_time", label: "调度等待时间（累计）", type: 0, dimension: false, unit: "us" },
      ] },
      { name: "cpu_stats", label: "CPU状态", columns: [
        { name: "type", label: "类型", type: 1, dimension: true, unit: null },
        { name: "num", label: "数量", type: 1, dimension: false, unit: null },
      ] },
      { name: "mem_stats", label: "内存状态", columns: [
        { name: "type", label: "类型", type: 1, dimension: true, unit: null },
        { name: "num", label: "数量", type: 1, dimension: false, unit: null },
      ] },
      { name: "cache_hit_ratio", label: "缓存命中率", columns: [
        { name: "lib_cache_hit_ratio", label: "库缓存命中率", type: 0, dimension: false, unit: "%" },
        { name: "buffer_cache_hit_ratio", label: "缓冲区缓存命中率", type: 0, dimension: false, unit: "%" },
      ] },
      { name: "slow_query", label: "慢查询", columns: [
        { name: "sql_id", label: "sql 主键", type: 1, dimension: false, unit: null },
        { name: "child_number", label: "子编号", type: 1, dimension: false, unit: null },
        { name: "executions", label: "执行数（累计）", type: 1, dimension: false, unit: "次" },
        { name: "per_secs", label: "平均执行耗时", type: 1, dimension: false, unit: "秒" },
        { name: "cpu_secs", label: "CPU 耗时（累计）", type: 1, dimension: false, unit: "秒" },
        { name: "buffer_gets", label: "获得的缓冲区（累计）", type: 1, dimension: false, unit: null },
        { name: "disk_reads", label: "磁盘读取（累计）", type: 1, dimension: false, unit: null },
        { name: "fetches", label: "获取数量（累计）", type: 1, dimension: false, unit: null },
        { name: "parse_calls", label: "解析调用（累计）", type: 1, dimension: false, unit: null },
        { name: "optimizer_cost", label: "优化器成本", type: 1, dimension: false, unit: null },
      ] },
      { name: "users", label: "用户信息", columns: [
        { name: "username", label: "用户名", type: 1, dimension: false, unit: null },
        { name: "account_status", label: "账号状态", type: 1, dimension: false, unit: null },
        { name: "lock_date", label: "锁定时间", type: 1, dimension: false, unit: null },
        { name: "expiry_date", label: "密码失效时间", type: 1, dimension: false, unit: null },
        { name: "expiry_seconds", label: "密码剩余有效时间", type: 0, dimension: false, unit: "秒" },
        { name: "created", label: "创建时间", type: 1, dimension: false, unit: null },
        { name: "authentication_type", label: "认证类型", type: 1, dimension: false, unit: null },
      ] },
    ],
  },
  dm: {
    groups: [
      ...operationalSnapshotGroups,
      { name: "database_size", label: "永久数据文件已分配容量", columns: [
        { name: "size_bytes", label: "永久数据文件已分配容量", type: 0, dimension: false, unit: "B" },
      ] },
      { name: "instance_uptime", label: "实例运行时长", columns: [
        { name: "uptime_seconds", label: "实例运行时长", type: 0, dimension: false, unit: "s" },
      ] },
      { name: "basic", label: "基本信息", columns: [
        { name: "PORT_NUM", label: "端口号", type: 1, dimension: false, unit: null },
        { name: "CTL_PATH", label: "控制路径", type: 1, dimension: false, unit: null },
        { name: "MAX_SESSIONS", label: "最大会话数", type: 0, dimension: false, unit: null },
        { name: "VERSION", label: "数据库版本", type: 1, dimension: false, unit: null },
      ] },
      { name: "status", label: "状态", columns: [
        { name: "status", label: "状态", type: 1, dimension: false, unit: null },
      ] },
      { name: "thread", label: "线程", columns: [
        { name: "dm_sql_thd", label: "SQL线程数", type: 0, dimension: false, unit: null },
        { name: "dm_io_thd", label: "I/O线程数", type: 0, dimension: false, unit: null },
        { name: "dm_quit_thd", label: "退出线程数", type: 0, dimension: false, unit: null },
      ] },
    ],
  },
  linux: {
    groups: [
      { name: "basic", label: "系统基本信息", columns: [
        { name: "hostname", label: "主机名称", type: 1, dimension: true, unit: null },
        { name: "version", label: "操作系统版本", type: 1, dimension: false, unit: null },
        { name: "uptime", label: "启动时间", type: 1, dimension: false, unit: null },
      ] },
      { name: "cpu", label: "CPU 信息", columns: [
        { name: "info", label: "型号", type: 1, dimension: false, unit: null },
        { name: "cores", label: "核数", type: 1, dimension: false, unit: null },
        { name: "interrupt", label: "每秒中断数（开机至今均值）", type: 0, dimension: false, unit: null },
        { name: "load", label: "负载", type: 1, dimension: false, unit: null },
        { name: "context_switch", label: "每秒上下文切换（开机至今均值）", type: 0, dimension: false, unit: null },
        { name: "usage", label: "使用率", type: 0, dimension: false, unit: "%" },
      ] },
      { name: "memory", label: "内存信息", columns: [
        { name: "total", label: "总内存容量", type: 1, dimension: false, unit: "MB" },
        { name: "used", label: "用户程序内存量", type: 0, dimension: false, unit: "MB" },
        { name: "free", label: "空闲内存容量", type: 0, dimension: false, unit: "MB" },
        { name: "buff_cache", label: "缓存占用内存", type: 0, dimension: false, unit: "MB" },
        { name: "available", label: "剩余可用内存", type: 0, dimension: false, unit: "MB" },
        { name: "usage", label: "内存使用率", type: 0, dimension: false, unit: "%" },
      ] },
      { name: "disk", label: "磁盘信息", columns: [
        { name: "disk_num", label: "磁盘总数", type: 1, dimension: false, unit: null },
        { name: "partition_num", label: "分区总数", type: 1, dimension: false, unit: null },
        { name: "block_write", label: "写磁盘块数（开机至今均值）", type: 0, dimension: false, unit: null },
        { name: "block_read", label: "读磁盘块数（开机至今均值）", type: 0, dimension: false, unit: null },
        { name: "write_rate", label: "I/O 等待占比（开机至今均值）", type: 0, dimension: false, unit: "%" },
      ] },
      { name: "interface", label: "网卡信息", columns: [
        { name: "interface_name", label: "网卡名称", type: 1, dimension: true, unit: null },
        { name: "receive_bytes", label: "入站数据流量（累计）", type: 0, dimension: false, unit: "MB" },
        { name: "transmit_bytes", label: "出站数据流量（累计）", type: 0, dimension: false, unit: "MB" },
      ] },
      { name: "disk_free", label: "文件系统", columns: [
        { name: "filesystem", label: "文件系统", type: 1, dimension: false, unit: null },
        { name: "used", label: "已使用量", type: 0, dimension: false, unit: "MB" },
        { name: "available", label: "可用量", type: 0, dimension: false, unit: "MB" },
        { name: "usage", label: "使用率", type: 0, dimension: false, unit: "%" },
        { name: "mounted", label: "挂载点", type: 1, dimension: true, unit: null },
      ] },
      { name: "top_cpu_process", label: "Top10 CPU 进程", columns: [
        { name: "pid", label: "进程ID", type: 1, dimension: true, unit: null },
        { name: "cpu_usage", label: "CPU占用率", type: 0, dimension: false, unit: "%" },
        { name: "mem_usage", label: "内存占用率", type: 0, dimension: false, unit: "%" },
      ] },
      { name: "top_mem_process", label: "Top10 内存进程", columns: [
        { name: "pid", label: "进程ID", type: 1, dimension: true, unit: null },
        { name: "mem_usage", label: "内存占用率", type: 0, dimension: false, unit: "%" },
        { name: "cpu_usage", label: "CPU占用率", type: 0, dimension: false, unit: "%" },
      ] },
    ],
  },
  huawei_switch: {
    groups: [
      { name: "system", label: "系统信息", columns: [
        { name: "name", label: "主机名称", type: 1, dimension: false, unit: null },
        { name: "descr", label: "描述信息", type: 1, dimension: false, unit: null },
        { name: "uptime", label: "运行时长", type: 1, dimension: false, unit: null },
        { name: "location", label: "位置", type: 1, dimension: false, unit: null },
        { name: "contact", label: "联系人", type: 1, dimension: false, unit: null },
        { name: "responseTime", label: "响应时间", type: 0, dimension: false, unit: "ms" },
      ] },
      { name: "interfaces", label: "接口详情", columns: [
        { name: "index", label: "编号", type: 1, dimension: false, unit: null },
        { name: "descr", label: "接口名称", type: 1, dimension: true, unit: null },
        { name: "mtu", label: "MTU", type: 0, dimension: false, unit: "byte" },
        { name: "speed", label: "接口速率", type: 0, dimension: false, unit: "Mbps" },
        { name: "in_octets", label: "入流量（累计）", type: 0, dimension: false, unit: "MByte" },
        { name: "in_discards", label: "入丢包数（累计）", type: 0, dimension: false, unit: null },
        { name: "in_errors", label: "入错包数（累计）", type: 0, dimension: false, unit: null },
        { name: "out_octets", label: "出流量（累计）", type: 0, dimension: false, unit: "MByte" },
        { name: "out_discards", label: "出丢包数（累计）", type: 0, dimension: false, unit: null },
        { name: "out_errors", label: "出错包数（累计）", type: 0, dimension: false, unit: null },
        { name: "admin_status", label: "配置状态", type: 1, dimension: false, unit: null },
        { name: "oper_status", label: "当前状态", type: 1, dimension: false, unit: null },
      ] },
    ],
  },
  snmp_if_mib: {
    groups: [
      { name: 'system', label: '系统信息', columns: [
        { name: 'name', label: '设备名称', type: 1, dimension: false, unit: null },
        { name: 'uptime', label: '运行时间', type: 1, dimension: false, unit: null },
      ] },
      { name: 'interfaces', label: '接口 2', columns: [
        { name: 'ifIndex', label: '接口索引', type: 1, dimension: true, unit: null },
        { name: 'ifOperStatus', label: '接口运行状态', type: 0, dimension: false, unit: null },
        { name: 'ifHCInOctets', label: '接收字节数', type: 0, dimension: false, unit: 'B' },
        { name: 'ifHCOutOctets', label: '发送字节数', type: 0, dimension: false, unit: 'B' },
      ] },
    ],
  },
};

export function displayId(name: string): string {
  return name.toLowerCase().replaceAll('_', '-');
}

export function nativeMetricId(group: string, field: string): string {
  return `native.${displayId(group)}.${displayId(field)}`;
}

export const nativeDisplayGroupIdPattern = /^[a-z][a-z0-9-]{0,63}$/u;
export const nativeDisplayMetricIdPattern = /^native\.[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/u;

export function nativeDisplayTemplate(app: HertzBeatMetricApp): NativeDisplayTemplate {
  return catalog[catalogApp(app)];
}

export function describeNativeDisplay(groupsToDisplay: readonly NativeGroup[]) {
  const metrics: HertzBeatMetricDescription[] = [];
  const groups: HertzBeatDisplayGroup[] = groupsToDisplay.map(group => {
    const dimensions = group.columns.filter(column => column.dimension);
    return {
      id: displayId(group.name),
      label: group.label,
      columns: group.columns.map(column => {
        const displayColumn = {
          id: displayId(column.name),
          label: column.label,
          unit: column.unit,
          type: column.type === 0 ? 'number' as const : 'text' as const,
        };
        if (column.type !== 0) return displayColumn;
        const id = nativeMetricId(group.name, column.name);
        metrics.push({
          id, label: `${group.label} / ${column.label}`, unit: column.unit, valueType: 'number', history: column.history === true,
          dimension: dimensions.length === 0 ? null : {
            id: dimensions.map(field => displayId(field.name)).join('.'),
            label: dimensions.map(field => field.label).join(' / '),
          },
        });
        return column.history ? { ...displayColumn, historyMetricId: id } : displayColumn;
      }),
    };
  });
  return { groups, metrics };
}
