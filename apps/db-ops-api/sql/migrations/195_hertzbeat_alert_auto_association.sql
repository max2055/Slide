-- Add inferred Slide catalog metric ID to HertzBeat alert occurrences for
-- zero-config resource auto-association and retire legacy manual alert rule bindings config.
ALTER TABLE hertzbeat_alert_occurrences
  ADD COLUMN metric_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'Inferred Slide catalog metric ID for investigation evidence' AFTER alert_name;

DELETE FROM system_config WHERE config_key = 'hertzbeat.alert_rule_bindings';
