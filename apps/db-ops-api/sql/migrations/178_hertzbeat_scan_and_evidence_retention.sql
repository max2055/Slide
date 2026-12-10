ALTER TABLE hertzbeat_alert_sync
  ADD COLUMN head_hash BINARY(32) NULL COMMENT 'Ordered native identifiers on page zero of the current sweep',
  ADD COLUMN prior_page_hash BINARY(32) NULL COMMENT 'Ordered native identifiers on the last committed sweep page',
  ADD COLUMN source_total BIGINT UNSIGNED NULL COMMENT 'Native row count anchoring the current sweep';

CREATE TABLE IF NOT EXISTS hertzbeat_investigation_samples (
  investigation_id CHAR(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL COMMENT 'Protected Investigation link owning the samples',
  expires_ms BIGINT UNSIGNED NOT NULL COMMENT 'Sample expiry in UTC epoch milliseconds',
  series_by_event JSON NOT NULL COMMENT 'Bounded temporary series grouped by frozen occurrence ID',
  PRIMARY KEY (investigation_id),
  KEY hertzbeat_investigation_samples_expiry (expires_ms, investigation_id),
  CONSTRAINT fk_hertzbeat_investigation_samples FOREIGN KEY (investigation_id)
    REFERENCES hertzbeat_alert_investigations (investigation_id) ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='Expiring HertzBeat source metric samples';

-- Move samples written by the first HertzBeat release into bounded retention.
INSERT INTO hertzbeat_investigation_samples (investigation_id, expires_ms, series_by_event)
SELECT i.investigation_id,
  CAST(JSON_UNQUOTE(JSON_EXTRACT(i.snapshot, '$.capturedAt')) AS UNSIGNED) + 604800000 AS expiry,
  JSON_OBJECTAGG(CAST(member.event_id AS CHAR), member.samples)
FROM hertzbeat_alert_investigations i
JOIN JSON_TABLE(i.snapshot, '$.members[*]' COLUMNS (
  event_id BIGINT UNSIGNED PATH '$.eventId',
  samples JSON PATH '$.historical.series' NULL ON EMPTY
)) AS member
WHERE i.investigation_id IS NOT NULL AND JSON_LENGTH(member.samples) > 0
  AND CAST(JSON_UNQUOTE(JSON_EXTRACT(i.snapshot, '$.capturedAt')) AS UNSIGNED) + 604800000 > UNIX_TIMESTAMP(NOW(3)) * 1000
GROUP BY i.investigation_id, expiry;

UPDATE hertzbeat_alert_investigations
SET snapshot = JSON_REMOVE(
  JSON_SET(snapshot, '$.samplesExpireAt',
    CAST(JSON_UNQUOTE(JSON_EXTRACT(snapshot, '$.capturedAt')) AS UNSIGNED) + 604800000,
    '$.members[0].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[0].historical.series')) > 0, TRUE, FALSE),
    '$.members[1].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[1].historical.series')) > 0, TRUE, FALSE),
    '$.members[2].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[2].historical.series')) > 0, TRUE, FALSE),
    '$.members[3].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[3].historical.series')) > 0, TRUE, FALSE),
    '$.members[4].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[4].historical.series')) > 0, TRUE, FALSE),
    '$.members[5].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[5].historical.series')) > 0, TRUE, FALSE),
    '$.members[6].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[6].historical.series')) > 0, TRUE, FALSE),
    '$.members[7].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[7].historical.series')) > 0, TRUE, FALSE),
    '$.members[8].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[8].historical.series')) > 0, TRUE, FALSE),
    '$.members[9].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[9].historical.series')) > 0, TRUE, FALSE),
    '$.members[10].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[10].historical.series')) > 0, TRUE, FALSE),
    '$.members[11].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[11].historical.series')) > 0, TRUE, FALSE),
    '$.members[12].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[12].historical.series')) > 0, TRUE, FALSE),
    '$.members[13].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[13].historical.series')) > 0, TRUE, FALSE),
    '$.members[14].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[14].historical.series')) > 0, TRUE, FALSE),
    '$.members[15].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[15].historical.series')) > 0, TRUE, FALSE),
    '$.members[16].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[16].historical.series')) > 0, TRUE, FALSE),
    '$.members[17].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[17].historical.series')) > 0, TRUE, FALSE),
    '$.members[18].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[18].historical.series')) > 0, TRUE, FALSE),
    '$.members[19].historical.samplesRetained', IF(JSON_LENGTH(JSON_EXTRACT(snapshot, '$.members[19].historical.series')) > 0, TRUE, FALSE)),
  '$.members[0].historical.series',
  '$.members[1].historical.series',
  '$.members[2].historical.series',
  '$.members[3].historical.series',
  '$.members[4].historical.series',
  '$.members[5].historical.series',
  '$.members[6].historical.series',
  '$.members[7].historical.series',
  '$.members[8].historical.series',
  '$.members[9].historical.series',
  '$.members[10].historical.series',
  '$.members[11].historical.series',
  '$.members[12].historical.series',
  '$.members[13].historical.series',
  '$.members[14].historical.series',
  '$.members[15].historical.series',
  '$.members[16].historical.series',
  '$.members[17].historical.series',
  '$.members[18].historical.series',
  '$.members[19].historical.series')
WHERE snapshot IS NOT NULL;
