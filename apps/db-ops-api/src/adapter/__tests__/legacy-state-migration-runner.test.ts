import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { legacySessionJsonlPath, parseLegacySessionKey } from '../legacy-state-migration.js';
import { discoverLegacySessionKeys, parseLegacyMessageTimestamp } from '../legacy-state-migration-runner.js';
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
});
