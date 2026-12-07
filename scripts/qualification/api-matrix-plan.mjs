import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const executionRecovery = 'src/investigations/execution-recovery.mysql.test.ts';
const recoverySuite = 'T04 investigation workflow execution / real MySQL';
const recoveryListPrefix = `${recoverySuite} > `;
const recoveryBrowser = `${recoverySuite} real Chromium closes authenticated HTTP/WS while Workflow keeps executing`;
const timings = JSON.parse(readFileSync(new URL('./api-matrix-timings.json', import.meta.url)));
const alertBridgePool = 'src/investigations/alert-bridge-pool.test.ts';
export const budgetCaseSuites = [
  { file: executionRecovery, groups: 5, setupSeconds: 13 },
  { file: alertBridgePool, groups: 3, setupSeconds: 4 },
  { file: 'src/operations/actions/verification.mysql.test.ts', groups: 3, setupSeconds: 11 },
  { file: 'src/operations/action-readiness.mysql.test.ts', groups: 2, setupSeconds: 2.5 },
];

// Only suites that use the migrated schema fixture can amortize its dump.
// Most prepare one schema in beforeAll. The pool suite creates one per case.
const singleSchemaSuites = new Set([
  'src/adapter/__tests__/canonical-store.mysql.test.ts',
  'src/alert-event-transitions.mysql.test.ts',
  'src/alerts/filesystem-ratio-alert-lifecycle.mysql.test.ts',
  'src/investigations/alert-bridge.test.ts',
  'src/investigations/budget-ledger.mysql.test.ts',
  'src/investigations/feedback.mysql.test.ts',
  'src/investigations/legacy-analysis-bridge.test.ts',
  'src/investigations/resource-event-bridge.test.ts',
  'src/investigations/session-bridge.test.ts',
  'src/metrics/config/apply-idempotency-r2.mysql.test.ts',
  'src/metrics/config/apply-idempotency-r3.mysql.test.ts',
  'src/metrics/config/conflict-cas.mysql.test.ts',
  'src/metrics/query.mysql.test.ts',
  'src/network-devices/network-device-alert-evaluator.mysql.test.ts',
  'src/operations/actions/verification.mysql.test.ts',
  'src/server-alert-business.mysql.test.ts',
  'src/server-alert-isolation.mysql.test.ts',
  'tests/event-aggregation-admission.mysql.test.ts',
  'tests/event-center-reads.mysql.test.ts',
]);

function fileSchemaUses(file) {
  if (file === alertBridgePool) return 13;
  if (file === 'src/investigations/automatic-alert-admission.mysql.test.ts') return 2;
  return Number(singleSchemaSuites.has(file));
}

export function schemaFixtureUses(worker) {
  const ordinary = worker.files.reduce((total, file) => total + fileSchemaUses(file), 0);
  const selection = worker.caseSelection;
  const selected = selection?.file === alertBridgePool ? selection.names.length : fileSchemaUses(selection?.file);
  return ordinary + selected;
}

// The faster schedule makes the API job the sole owner of these recovery
// suites. Alert bridge pool coverage is already enforced in its split groups.
export const budgetRequiredFiles = [
  'src/auth/chat-routes.test.ts',
  'src/auth/instance-boundary.mysql.test.ts',
  'src/auth/require-instance-access.test.ts',
  'src/auth/security-boundaries.test.ts',
  'src/investigations/alert-bridge.test.ts',
  'src/investigations/authorization.test.ts',
  'src/investigations/governance.mysql.test.ts',
  'src/investigations/legacy-analysis-bridge.test.ts',
  'src/investigations/profile-routes.test.ts',
  'src/investigations/resource-event-bridge.test.ts',
  'src/investigations/routes.test.ts',
  'src/investigations/session-bridge.test.ts',
  'src/network-devices/network-device-alert-evaluator.mysql.test.ts',
  'src/consistency-checker.mysql.test.ts',
  'src/metrics/rollout/control.mysql.test.ts',
  'src/metrics/storage.mysql.test.ts',
  'src/workflows/metric-retention-handler.test.ts',
];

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

export function buildApiPlan(apiRoot, inventory, recoveryInventory, legCount, workersPerLeg) {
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
    const chromium = /playwright|chromium|T04_BROWSER_TEST/i.test(source);
    const defaultSeconds = /\.mysql\.test\.ts$/.test(file) ? 2.5 : 1.25;
    return { file, chromium, seconds: timings.files[file] ?? defaultSeconds };
  });
  const recoveryBuckets = groups(3, () => ({ seconds: 8, cases: [], chromium: false }));
  const recoveryItems = recoveryNames.map(name => ({ name, seconds: timings.executionRecovery[name.slice(recoverySuite.length + 1)] ?? 0.55 }));
  recoveryItems.sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name, 'en'));
  distribute(recoveryItems, recoveryBuckets, (bucket, item) => {
    bucket.cases.push(item.name);
    bucket.chromium ||= item.name === recoveryBrowser;
  });

  const workers = groups(legCount * workersPerLeg, index => ({ id: index + 1, seconds: 0, files: [], chromium: false }));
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
    worker.chromium ||= item.chromium;
    peakWork.set(worker.id, Math.max(peakWork.get(worker.id) ?? 0, item.seconds));
  });

  return arrangeLegs(workers, legCount, peakWork);
}

export function buildBudgetApiPlan(apiRoot, inventory, caseInventory, legCount, workersPerLeg, extraRequiredFiles = []) {
  const files = unique(inventory.map(({ file }) => filePath(apiRoot, file)), 'Vitest API files');
  const splitFiles = new Set(budgetCaseSuites.map(suite => suite.file));
  const wholeQualificationFiles = new Set(extraRequiredFiles.filter(file => !splitFiles.has(file)));
  const casesByFile = new Map([...splitFiles, ...budgetRequiredFiles, ...extraRequiredFiles].map(file => [file, []]));
  for (const { name, file } of caseInventory) {
    const path = filePath(apiRoot, file);
    const cases = casesByFile.get(path);
    if (!cases || typeof name !== 'string' || !name) throw new Error(`Unexpected API qualification case in ${path}`);
    // Exact split filters use the flattened run name. Whole-file evidence
    // keeps the list name so literal ' > ' inside a test title is preserved.
    cases.push(wholeQualificationFiles.has(path) ? name : name.replaceAll(' > ', ' '));
  }
  for (const [file, names] of casesByFile) {
    if (!files.includes(file) || !names.length) throw new Error(`Missing API qualification cases for ${file}`);
    // A split must be selectable by name. Whole-file verification can also
    // require multiple parameterized cases with the same display name.
    if (!wholeQualificationFiles.has(file)) unique(names, `cases in ${file}`);
  }

  const workers = groups(legCount * workersPerLeg, index => ({ id: index + 1, seconds: 0, files: [], chromium: false }));
  const peakWork = new Map();
  let nextWorker = 0;
  for (const { file, groups: groupCount, setupSeconds } of budgetCaseSuites) {
    const names = casesByFile.get(file);
    if (file === executionRecovery && !names.includes(recoveryBrowser)) throw new Error('Missing live Chromium execution recovery case');
    const estimates = timings.budgetCases[file] ?? {};
    const cases = names.map(name => ({ name, seconds: Object.hasOwn(estimates, name) ? estimates[name] : 2.5 }));
    cases.sort((a, b) => b.seconds - a.seconds || a.name.localeCompare(b.name, 'en'));
    const buckets = groups(Math.min(groupCount, cases.length), () => ({ seconds: setupSeconds, cases: [], chromium: false }));
    distribute(cases, buckets, (bucket, item) => {
      bucket.cases.push(item.name);
      bucket.chromium ||= item.name === recoveryBrowser;
    });
    for (const bucket of buckets) {
      const worker = workers[nextWorker++];
      if (!worker) throw new Error('API matrix needs more workers for the split suites');
      worker.caseSelection = { file, names: bucket.cases };
      worker.seconds = bucket.seconds;
      worker.chromium = bucket.chromium;
      peakWork.set(worker.id, bucket.seconds);
    }
  }

  const items = files.filter(file => !splitFiles.has(file)).map(file => {
    const source = readFileSync(resolve(apiRoot, file), 'utf8');
    const chromium = /playwright|chromium|T04_BROWSER_TEST/i.test(source);
    // The JSON file spans exclude some initialization. The ten-leg reference
    // had 1.38s of additional Vitest time per isolated file at the median.
    const seconds = (timings.budgetFiles[file] ?? 0.6) + 1.4;
    return { file, chromium, seconds };
  });
  items.sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file, 'en'));
  distribute(items, workers, (worker, item) => {
    worker.files.push(item.file);
    worker.chromium ||= item.chromium;
    if (casesByFile.has(item.file)) {
      worker.requiredCases ??= {};
      worker.requiredCases[item.file] = casesByFile.get(item.file).slice().sort();
    }
    peakWork.set(worker.id, Math.max(peakWork.get(worker.id) ?? 0, item.seconds));
  });
  if (workers.some(worker => !worker.files.length && !worker.caseSelection)) throw new Error('API matrix assigned an empty worker');
  return arrangeBudgetLegs(workers, legCount, workersPerLeg, peakWork);
}

function arrangeBudgetLegs(workers, legCount, workersPerLeg, peakWork) {
  const legs = groups(legCount, () => ({ workers: [], load: 0, chromium: 0 }));
  // Weight both total work and long individual operations competing for CPU.
  const weight = worker => worker.seconds + (peakWork.get(worker.id) ?? 0) / 2;
  workers.sort((a, b) => weight(b) - weight(a) || a.id - b.id);
  for (const worker of workers) {
    const score = leg => worker.chromium ? leg.chromium : 0;
    const leg = legs.filter(candidate => candidate.workers.length < workersPerLeg)
      .reduce((best, candidate) => {
        const preference = score(candidate) - score(best) || candidate.load - best.load;
        return preference < 0 ? candidate : best;
      });
    leg.workers.push(worker);
    leg.load += weight(worker);
    leg.chromium += Number(worker.chromium);
  }
  return legs.map(leg => leg.workers);
}

function arrangeLegs(workers, legCount, peakWork) {
  const legs = groups(legCount, () => []);
  // Spread the largest individual operations across runners to avoid simultaneous bursts.
  workers.sort((a, b) => (peakWork.get(b.id) ?? 0) - (peakWork.get(a.id) ?? 0) || b.seconds - a.seconds || a.id - b.id);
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

export function verifyWorkerReport(apiRoot, report, files, expectedCasesByFile = {}, wholeQualificationFiles = []) {
  if (!report.success || !Array.isArray(report.testResults)) throw new Error('Vitest report is missing a successful result');
  const actual = unique(report.testResults.map(result => filePath(apiRoot, result.name)), 'Vitest report files').sort();
  const expected = files.slice().sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Vitest file selection mismatch: ${expected.filter(file => !actual.includes(file)).join(', ')} missing; ${actual.filter(file => !expected.includes(file)).join(', ')} unexpected`);
  }
  for (const result of report.testResults) {
    const file = filePath(apiRoot, result.name);
    const expectedCases = expectedCasesByFile[file];
    if (!expectedCases) continue;
    const listNames = wholeQualificationFiles.includes(file);
    const executed = result.assertionResults.filter(test => test.status === 'passed')
      .map(test => listNames ? [...test.ancestorTitles, test.title].join(' > ') : test.fullName).sort();
    if (JSON.stringify(executed) !== JSON.stringify(expectedCases.slice().sort())) {
      throw new Error(`Vitest report for ${file} does not match the assigned case selection`);
    }
  }
}

export { executionRecovery };
