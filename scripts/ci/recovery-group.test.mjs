import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const scenarios = {
  startup: ['startup-readiness', 'bootstrap-upgrade', 'pg-collection', 'failover', 'compose'],
  recovery: ['database-recovery', 'report-recovery'],
  stability: ['backup-restore', 'stability', 'metric-retention'],
  scenarios: ['auth-boundary', 'investigation-bridges', 'v23-source'],
};
const fullApiOwns = ['analysis-recovery', 'instance-removal', 'alert-event-transitions'];

function fixture(work) {
  const directory = mkdtempSync(join(tmpdir(), 'slide-recovery-groups-'));
  try {
    const qualification = join(directory, 'scripts', 'qualification');
    mkdirSync(qualification, { recursive: true });
    const script = join(qualification, 'run-recovery-group.sh');
    copyFileSync(new URL('../qualification/run-recovery-group.sh', import.meta.url), script);
    for (const name of ['environment', 'pg-collection', 'report-recovery', 'metric-retention', ...scenarios.scenarios, ...fullApiOwns]) {
      writeFileSync(join(qualification, `run-${name}.sh`), '#!/bin/bash\n');
    }
    writeFileSync(join(directory, 'pnpm'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
    work({ directory, qualification, run: (group, fullApi, fast = '', overrides = {}) => spawnSync('bash', [script, group], {
      cwd: directory, encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, RECOVERY_FULL_API: fullApi, SLIDE_CI_LATENCY_FAST: fast,
        CI_SCOPE_REUSE_API_QUALIFICATION: '', CI_SCOPE_BASELINE: '', ...overrides },
    }) });
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

function completed(result) {
  return [...result.stdout.matchAll(/^\[recovery\] finish (\S+) exit=0 /gm)].map(match => match[1]).sort();
}

test('recovery groups preserve qualification ownership with and without full API coverage', () => fixture(({ run }) => {
  for (const [group, required] of Object.entries(scenarios)) {
    const result = run(group, 'true');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(completed(result), required.toSorted());
  }
  const standalone = run('scenarios', 'false');
  assert.equal(standalone.status, 0, standalone.stderr);
  assert.deepEqual(completed(standalone), [...scenarios.scenarios, ...fullApiOwns].sort());
  assert.equal(run('unexpected', 'true').status, 64);
  assert.equal(run('recovery', 'unexpected').status, 64);
}));

test('fast full API takes only the duplicated scenarios and retains independent recovery gates', () => fixture(({ run }) => {
  assert.deepEqual(completed(run('startup', 'true', '1')), scenarios.startup.toSorted());
  assert.deepEqual(completed(run('recovery', 'true', '1')), scenarios.recovery.toSorted());
  assert.deepEqual(completed(run('stability', 'true', '1')), ['backup-restore', 'stability']);
  assert.deepEqual(completed(run('scenarios', 'true', '1')), ['v23-source']);
  assert.deepEqual(completed(run('stability', 'false', '1')), scenarios.stability.toSorted());
  assert.deepEqual(completed(run('scenarios', 'false', '1')), [...scenarios.scenarios, ...fullApiOwns].sort());
}));

test('only the enabled full API handoff transfers the bounded queue scenario', () => fixture(({ qualification, run }) => {
  writeFileSync(join(qualification, 'run-environment.sh'), '#!/bin/bash\nprintf "environment %s\\n" "$*"\n');
  const reuse = { CI_SCOPE_REUSE_API_QUALIFICATION: '1' };
  const optimized = run('stability', 'true', '1', reuse);
  assert.equal(optimized.status, 0, optimized.stderr);
  assert.match(optimized.stdout, /^environment stability --reuse-api-bounded-queue$/m);
  assert.deepEqual(completed(optimized), ['backup-restore', 'stability']);
  for (const runLocal of [
    run('stability', 'true', '1', { ...reuse, CI_SCOPE_BASELINE: '1' }),
    run('stability', 'true', ''),
    run('stability', 'false', '1', reuse),
  ]) {
    assert.equal(runLocal.status, 0, runLocal.stderr);
    assert.match(runLocal.stdout, /^environment stability$/m);
    assert.doesNotMatch(runLocal.stdout, /reuse-api-bounded-queue/);
  }
}));

test('failed readiness still waits for independent report qualification results', () => fixture(({ directory, qualification, run }) => {
  writeFileSync(join(directory, 'pnpm'), `#!/bin/bash
for attempt in {1..100}; do
  if [[ -f report-started ]]; then exit 23; fi
  sleep 0.02
done
exit 65
`);
  writeFileSync(join(qualification, 'run-report-recovery.sh'), '#!/bin/bash\ntouch report-started\nsleep 0.1\nprintf "report evidence complete\\n"\n');
  const result = run('recovery', 'true');
  assert.equal(result.status, 23, result.stderr);
  assert.match(result.stdout, /finish database-recovery exit=23/);
  assert.match(result.stdout, /report evidence complete\n\[recovery\] finish report-recovery exit=0/);
}));
