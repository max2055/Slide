-- MAX-741: retain the historical hash while binding verified keys to the Token policy.
ALTER TABLE investigation_trigger_keys
  ADD COLUMN token_policy_hash CHAR(64) NULL DEFAULT NULL COMMENT 'Token policy hash verified against the historical policy hash';
