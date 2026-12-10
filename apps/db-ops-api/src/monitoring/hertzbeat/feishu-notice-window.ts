import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type NoticeMember = { startAt: number; fingerprintHash: string; status: 'firing' | 'resolved' };
type Entry = { lastFiring?: number; recoveredAt?: number };
const reminderMs = 4 * 60 * 60_000;
const retentionMs = 30 * 24 * 60 * 60_000;

function occurrence(member: NoticeMember): string {
  return createHash('sha256').update(JSON.stringify([member.fingerprintHash, member.startAt])).digest('hex');
}

export function openFeishuNoticeWindow(directory: string) {
  const file = join(directory, 'notice-window.json');
  let saved: Record<string, Entry> = {};
  try {
    saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Entry>;
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('FEISHU_NOTICE_WINDOW_INVALID');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return {
    eligible(member: NoticeMember, now: number): boolean {
      const previous = saved[occurrence(member)];
      if (previous?.recoveredAt) return false;
      if (member.status === 'resolved') return previous?.lastFiring !== undefined;
      return previous?.lastFiring === undefined || now - previous.lastFiring >= reminderMs;
    },
    orphanRecovery(member: NoticeMember): boolean {
      return member.status === 'resolved' && !saved[occurrence(member)];
    },
    reserve(members: NoticeMember[], now: number): void {
      const next = Object.fromEntries(Object.entries(saved).filter(([, value]) =>
        now - (value.recoveredAt ?? value.lastFiring ?? 0) <= retentionMs));
      for (const member of members) {
        const key = occurrence(member);
        next[key] = member.status === 'firing' ? { lastFiring: now } : { ...saved[key], recoveredAt: now };
      }
      if (Object.keys(next).length > 20_000) throw new Error('FEISHU_NOTICE_WINDOW_FULL');
      const fd = openSync(file + '.tmp', 'w', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(next));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(file + '.tmp', file);
      // Publish the reservation before directory sync in case the sync itself fails.
      saved = next;
      const folder = openSync(directory, 'r');
      try { fsyncSync(folder); } finally { closeSync(folder); }
    },
  };
}
