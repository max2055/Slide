-- Add required column comment to the generated binding_id column on metric_attempts.
ALTER TABLE metric_attempts
  MODIFY COLUMN binding_id VARCHAR(256) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin
    GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(payload, '$.binding_id'))) VIRTUAL
    COMMENT 'Derived resource binding key (type:id) for indexed attempt lookups';
