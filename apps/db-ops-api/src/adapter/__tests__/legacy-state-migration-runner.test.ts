import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { legacySessionJsonlPath, parseLegacySessionKey } from '../legacy-state-migration.js';
import {
  discoverLegacySessionKeys,
  isCompatibleActorCacheToolFact,
  parseLegacyMessageTimestamp,
} from '../legacy-state-migration-runner.js';
import { parseLegacyMigrationCliArgs } from '../migrate-legacy-state-cli.js';

describe('legacy state maintenance migration CLI & discovery (#1149)', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeWorkspace(): Promise<string> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'slide-legacy-cli-'));
    dirs.push(dir);
    return dir;
  }

  it('parses valid CLI arguments and rejects unsafe or incomplete flags', () => {
    const parsed = parseLegacyMigrationCliArgs([
      '--',
      '--workspace', '/tmp/ws',
      '--workspace-id', 'ws-prod',
      '--session-key', 'sess-a',
      '--session-key', 'sess-b',
      '--create-missing-sessions',
      '--owner-user-id', '42',
      '--allow-pending-tool-migration',
      '--mark-migrated',
    ], {});
    expect(parsed).toEqual({
      workspace: '/tmp/ws',
      workspaceId: 'ws-prod',
      sessionKeys: ['sess-a', 'sess-b'],
      createMissingSessions: true,
      ownerUserId: 42,
      allowPendingToolMigration: true,
      markMigrated: true,
      skipMemory: false,
      skipSessions: false,
      help: false,
    });

    expect(parseLegacyMigrationCliArgs(['--help'], {}).help).toBe(true);
    expect(() => parseLegacyMigrationCliArgs([], {})).toThrow(/Missing required --workspace/);
    expect(() => parseLegacyMigrationCliArgs(['--workspace', '/tmp/ws', '--create-missing-sessions'], {}))
      .toThrow(/requires --owner-user-id/);
    expect(() => parseLegacyMigrationCliArgs(['--workspace', '/tmp/ws', '--owner-user-id', 'abc'], {}))
      .toThrow(/Invalid --owner-user-id/);
    expect(() => parseLegacyMigrationCliArgs(['--workspace', '/tmp/ws', '--bogus'], {}))
      .toThrow(/Unknown argument/);
  });

  it('discovers valid legacy session files and fails closed on corrupt, footerless, or hash-mismatched files', async () => {
    const ws = await makeWorkspace();
    expect(await discoverLegacySessionKeys(ws)).toEqual([]);

    const keyA = 'sess-valid-a';
    const fileA = legacySessionJsonlPath(ws, keyA);
    await fsp.mkdir(path.dirname(fileA), { recursive: true });
    await fsp.writeFile(
      fileA,
      `${JSON.stringify({ id: 'm1', role: 'user', content: 'hi' })}\n${JSON.stringify({ _type: 'session', __meta__: true, sessionKey: keyA, metadata: {} })}\n`,
      'utf8',
    );
    expect(await discoverLegacySessionKeys(ws)).toEqual([keyA]);

    // Hash mismatch (file named for keyB but footer claims keyA) fails closed
    const badHashWs = await makeWorkspace();
    const wrongPath = legacySessionJsonlPath(badHashWs, 'sess-other');
    await fsp.mkdir(path.dirname(wrongPath), { recursive: true });
    await fsp.writeFile(
      wrongPath,
      `${JSON.stringify({ _type: 'session', __meta__: true, sessionKey: keyA, metadata: {} })}\n`,
      'utf8',
    );
    await expect(discoverLegacySessionKeys(badHashWs)).rejects.toThrow(/LEGACY_SESSION_DISCOVERY_HASH_MISMATCH/);

    // Truncated/corrupt file fails closed during discovery (never silently skipped)
    const corruptWs = await makeWorkspace();
    const corruptPath = legacySessionJsonlPath(corruptWs, 'sess-corrupt');
    await fsp.mkdir(path.dirname(corruptPath), { recursive: true });
    await fsp.writeFile(corruptPath, '{"role":"user","content":"ok"}\n{"_type":"session"\n', 'utf8');
    await expect(discoverLegacySessionKeys(corruptWs)).rejects.toThrow(/LEGACY_SESSION_DISCOVERY_CORRUPT/);

    // Footerless file fails closed during discovery
    const noFooterWs = await makeWorkspace();
    const noFooterPath = legacySessionJsonlPath(noFooterWs, 'sess-nofooter');
    await fsp.mkdir(path.dirname(noFooterPath), { recursive: true });
    await fsp.writeFile(noFooterPath, '{"role":"user","content":"only message"}\n', 'utf8');
    await expect(discoverLegacySessionKeys(noFooterWs)).rejects.toThrow(/LEGACY_SESSION_DISCOVERY_CORRUPT/);
  });

  it('parses legacy actor cache keys (db:<userId>:<sessionId>) and message timestamps accurately (Round-13 P1-2 & P2-1)', () => {
    expect(parseLegacySessionKey('db:3:sess-uuid-123')).toEqual({
      sourceKey: 'db:3:sess-uuid-123',
      logicalSessionId: 'sess-uuid-123',
      ownerUserId: 3,
      isActorCacheKey: true,
    });
    expect(parseLegacySessionKey('db:42:nested:colons:id')).toEqual({
      sourceKey: 'db:42:nested:colons:id',
      logicalSessionId: 'nested:colons:id',
      ownerUserId: 42,
      isActorCacheKey: true,
    });
    expect(parseLegacySessionKey('plain-session')).toEqual({
      sourceKey: 'plain-session',
      logicalSessionId: 'plain-session',
      ownerUserId: null,
      isActorCacheKey: false,
    });
    expect(parseLegacySessionKey('db:0:bad-uid').isActorCacheKey).toBe(false);
    expect(parseLegacySessionKey('db:abc:bad-uid').isActorCacheKey).toBe(false);

    expect(parseLegacyMessageTimestamp({ timestamp: '2025-04-14T20:20:21.000Z' })).toMatchObject({
      mysqlDatetime: '2025-04-14 20:20:21',
      utcSec: Date.UTC(2025, 3, 14, 20, 20, 21) / 1000,
      warningKind: null,
    });
    expect(parseLegacyMessageTimestamp({ timestamp: '2025-04-15T07:12:26.987Z' })).toMatchObject({
      mysqlDatetime: '2025-04-15 07:12:26',
      utcSec: Date.UTC(2025, 3, 15, 7, 12, 26) / 1000,
      warningKind: null,
    });
    expect(parseLegacyMessageTimestamp({})).toMatchObject({
      mysqlDatetime: null,
      utcSec: null,
      warningKind: 'missing',
    });
    expect(parseLegacyMessageTimestamp({ timestamp: 'not-a-timestamp' })).toMatchObject({
      mysqlDatetime: null,
      utcSec: null,
      warningKind: 'invalid',
    });
  });

  it('reconciles dual-write jsonl/checkpoint tool facts for actor caches while rejecting tampered facts (Round-14 P1-1)', () => {
    const runId = 'a26b962d-0323-4f46-9c7f-435571a8bfd2';
    const turnId = `run_${runId}_user`;
    const asstId = 'model_1806a202-e4e6-4be5-94b1-9d75e0611492';
    const toolMsgId = 'cp_6ff5d0a24ec2eb74cee90e4ae5df719084961509e431396878219da30b6950a3';

    const makeAsstFact = (durableKind: 'jsonl' | 'checkpoint', toolPatch: Record<string, unknown>, args = '{"metric":"threads"}') => ({
      id: asstId,
      role: 'assistant',
      content: '',
      source: 'fact',
      runId,
      turnId,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'inspect_readonly', arguments: args } }],
      messageParts: {
        version: 1,
        id: asstId,
        role: 'assistant',
        source: 'fact',
        runId,
        turnId,
        status: 'completed',
        durable: { kind: durableKind, reference: asstId },
        legacy: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'inspect_readonly', arguments: args } }],
          turnId,
        },
        parts: [{
          id: `${asstId}/part/0`,
          type: 'tool_call',
          source: 'fact',
          status: 'completed',
          durable: { kind: durableKind, reference: asstId },
          call: { id: 'call_1', type: 'function', function: { name: 'inspect_readonly', arguments: args } },
          tool: {
            callId: 'call_1',
            name: 'inspect_readonly',
            phase: 'planned',
            occurredAt: 1797291062941,
            ...toolPatch,
          },
        }],
      },
    });

    // Turn 1: identical tool phase, only durable.kind jsonl -> checkpoint
    expect(isCompatibleActorCacheToolFact(
      makeAsstFact('jsonl', { phase: 'persisted', outcome: 'ok', settledAt: 1797291062949, startedAt: 1797291062948, persistedAt: 1797291062955 }),
      makeAsstFact('checkpoint', { phase: 'persisted', outcome: 'ok', settledAt: 1797291062949, startedAt: 1797291062948, persistedAt: 1797291062955 }),
    )).toBe(true);

    // Final turn: planned -> persisted advancement (both outcome=ok and outcome=error)
    expect(isCompatibleActorCacheToolFact(
      makeAsstFact('jsonl', { phase: 'planned', occurredAt: 1797291062941 }),
      makeAsstFact('checkpoint', {
        phase: 'persisted',
        occurredAt: 1797291062949,
        outcome: 'ok',
        preview: { kind: 'json', text: '{"value":4}', truncated: false },
        startedAt: 1797291062948,
        settledAt: 1797291062949,
        persistedAt: 1797291062955,
      }),
    )).toBe(true);
    expect(isCompatibleActorCacheToolFact(
      makeAsstFact('jsonl', { phase: 'planned', occurredAt: 1797291062941 }),
      makeAsstFact('checkpoint', {
        phase: 'persisted',
        occurredAt: 1797291062949,
        outcome: 'error',
        preview: { kind: 'text', text: 'Tool failed', truncated: false },
        startedAt: 1797291062948,
        settledAt: 1797291062949,
        persistedAt: 1797291062955,
      }),
    )).toBe(true);

    // Tool result fact: jsonl pre-projection (turnId=runId, no projectionMessageId/sourceMessageId/generation) -> checkpoint projected
    const sourceToolFact = {
      id: toolMsgId,
      role: 'tool',
      tool_call_id: 'call_1',
      name: 'inspect_readonly',
      content: '{"value":4}',
      source: 'fact',
      runId,
      turnId,
      messageParts: {
        version: 1,
        id: toolMsgId,
        role: 'tool',
        source: 'fact',
        runId,
        turnId: runId,
        status: 'completed',
        durable: { kind: 'jsonl', reference: toolMsgId },
        legacy: { role: 'tool', tool_call_id: 'call_1', name: 'inspect_readonly', content: '{"value":4}', turnId: runId },
        parts: [{
          id: `${toolMsgId}/part/0`,
          type: 'tool_result',
          source: 'fact',
          status: 'completed',
          durable: { kind: 'jsonl', reference: toolMsgId },
          toolCallId: 'call_1',
          name: 'inspect_readonly',
          content: '{"value":4}',
        }],
      },
    };
    const targetToolFact = {
      id: toolMsgId,
      role: 'tool',
      tool_call_id: 'call_1',
      name: 'inspect_readonly',
      content: '{"value":4}',
      source: 'fact',
      runId,
      turnId,
      messageParts: {
        version: 1,
        id: toolMsgId,
        role: 'tool',
        source: 'fact',
        runId,
        turnId,
        projectionMessageId: toolMsgId,
        status: 'completed',
        durable: { kind: 'checkpoint', reference: toolMsgId },
        legacy: { role: 'tool', tool_call_id: 'call_1', name: 'inspect_readonly', content: '{"value":4}', turnId },
        parts: [{
          id: `${toolMsgId}/part/0`,
          type: 'tool_result',
          source: 'fact',
          status: 'completed',
          durable: { kind: 'checkpoint', reference: toolMsgId },
          sourceMessageId: toolMsgId,
          generation: 'ended',
          toolCallId: 'call_1',
          name: 'inspect_readonly',
          content: '{"value":4}',
        }],
      },
    };
    expect(isCompatibleActorCacheToolFact(sourceToolFact, targetToolFact)).toBe(true);

    // Negative controls: tampered args, tampered result content, conflicting terminal outcome, rollback, non-jsonl source
    expect(isCompatibleActorCacheToolFact(
      makeAsstFact('jsonl', { phase: 'planned' }, '{"metric":"threads"}'),
      makeAsstFact('checkpoint', { phase: 'persisted', outcome: 'ok' }, '{"metric":"tampered"}'),
    )).toBe(false);
    expect(isCompatibleActorCacheToolFact(
      sourceToolFact,
      { ...targetToolFact, content: '{"value":999}' },
    )).toBe(false);
    expect(isCompatibleActorCacheToolFact(
      makeAsstFact('jsonl', { phase: 'persisted', outcome: 'ok', occurredAt: 1797291062949 }),
      makeAsstFact('checkpoint', { phase: 'persisted', outcome: 'error', occurredAt: 1797291062949 }),
    )).toBe(false);
    expect(isCompatibleActorCacheToolFact(
      makeAsstFact('jsonl', { phase: 'persisted', outcome: 'ok', occurredAt: 1797291062955 }),
      makeAsstFact('checkpoint', { phase: 'planned', occurredAt: 1797291062941 }),
    )).toBe(false);
    expect(isCompatibleActorCacheToolFact(
      makeAsstFact('checkpoint', { phase: 'planned' }),
      makeAsstFact('checkpoint', { phase: 'persisted', outcome: 'ok' }),
    )).toBe(false);
  });
});
