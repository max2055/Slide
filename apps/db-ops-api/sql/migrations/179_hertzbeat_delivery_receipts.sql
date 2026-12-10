CREATE TABLE IF NOT EXISTS hertzbeat_delivery_receipts (
  source_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempt_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  channel VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  observed_ms BIGINT UNSIGNED NOT NULL,
  outcome ENUM('accepted', 'failed', 'unknown') NOT NULL,
  http_status SMALLINT UNSIGNED NULL,
  payload_hash BINARY(32) NOT NULL,
  PRIMARY KEY (source_id, attempt_id),
  KEY hb_receipt_observed (source_id, observed_ms, attempt_id)
) ENGINE=InnoDB COMMENT='Outcomes observed at a monitoring notification channel';

CREATE TABLE IF NOT EXISTS hertzbeat_delivery_receipt_members (
  source_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempt_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  upstream_id BIGINT UNSIGNED NOT NULL,
  started_ms BIGINT UNSIGNED NOT NULL,
  fingerprint_hash BINARY(32) NOT NULL,
  PRIMARY KEY (source_id, attempt_id, upstream_id, started_ms),
  KEY hb_receipt_occurrence (source_id, upstream_id, started_ms, fingerprint_hash),
  CONSTRAINT fk_hb_receipt_attempt FOREIGN KEY (source_id, attempt_id)
    REFERENCES hertzbeat_delivery_receipts (source_id, attempt_id) ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='Exact alert occurrences carried by each notification';
