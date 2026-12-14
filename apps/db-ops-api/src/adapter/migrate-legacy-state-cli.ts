#!/usr/bin/env node
/**
 * Formal maintenance-window CLI for migrating pre-upgrade `.slide/structured-memory/memory-v1.json`
 * and `.slide/sessions/*.jsonl` files into MySQL (`agent_memories`, `agent_memory_state_meta`,
 * `chat_sessions`, `chat_messages`, `agent_canonical_facts`).
 *
 * Strictly maintenance-only: never restores runtime disk JSONL writes and fails closed on
 * corrupt files, missing owners, conflicting records, or unsettled pending tool checkpoints.
 */

import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { dbConnection } from '../db-connection.js';
import { runLegacyStateMaintenanceMigration } from './legacy-state-migration-runner.js';

export interface ParsedCliArgs {
  workspace: string;
  workspaceId?: string;
  sessionKeys: string[];
  createMissingSessions: boolean;
  ownerUserId?: number;
  allowPendingToolMigration: boolean;
  markMigrated: boolean;
  skipMemory: boolean;
  skipSessions: boolean;
  help: boolean;
}

export function parseLegacyMigrationCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ParsedCliArgs {
  let workspace = env.AGENT_WORKSPACE || '';
  let workspaceId: string | undefined;
  const sessionKeys: string[] = [];
  let createMissingSessions = false;
  let ownerUserId: number | undefined;
  let allowPendingToolMigration = false;
  let markMigrated = false;
  let skipMemory = false;
  let skipSessions = false;
  let help = false;

  const requireValue = (flag: string, idx: number): string => {
    const val = argv[idx + 1];
    if (!val || val.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    switch (arg) {
      case '--help':
      case '-h':
        help = true;
        break;
      case '--workspace':
        workspace = requireValue(arg, i);
        i += 1;
        break;
      case '--workspace-id':
        workspaceId = requireValue(arg, i);
        i += 1;
        break;
      case '--session-key':
        sessionKeys.push(requireValue(arg, i));
        i += 1;
        break;
      case '--owner-user-id': {
        const raw = requireValue(arg, i);
        const parsed = Number(raw);
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          throw new Error(`Invalid --owner-user-id: ${raw}`);
        }
        ownerUserId = parsed;
        i += 1;
        break;
      }
      case '--create-missing-sessions':
        createMissingSessions = true;
        break;
      case '--allow-pending-tool-migration':
        allowPendingToolMigration = true;
        break;
      case '--mark-migrated':
        markMigrated = true;
        break;
      case '--skip-memory':
        skipMemory = true;
        break;
      case '--skip-sessions':
        skipSessions = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!help && !workspace.trim()) {
    throw new Error('Missing required --workspace <dir> (or AGENT_WORKSPACE)');
  }
  if (createMissingSessions && ownerUserId === undefined) {
    throw new Error('--create-missing-sessions requires --owner-user-id <id>');
  }

  return {
    workspace,
    workspaceId,
    sessionKeys,
    createMissingSessions,
    ownerUserId,
    allowPendingToolMigration,
    markMigrated,
    skipMemory,
    skipSessions,
    help,
  };
}

function usage(): string {
  return [
    'Usage: pnpm --filter slide-api migrate:legacy-state -- --workspace <dir> [options]',
    '',
    'Options:',
    '  --workspace <dir>                Legacy workspace containing .slide/ directory (or AGENT_WORKSPACE)',
    '  --workspace-id <id>              Target MySQL memory workspace_id (defaults to resolved workspace path)',
    '  --session-key <key>              Migrate specific session key (repeatable; defaults to auto-discovering all .jsonl files)',
    '  --create-missing-sessions        Create missing chat_sessions rows for verified --owner-user-id',
    '  --owner-user-id <id>             Verified users.id owning newly created chat_sessions rows',
    '  --allow-pending-tool-migration   Explicitly migrate reconciled pending tool checkpoints into MySQL',
    '  --mark-migrated                  Write verified hash-bound .migrated.json markers after read-back proof',
    '  --skip-memory                    Skip structured memory migration',
    '  --skip-sessions                  Skip legacy JSONL session migration',
    '  -h, --help                       Show this help message',
  ].join('\n');
}

async function main(): Promise<void> {
  const args = parseLegacyMigrationCliArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  // Keep stdout strictly reserved for the machine-readable JSON migration report;
  // route auxiliary database connection logs to stderr.
  const origConsoleLog = console.log;
  console.log = (...msg: unknown[]) => console.error(...msg);
  let connected: boolean;
  try {
    connected = await dbConnection.initialize();
  } finally {
    console.log = origConsoleLog;
  }
  if (!connected) {
    throw new Error('LEGACY_MIGRATION_DB_UNAVAILABLE');
  }
  const pool = dbConnection.getPool();
  if (!pool) {
    throw new Error('LEGACY_MIGRATION_DB_UNAVAILABLE');
  }

  try {
    const report = await runLegacyStateMaintenanceMigration({
      workspace: args.workspace,
      workspaceId: args.workspaceId,
      pool,
      sessionKeys: args.sessionKeys,
      discoverSessions: args.sessionKeys.length === 0,
      createMissingSessions: args.createMissingSessions,
      ownerUserId: args.ownerUserId,
      allowPendingToolMigration: args.allowPendingToolMigration,
      markMigrated: args.markMigrated,
      skipMemory: args.skipMemory,
      skipSessions: args.skipSessions,
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.verified) {
      process.exitCode = 1;
    }
  } finally {
    await dbConnection.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    process.exitCode = 1;
  });
}
