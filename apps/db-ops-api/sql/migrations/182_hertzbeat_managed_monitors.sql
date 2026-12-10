CREATE TABLE hertzbeat_managed_monitors (
  instance_id INT UNSIGNED NOT NULL COMMENT 'Slide inventory resource',
  source_id VARCHAR(64) NOT NULL COMMENT 'HertzBeat installation identity',
  monitor_endpoint VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Reserved PostgreSQL history identity',
  owner_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Stable remote creation identity',
  state ENUM('creating', 'active', 'retiring', 'retired') NOT NULL COMMENT 'Monitoring lifecycle',
  monitor_id BIGINT UNSIGNED DEFAULT NULL COMMENT 'Verified HertzBeat task ID',
  binding JSON DEFAULT NULL COMMENT 'Verified endpoint, task identity and observation window',
  collection_interval INT UNSIGNED NOT NULL COMMENT 'Last requested interval in seconds',
  PRIMARY KEY (instance_id),
  UNIQUE KEY hertzbeat_managed_endpoint (source_id, monitor_endpoint),
  UNIQUE KEY hertzbeat_managed_owner (owner_key),
  UNIQUE KEY hertzbeat_managed_task (source_id, monitor_id),
  CONSTRAINT hertzbeat_managed_resource FOREIGN KEY (instance_id) REFERENCES database_instances (id)
) COMMENT='Slide-managed HertzBeat PostgreSQL monitors';
