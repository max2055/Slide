-- Forward migration: backfill contentHash and strip retired MessageParts.legacy
-- on authentic pre-#1312 chat_messages and agent_canonical_facts rows, and remove
-- retired pre-#1311 legacy MEMORY.md rows from agent_memories.
-- Uses NO PAD binary collation (utf8mb4_0900_bin) so trailing-space tampering
-- cannot match; tampered rows are left untouched so runtime continues to fail closed.

UPDATE chat_messages
SET metadata = JSON_REMOVE(
  JSON_SET(
    metadata,
    '$.messageParts.contentHash',
    SHA2(JSON_QUOTE(content), 256)
  ),
  '$.messageParts.legacy'
)
WHERE metadata IS NOT NULL
  AND JSON_TYPE(JSON_EXTRACT(metadata, '$.messageParts')) = 'OBJECT'
  AND JSON_EXTRACT(metadata, '$.messageParts.contentHash') IS NULL
  AND JSON_TYPE(JSON_EXTRACT(metadata, '$.messageParts.legacy')) = 'OBJECT'
  AND JSON_TYPE(JSON_EXTRACT(metadata, '$.messageParts.id')) = 'STRING'
  AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.messageParts.id')) COLLATE utf8mb4_0900_bin = message_id COLLATE utf8mb4_0900_bin
  AND JSON_TYPE(JSON_EXTRACT(metadata, '$.messageParts.role')) = 'STRING'
  AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.messageParts.role')) COLLATE utf8mb4_0900_bin = CAST(role AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_0900_bin
  AND JSON_TYPE(JSON_EXTRACT(metadata, '$.messageParts.legacy.content')) = 'STRING'
  AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.messageParts.legacy.content')) COLLATE utf8mb4_0900_bin = content COLLATE utf8mb4_0900_bin;

UPDATE agent_canonical_facts
SET entry_json = JSON_REMOVE(
  JSON_SET(
    entry_json,
    '$.messageParts.contentHash',
    CASE
      WHEN JSON_TYPE(JSON_EXTRACT(entry_json, '$.content')) = 'STRING'
        THEN SHA2(JSON_QUOTE(JSON_UNQUOTE(JSON_EXTRACT(entry_json, '$.content'))), 256)
      ELSE SHA2('null', 256)
    END
  ),
  '$.messageParts.legacy'
)
WHERE JSON_TYPE(JSON_EXTRACT(entry_json, '$.messageParts')) = 'OBJECT'
  AND JSON_EXTRACT(entry_json, '$.messageParts.contentHash') IS NULL
  AND JSON_TYPE(JSON_EXTRACT(entry_json, '$.messageParts.legacy')) = 'OBJECT'
  AND JSON_TYPE(JSON_EXTRACT(entry_json, '$.id')) = 'STRING'
  AND JSON_UNQUOTE(JSON_EXTRACT(entry_json, '$.id')) COLLATE utf8mb4_0900_bin = message_id COLLATE utf8mb4_0900_bin
  AND JSON_TYPE(JSON_EXTRACT(entry_json, '$.messageParts.id')) = 'STRING'
  AND JSON_UNQUOTE(JSON_EXTRACT(entry_json, '$.messageParts.id')) COLLATE utf8mb4_0900_bin = message_id COLLATE utf8mb4_0900_bin
  AND JSON_TYPE(JSON_EXTRACT(entry_json, '$.role')) = 'STRING'
  AND JSON_TYPE(JSON_EXTRACT(entry_json, '$.messageParts.role')) = 'STRING'
  AND JSON_UNQUOTE(JSON_EXTRACT(entry_json, '$.messageParts.role')) COLLATE utf8mb4_0900_bin
    = JSON_UNQUOTE(JSON_EXTRACT(entry_json, '$.role')) COLLATE utf8mb4_0900_bin
  AND (
    (
      JSON_TYPE(JSON_EXTRACT(entry_json, '$.content')) = 'STRING'
      AND JSON_TYPE(JSON_EXTRACT(entry_json, '$.messageParts.legacy.content')) = 'STRING'
      AND JSON_UNQUOTE(JSON_EXTRACT(entry_json, '$.messageParts.legacy.content')) COLLATE utf8mb4_0900_bin
        = JSON_UNQUOTE(JSON_EXTRACT(entry_json, '$.content')) COLLATE utf8mb4_0900_bin
    )
    OR (
      (JSON_EXTRACT(entry_json, '$.content') IS NULL OR JSON_TYPE(JSON_EXTRACT(entry_json, '$.content')) = 'NULL')
      AND (JSON_EXTRACT(entry_json, '$.messageParts.legacy.content') IS NULL OR JSON_TYPE(JSON_EXTRACT(entry_json, '$.messageParts.legacy.content')) = 'NULL')
    )
  );

DELETE FROM agent_memories
WHERE LEFT(id, 7) COLLATE utf8mb4_0900_bin = 'legacy_'
   OR evidence = 'legacy/unknown';
