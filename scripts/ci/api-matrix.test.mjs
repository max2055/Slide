import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { buildApiPlan, executionRecovery, testNamePattern, verifyWorkerReport } from '../qualification/api-matrix-plan.mjs';

const suite = 'T04 investigation workflow execution / real MySQL';
const browser = 'real Chromium closes authenticated HTTP/WS while Workflow keeps executing';
const operationsSchema = 'src/operations/schema.mysql.test.ts';
const fastFixtures = { SLIDE_CI_API_FIXTURE_V2: '1' };

function fixture(t, extraSources) {
  const root = mkdtempSync(resolve(tmpdir(), 'slide-api-plan-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const sources = {
    'src/operations/fixtures.mysql.test.ts': 'process.env.OPERATIONS_TEST_MYSQL_PORT',
    'tests/browser.test.ts': 'import playwright from "@playwright/test"',
    'tests/other.test.ts': '',
    'src/new.test.ts': '',
    [executionRecovery]: '',
    ...extraSources,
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
  const plan = buildApiPlan(root, inventory, cases, 2, 2, {});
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
  assert.deepEqual(buildApiPlan(root, inventory.slice().reverse(), cases.slice().reverse(), 2, 2, {}), plan);
  assert.throws(() => buildApiPlan(root, [...inventory, inventory[0]], cases, 2, 2), /Duplicate entries/);
  assert.throws(() => buildApiPlan(root, inventory, cases.slice(1), 2, 2), /live Chromium execution recovery case/);
});

test('fast API fixtures provision Chromium for the two opt-in files only when enabled', t => {
  const snmp = 'src/metrics/templates/snmp-trigger-flow.mysql.test.ts';
  const credentials = 'src/network-devices/network-device-credentials.mysql.test.ts';
  const similar = 'tests/snmp-trigger-flow.mysql.test.ts';
  const chromiumSource = 'import { chromium } from "@playwright/test"';
  const { root, inventory, cases } = fixture(t, {
    [snmp]: chromiumSource,
    [credentials]: chromiumSource,
    [similar]: chromiumSource,
  });
  const plan = env => buildApiPlan(root, inventory, cases, 4, 3, env).flat();
  const workerFor = (workers, file) => workers.find(worker => worker.files.includes(file));

  const baseline = plan({});
  const optimized = plan(fastFixtures);
  assert.deepEqual(optimized.map(({ chromium, ...worker }) => worker), baseline.map(({ chromium, ...worker }) => worker));
  for (const file of [snmp, credentials]) {
    assert.equal(workerFor(baseline, file).chromium, true);
    assert.equal(workerFor(optimized, file).chromium, false);
  }
  for (const file of ['tests/browser.test.ts', similar]) {
    assert.equal(workerFor(optimized, file).chromium, true);
  }
  assert.equal(optimized.find(worker => worker.recoveryTests?.includes(`${suite} ${browser}`)).chromium, true);
  assert.equal(workerFor(plan({ ...fastFixtures, MAX239_SNMP_FLOW: '1' }), snmp).chromium, true);
  assert.equal(workerFor(plan({ ...fastFixtures, MAX601_MYSQL: '1' }), credentials).chromium, false);
  assert.equal(workerFor(plan({ ...fastFixtures, MAX601_BROWSER: '1' }), credentials).chromium, false);
  assert.equal(workerFor(plan({ ...fastFixtures, MAX601_MYSQL: '1', MAX601_BROWSER: '1' }), credentials).chromium, true);
});

test('fast API fixtures move the sole Operations schema file off a recovery worker', t => {
  const operationsSource = 'process.env.OPERATIONS_TEST_MYSQL_PORT';
  const { root, inventory, cases } = fixture(t, {
    [operationsSchema]: operationsSource,
    'src/operations/target.mysql.test.ts': operationsSource,
  });
  const plan = (files, env) => buildApiPlan(root, files, cases, 1, 3, env).flat();
  const baseline = plan(inventory, {});
  const source = baseline.find(worker => worker.files.includes(operationsSchema));
  assert.ok(source.recoveryTests && source.mysql96);
  const candidates = baseline.filter(worker => worker !== source && worker.mysql96);
  assert.equal(candidates.length, 2);
  const [target] = candidates.sort((a, b) => a.seconds - b.seconds || a.id - b.id);

  assert.deepEqual(plan(inventory, fastFixtures), baseline.map(worker => {
    if (worker === source) {
      return { ...worker, files: worker.files.filter(file => file !== operationsSchema), seconds: worker.seconds - 2.5, mysql96: false };
    }
    if (worker === target) return { ...worker, files: [...worker.files, operationsSchema], seconds: worker.seconds + 2.5 };
    return worker;
  }));
  const withoutTarget = inventory.filter(({ file }) => !/\/(fixtures|target)\.mysql\.test\.ts$/.test(file));
  assert.deepEqual(plan(withoutTarget, fastFixtures), plan(withoutTarget, {}));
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
