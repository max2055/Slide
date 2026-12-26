import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pendingSql, runObservation, cleanupContainer, boundedCommand, CLEANUP_WINDOW_MS, CLEANUP_WATCH_MS, CLEANUP_ACK_POLL_MS, CLEANUP_ACK_WRITE_MS, CLEANUP_MARGIN_MS, STATS_RETRY_BUDGET_MS } from './recovery-observation.mjs';

const SHA = `sha256:${'a'.repeat(64)}`;
const readJsonl = p => readFileSync(p, 'utf8').trim().split('\n').map(JSON.parse);

async function withEnvFixture(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix)), bin = join(dir, 'bin');
  mkdirSync(bin);
  const previous = { PATH: process.env.PATH, RECOVERY_OBSERVATION_DIR: process.env.RECOVERY_OBSERVATION_DIR, RECOVERY_STATS_MODE: process.env.RECOVERY_STATS_MODE };
  try { process.env.PATH = `${bin}:${previous.PATH}`; await fn(dir, bin); }
  finally {
    for (const [k, v] of Object.entries(previous)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true });
  }
}

const makeDockerStub = (count, statsCases) => `#!/bin/bash
case "$1" in
  inspect) echo "${SHA}";; image) echo "${SHA} aarch64 linux";; exec|rm) exit 0;;
  stats) n=0; [ -f ${JSON.stringify(count)} ] && n=$(cat ${JSON.stringify(count)}); n=$((n + 1)); echo "$n" > ${JSON.stringify(count)}
    ack="\${RECOVERY_OBSERVATION_DIR}/cleanup-123.ack"
    case "$RECOVERY_STATS_MODE" in ${statsCases} esac
    echo "1%|20MiB|0B|1";;
  *) exit 90;;
esac\n`;

test('pending SQL preserves concurrent identities, safe labels and elapsed time', () => {
  const begin = { event: 'begin', kind: 'sql', utc: '2026-10-23T00:00:00Z', monotonicNs: '1000000', pid: 7, id: 1, label: 'select', database: 'own-db' };
  assert.deepEqual(pendingSql([begin, { ...begin, id: 2 }, { ...begin, id: 2, event: 'error' }], 1201000000n),
    [{ pid: 7, id: 1, database: 'own-db', label: 'select', durationMs: 1200 }]);
});

test('runner refuses non-owned containers before invoking docker or a test', async () => {
  await assert.rejects(runObservation('shared-mysql', '3306', 'never-run', []), /Invalid isolated/);
});

test('failed child keeps its exit status, pending SQL and pre-cleanup snapshot', async () => {
  await withEnvFixture('recovery-runner-', async (dir, bin) => {
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\ncase "$1" in inspect) echo "${SHA}";; image) echo "${SHA} aarch64 linux";; stats) echo "1%|20MiB|0B|1";; exec|rm) exit 0;; *) exit 90;; esac\n`, { mode: 0o755 });
    process.env.RECOVERY_OBSERVATION_DIR = dir;
    const child = join(dir, 'child.mjs');
    writeFileSync(child, `import {writeFileSync,existsSync} from 'node:fs'; import {join} from 'node:path';
const dir=process.env.RECOVERY_OBSERVATION_DIR, database='investigation_test_123_${'a'.repeat(32)}';
writeFileSync(join(dir,'hook-123.jsonl'),JSON.stringify({utc:new Date().toISOString(),monotonicNs:process.hrtime.bigint().toString(),event:'begin',kind:'sql',id:1,pid:123,database,label:'alter'})+'\\n');
writeFileSync(join(dir,'cleanup-123'),database);
const deadline=Date.now()+4000; while(!existsSync(join(dir,'cleanup-123.ack'))&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));
process.exitCode=7;`);
    assert.equal(await runObservation('slide-report-recovery-123-456', '12345', process.execPath, [child]), 7);
    const rows = readJsonl(join(dir, 'runner.jsonl'));
    assert.ok(rows.some(r => r.event === 'final-snapshot' && r.pendingSql[0]?.label === 'alter'));
    assert.equal(rows.at(-1).code, 7);
    assert.ok(readFileSync(join(dir, 'cleanup-123.ack'), 'utf8'));
    assert.equal(await cleanupContainer('slide-report-recovery-123-456'), 0);
    assert.equal(JSON.parse(readFileSync(join(dir, 'cleanup.json'), 'utf8')).removed, true);
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 9\n', { mode: 0o755 });
    assert.equal(await cleanupContainer('slide-report-recovery-123-456'), 1);
    assert.equal(JSON.parse(readFileSync(join(dir, 'cleanup.json'), 'utf8')).removed, false);
  });
});

test('cleanup rejects shared container identities before invoking docker', async () => {
  await assert.rejects(cleanupContainer('shared-mysql'), /Invalid cleanup/);
});

test('docker stats SIGPIPE is retried and a hard stats failure still fails the run', async () => {
  await withEnvFixture('recovery-stats-', async (dir, bin) => {
    const count = join(dir, 'stats-count'), child = join(dir, 'child.mjs');
    writeFileSync(join(bin, 'docker'), makeDockerStub(count, 'pipe) if [ "$n" -le 1 ]; then trap - PIPE; kill -PIPE $$; fi;; always) trap - PIPE; kill -PIPE $$;; exit) exit 2;;'), { mode: 0o755 });
    writeFileSync(child, `import {writeFileSync} from 'node:fs'; import {join} from 'node:path';
writeFileSync(join(process.env.RECOVERY_OBSERVATION_DIR,'hook-9.jsonl'),JSON.stringify({utc:new Date().toISOString(),monotonicNs:'1',event:'hook-exit',kind:'stage',pid:9,commit:process.env.RECOVERY_OBSERVATION_COMMIT,database:'investigation_test_9_${'a'.repeat(32)}',pending:[]})+'\\n');`);
    const observe = async mode => {
      writeFileSync(count, '0'); process.env.RECOVERY_OBSERVATION_DIR = mkdtempSync(join(dir, 'out-')); process.env.RECOVERY_STATS_MODE = mode;
      const code = await runObservation('slide-report-recovery-123-456', '12345', process.execPath, [child]);
      return { code, rows: readJsonl(join(process.env.RECOVERY_OBSERVATION_DIR, 'runner.jsonl')), calls: Number(readFileSync(count, 'utf8')) };
    };
    const recovered = await observe('pipe');
    assert.equal(recovered.code, 0); assert.equal(recovered.calls, 2);
    assert.equal(recovered.rows.at(-1).recordingFailed, false); assert.equal(recovered.rows.find(r => r.event === 'final-snapshot').stats.ok, true);
    const persistent = await observe('always');
    assert.equal(persistent.code, 1); assert.equal(persistent.calls, 3); assert.equal(persistent.rows.at(-1).code, 0);
    assert.equal(persistent.rows.at(-1).recordingFailed, true); assert.equal(persistent.rows.find(r => r.event === 'final-snapshot').stats.signal, 'SIGPIPE');
    const hard = await observe('exit');
    assert.equal(hard.code, 1); assert.equal(hard.calls, 1); assert.equal(hard.rows.find(r => r.event === 'final-snapshot').stats.code, 2);
  });
});

test('stats retry budget fits inside the 4s cleanup window', () => {
  assert.equal(CLEANUP_WINDOW_MS, 4000);
  assert.equal(CLEANUP_WATCH_MS + CLEANUP_ACK_POLL_MS + CLEANUP_ACK_WRITE_MS + CLEANUP_MARGIN_MS + STATS_RETRY_BUDGET_MS, CLEANUP_WINDOW_MS);
  assert.ok(STATS_RETRY_BUDGET_MS > 2500 && STATS_RETRY_BUDGET_MS < 2500 * 3);
});

test('delayed SIGPIPE retries stay inside one deadline and still fail when it expires', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'recovery-deadline-'));
  try {
    const script = join(dir, 'stats.sh'), count = join(dir, 'count');
    writeFileSync(script, '#!/bin/bash\nn=0; [ -f "$1" ] && n=$(cat "$1"); n=$((n + 1)); echo "$n" > "$1"\ncase "$2" in once) [ "$n" -eq 1 ] && sleep 0.25 && { trap - PIPE; kill -PIPE $$; };; always) sleep 0.3; trap - PIPE; kill -PIPE $$;; esac\necho ok\n', { mode: 0o755 });
    const run = async (mode, budget) => {
      writeFileSync(count, '0'); const started = performance.now();
      const result = await boundedCommand(script, [count, mode], { retries: 2, timeout: 2500, deadlineMs: started + budget });
      return { ...result, elapsed: performance.now() - started, calls: Number(readFileSync(count, 'utf8')) };
    };
    const recovered = await run('once', 2000);
    assert.equal(recovered.ok, true); assert.equal(recovered.calls, 2); assert.ok(recovered.elapsed < 2000);
    const persistent = await run('always', 500);
    assert.equal(persistent.ok, false); assert.equal(persistent.calls, 2);
    assert.ok(persistent.elapsed < 750 && persistent.elapsed >= 450, `elapsed ${persistent.elapsed}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('delayed stats failure acks the cleanup snapshot before the worker drops its database', async () => {
  await withEnvFixture('recovery-window-', async (dir, bin) => {
    const count = join(dir, 'stats-count'), child = join(dir, 'child.mjs');
    writeFileSync(join(bin, 'docker'), makeDockerStub(count, 'slow-success) if [ "$n" -eq 1 ]; then trap \'exit 143\' TERM; sleep 2.7; fi;; delay-once) if [ "$n" -eq 1 ]; then sleep 0.25; trap - PIPE; kill -PIPE $$; fi;; delay-always) if [ ! -f "$ack" ]; then sleep 2.2; trap - PIPE; kill -PIPE $$; fi;;'), { mode: 0o755 });
    writeFileSync(child, `import {writeFileSync,readFileSync,existsSync} from 'node:fs'; import {join} from 'node:path';
const dir=process.env.RECOVERY_OBSERVATION_DIR, database='investigation_test_123_${'a'.repeat(32)}', req=join(dir,'cleanup-123'), ack=req+'.ack';
writeFileSync(join(dir,'hook-123.jsonl'),JSON.stringify({utc:new Date().toISOString(),monotonicNs:'1',event:'hook-exit',kind:'stage',pid:123,commit:process.env.RECOVERY_OBSERVATION_COMMIT,database,pending:[]})+'\\n');
writeFileSync(req,database); const started=Date.now();
while(!existsSync(ack)&&Date.now()-started<${CLEANUP_WINDOW_MS})await new Promise(r=>setTimeout(r,20));
const sawAck=existsSync(ack), log=existsSync(join(dir,'runner.jsonl'))?readFileSync(join(dir,'runner.jsonl'),'utf8'):'';
writeFileSync(join(dir,'timing.json'),JSON.stringify({sawAck,elapsed:Date.now()-started,snapshotBeforeAck:sawAck&&log.includes('"event":"final-snapshot"')}));`);
    const observe = async mode => {
      writeFileSync(count, '0'); process.env.RECOVERY_OBSERVATION_DIR = mkdtempSync(join(dir, 'out-')); process.env.RECOVERY_STATS_MODE = mode;
      const code = await runObservation('slide-report-recovery-123-456', '12345', process.execPath, [child]), out = process.env.RECOVERY_OBSERVATION_DIR;
      return { code, rows: readJsonl(join(out, 'runner.jsonl')), timing: JSON.parse(readFileSync(join(out, 'timing.json'), 'utf8')), ack: readFileSync(join(out, 'cleanup-123.ack'), 'utf8') };
    };
    const slow = await observe('slow-success');
    assert.equal(slow.code, 0); assert.equal(slow.timing.sawAck, true); assert.equal(slow.timing.snapshotBeforeAck, true); assert.ok(slow.timing.elapsed < CLEANUP_WINDOW_MS);
    const recovered = await observe('delay-once');
    assert.equal(recovered.code, 0); assert.equal(recovered.ack, 'captured'); assert.equal(recovered.timing.sawAck, true); assert.equal(recovered.timing.snapshotBeforeAck, true);
    assert.ok(recovered.timing.elapsed < CLEANUP_WINDOW_MS); assert.equal(recovered.rows.find(r => r.event === 'final-snapshot').stats.ok, true); assert.equal(recovered.rows.at(-1).recordingFailed, false);
    const persistent = await observe('delay-always');
    assert.equal(persistent.code, 1); assert.equal(persistent.ack, 'captured'); assert.equal(persistent.timing.sawAck, true); assert.equal(persistent.timing.snapshotBeforeAck, true);
    assert.ok(persistent.timing.elapsed < CLEANUP_WINDOW_MS && persistent.timing.elapsed > 3000, `ack elapsed ${persistent.timing.elapsed}`);
    assert.equal(persistent.rows.find(r => r.event === 'final-snapshot').stats.ok, false); assert.equal(persistent.rows.at(-1).code, 0); assert.equal(persistent.rows.at(-1).recordingFailed, true);
  });
});

test('MAX-389 records timeout termination even when a SIGTERM handler exits 143', async () => {
  const timed = await boundedCommand('/bin/bash', ['-c', 'trap "exit 143" TERM; while :; do sleep 0.02; done'], { timeout: 150, retries: 2 });
  assert.equal(timed.ok, false); assert.equal(timed.code, 143); assert.equal(timed.signal, null);
  assert.equal(timed.attempts.length, 1); assert.equal(timed.attempts[0].killed, true); assert.ok(timed.attempts[0].durationMs >= 140);
  const external = await boundedCommand('/bin/bash', ['-c', 'exit 143'], { timeout: 150, retries: 2 });
  assert.equal(external.ok, false); assert.equal(external.code, 143); assert.equal(external.attempts[0].killed, false); assert.equal(external.attempts.length, 1);
});
