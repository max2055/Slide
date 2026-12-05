import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const executionRecovery = 'src/investigations/execution-recovery.mysql.test.ts';
const recoverySuite = 'T04 investigation workflow execution / real MySQL';
const recoveryBrowser = `${recoverySuite} real Chromium closes authenticated HTTP/WS while Workflow keeps executing`;
const verification = 'src/operations/actions/verification.mysql.test.ts';
const verificationSuite = 'P08 B13 isolated functional SQL/JWT/HTTP';
const timings = JSON.parse(readFileSync(new URL('./api-matrix-timings.json', import.meta.url)));

function filePath(apiRoot, name) {
  const path = relative(apiRoot, resolve(apiRoot, name));
  if (!/^(src|tests)\/.+\.test\.ts$/.test(path)) throw new Error(`Unexpected API test path: ${path}`);
  return path;
}

function unique(items, label) {
  if (new Set(items).size !== items.length) throw new Error(`Duplicate entries in ${label}`);
  return items;
}

function groups(count, makeItem) {
  return Array.from({ length: count }, (_, index) => makeItem(index));
}

function distribute(items, buckets, add, eligible = () => true) {
  for (const item of items) {
    const lightest = buckets.filter(bucket => eligible(bucket, item))
      .reduce((best, bucket) => bucket.seconds < best.seconds ? bucket : best);
    add(lightest, item);
    lightest.seconds += item.seconds;
  }
}

function caseNames(apiRoot, inventory, file, suite) {
  const prefix = `${suite} > `;
  return unique(inventory.map(entry => {
    if (filePath(apiRoot, entry.file) !== file || !entry.name.startsWith(prefix)) {
      throw new Error(`Unexpected test in ${file} discovery`);
    }
    // Vitest list prints a separator, while testNamePattern and the JSON run
    // reporter use the suite and test names joined by a space.
    return `${suite} ${entry.name.slice(prefix.length)}`;
  }), `Vitest ${file} cases`);
}

function splitVerification(apiRoot, inventory, item) {
  if (!item.mysql96) throw new Error('Action verification requires an isolated MySQL 9.6 server');
  const names = caseNames(apiRoot, inventory, verification, verificationSuite);
  const byLine = new Map();
  // Vitest's file:line filters keep all parameterizations of an it.each
  // declaration together. Each worker starts the suite on its own MySQL.
  inventory.forEach(({ location }, index) => {
    const line = location?.line;
    if (!Number.isSafeInteger(line) || line < 1) throw new Error('Missing action verification source line');
    const name = names[index];
    const group = byLine.get(line) ?? { line, cases: [], seconds: 0 };
    group.cases.push(name);
    group.seconds += timings.hostedElapsed.verification[name.slice(verificationSuite.length + 1)] ?? 3;
    byLine.set(line, group);
  });
  if (byLine.size < 2) throw new Error('Missing action verification cases for partitioning');
  // Each partition pays the suite's collection and beforeAll/afterAll cost.
  const buckets = groups(2, () => ({ ...item, seconds: 16, verification: { lines: [], cases: [] } }));
  const items = [...byLine.values()].sort((a, b) => b.seconds - a.seconds || a.line - b.line);
  distribute(items, buckets, (bucket, group) => {
    bucket.verification.lines.push(group.line);
    bucket.verification.cases.push(...group.cases.sort());
  });
  return buckets;
}

function totalSeconds(items) {
  return items.reduce((total, item) => total + item.seconds, 0);
}

function byWorkerLoad(a, b) {
  return a.seconds - b.seconds || a.id - b.id;
}

function distributeHosted(items, workers, add) {
  const mysql = items.filter(item => item.mysql96);
  const chromium = items.filter(item => !item.mysql96 && item.chromium);
  const regular = items.filter(item => !item.mysql96 && !item.chromium);
  // Reserve headroom for regular files while keeping the expensive fixtures
  // on as few workers as their measured volume allows.
  const fixtureBudget = (totalSeconds(items) + totalSeconds(workers)) * 0.75 / workers.length;
  const mysqlCount = Math.max(2, Math.ceil(totalSeconds(mysql) / fixtureBudget));
  const mysqlWorkers = workers.slice().sort(byWorkerLoad).slice(0, mysqlCount);
  distribute(mysql, mysqlWorkers, add, (worker, item) => !item.verification || !worker.verification);

  const chromiumSeconds = totalSeconds(chromium);
  const chromiumCount = Math.ceil(chromiumSeconds / fixtureBudget);
  const canReuseChromium = worker => worker.chromium && worker.seconds + chromiumSeconds <= fixtureBudget;
  const chromiumWorkers = workers.slice().sort((a, b) => {
    return Number(canReuseChromium(b)) - Number(canReuseChromium(a)) || byWorkerLoad(a, b);
  }).slice(0, chromiumCount);
  distribute(chromium, chromiumWorkers, add);
  distribute(regular, workers, add);
}

export function buildApiPlan(apiRoot, inventory, recoveryInventory, legCount, workersPerLeg, {
  hostedSchedule = false,
  verificationInventory = [],
} = {}) {
  const files = unique(inventory.map(({ file }) => filePath(apiRoot, file)), 'Vitest API files');
  if (!files.includes(executionRecovery)) throw new Error(`Missing ${executionRecovery} from API discovery`);
  if (hostedSchedule && !files.includes(verification)) throw new Error(`Missing ${verification} from API discovery`);
  const recoveryNames = caseNames(apiRoot, recoveryInventory, executionRecovery, recoverySuite);
  if (!recoveryNames.includes(recoveryBrowser)) throw new Error('Missing live Chromium execution recovery case');

  const weights = hostedSchedule ? timings.hostedElapsed : timings;
  const items = files.filter(file => file !== executionRecovery).flatMap(file => {
    const source = readFileSync(resolve(apiRoot, file), 'utf8');
    const mysql96 = /OPERATIONS_TEST_MYSQL_(?:PORT|CONTAINER)/.test(source);
    const chromium = /playwright|chromium|T04_BROWSER_TEST/i.test(source);
    // Hosted weights include collection and import time inferred from the
    // serial reporter's elapsed time between file completions.
    const defaultSeconds = /\.mysql\.test\.ts$/.test(file) ? 2.5 : hostedSchedule ? 1 : 1.25;
    const item = { file, mysql96, chromium, seconds: weights.files[file] ?? defaultSeconds };
    return hostedSchedule && file === verification ? splitVerification(apiRoot, verificationInventory, item) : [item];
  });
  const recoveryBuckets = groups(3, () => ({ seconds: 8, cases: [], chromium: false }));
  const recoveryItems = recoveryNames.map(name => ({
    name,
    seconds: weights.executionRecovery[name.slice(recoverySuite.length + 1)] ?? (hostedSchedule ? 0.25 : 0.55),
  }));
  recoveryItems.sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name, 'en'));
  distribute(recoveryItems, recoveryBuckets, (bucket, item) => {
    bucket.cases.push(item.name);
    bucket.chromium ||= item.name === recoveryBrowser;
  });

  const workers = groups(legCount * workersPerLeg, index => ({ id: index + 1, seconds: 0, files: [], mysql96: false, chromium: false }));
  if (workers.length < recoveryBuckets.length) throw new Error('API matrix requires at least three workers');
  const peakWork = new Map();
  recoveryBuckets.forEach((recovery, index) => {
    const worker = workers[index];
    Object.assign(worker, { recoveryTests: recovery.cases, chromium: recovery.chromium, seconds: recovery.seconds });
    peakWork.set(worker.id, recovery.seconds);
  });
  items.sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file, 'en'));
  const add = (worker, item) => {
    worker.files.push(item.file);
    worker.mysql96 ||= item.mysql96;
    worker.chromium ||= item.chromium;
    if (item.verification) worker.verification = item.verification;
    peakWork.set(worker.id, Math.max(peakWork.get(worker.id) ?? 0, item.seconds));
  };
  if (hostedSchedule) distributeHosted(items, workers, add);
  else distribute(items, workers, add);

  const legs = groups(legCount, () => []);
  // Balancing total seconds leaves workers similarly loaded. Spread their
  // largest individual operations across runners to avoid simultaneous bursts.
  workers.sort((a, b) => (peakWork.get(b.id) ?? 0) - (peakWork.get(a.id) ?? 0) || b.seconds - a.seconds || a.id - b.id);
  if (hostedSchedule) {
    const fixtureCount = (leg, fixture) => leg.filter(worker => worker[fixture]).length;
    const pressure = leg => leg.reduce((total, worker) => total + (peakWork.get(worker.id) ?? 0), 0);
    for (const worker of workers) {
      const available = legs.filter(leg => leg.length < workersPerLeg);
      available.sort((a, b) =>
        (worker.verification ? fixtureCount(a, 'verification') - fixtureCount(b, 'verification') : 0) ||
        (worker.mysql96 ? fixtureCount(a, 'mysql96') - fixtureCount(b, 'mysql96') : 0) ||
        pressure(a) - pressure(b));
      available[0].push(worker);
    }
    return legs;
  }
  workers.forEach((worker, index) => {
    const row = Math.floor(index / legCount);
    const column = index % legCount;
    legs[row % 2 ? legCount - 1 - column : column].push(worker);
  });
  return legs;
}

export function testNamePattern(names) {
  return `^(?:${names.map(RegExp.escape).join('|')})$`;
}

export function verifyWorkerReport(apiRoot, report, files, expectedCases, caseFile = files[0]) {
  if (!report.success || !Array.isArray(report.testResults)) throw new Error('Vitest report is missing a successful result');
  const actual = unique(report.testResults.map(result => filePath(apiRoot, result.name)), 'Vitest report files').sort();
  const expected = files.slice().sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Vitest file selection mismatch: ${expected.filter(file => !actual.includes(file)).join(', ')} missing; ${actual.filter(file => !expected.includes(file)).join(', ')} unexpected`);
  }
  if (!expectedCases) return;
  const result = report.testResults.find(result => filePath(apiRoot, result.name) === caseFile);
  if (!Array.isArray(result?.assertionResults)) throw new Error(`Missing assertions in ${caseFile} report`);
  const executed = unique(result.assertionResults.filter(test => test.status === 'passed').map(test => test.fullName), `passed ${caseFile} cases`).sort();
  if (JSON.stringify(executed) !== JSON.stringify(expectedCases.slice().sort())) {
    throw new Error(`${caseFile} report does not match the assigned case selection`);
  }
}

export { executionRecovery, verification };
