import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readHertzBeatReceiptConfig } from './delivery-receipts.js';
import { openFeishuNoticeWindow, type NoticeMember } from './feishu-notice-window.js';
import { feishuResult } from './receipt-feishu.js';

describe('formal monitoring receipt channel', () => {
  it.each([
    [200, '{"code":0}', { outcome: 'accepted', httpStatus: 200, providerCode: 0 }],
    [200, '{"code":19001}', { outcome: 'failed', httpStatus: 200, providerCode: 19001 }],
    [200, '{}', { outcome: 'unknown', httpStatus: 200 }],
    [302, '', { outcome: 'unknown', httpStatus: 302 }],
    [503, '', { outcome: 'failed', httpStatus: 503 }],
    [0, '', { outcome: 'unknown', httpStatus: null }],
  ])('interprets Feishu response %s %s', (status, body, result) => {
    expect(feishuResult(status, body)).toEqual(result);
  });

  it('validates credential isolation when loading or rotating the catalog', () => {
    const root = mkdtempSync(join(tmpdir(), 'slide-receipt-test-'));
    try {
      const first = randomBytes(32).toString('hex');
      const second = randomBytes(32).toString('hex');
      const one = join(root, 'one');
      const two = join(root, 'two');
      const catalog = join(root, 'channels.json');
      writeFileSync(one, first);
      writeFileSync(two, second);
      writeFileSync(catalog, JSON.stringify([
        { id: 'one', label: '值班飞书', tokenFile: one },
        { id: 'two', label: '备用飞书', tokenFile: two },
      ]));
      const env = { SLIDE_HERTZBEAT_RECEIPT_CHANNELS_FILE: catalog };
      const config = readHertzBeatReceiptConfig(env);
      writeFileSync(two, first);
      expect(config?.channelSettings?.get('two')?.token()).toBe(second);
      expect(() => readHertzBeatReceiptConfig(env)).toThrow('HERTZBEAT_RECEIPT_CONFIG_INVALID');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('Feishu occurrence reminders and recovery', () => {
  it('persists four-hour reminders and one recovery across restarts without muting a new occurrence', () => {
    const root = mkdtempSync(join(tmpdir(), 'slide-feishu-window-'));
    try {
      const initial: NoticeMember = { startAt: 1000, fingerprintHash: 'f'.repeat(64), status: 'firing' };
      const resolved = { ...initial, status: 'resolved' as const };
      const reordered = { ...resolved, startAt: 2000 };
      let state = openFeishuNoticeWindow(root);
      expect(state.eligible(initial, 2000)).toBe(true);
      state.reserve([initial], 2000);
      state = openFeishuNoticeWindow(root);
      const boundary = 2000 + 4 * 60 * 60_000;
      expect(state.eligible(initial, boundary - 1)).toBe(false);
      expect(state.eligible(initial, boundary)).toBe(true);
      expect(state.eligible(resolved, 2100)).toBe(true);
      state.reserve([resolved], 2100);
      expect(state.eligible(resolved, 2200)).toBe(false);
      expect(state.orphanRecovery(reordered)).toBe(true);
      expect(state.eligible(reordered, 2200)).toBe(false);
      state.reserve([reordered], 2200);
      state = openFeishuNoticeWindow(root);
      expect(state.eligible({ ...reordered, status: 'firing' }, 2300)).toBe(false);
      expect(state.eligible({ ...initial, startAt: 3000 }, 3500)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
