import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ToolRegistry } from '@slide/agent-core';
import { ToolOutputSpillStore, toolOutputSpillStore } from './tool-output-spill.js';
import { readToolOutputTool } from './ops/read_tool_output.js';
import { MAX_CHAT_RESULT_BYTES } from './tool-result-budget.js';
import { ChatExecution, guardedChatTools, withChatExecution } from '../auth/chat-execution.js';
import { recordVerifiedCredential } from '../auth/chat-credential.js';
import type { ActorContext } from '../auth/actor-context.js';

const actor = (userId: number): ActorContext => ({
  userId, username: `user-${userId}`, roles: ['admin'], permissions: ['*'],
  instanceScopes: {}, sessionVersion: 1, requestId: `req-${userId}`,
});

describe('ToolOutputSpillStore & slide_read_tool_output', () => {
  it('enforces actor and session isolation, redacts secrets, paginates, and supports query filtering', () => {
    const store = new ToolOutputSpillStore({ ttlMs: 60_000, maxPerSession: 4 });
    const saved = store.save({
      actorId: 10,
      sessionId: 'sess-a',
      toolName: 'discover_database_endpoints',
      content: 'line1: 10.17.104.1:22\nline2: password=SuperSecret123\nline3: 10.17.104.64:3306\n',
      now: 1000,
    })!;
    expect(saved.spillId).toMatch(/^spill_/);

    // Cross-actor and cross-session reads fail closed with identical SPILL_NOT_FOUND
    expect(store.read({ actorId: 11, sessionId: 'sess-a', spillId: saved.spillId, now: 1500 }))
      .toMatchObject({ ok: false, errorCode: 'SPILL_NOT_FOUND' });
    expect(store.read({ actorId: 10, sessionId: 'sess-b', spillId: saved.spillId, now: 1500 }))
      .toMatchObject({ ok: false, errorCode: 'SPILL_NOT_FOUND' });

    // Owner read returns redacted text and supports query filtering
    const full = store.read({ actorId: 10, sessionId: 'sess-a', spillId: saved.spillId, now: 1500 });
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.content).toContain('10.17.104.64:3306');
      expect(full.content).not.toContain('SuperSecret123');
      expect(full.hasMore).toBe(false);
    }

    const filtered = store.read({ actorId: 10, sessionId: 'sess-a', spillId: saved.spillId, query: '3306', now: 1500 });
    expect(filtered.ok).toBe(true);
    if (filtered.ok) {
      expect(filtered.matchedLines).toBe(1);
      expect(filtered.content).toContain('3: line3: 10.17.104.64:3306');
    }

    // Expired spill fails closed
    expect(store.read({ actorId: 10, sessionId: 'sess-a', spillId: saved.spillId, now: 70_000 }))
      .toMatchObject({ ok: false, errorCode: 'SPILL_NOT_FOUND' });
  });

  it('serves paginated slices via slide_read_tool_output tool handler with session guard', async () => {
    const big = Array.from({ length: 40 }, (_, i) => `host-10.17.104.${i + 1}:22 open`).join('\n');
    const saved = toolOutputSpillStore.save({
      actorId: 42, sessionId: 'sess-read-tool', toolName: 'discover_database_endpoints', content: big,
    })!;
    try {
      const noSession = await readToolOutputTool.handler({ spillId: saved.spillId }, { actor: actor(42) });
      expect(noSession.success).toBe(false);
      expect(noSession.errorCode).toBe('SPILL_SESSION_REQUIRED');

      const page1 = await readToolOutputTool.handler(
        { spillId: saved.spillId, offset: 0, limit: 300 },
        { actor: actor(42), sessionId: 'sess-read-tool' },
      );
      expect(page1.success).toBe(true);
      expect((page1.data as any).hasMore).toBe(true);
      expect((page1.data as any).nextOffset).toBe(300);

      const wrongActor = await readToolOutputTool.handler(
        { spillId: saved.spillId, offset: 0, limit: 300 },
        { actor: actor(99), sessionId: 'sess-read-tool' },
      );
      expect(wrongActor.success).toBe(false);
      expect(wrongActor.errorCode).toBe('SPILL_NOT_FOUND');

      // NaN / invalid limit or offset returns SPILL_INVALID_RANGE instead of infinite empty pagination
      const nanLimit = await readToolOutputTool.handler(
        { spillId: saved.spillId, offset: 0, limit: 'all' as any },
        { actor: actor(42), sessionId: 'sess-read-tool' },
      );
      expect(nanLimit.success).toBe(false);
      expect(nanLimit.errorCode).toBe('SPILL_INVALID_RANGE');
    } finally {
      toolOutputSpillStore.clearSession('sess-read-tool');
    }

    // Per-actor byte cap prevents one actor from evicting another actor's spills
    const bounded = new ToolOutputSpillStore({ maxTotalBytes: 2000, maxBytesPerActor: 300 });
    const aSpill = bounded.save({ actorId: 1, sessionId: 'sa', toolName: 't', content: 'A'.repeat(120), now: 1000 })!;
    for (let i = 0; i < 6; i++) {
      bounded.save({ actorId: 2, sessionId: `sb-${i}`, toolName: 't', content: 'B'.repeat(180), now: 1000 + i });
    }
    expect(bounded.read({ actorId: 1, sessionId: 'sa', spillId: aSpill.spillId, now: 1100 }).ok).toBe(true);
  });

  it('persists redacted spills to controlled local disk directory across restart and removes on clearSession or expiry', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slide-spill-test-'));
    try {
      const store1 = new ToolOutputSpillStore({ ttlMs: 60_000, persistDir: tmpDir });
      const saved = store1.save({
        actorId: 7,
        sessionId: 'sess-restart',
        toolName: 'slide_oracle_awr_report',
        content: 'AWR_LINE_1\npassword=RestartSecret99\nAWR_LINE_3: Buffer Busy Waits',
        now: 10_000,
      })!;
      expect(saved.spillId).toMatch(/^spill_[a-f0-9]{16}$/);
      const persistedFile = path.join(tmpDir, `${saved.spillId}.json`);
      expect(fs.existsSync(persistedFile)).toBe(true);
      expect(fs.readFileSync(persistedFile, 'utf8')).not.toContain('RestartSecret99');

      // Brand-new store instance (simulating process restart) hydrates from disk with actor/session guards
      const store2 = new ToolOutputSpillStore({ ttlMs: 60_000, persistDir: tmpDir });
      expect(store2.read({ actorId: 8, sessionId: 'sess-restart', spillId: saved.spillId, now: 15_000 }))
        .toMatchObject({ ok: false, errorCode: 'SPILL_NOT_FOUND' });
      const restored = store2.read({ actorId: 7, sessionId: 'sess-restart', spillId: saved.spillId, query: 'Buffer Busy', now: 15_000 });
      expect(restored.ok).toBe(true);
      if (restored.ok) {
        expect(restored.content).toContain('3: AWR_LINE_3: Buffer Busy Waits');
      }

      // Path traversal spillId fails closed
      expect(store2.read({ actorId: 7, sessionId: 'sess-restart', spillId: '../etc/passwd', now: 15_000 }))
        .toMatchObject({ ok: false, errorCode: 'SPILL_NOT_FOUND' });

      // clearSession removes disk files cleanly
      store2.clearSession('sess-restart');
      expect(fs.existsSync(persistedFile)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-spills oversized successful tool outputs globally via guardedChatTools without intercepting errors or slide_read_tool_output', async () => {
    const verified = recordVerifiedCredential(actor(55), 'cred-spill-global', Date.now() / 1000 + 3600);
    const scope = new ChatExecution(verified, 'sess-global-spill', 'run-global-spill', async () => undefined);
    const registry = new ToolRegistry();
    const bigPayload = Array.from({ length: 450 }, (_, i) => `ROW_${i}: table=orders_${i} wait_event=LWLock:buffer_mapping`).join('\n');
    registry.register({
      name: 'slide_oracle_awr_report',
      description: 'big diagnostic report',
      parameters: { type: 'object', properties: {} },
      readOnly: true, concurrencySafe: true, exclusive: false,
      execute: async () => ({
        success: true,
        status: 'success',
        data: { reportText: bigPayload, secretNote: 'password=InlineLeakValue42' },
        summary: 'AWR 报告已生成',
      }),
    });
    registry.register({
      name: 'failing_tool',
      description: 'returns structured error',
      parameters: { type: 'object', properties: {} },
      readOnly: true, concurrencySafe: true, exclusive: false,
      execute: async () => ({ success: false, status: 'error', errorCode: 'EXPLICIT_ERROR', error: 'E'.repeat(20_000) }),
    });
    try {
      const guarded = guardedChatTools(registry);
      const res = await withChatExecution(scope, () => guarded.execute('slide_oracle_awr_report', {})) as any;
      expect(res.success).toBe(true);
      expect(res.status).toBe('warning');
      expect(res.data.outputTruncated).toBe(true);
      expect(res.data.spillId).toMatch(/^spill_[a-f0-9]{16}$/);
      expect(Buffer.byteLength(JSON.stringify(res, null, 2), 'utf8')).toBeLessThanOrEqual(MAX_CHAT_RESULT_BYTES);
      expect(JSON.stringify(res)).not.toContain('InlineLeakValue42');

      // Model can immediately retrieve the full spilled rows via slide_read_tool_output
      const readBack = await readToolOutputTool.handler(
        { spillId: res.data.spillId, query: 'ROW_449' },
        { actor: verified, sessionId: 'sess-global-spill' },
      );
      expect(readBack.success).toBe(true);
      expect((readBack.data as any).content).toContain('ROW_449');
      expect((readBack.data as any).content).not.toContain('InlineLeakValue42');

      // Structured tool errors pass through untouched (never turned into success=true spill)
      const errRes = await withChatExecution(scope, () => guarded.execute('failing_tool', {})) as any;
      expect(errRes).toMatchObject({ success: false, errorCode: 'EXPLICIT_ERROR' });

      // Pathological payloads above MAX_SPILL_ENTRY_BYTES (4 MiB) pass through to canonical capacity guards
      registry.register({
        name: 'pathological_tool',
        description: 'returns >4MiB',
        parameters: { type: 'object', properties: {} },
        readOnly: true, concurrencySafe: true, exclusive: false,
        execute: async () => ({ samples: 'x'.repeat(5 * 1024 * 1024) }),
      });
      const hugeRes = await withChatExecution(scope, () => guardedChatTools(registry).execute('pathological_tool', {})) as any;
      expect(hugeRes).toHaveProperty('samples');
      expect(hugeRes.data?.spillId).toBeUndefined();
    } finally {
      toolOutputSpillStore.clearSession('sess-global-spill');
      scope.release();
    }
  });
});
