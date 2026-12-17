-- Drop legacy PR 182 managed-monitors ledger table.
-- Migration 188 backfilled binding metadata directly onto database_instances, servers,
-- and network_devices, and PR 4 removed all remaining runtime reads/writes of this table.

DROP TABLE IF EXISTS hertzbeat_managed_monitors;
