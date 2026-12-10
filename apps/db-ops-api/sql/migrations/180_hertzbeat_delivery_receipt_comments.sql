ALTER TABLE hertzbeat_delivery_receipts
  MODIFY COLUMN source_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Configured monitoring source',
  MODIFY COLUMN attempt_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Opaque identifier of the observed attempt',
  MODIFY COLUMN channel VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Configured channel alias',
  MODIFY COLUMN observed_ms BIGINT UNSIGNED NOT NULL COMMENT 'Receiver observation time in UTC epoch milliseconds',
  MODIFY COLUMN outcome ENUM('accepted', 'failed', 'unknown') NOT NULL COMMENT 'Transport result observed at the receiver',
  MODIFY COLUMN http_status SMALLINT UNSIGNED NULL COMMENT 'HTTP status emitted by the receiver',
  MODIFY COLUMN payload_hash BINARY(32) NOT NULL COMMENT 'Digest of the normalized receipt for idempotency';

ALTER TABLE hertzbeat_delivery_receipt_members
  MODIFY COLUMN source_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Configured monitoring source',
  MODIFY COLUMN attempt_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Opaque identifier of the observed attempt',
  MODIFY COLUMN upstream_id BIGINT UNSIGNED NOT NULL COMMENT 'Native alert identifier at the source',
  MODIFY COLUMN started_ms BIGINT UNSIGNED NOT NULL COMMENT 'Occurrence start in UTC epoch milliseconds',
  MODIFY COLUMN fingerprint_hash BINARY(32) NOT NULL COMMENT 'Digest of the exact native fingerprint';
