-- Forward migration: backfill exclusive SQL disposal bindings from historical
-- recovered retest receipts and quarantine any pre-migration conflicts where
-- multiple investigations already referenced the same SQL operation.

ALTER TABLE investigation_disposal_bindings
  ADD COLUMN status ENUM('bound', 'conflict') NOT NULL DEFAULT 'bound'
  COMMENT 'Binding ownership status: bound to one investigation or historical conflict'
  AFTER receipt_id;

INSERT IGNORE INTO investigation_disposal_bindings (
  operation_id,
  investigation_id,
  scope_version,
  event_id,
  bound_by,
  receipt_id,
  status,
  created_at
)
WITH historical AS (
  SELECT
    CONVERT(
      COALESCE(
        NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.disposalOperationId')), ''), 'null'),
        NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.disposal.operationId')), ''), 'null')
      ) USING ascii
    ) COLLATE ascii_bin AS op_id,
    id AS receipt_id,
    investigation_id,
    actor_id,
    accepted_version,
    created_at,
    COALESCE(NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.scopeVersion')), ''), 'null'), '') AS scope_version,
    CAST(COALESCE(NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.eventId')), ''), 'null'), '0') AS UNSIGNED) AS event_id
  FROM investigation_workflow_receipts
  WHERE kind = 'retest'
    AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.conclusion')) = 'recovered'
    AND (
      JSON_EXTRACT(payload, '$.disposal.kind') IS NULL
      OR JSON_UNQUOTE(JSON_EXTRACT(payload, '$.disposal.kind')) IN ('null', 'sql_operation')
    )
),
filtered AS (
  SELECT * FROM historical WHERE op_id IS NOT NULL AND op_id <> ''
),
op_counts AS (
  SELECT op_id, COUNT(DISTINCT investigation_id) AS inv_count
  FROM filtered
  GROUP BY op_id
),
ranked AS (
  SELECT
    f.*,
    ROW_NUMBER() OVER (PARTITION BY f.op_id ORDER BY f.created_at ASC, f.accepted_version ASC, f.receipt_id ASC) AS rn
  FROM filtered f
)
SELECT
  r.op_id,
  r.investigation_id,
  r.scope_version,
  r.event_id,
  r.actor_id,
  r.receipt_id,
  CASE WHEN c.inv_count > 1 THEN 'conflict' ELSE 'bound' END,
  r.created_at
FROM ranked r
JOIN op_counts c ON c.op_id = r.op_id
WHERE r.rn = 1;

UPDATE investigation_disposal_bindings idb
JOIN (
  SELECT
    CONVERT(
      COALESCE(
        NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.disposalOperationId')), ''), 'null'),
        NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.disposal.operationId')), ''), 'null')
      ) USING ascii
    ) COLLATE ascii_bin AS op_id
  FROM investigation_workflow_receipts
  WHERE kind = 'retest'
    AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.conclusion')) = 'recovered'
    AND (
      JSON_EXTRACT(payload, '$.disposal.kind') IS NULL
      OR JSON_UNQUOTE(JSON_EXTRACT(payload, '$.disposal.kind')) IN ('null', 'sql_operation')
    )
  GROUP BY op_id
  HAVING op_id IS NOT NULL AND op_id <> '' AND COUNT(DISTINCT investigation_id) > 1
) conflicts ON conflicts.op_id = idb.operation_id
SET idb.status = 'conflict';
