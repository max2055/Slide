-- Add minimal HertzBeat projection columns to the three existing inventory tables (Option 2b).
-- Standard MySQL 8.4 DDL (no IF NOT EXISTS); idempotency is tracked by app_schema_migrations.

ALTER TABLE database_instances
  ADD COLUMN hertzbeat_monitor_id BIGINT UNSIGNED NULL COMMENT 'HertzBeat 监控任务 ID',
  ADD COLUMN hertzbeat_app VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'HertzBeat 模板 app 标识',
  ADD COLUMN hertzbeat_sync_status ENUM('none','creating','synced','remote_missing','sync_failed') NOT NULL DEFAULT 'none' COMMENT 'HertzBeat 同步投影状态（paused 由实时状态读取）',
  ADD COLUMN hertzbeat_owner_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'Slide 创建幂等键；非空表示 managed，已绑定且为空表示 adopted',
  ADD COLUMN hertzbeat_monitor_host VARCHAR(253) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT '可选监控采集主机覆盖（空则使用资源主机）',
  ADD COLUMN hertzbeat_monitor_port SMALLINT UNSIGNED NULL COMMENT '可选监控采集端口覆盖（空则使用资源端口）',
  ADD COLUMN hertzbeat_collection_interval INT UNSIGNED NOT NULL DEFAULT 60 COMMENT '监控采集周期（秒）',
  ADD COLUMN hertzbeat_bound_at_ms BIGINT UNSIGNED NULL COMMENT '绑定与历史锚点时间戳（UTC 毫秒）',
  ADD COLUMN hertzbeat_last_error VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT '最近一次同步脱敏错误码',
  ADD UNIQUE KEY uq_database_instances_hb_monitor (hertzbeat_monitor_id),
  ADD UNIQUE KEY uq_database_instances_hb_owner (hertzbeat_owner_key);

ALTER TABLE servers
  ADD COLUMN hertzbeat_monitor_id BIGINT UNSIGNED NULL COMMENT 'HertzBeat 监控任务 ID',
  ADD COLUMN hertzbeat_app VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'HertzBeat 模板 app 标识',
  ADD COLUMN hertzbeat_sync_status ENUM('none','creating','synced','remote_missing','sync_failed') NOT NULL DEFAULT 'none' COMMENT 'HertzBeat 同步投影状态（paused 由实时状态读取）',
  ADD COLUMN hertzbeat_owner_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'Slide 创建幂等键；非空表示 managed，已绑定且为空表示 adopted',
  ADD COLUMN hertzbeat_monitor_host VARCHAR(253) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT '可选监控采集主机覆盖（空则使用资源主机）',
  ADD COLUMN hertzbeat_monitor_port SMALLINT UNSIGNED NULL COMMENT '可选监控采集端口覆盖（空则使用资源端口）',
  ADD COLUMN hertzbeat_collection_interval INT UNSIGNED NOT NULL DEFAULT 60 COMMENT '监控采集周期（秒）',
  ADD COLUMN hertzbeat_bound_at_ms BIGINT UNSIGNED NULL COMMENT '绑定与历史锚点时间戳（UTC 毫秒）',
  ADD COLUMN hertzbeat_last_error VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT '最近一次同步脱敏错误码',
  ADD UNIQUE KEY uq_servers_hb_monitor (hertzbeat_monitor_id),
  ADD UNIQUE KEY uq_servers_hb_owner (hertzbeat_owner_key);

ALTER TABLE network_devices
  ADD COLUMN hertzbeat_monitor_id BIGINT UNSIGNED NULL COMMENT 'HertzBeat 监控任务 ID',
  ADD COLUMN hertzbeat_app VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'HertzBeat 模板 app 标识',
  ADD COLUMN hertzbeat_sync_status ENUM('none','creating','synced','remote_missing','sync_failed') NOT NULL DEFAULT 'none' COMMENT 'HertzBeat 同步投影状态（paused 由实时状态读取）',
  ADD COLUMN hertzbeat_owner_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'Slide 创建幂等键；非空表示 managed，已绑定且为空表示 adopted',
  ADD COLUMN hertzbeat_monitor_host VARCHAR(253) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT '可选监控采集主机覆盖（空则使用资源主机）',
  ADD COLUMN hertzbeat_monitor_port SMALLINT UNSIGNED NULL COMMENT '可选监控采集端口覆盖（空则使用资源端口）',
  ADD COLUMN hertzbeat_collection_interval INT UNSIGNED NOT NULL DEFAULT 60 COMMENT '监控采集周期（秒）',
  ADD COLUMN hertzbeat_bound_at_ms BIGINT UNSIGNED NULL COMMENT '绑定与历史锚点时间戳（UTC 毫秒）',
  ADD COLUMN hertzbeat_last_error VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT '最近一次同步脱敏错误码',
  ADD UNIQUE KEY uq_network_devices_hb_monitor (hertzbeat_monitor_id),
  ADD UNIQUE KEY uq_network_devices_hb_owner (hertzbeat_owner_key);

-- Backfill existing managed database rows from 182_hertzbeat_managed_monitors.
-- Deduplicate duplicate monitor_id across source_id (preferring active, then lowest instance_id)
-- so global uq_database_instances_hb_monitor never fails with ER_DUP_ENTRY.
UPDATE database_instances d
JOIN (
  SELECT
    m.instance_id,
    m.monitor_id,
    m.owner_key,
    m.state,
    m.binding,
    m.collection_interval,
    CASE
      WHEN m.monitor_id IS NULL THEN 1
      ELSE ROW_NUMBER() OVER (
        PARTITION BY m.monitor_id
        ORDER BY (m.state = 'active') DESC, m.instance_id ASC
      )
    END AS monitor_rank
  FROM hertzbeat_managed_monitors m
  JOIN database_instances di ON di.id = m.instance_id
  WHERE di.lifecycle_state <> 'deleted'
    AND NOT (m.state = 'retired' AND m.monitor_id IS NULL)
) src ON src.instance_id = d.id AND src.monitor_rank = 1
SET
  d.hertzbeat_monitor_id = src.monitor_id,
  d.hertzbeat_owner_key = src.owner_key,
  d.hertzbeat_collection_interval = src.collection_interval,
  d.hertzbeat_app = COALESCE(
    CASE
      WHEN JSON_TYPE(JSON_EXTRACT(src.binding, '$.app')) = 'STRING'
      THEN NULLIF(JSON_UNQUOTE(JSON_EXTRACT(src.binding, '$.app')), '')
      ELSE NULL
    END,
    IF(d.db_type = 'dameng', 'dm', CONCAT(d.db_type))
  ),
  d.hertzbeat_monitor_host = CASE
    WHEN JSON_TYPE(JSON_EXTRACT(src.binding, '$.monitorHost')) = 'STRING'
     AND NULLIF(JSON_UNQUOTE(JSON_EXTRACT(src.binding, '$.monitorHost')), '') IS NOT NULL
     AND CAST(JSON_UNQUOTE(JSON_EXTRACT(src.binding, '$.monitorHost')) AS CHAR) COLLATE utf8mb4_unicode_ci <> d.host
    THEN LEFT(JSON_UNQUOTE(JSON_EXTRACT(src.binding, '$.monitorHost')), 253)
    ELSE NULL
  END,
  d.hertzbeat_monitor_port = CASE
    WHEN JSON_VALUE(src.binding, '$.monitorPort' RETURNING UNSIGNED NULL ON EMPTY NULL ON ERROR) BETWEEN 1 AND 65535
     AND JSON_VALUE(src.binding, '$.monitorPort' RETURNING UNSIGNED NULL ON EMPTY NULL ON ERROR) <> d.port
    THEN JSON_VALUE(src.binding, '$.monitorPort' RETURNING UNSIGNED NULL ON EMPTY NULL ON ERROR)
    ELSE NULL
  END,
  d.hertzbeat_sync_status = CASE src.state
    WHEN 'active' THEN 'synced'
    WHEN 'retired' THEN 'synced'
    WHEN 'creating' THEN 'creating'
    WHEN 'retiring' THEN 'sync_failed'
  END,
  d.hertzbeat_bound_at_ms = COALESCE(
    NULLIF(JSON_VALUE(src.binding, '$.historyFromMs' RETURNING UNSIGNED NULL ON EMPTY NULL ON ERROR), 0),
    NULLIF(JSON_VALUE(src.binding, '$.verifiedFromMs' RETURNING UNSIGNED NULL ON EMPTY NULL ON ERROR), 0),
    1
  )
WHERE d.hertzbeat_sync_status = 'none'
  AND d.lifecycle_state <> 'deleted';
