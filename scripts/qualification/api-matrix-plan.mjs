import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const executionRecovery = 'src/investigations/execution-recovery.mysql.test.ts';
const recoverySuite = 'T04 investigation workflow execution / real MySQL';
const recoveryListPrefix = `${recoverySuite} > `;
const recoveryBrowser = `${recoverySuite} real Chromium closes authenticated HTTP/WS while Workflow keeps executing`;
const operationsSchema = 'src/operations/schema.mysql.test.ts';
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

function distribute(items, buckets, add) {
  for (const item of items) {
    const lightest = buckets.reduce((best, bucket) => bucket.seconds < best.seconds ? bucket : best);
    add(lightest, item);
    lightest.seconds += item.seconds;
  }
}

function needsChromium(file, source, env) {
  // These suites already guard their browser cases with explicit opt-ins.
  if (env.SLIDE_CI_API_FIXTURE_V2 === '1') {
    if (file === 'src/metrics/templates/snmp-trigger-flow.mysql.test.ts') {
      return env.MAX239_SNMP_FLOW === '1';
    }
    if (file === 'src/network-devices/network-device-credentials.mysql.test.ts') {
      return env.MAX601_MYSQL === '1' && env.MAX601_BROWSER === '1';
    }
  }
  return /playwright|chromium|T04_BROWSER_TEST/i.test(source);
}

function relocateOperationsSchema(items, workers) {
  const schema = items.find(item => item.file === operationsSchema);
  if (!schema?.mysql96 || schema.chromium) return;
  const source = workers.find(worker => worker.recoveryTests && worker.files.includes(operationsSchema));
  if (!source) return;
  const operationsFiles = new Set(items.filter(item => item.mysql96).map(item => item.file));
  if (source.files.filter(file => operationsFiles.has(file)).length !== 1) return;
  const [target] = workers.filter(worker => worker !== source && worker.mysql96)
    .sort((a, b) => a.seconds - b.seconds || a.id - b.id);
  if (!target) return;

  source.files = source.files.filter(file => file !== operationsSchema);
  source.seconds -= schema.seconds;
  source.mysql96 = false;
  target.files.push(operationsSchema);
  target.seconds += schema.seconds;
}

export function buildApiPlan(apiRoot, inventory, recoveryInventory, legCount, workersPerLeg, env = process.env) {
  const files = unique(inventory.map(({ file }) => filePath(apiRoot, file)), 'Vitest API files');
  if (!files.includes(executionRecovery)) throw new Error(`Missing ${executionRecovery} from API discovery`);
  const recoveryNames = unique(recoveryInventory.map(({ name, file }) => {
    if (filePath(apiRoot, file) !== executionRecovery || !name.startsWith(recoveryListPrefix)) {
      throw new Error('Unexpected test in execution recovery discovery');
    }
    // Vitest list prints a separator, while testNamePattern and the JSON run
    // reporter use the suite and test names joined by a space.
    return `${recoverySuite} ${name.slice(recoveryListPrefix.length)}`;
  }), 'Vitest execution recovery cases');
  if (!recoveryNames.includes(recoveryBrowser)) throw new Error('Missing live Chromium execution recovery case');

  const items = files.filter(file => file !== executionRecovery).map(file => {
    const source = readFileSync(resolve(apiRoot, file), 'utf8');
    const mysql96 = /OPERATIONS_TEST_MYSQL_(?:PORT|CONTAINER)/.test(source);
    const chromium = needsChromium(file, source, env);
    const defaultSeconds = /\.mysql\.test\.ts$/.test(file) ? 2.5 : 1.25;
    return { file, mysql96, chromium, seconds: timings.files[file] ?? defaultSeconds };
  });
  const recoveryBuckets = groups(3, () => ({ seconds: 8, cases: [], chromium: false }));
  const recoveryItems = recoveryNames.map(name => ({ name, seconds: timings.executionRecovery[name.slice(recoverySuite.length + 1)] ?? 0.55 }));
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
  distribute(items, workers, (worker, item) => {
    worker.files.push(item.file);
    worker.mysql96 ||= item.mysql96;
    worker.chromium ||= item.chromium;
    peakWork.set(worker.id, Math.max(peakWork.get(worker.id) ?? 0, item.seconds));
  });

  const legs = groups(legCount, () => []);
  // Balancing total seconds leaves workers similarly loaded. Spread their
  // largest individual operations across runners to avoid simultaneous bursts.
  workers.sort((a, b) => (peakWork.get(b.id) ?? 0) - (peakWork.get(a.id) ?? 0) || b.seconds - a.seconds || a.id - b.id);
  workers.forEach((worker, index) => {
    const row = Math.floor(index / legCount);
    const column = index % legCount;
    legs[row % 2 ? legCount - 1 - column : column].push(worker);
  });
  // Keep the recovery groups and leg assignments stable while reducing the
  // number of workers that wait for an Operations server.
  if (env.SLIDE_CI_API_FIXTURE_V2 === '1') relocateOperationsSchema(items, workers);
  return legs;
}

export function testNamePattern(names) {
  return `^(?:${names.map(RegExp.escape).join('|')})$`;
}

export function verifyWorkerReport(apiRoot, report, files, expectedCases) {
  if (!report.success || !Array.isArray(report.testResults)) throw new Error('Vitest report is missing a successful result');
  const actual = unique(report.testResults.map(result => filePath(apiRoot, result.name)), 'Vitest report files').sort();
  const expected = files.slice().sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Vitest file selection mismatch: ${expected.filter(file => !actual.includes(file)).join(', ')} missing; ${actual.filter(file => !expected.includes(file)).join(', ')} unexpected`);
  }
  if (!expectedCases) return;
  const executed = unique(report.testResults[0].assertionResults.filter(test => test.status === 'passed').map(test => test.fullName), 'passed execution recovery cases').sort();
  if (JSON.stringify(executed) !== JSON.stringify(expectedCases.slice().sort())) {
    throw new Error('Execution recovery report does not match the assigned case selection');
  }
}

export { executionRecovery };
