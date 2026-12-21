ALTER TABLE hertzbeat_alert_occurrences
  ADD COLUMN monitor_id BIGINT UNSIGNED NULL COMMENT 'Source __monitor_id__ label when valid' AFTER rule_id,
  ADD COLUMN app VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'Sanitized lowercase __app__ label' AFTER monitor_id,
  ADD COLUMN alert_name VARCHAR(128) NULL COMMENT 'Sanitized alertname for Tier 2 display' AFTER app,
  ADD KEY hertzbeat_alert_tier2 (source_id, binding_key, app, started_ms);
