-- Align databases that applied the older 128-character generated column.
ALTER TABLE metric_attempts
  MODIFY COLUMN binding_id VARCHAR(256) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin
    GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(payload, '$.binding_id'))) VIRTUAL
    COMMENT 'Derived resource binding key (type:id) for indexed attempt lookups';
