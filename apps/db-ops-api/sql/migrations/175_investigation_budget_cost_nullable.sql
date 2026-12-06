-- MAX-741: retire monetary cost accounting while preserving historical ledger rows and column comments.
ALTER TABLE investigation_budget_ledger
  MODIFY COLUMN reserved_cost_micros BIGINT UNSIGNED NULL DEFAULT NULL COMMENT 'Legacy monetary allowance before dispatch; NULL when monetary accounting is disabled',
  MODIFY COLUMN charged_cost_micros BIGINT UNSIGNED NULL DEFAULT NULL COMMENT 'Legacy measured or outstanding monetary cost; NULL when monetary accounting is disabled',
  MODIFY COLUMN cost_status ENUM('reserved','known','unknown','not_applicable') NOT NULL DEFAULT 'not_applicable' COMMENT 'Legacy cost measurement availability; not_applicable when monetary accounting is disabled';
