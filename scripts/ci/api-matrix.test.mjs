import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { budgetCaseSuites, budgetRequiredFiles, buildApiPlan, buildBudgetApiPlan, executionRecovery, schemaFixtureUses, testNamePattern, verifyWorkerReport } from '../qualification/api-matrix-plan.mjs';

const suite = 'T04 investigation workflow execution / real MySQL';
const browser = 'real Chromium closes authenticated HTTP/WS while Workflow keeps executing';

test('schema fixture reuse accounts for whole suites and selected cases on the same worker', () => {
  const alertPool = 'src/investigations/alert-bridge-pool.test.ts';
  const verification = 'src/operations/actions/verification.mysql.test.ts';
  const query = 'src/metrics/query.mysql.test.ts';
  assert.equal(schemaFixtureUses({ files: ['src/investigations/store.mysql.test.ts'] }), 0);
  assert.equal(schemaFixtureUses({ files: [query] }), 1);
  assert.equal(schemaFixtureUses({ files: [alertPool] }), 13);
  assert.equal(schemaFixtureUses({ files: [query], caseSelection: { file: alertPool, names: ['one', 'two'] } }), 3);
  assert.equal(schemaFixtureUses({ files: [query], caseSelection: { file: verification, names: ['one', 'two'] } }), 2);
});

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
    assert.equal(worker.chromium, worker.files.includes('tests/browser.test.ts') || Boolean(worker.recoveryTests?.includes(`${suite} ${browser}`)));
  }
  assert.deepEqual(buildApiPlan(root, inventory.slice().reverse(), cases.slice().reverse(), 2, 2), plan);
  assert.throws(() => buildApiPlan(root, [...inventory, inventory[0]], cases, 2, 2), /Duplicate entries/);
  assert.throws(() => buildApiPlan(root, inventory, cases.slice(1), 2, 2), /live Chromium execution recovery case/);
});

test('the faster schedule assigns each whole file and split case once', t => {
  const { root, inventory, cases } = fixture(t);
  const regularFiles = inventory.filter(({ file }) => file !== resolve(root, executionRecovery)).map(({ file }) => file.slice(root.length + 1));
  const extraSuites = budgetCaseSuites.filter(({ file }) => file !== executionRecovery);
  const requiredSuites = budgetRequiredFiles.map(file => ({ file, groups: 1 }));
  for (const { file, groups } of [...extraSuites, ...requiredSuites]) {
    const path = resolve(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    inventory.push({ file: path });
    for (let index = 0; index < groups; index++) cases.push({ file: path, name: `Parent > Nested > case ${index}` });
  }

  const plan = buildBudgetApiPlan(root, inventory, cases, 5, 3);
  const workers = plan.flat();
  assert.ok(plan.every(leg => leg.length === 3));
  assert.equal(plan.filter(leg => leg.some(worker => worker.chromium)).length, 2);
  const ordinary = workers.flatMap(worker => worker.files).sort();
  assert.deepEqual(ordinary, [...regularFiles, ...budgetRequiredFiles].sort());
  const actual = [];
  for (const { caseSelection, requiredCases = {} } of workers) {
    if (caseSelection) actual.push(...caseSelection.names.map(name => [resolve(root, caseSelection.file), name]));
    for (const [file, names] of Object.entries(requiredCases)) actual.push(...names.map(name => [resolve(root, file), name]));
  }
  assert.deepEqual(actual.sort(), cases.map(({ file, name }) => [file, name.replaceAll(' > ', ' ')]).sort());
  assert.equal(workers.find(worker => worker.caseSelection?.names.includes(`${suite} ${browser}`)).chromium, true);
  assert.deepEqual(buildBudgetApiPlan(root, inventory.slice().reverse(), cases.slice().reverse(), 5, 3), plan);
  assert.throws(() => buildBudgetApiPlan(root, inventory, [...cases, cases[0]], 5, 3), /Duplicate entries/);
  assert.throws(() => buildBudgetApiPlan(root, inventory, cases.filter(({ file }) => file !== cases.at(-1).file), 5, 3), /Missing API qualification cases/);

  const extra = 'tests/other.test.ts';
  const extraCase = { file: resolve(root, extra), name: 'Security > policy test' };
  assert.throws(() => buildBudgetApiPlan(root, inventory, cases, 5, 3, [extra]), /Missing API qualification cases/);
  const qualification = buildBudgetApiPlan(root, inventory, [...cases, extraCase, extraCase], 5, 3, [extra]);
  const owner = qualification.flat().find(worker => worker.files.includes(extra));
  assert.deepEqual(owner.requiredCases[extra], ['Security > policy test', 'Security > policy test']);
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
  verifyWorkerReport(root, report, [executionRecovery], { [executionRecovery]: [name] });
  assert.throws(() => verifyWorkerReport(root, report, ['tests/other.test.ts']), /file selection mismatch/);
  assert.throws(() => verifyWorkerReport(root, report, [executionRecovery], { [executionRecovery]: [otherCase] }), /assigned case selection/);
  result.assertionResults[1].status = 'passed';
  assert.throws(() => verifyWorkerReport(root, report, [executionRecovery], { [executionRecovery]: [name] }), /assigned case selection/);
});

test('a passing worker with a skipped case in a recovery suite fails coverage verification', t => {
  const { root } = fixture(t);
  const file = budgetRequiredFiles[0];
  const ordinary = 'tests/other.test.ts';
  const report = { success: true, testResults: [
    { name: resolve(root, ordinary), assertionResults: [] },
    { name: resolve(root, file), assertionResults: [{ fullName: 'required case', status: 'skipped' }] },
  ] };
  assert.throws(() => verifyWorkerReport(root, report, [ordinary, file], { [file]: ['required case'] }), /assigned case selection/);
  report.testResults[1].assertionResults[0].status = 'passed';
  verifyWorkerReport(root, report, [ordinary, file], { [file]: ['required case'] });
});

test('a whole-file qualification report must pass every occurrence of a parameterized case', t => {
  const { root } = fixture(t);
  const file = 'tests/other.test.ts';
  const title = 'same > display name';
  const ancestorTitles = ['Security'];
  const fullName = 'Security same > display name';
  const name = 'Security > same > display name';
  const result = { name: resolve(root, file),
    assertionResults: [
      { fullName, title, ancestorTitles, status: 'passed' },
      { fullName, title, ancestorTitles, status: 'skipped' },
    ] };
  const report = { success: true, testResults: [result] };
  const expected = { [file]: [name, name] };
  assert.throws(() => verifyWorkerReport(root, report, [file], expected, [file]), /assigned case selection/);
  result.assertionResults[1].status = 'passed';
  verifyWorkerReport(root, report, [file], expected, [file]);
  assert.throws(() => verifyWorkerReport(root, report, [file], { [file]: [name] }, [file]), /assigned case selection/);
  assert.throws(() => verifyWorkerReport(root, report, [file], { [file]: [name.replace('same >', 'same'), name] }, [file]),
    /assigned case selection/);
});
