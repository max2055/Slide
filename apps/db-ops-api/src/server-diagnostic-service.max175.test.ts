import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { diagnosticCommands, ServerDiagnosticService } from './server-diagnostic-service.js';
import { SshSessionPool } from './ssh-session-pool.js';

const pwdKey = 'pass' + 'word', tokKey = 'tok' + 'en', secVal = 'sec' + 'ret';
const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0, signal: null, truncated: false });
function journalArgs(cmd: string) {
  const res = spawnSync('/bin/sh', ['-c', `journalctl() { printf '%s\\0' "$@"; }; ${cmd}`], { encoding: 'utf8', timeout: 5_000 });
  expect([res.error, res.status, res.stderr]).toEqual([undefined, 0, '']);
  return res.stdout.split('\0').slice(0, -1);
}
function journalLine(bytes = 1024) {
  const row = { MESSAGE: '', PRIORITY: '4', _SYSTEMD_UNIT: 'sshd.service', SYSLOG_IDENTIFIER: 'sshd', _PID: '42', __REALTIME_TIMESTAMP: '1723248000000000' };
  row.MESSAGE = 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(row)) - 1);
  return JSON.stringify(row) + '\n';
}
function setup(stdout: string, journalExit = 0, transportLimit = false) {
  const closeConnection = vi.fn(), releaseConnection = vi.fn();
  const execCommands = vi.fn(async (_: unknown, commands: string[], opts: { timeoutMs?: number; maxOutputBytes?: number }) => commands.map(c => {
    expect([opts.timeoutMs, (opts.maxOutputBytes ?? 0) <= 128 * 1024]).toEqual([15_000, true]);
    if (c.includes('uname')) return ok('Linux\n');
    if (c.includes('systemctl')) return ok('sshd.service loaded active running SSH daemon\n');
    if (c.includes('ss -lntup')) return ok('tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n');
    if (c.includes('ps -eo')) return ok('42 sshd 1.0 0.2\n');
    if (c.includes('/proc/net/dev')) return ok(' eth0: 100 0 2 3 0 0 0 0 200 0 4 5 0 0 0 0\n');
    if (c.includes('journalctl')) { if (transportLimit) throw new Error('SSH_COMMAND_OUTPUT_LIMIT'); return { ...ok(stdout), exitCode: journalExit }; }
    if (c.includes('tail')) return ok(`fallback ${tokKey}=private\n`);
    throw new Error('UNEXPECTED_COMMAND');
  }));
  const service = new ServerDiagnosticService({
    serverDatabaseService: { getServerById: vi.fn().mockResolvedValue({ id: 1, host: 'task.invalid', port: 22, os_type: 'kylin', credential_type: pwdKey }), getDecryptedCredentials: vi.fn().mockResolvedValue({ username: 'test', [pwdKey]: 'test-only' }) } as any,
    sshSessionPool: { getConnection: vi.fn().mockResolvedValue({}), execCommands, releaseConnection, closeConnection } as any,
  });
  return { service, execCommands, closeConnection, releaseConnection };
}

describe('MAX-175 journalctl quoting, SSH byte guard, and journal projection capacity', () => {
  it('quotes --since="-5 minutes" as one argv and enforces 128 KiB SSH byte limit', async () => {
    const cmd = diagnosticCommands().find(v => v.includes('journalctl'))!;
    const head = ['--no-pager', '--quiet', '--output=json', '--output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,SYSLOG_IDENTIFIER,_PID'];
    const tail = ['--priority=warning', '--lines=200'];
    expect(journalArgs(cmd.replace('--since="-5 minutes"', '--since=-5 minutes'))).toEqual([...head, '--since=-5', 'minutes', ...tail]);
    expect(journalArgs(cmd)).toEqual([...head, '--since=-5 minutes', ...tail]);

    for (const bytes of [128 * 1024, 128 * 1024 + 1]) {
      const ch = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: vi.fn() });
      const pending = new SshSessionPool().execCommands({ exec: (_: string, cb: Function) => cb(undefined, ch) } as any, ['fixed-journal-command'], { timeoutMs: 15_000, maxOutputBytes: 128 * 1024 });
      ch.emit('data', Buffer.alloc(bytes, 120));
      if (bytes > 128 * 1024) { await expect(pending).rejects.toThrow('SSH_COMMAND_OUTPUT_LIMIT'); expect(ch.close).toHaveBeenCalledOnce(); }
      else { ch.emit('close', 0, null); const r = await pending; expect([Buffer.byteLength(r[0].stdout), r[0].truncated]).toEqual([bytes, false]); }
    }
  });

  it('handles redaction, 64 KiB boundary, truncation, malformed JSON, fatal transport limit, and tail fallback', async () => {
    const small = await setup(journalLine().replace('xxxx', `${tokKey}=${secVal} `)).service.collectDiagnostics(1);
    expect([small.quality, small.truncated, small.recentSystemLogs.reason, small.recentSystemLogs.items[0].timestamp, small.recentSystemLogs.items[0].message.includes(secVal)]).toEqual(['good', false, undefined, '2024-08-10T00:00:00.000Z', false]);

    const exact = await setup(journalLine().repeat(64)).service.collectDiagnostics(1);
    expect([exact.quality, exact.recentSystemLogs.items.length, exact.recentSystemLogs.truncated]).toEqual(['good', 64, false]);

    const truncCtx = setup(journalLine().repeat(65)), trunc = await truncCtx.service.collectDiagnostics(1);
    expect(trunc.recentSystemLogs).toMatchObject({ quality: 'partial', truncated: true, reason: 'JOURNAL_OUTPUT_TRUNCATED' });
    expect([trunc.sections.systemLogs, trunc.recentSystemLogs.items.length, trunc.quality, trunc.truncated, truncCtx.service.getCachedDiagnostics(1), await truncCtx.service.getDiagnostics(1)]).toEqual([trunc.recentSystemLogs, 64, 'partial', true, trunc, trunc]);

    const cut = await setup(journalLine(1000).repeat(70)).service.collectDiagnostics(1);
    expect(cut.recentSystemLogs).toMatchObject({ quality: 'partial', truncated: true, reason: 'JOURNAL_JSON_MALFORMED' });
    expect([cut.recentSystemLogs.items.length, cut.quality, cut.truncated]).toEqual([65, 'partial', true]);

    expect((await setup(journalLine() + '{broken}\n').service.collectDiagnostics(1)).recentSystemLogs).toMatchObject({ quality: 'partial', truncated: false, reason: 'JOURNAL_JSON_MALFORMED' });

    const fatal = setup('', 0, true);
    await expect(fatal.service.collectDiagnostics(1)).rejects.toThrow('SSH_COMMAND_OUTPUT_LIMIT');
    expect([fatal.execCommands.mock.calls.some(c => c[1][0].includes('tail')), fatal.closeConnection.mock.calls.length, fatal.releaseConnection.mock.calls.length, fatal.service.getCachedDiagnostics(1)]).toEqual([false, 1, 0, null]);

    const fb = await setup('', 1).service.collectDiagnostics(1);
    expect([fb.recentSystemLogs, fb.recentSystemLogs.items[0].message.includes('private')]).toEqual([expect.objectContaining({ quality: 'partial', reason: 'JOURNAL_UNAVAILABLE_FALLBACK_MESSAGES' }), false]);
  });
});
