CREATE TABLE IF NOT EXISTS hertzbeat_alert_sync (
  source_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Configured HertzBeat installation identifier',
  lane ENUM('alert', 'group') NOT NULL COMMENT 'Independent single-alert or group scan',
  generation BIGINT UNSIGNED NOT NULL DEFAULT 1 COMMENT 'Identifier of the active reconciliation sweep',
  next_page INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Next zero-based native page index after durable writes',
  last_success_ms BIGINT UNSIGNED NULL COMMENT 'Last persisted successful read in UTC epoch milliseconds',
  last_complete_ms BIGINT UNSIGNED NULL COMMENT 'Last completed reconciliation sweep in UTC epoch milliseconds',
  last_failure_ms BIGINT UNSIGNED NULL COMMENT 'Most recent read failure in UTC epoch milliseconds',
  PRIMARY KEY (source_id, lane)
) ENGINE=InnoDB COMMENT='Durable HertzBeat alert and group scan checkpoints';

CREATE TABLE IF NOT EXISTS hertzbeat_alert_occurrences (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Stable Slide reference identifier',
  source_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Configured HertzBeat installation identifier',
  upstream_id BIGINT UNSIGNED NOT NULL COMMENT 'Native HertzBeat row identifier',
  started_ms BIGINT UNSIGNED NOT NULL COMMENT 'Start of this occurrence in UTC epoch milliseconds',
  fingerprint_hash BINARY(32) NOT NULL COMMENT 'SHA256 of the source fingerprint for exact matching',
  active_ms BIGINT UNSIGNED NULL COMMENT 'Source activation time in UTC epoch milliseconds',
  ended_ms BIGINT UNSIGNED NULL COMMENT 'Explicit source recovery time in UTC epoch milliseconds',
  source_status ENUM('firing', 'resolved', 'unknown') NOT NULL COMMENT 'Last retained source lifecycle state',
  severity ENUM('emergency', 'critical', 'warning', 'info') NULL COMMENT 'Allowlisted source severity',
  rule_id BIGINT UNSIGNED NULL COMMENT 'Native rule identifier presented by the source',
  binding_key BINARY(32) NULL COMMENT 'Digest of the confirmed rule and target binding',
  dimension_key BINARY(32) NULL COMMENT 'Digest of the native metric dimension when verified',
  checked_ms BIGINT UNSIGNED NOT NULL COMMENT 'Last observation in UTC epoch milliseconds',
  seen_generation BIGINT UNSIGNED NOT NULL COMMENT 'Last reconciliation sweep to observe this record',
  verification_pending BOOLEAN NOT NULL DEFAULT FALSE COMMENT 'Record requires source verification',
  PRIMARY KEY (id),
  UNIQUE KEY hertzbeat_alert_occurrence (source_id, upstream_id, started_ms),
  KEY hertzbeat_alert_visible (source_id, binding_key, started_ms),
  KEY hertzbeat_alert_scan (source_id, seen_generation, source_status)
) ENGINE=InnoDB COMMENT='HertzBeat single alert occurrences and verified resource associations';

CREATE TABLE IF NOT EXISTS hertzbeat_alert_groups (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'Stable Slide reference identifier',
  source_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Configured HertzBeat installation identifier',
  upstream_id BIGINT UNSIGNED NOT NULL COMMENT 'Native HertzBeat row identifier',
  checked_ms BIGINT UNSIGNED NOT NULL COMMENT 'Last observation in UTC epoch milliseconds',
  seen_generation BIGINT UNSIGNED NOT NULL COMMENT 'Last reconciliation sweep to observe this record',
  verification_pending BOOLEAN NOT NULL DEFAULT FALSE COMMENT 'Record requires source verification',
  PRIMARY KEY (id),
  UNIQUE KEY hertzbeat_group_record (source_id, upstream_id),
  KEY hertzbeat_group_scan (source_id, seen_generation)
) ENGINE=InnoDB COMMENT='HertzBeat native group record projections';

CREATE TABLE IF NOT EXISTS hertzbeat_alert_group_members (
  group_id BIGINT UNSIGNED NOT NULL COMMENT 'Slide parent group reference',
  upstream_id BIGINT UNSIGNED NOT NULL COMMENT 'Native HertzBeat row identifier',
  started_ms BIGINT UNSIGNED NOT NULL COMMENT 'Start of this occurrence in UTC epoch milliseconds',
  fingerprint_hash BINARY(32) NOT NULL COMMENT 'SHA256 of the source fingerprint for exact matching',
  PRIMARY KEY (group_id, upstream_id, started_ms),
  CONSTRAINT fk_hertzbeat_alert_group FOREIGN KEY (group_id) REFERENCES hertzbeat_alert_groups (id) ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='Current exact occurrence references of each HertzBeat group';

CREATE TABLE IF NOT EXISTS hertzbeat_alert_investigations (
  source_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Configured HertzBeat installation identifier',
  kind ENUM('alert', 'group') NOT NULL COMMENT 'Source record used to start the investigation',
  event_id BIGINT UNSIGNED NOT NULL COMMENT 'Stable Slide alert or group reference',
  member_snapshot_hash BINARY(32) NOT NULL COMMENT 'Digest of the exact authorized member occurrence identifiers',
  owner_id INT UNSIGNED NOT NULL COMMENT 'Slide user who requested the investigation',
  investigation_id CHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL COMMENT 'Existing Investigation workflow identifier',
  request_id CHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL COMMENT 'Original Investigation admission identifier',
  snapshot JSON NULL COMMENT 'Immutable source occurrence references and captured historical evidence',
  PRIMARY KEY (source_id, kind, event_id, member_snapshot_hash, owner_id),
  UNIQUE KEY hertzbeat_alert_investigation (investigation_id)
) ENGINE=InnoDB COMMENT='Authorized HertzBeat investigation links and source snapshots';

ALTER TABLE investigations
  ADD COLUMN external_source ENUM('hertzbeat') NULL DEFAULT NULL COMMENT 'External event authority required for this investigation';
