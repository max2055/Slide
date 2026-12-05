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
    work({ directory, qualification, run: (group, fullApi) => spawnSync('bash', [script, group], {
      cwd: directory, encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, RECOVERY_FULL_API: fullApi },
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
