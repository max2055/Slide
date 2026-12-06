import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { buildApiPlan, executionRecovery, testNamePattern, verifyWorkerReport } from '../qualification/api-matrix-plan.mjs';

const suite = 'T04 investigation workflow execution / real MySQL';
const browser = 'real Chromium closes authenticated HTTP/WS while Workflow keeps executing';

function fixture(t) {
  const root = mkdtempSync(resolve(tmpdir(), 'slide-api-plan-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const sources = {
    'src/operations/fixtures.mysql.test.ts': 'process.env.OPERATIONS_TEST_MYSQL_PORT',
    'tests/browser.test.ts': 'import playwright from "@playwright/test"',
    'tests/other.test.ts': '',
    'src/new.test.ts': '',
    [executionRecovery]: '',
  };
  const inventory = Object.entries(sources).map(([path, source]) => {
    const file = resolve(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
    return { file };
  });
  const titles = [browser, 'recovers after (lost) receipt', 'restarts service', 'rejects duplicate calls', 'recovers reverted writes'];
  const cases = titles.map(title => ({ file: resolve(root, executionRecovery), name: `${suite} > ${title}` }));
  return { root, inventory, cases, titles };
}

test('duration-balanced API jobs preserve the full inventory and allocate verified consumers', t => {
  const { root, inventory, cases, titles } = fixture(t);
  const plan = buildApiPlan(root, inventory, cases, 2, 2);
  const workers = plan.flat();
  assert.deepEqual(workers.flatMap(worker => worker.files).sort(), [
    'src/new.test.ts', 'src/operations/fixtures.mysql.test.ts', 'tests/browser.test.ts', 'tests/other.test.ts',
  ]);
  const recovery = workers.filter(worker => worker.recoveryTests);
  assert.equal(recovery.length, 3);
  assert.deepEqual(recovery.flatMap(worker => worker.recoveryTests).sort(), titles.map(title => `${suite} ${title}`).sort());
  for (const worker of workers) {
    assert.equal(worker.mysql96, worker.files.includes('src/operations/fixtures.mysql.test.ts'));
    assert.equal(worker.chromium, worker.files.includes('tests/browser.test.ts') || Boolean(worker.recoveryTests?.includes(`${suite} ${browser}`)));
  }
  assert.deepEqual(buildApiPlan(root, inventory.slice().reverse(), cases.slice().reverse(), 2, 2), plan);
  assert.throws(() => buildApiPlan(root, [...inventory, inventory[0]], cases, 2, 2), /Duplicate entries/);
  assert.throws(() => buildApiPlan(root, inventory, cases.slice(1), 2, 2), /live Chromium execution recovery case/);
});

test('recovery filters match exact literal test names and the report must prove they ran', t => {
  const { root } = fixture(t);
  const name = `${suite} recovers [lease] after (lost) receipt`;
  const otherCase = `${name} again`;
  const filter = new RegExp(testNamePattern([name]));
  assert.match(name, filter);
  assert.doesNotMatch(otherCase, filter);
  assert.doesNotMatch(name.replace('(lost)', 'lost'), filter);
  const result = {
    name: resolve(root, executionRecovery),
    assertionResults: [{ fullName: name, status: 'passed' }, { fullName: otherCase, status: 'skipped' }],
  };
  const report = { success: true, testResults: [result] };
  verifyWorkerReport(root, report, [executionRecovery], [name]);
  assert.throws(() => verifyWorkerReport(root, report, ['tests/other.test.ts']), /file selection mismatch/);
  assert.throws(() => verifyWorkerReport(root, report, [executionRecovery], [otherCase]), /assigned case selection/);
  result.assertionResults[1].status = 'passed';
  assert.throws(() => verifyWorkerReport(root, report, [executionRecovery], [name]), /assigned case selection/);
});
