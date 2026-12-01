-- Accelerate per-resource attempt reads used by metric configuration status and metric consumers.
-- Uses a virtual generated column so existing INSERT/UPDATE statements remain unchanged.
ALTER TABLE metric_attempts
  ADD COLUMN binding_id VARCHAR(256) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin
    GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(payload, '$.binding_id'))) VIRTUAL,
  ADD KEY idx_metric_attempts_binding_stored (binding_id, stored_at);
