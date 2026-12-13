-- 2026-12-13: Forward extension for SQL Workbench policy-authorized low-risk writes.
-- Preserves applied migrations 091 and 154 verbatim and keeps human_approval as the default.
ALTER TABLE sql_execution_intents
  ADD COLUMN authorization_source ENUM('human_approval', 'policy_low_risk') NOT NULL DEFAULT 'human_approval'
    COMMENT 'Distinguishes human approval from deterministic low-risk policy authorization'
    AFTER actor_id,
  ADD COLUMN policy_version VARCHAR(64) NULL DEFAULT NULL
    COMMENT 'Server-owned SQL write policy version when authorized by deterministic policy'
    AFTER authorization_source;
