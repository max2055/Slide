ALTER TABLE hertzbeat_delivery_receipts
  ADD COLUMN provider_code INT UNSIGNED NULL COMMENT 'Numeric status reported by the notification provider';
