-- Forward migration: strip retired currency/cost fields from pre-existing
-- investigation_budget_domains snapshots whose stored policy_hash verifies
-- against the legacy 8-key payload, and remove retired maxCostMicrosPerDay
-- from persisted investigation.effective_budget.v1 settings.
-- Tampered rows (whose policy_hash does not match the authentic legacy hash)
-- are left untouched so runtime verification continues to fail closed.

UPDATE investigation_budget_domains
SET
  policy_hash = CAST(
    SHA2(
      CONCAT(
        '{"maxConcurrent":', CAST(JSON_EXTRACT(policy_snapshot, '$.maxConcurrent') AS UNSIGNED),
        ',"manualReserved":', CAST(JSON_EXTRACT(policy_snapshot, '$.manualReserved') AS UNSIGNED),
        ',"maxPerResourceConcurrent":', CAST(JSON_EXTRACT(policy_snapshot, '$.maxPerResourceConcurrent') AS UNSIGNED),
        ',"maxAutomaticRequestsPerHour":', CAST(JSON_EXTRACT(policy_snapshot, '$.maxAutomaticRequestsPerHour') AS UNSIGNED),
        ',"maxAutomaticTokensPerDay":', CAST(JSON_EXTRACT(policy_snapshot, '$.maxAutomaticTokensPerDay') AS UNSIGNED),
        ',"maxTotalTokensPerDay":', CAST(JSON_EXTRACT(policy_snapshot, '$.maxTotalTokensPerDay') AS UNSIGNED),
        '}'
      ),
      256
    ) AS CHAR CHARACTER SET utf8mb4
  ) COLLATE utf8mb4_unicode_ci,
  policy_snapshot = JSON_REMOVE(policy_snapshot, '$.currency', '$.maxCostMicrosPerDay')
WHERE JSON_TYPE(policy_snapshot) = 'OBJECT'
  AND JSON_LENGTH(policy_snapshot) = 8
  AND JSON_CONTAINS_PATH(
    policy_snapshot,
    'all',
    '$.currency',
    '$.maxConcurrent',
    '$.manualReserved',
    '$.maxPerResourceConcurrent',
    '$.maxAutomaticRequestsPerHour',
    '$.maxAutomaticTokensPerDay',
    '$.maxTotalTokensPerDay',
    '$.maxCostMicrosPerDay'
  ) = 1
  AND JSON_TYPE(JSON_EXTRACT(policy_snapshot, '$.currency')) = 'STRING'
  AND REGEXP_LIKE(JSON_UNQUOTE(JSON_EXTRACT(policy_snapshot, '$.currency')), '^[A-Z]{3}$', 'c')
  AND JSON_TYPE(JSON_EXTRACT(policy_snapshot, '$.maxConcurrent')) IN ('INTEGER', 'UNSIGNED INTEGER')
  AND JSON_TYPE(JSON_EXTRACT(policy_snapshot, '$.manualReserved')) IN ('INTEGER', 'UNSIGNED INTEGER')
  AND JSON_TYPE(JSON_EXTRACT(policy_snapshot, '$.maxPerResourceConcurrent')) IN ('INTEGER', 'UNSIGNED INTEGER')
  AND JSON_TYPE(JSON_EXTRACT(policy_snapshot, '$.maxAutomaticRequestsPerHour')) IN ('INTEGER', 'UNSIGNED INTEGER')
  AND JSON_TYPE(JSON_EXTRACT(policy_snapshot, '$.maxAutomaticTokensPerDay')) IN ('INTEGER', 'UNSIGNED INTEGER')
  AND JSON_TYPE(JSON_EXTRACT(policy_snapshot, '$.maxTotalTokensPerDay')) IN ('INTEGER', 'UNSIGNED INTEGER')
  AND JSON_TYPE(JSON_EXTRACT(policy_snapshot, '$.maxCostMicrosPerDay')) IN ('INTEGER', 'UNSIGNED INTEGER')
  AND CAST(JSON_EXTRACT(policy_snapshot, '$.maxConcurrent') AS SIGNED) >= 1
  AND CAST(JSON_EXTRACT(policy_snapshot, '$.manualReserved') AS SIGNED) >= 0
  AND CAST(JSON_EXTRACT(policy_snapshot, '$.manualReserved') AS SIGNED) <= CAST(JSON_EXTRACT(policy_snapshot, '$.maxConcurrent') AS SIGNED)
  AND CAST(JSON_EXTRACT(policy_snapshot, '$.maxPerResourceConcurrent') AS SIGNED) >= 1
  AND CAST(JSON_EXTRACT(policy_snapshot, '$.maxAutomaticRequestsPerHour') AS SIGNED) >= 1
  AND CAST(JSON_EXTRACT(policy_snapshot, '$.maxAutomaticTokensPerDay') AS SIGNED) >= 1
  AND CAST(JSON_EXTRACT(policy_snapshot, '$.maxTotalTokensPerDay') AS SIGNED) >= CAST(JSON_EXTRACT(policy_snapshot, '$.maxAutomaticTokensPerDay') AS SIGNED)
  AND CAST(JSON_EXTRACT(policy_snapshot, '$.maxCostMicrosPerDay') AS SIGNED) >= 1
  AND policy_hash COLLATE utf8mb4_bin = CAST(
    SHA2(
      CONCAT(
        '{"currency":"', JSON_UNQUOTE(JSON_EXTRACT(policy_snapshot, '$.currency')),
        '","maxConcurrent":', CAST(JSON_EXTRACT(policy_snapshot, '$.maxConcurrent') AS UNSIGNED),
        ',"manualReserved":', CAST(JSON_EXTRACT(policy_snapshot, '$.manualReserved') AS UNSIGNED),
        ',"maxPerResourceConcurrent":', CAST(JSON_EXTRACT(policy_snapshot, '$.maxPerResourceConcurrent') AS UNSIGNED),
        ',"maxAutomaticRequestsPerHour":', CAST(JSON_EXTRACT(policy_snapshot, '$.maxAutomaticRequestsPerHour') AS UNSIGNED),
        ',"maxAutomaticTokensPerDay":', CAST(JSON_EXTRACT(policy_snapshot, '$.maxAutomaticTokensPerDay') AS UNSIGNED),
        ',"maxTotalTokensPerDay":', CAST(JSON_EXTRACT(policy_snapshot, '$.maxTotalTokensPerDay') AS UNSIGNED),
        ',"maxCostMicrosPerDay":', CAST(JSON_EXTRACT(policy_snapshot, '$.maxCostMicrosPerDay') AS UNSIGNED),
        '}'
      ),
      256
    ) AS CHAR CHARACTER SET utf8mb4
  ) COLLATE utf8mb4_bin;

UPDATE system_config
SET config_value = CAST(
  JSON_REMOVE(CAST(config_value AS JSON), '$.admission.policy.maxCostMicrosPerDay')
  AS CHAR CHARACTER SET utf8mb4
)
WHERE config_key = 'investigation.effective_budget.v1'
  AND JSON_VALID(config_value) = 1
  AND JSON_CONTAINS_PATH(CAST(config_value AS JSON), 'one', '$.admission.policy.maxCostMicrosPerDay') = 1;
