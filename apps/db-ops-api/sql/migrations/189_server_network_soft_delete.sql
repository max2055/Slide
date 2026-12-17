-- Soft-delete tombstones and physical address occupancy for servers and network_devices.
-- Mirrors database_instances (migrations 111 and 153):
--   - available and deleting rows hold physical_occupancy_slot = 0.
--   - deleted tombstones store NULL in physical_occupancy_slot so InnoDB unique indexes
--     release host + port / host + snmp_port for re-onboarding while preserving history.
--   - Soft delete avoids firing ON DELETE CASCADE FKs on network_devices child tables
--     (alerts, alert_events, ai_analysis, reports, network_device_config_backups).

ALTER TABLE servers
  ADD COLUMN lifecycle_state ENUM('available','deleting','deleted') NOT NULL DEFAULT 'available'
    COMMENT '访问生命周期（软删除墓碑，与连通状态独立）',
  ADD COLUMN removal_requested_at DATETIME(6) NULL
    COMMENT '删除意图记录时间',
  ADD COLUMN removed_at DATETIME(6) NULL
    COMMENT '软删除完成时间',
  ADD COLUMN removed_by INT UNSIGNED NULL
    COMMENT '执行软删除的操作者用户 ID',
  ADD COLUMN physical_occupancy_slot TINYINT UNSIGNED
    AS (IF(lifecycle_state = 'deleted', NULL, 0)) VIRTUAL INVISIBLE
    COMMENT 'NULL 表示已删除墓碑释放地址；0 表示 available/deleting 占用',
  DROP INDEX uq_host_port,
  ADD UNIQUE INDEX uk_server_physical_occupancy (host, port, physical_occupancy_slot),
  ADD INDEX idx_server_lifecycle (lifecycle_state);

ALTER TABLE network_devices
  ADD COLUMN lifecycle_state ENUM('available','deleting','deleted') NOT NULL DEFAULT 'available'
    COMMENT '访问生命周期（软删除墓碑，与连通状态独立）',
  ADD COLUMN removal_requested_at DATETIME(6) NULL
    COMMENT '删除意图记录时间',
  ADD COLUMN removed_at DATETIME(6) NULL
    COMMENT '软删除完成时间',
  ADD COLUMN removed_by INT UNSIGNED NULL
    COMMENT '执行软删除的操作者用户 ID',
  ADD COLUMN physical_occupancy_slot TINYINT UNSIGNED
    AS (IF(lifecycle_state = 'deleted', NULL, 0)) VIRTUAL INVISIBLE
    COMMENT 'NULL 表示已删除墓碑释放地址；0 表示 available/deleting 占用',
  DROP INDEX uq_network_device_host_snmp,
  ADD UNIQUE INDEX uk_network_device_physical_occupancy (host, snmp_port, physical_occupancy_slot),
  ADD INDEX idx_network_device_lifecycle (lifecycle_state);
