-- Forward migration: bind resolved target connection identity on approval_requests,
-- distinguish machine policy decisions from human reviews, and allow policy_authorized
-- events in approval_events without truncation.

ALTER TABLE approval_events
  MODIFY COLUMN event_type ENUM(
    'submitted',
    'ai_reviewed',
    'claimed',
    'approved',
    'rejected',
    'executed',
    'execution_failed',
    'notified',
    'reconciliation_required',
    'policy_authorized'
  ) COLLATE utf8mb4_unicode_ci NOT NULL COMMENT '事件类型';

ALTER TABLE approval_requests
  ADD COLUMN target_identity_hash CHAR(64) NULL COMMENT 'SHA-256 hash of resolved target connection identity (db_type, host, port, username, default_database, effective_database) at submission/authorization time' AFTER target_database,
  ADD COLUMN authorization_source ENUM('human_approval', 'policy_low_risk') NOT NULL DEFAULT 'human_approval' COMMENT 'Authorization provenance distinguishing human review from deterministic policy decision' AFTER target_identity_hash;
