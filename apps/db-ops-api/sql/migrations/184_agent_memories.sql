-- Forward migration: MySQL persistence for structured cross-session agent memory
-- Replaces runtime filesystem persistence (.slide/structured-memory/memory-v1.json and lock files)
-- with transactional platform MySQL tables.

CREATE TABLE IF NOT EXISTS agent_memories (
  id VARCHAR(80) NOT NULL COMMENT 'Memory record identifier (mem_<sha256> or legacy_<sha256>)',
  workspace_id VARCHAR(255) NOT NULL COMMENT 'Configured workspace scope identifier',
  actor_id VARCHAR(64) NOT NULL COMMENT 'Owning authenticated user actor ID',
  session_id VARCHAR(255) NOT NULL COMMENT 'Originating chat session identifier',
  scope_hash CHAR(64) NOT NULL COMMENT 'SHA-256 hash of (workspace_id, actor_id, session_id)',
  subject_key CHAR(64) NOT NULL COMMENT 'SHA-256 hash of (scope_hash, kind, normalized subject)',
  kind VARCHAR(32) NOT NULL COMMENT 'Memory kind: fact, preference, decision, constraint, or task_state',
  subject VARCHAR(255) NOT NULL COMMENT 'Stable topic subject for deduplication and supersession',
  content TEXT NOT NULL COMMENT 'Verbatim user-stated memory content',
  operation VARCHAR(16) NOT NULL COMMENT 'Candidate operation: new, update, conflict, or negate',
  confidence DOUBLE NOT NULL COMMENT 'Extraction confidence score between 0 and 1',
  evidence VARCHAR(32) NOT NULL COMMENT 'Evidence provenance: user_statement or legacy/unknown',
  status VARCHAR(16) NOT NULL COMMENT 'Record status: active, superseded, or uncertain',
  sources_json JSON NOT NULL COMMENT 'JSON array of canonical source references [{id, hash, quote}]',
  job_ids_json JSON NOT NULL COMMENT 'JSON array of extraction job identifiers that produced or confirmed this record',
  supersedes_json JSON NOT NULL COMMENT 'JSON array of superseded memory record IDs',
  shared_with_json JSON NOT NULL COMMENT 'JSON array of actor IDs explicitly granted read visibility',
  invalid_source_ids_json JSON NOT NULL COMMENT 'JSON array of canonical source IDs invalidated during reconciliation',
  created_at VARCHAR(40) NOT NULL COMMENT 'ISO-8601 creation timestamp',
  updated_at VARCHAR(40) NOT NULL COMMENT 'ISO-8601 last update timestamp',
  PRIMARY KEY (workspace_id, id),
  INDEX idx_agent_memories_workspace_actor (workspace_id, actor_id, session_id),
  INDEX idx_agent_memories_scope_subject (scope_hash, subject_key),
  INDEX idx_agent_memories_status_updated (workspace_id, status, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Structured cross-session agent memory records persisted in platform MySQL';

CREATE TABLE IF NOT EXISTS agent_memory_state_meta (
  workspace_id VARCHAR(255) NOT NULL COMMENT 'Configured workspace scope identifier acting as transactional lock row',
  jobs_json LONGTEXT NOT NULL COMMENT 'Serialized JSON array of structured memory extraction jobs',
  tombstones_json LONGTEXT NOT NULL COMMENT 'Serialized JSON array of deleted subject_key tombstones',
  budgets_json LONGTEXT NOT NULL COMMENT 'Serialized JSON map of per-scope extraction attempt and token budgets',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'Last transactional state update timestamp',
  PRIMARY KEY (workspace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Transactional extraction job ledger, deletion tombstones, and budgets for agent_memories';
