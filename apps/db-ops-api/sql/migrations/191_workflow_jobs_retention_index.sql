-- Support bounded, indexed batch deletion of expired terminal workflow_jobs rows
-- (#1192 item 7) without full-table scans or filesorts on idx_workflow_claim.
-- Idempotency is tracked by app_schema_migrations.

ALTER TABLE workflow_jobs
  ADD INDEX idx_workflow_retention (state, updated_at, id),
  ALGORITHM=INPLACE,
  LOCK=NONE;
