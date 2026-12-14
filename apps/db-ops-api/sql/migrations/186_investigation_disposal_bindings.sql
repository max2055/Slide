-- Forward migration: atomically enforce that one SQL disposal operation
-- can serve as recovery disposal proof for at most one investigation.
CREATE TABLE IF NOT EXISTS investigation_disposal_bindings (
  operation_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY COMMENT 'Authorized SQL disposal operation uniquely bound to one investigation',
  investigation_id CHAR(36) NOT NULL COMMENT 'Owning investigation id',
  scope_version CHAR(64) NOT NULL COMMENT 'Bound investigation scope version',
  event_id BIGINT UNSIGNED NOT NULL COMMENT 'Bound source event id',
  bound_by INT UNSIGNED NOT NULL COMMENT 'Authenticated human actor who confirmed binding',
  receipt_id CHAR(36) NULL COMMENT 'First recovery retest receipt id',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT 'Binding persistence time',
  KEY idx_disposal_binding_inv (investigation_id),
  CONSTRAINT fk_disposal_binding_inv FOREIGN KEY (investigation_id) REFERENCES investigations(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Atomic exclusive binding between a SQL disposal operation and one investigation';
