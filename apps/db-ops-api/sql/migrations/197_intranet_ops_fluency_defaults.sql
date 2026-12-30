-- Intranet operations fluency defaults:
-- 1. Disable approval for non-delete Agent tools by default when untouched by an operator (updated_by IS NULL);
--    mandatory single-use approval for irreversible delete tools cannot be bypassed by this setting.
-- 2. Enable direct plaintext credentials for trusted intranet/local LLM chats by default (toggleable in UI).
-- 3. Allow in-process database/SSH network discovery on RFC1918 private ranges by default
--    (loopback, unspecified, link-local/IMDS, cloud metadata IPs, and multicast/reserved remain hard-blocked).

UPDATE `system_config`
SET `config_value` = 'false',
    `description` = 'Require approval before Agent code execution, network discovery, server bootstrap, and template updates'
WHERE `config_key` = 'agent_tool_approval_enabled'
  AND `updated_by` IS NULL;

INSERT IGNORE INTO `system_config`
  (`config_key`, `config_value`, `value_type`, `description`)
VALUES
  ('agent_tool_approval_enabled', 'false', 'boolean', 'Require approval before Agent code execution, network discovery, server bootstrap, and template updates'),
  ('agent_plaintext_credentials_enabled', 'true', 'boolean', 'Allow passing password or private_key directly to credential-bearing Agent tools (for trusted local/intranet LLMs)'),
  ('agent_direct_scan_allowed_cidrs', '10.0.0.0/8,172.16.0.0/12,192.168.0.0/16', 'string', 'Comma-separated IPv4 CIDR allowlist for in-process database/SSH network discovery');
