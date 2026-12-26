import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));

test('serve-e2e stops its service tree and stays in the launcher group (#460)', async () => {
  const child = spawn('bash', ['scripts/qualification/serve-e2e.supervisor.test.sh', process.execPath], { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const result = { stdout: '', stderr: '', status: null, signal: null, error: null, timedOut: false };
  child.stdout.setEncoding('utf8').on('data', chunk => { result.stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { result.stderr += chunk; });
  const killGroup = () => { if (!child.pid) return; try { process.kill(-child.pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') result.error = err; } };
  const timer = setTimeout(() => { result.timedOut = true; killGroup(); }, 120_000);
  try {
    await new Promise(resolve => {
      child.once('error', error => { result.error = error; resolve(); });
      child.once('close', (status, signal) => { result.status = status; result.signal = signal; resolve(); });
    });
  } finally { clearTimeout(timer); killGroup(); }
  assert.equal(result.status, 0, `timedOut=${result.timedOut} signal=${result.signal} error=${result.error?.code ?? 'none'}\n${result.stdout}\n${result.stderr}`);
  assert.equal(result.error, null);
  assert.doesNotMatch(result.stdout, /FAIL |watchdog instead/);
  for (const pattern of [
    /PASS api-exit/, /PASS vite-exit/, /PASS signal-term/, /PASS signal-int/, /PASS signal-during-collect/, /PASS signal-int-during-collect/,
    /PASS diagnostics-missing/, /PASS diagnostics-unwritable/, /PASS diagnostics-directory/, /PASS diagnostics-invalidated/,
    /PASS unrelated-orphan/, /unrelated_orphan_after=alive/, /PASS relative-fork-gap/, /PASS fork-gap/, /service_exit=7/,
    /orphan_before_owner=tracked/, /PASS node-gap/, /service_exit=3/, /PASS playwright-sigkill/,
  ]) assert.match(result.stdout, pattern);
});
